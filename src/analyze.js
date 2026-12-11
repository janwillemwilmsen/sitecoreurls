'use strict';

// Rebuilds the page structure of a Sitecore content tree from a package zip.
//
// A Sitecore package stores every item version as
//   items/<database>/sitecore/content/<Site>/Home/<path...>/{ITEM-ID}/<lang>/<version>/xml
// and is usually wrapped in an outer zip that only contains package.zip.
// We locate the zip that holds the items (unwrapping nested zips on disk),
// keep the items that are pages plus the folders leading to them, and drop
// components (anything under "Page Components"/datasource folders).

const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream/promises');
const yauzl = require('yauzl');

const MAX_NESTING = 3;
const ITEMS_MARKER = /(^|\/)items\/[^/]+\/sitecore\//i;
const ITEM_ENTRY = /^(?:.*\/)?items\/([^/]+)\/sitecore\/content\/(.+)\/(\{[0-9a-f-]{36}\})\/([^/]+)\/(\d+)\/xml$/i;

// Templates/names that mark component storage rather than pages. Everything
// below such an item is a component, never a page.
const COMPONENT_FOLDER_TEMPLATE = /^(datasource folder|page components?)$/i;
const COMPONENT_FOLDER_NAME = /^(page components?|_?data|datasources?)(\b|_|$)/i;
// Template names that indicate a page even when the layout lives on the
// template's standard values (so the item itself has no __renderings field).
const PAGE_TEMPLATE = /\bpage\b|homepage|home page|\bblog\b|\barticle\b|landing/i;

function openZip(zipPath) {
    return new Promise((resolve, reject) => {
        yauzl.open(zipPath, { lazyEntries: true, autoClose: false, decodeStrings: true }, (err, zip) => {
            if (err) reject(err); else resolve(zip);
        });
    });
}

function listEntries(zip) {
    return new Promise((resolve, reject) => {
        const entries = [];
        zip.on('entry', (entry) => { entries.push(entry); zip.readEntry(); });
        zip.on('end', () => resolve(entries));
        zip.on('error', reject);
        zip.readEntry();
    });
}

function openStream(zip, entry) {
    return new Promise((resolve, reject) => {
        zip.openReadStream(entry, (err, stream) => { if (err) reject(err); else resolve(stream); });
    });
}

async function readEntryText(zip, entry) {
    const stream = await openStream(zip, entry);
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    return Buffer.concat(chunks).toString('utf8');
}

// Returns { zip, entries } for the (possibly nested) zip that contains items/.
async function findItemsZip(zipPath, workDir, depth = 0, onProgress) {
    const zip = await openZip(zipPath);
    const entries = await listEntries(zip);
    if (entries.some((e) => ITEMS_MARKER.test(e.fileName))) return { zip, entries };

    const nested = entries
        .filter((e) => /\.zip$/i.test(e.fileName) && !e.fileName.endsWith('/'))
        .sort((a, b) => b.uncompressedSize - a.uncompressedSize);

    if (depth < MAX_NESTING) {
        for (const entry of nested) {
            const dest = path.join(workDir, `nested-${depth}-${path.basename(entry.fileName).replace(/[^\w.-]/g, '_')}`);
            onProgress && onProgress(`Unpacking ${entry.fileName}…`);
            await pipeline(await openStream(zip, entry), fs.createWriteStream(dest));
            try {
                const found = await findItemsZip(dest, workDir, depth + 1, onProgress);
                zip.close();
                return found;
            } catch (e) {
                if (!e.notSitecore) throw e;
            }
        }
    }
    zip.close();
    const err = new Error('No Sitecore items found. Expected a package with items/master/sitecore/content/… (possibly inside a nested package.zip).');
    err.notSitecore = true;
    throw err;
}

function decodeXml(s) {
    return s
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
        .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
        .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
        .replace(/&amp;/g, '&');
}

function attr(tag, name) {
    const m = tag.match(new RegExp(`\\s${name}="([^"]*)"`));
    return m ? decodeXml(m[1]) : '';
}

function field(xml, key) {
    const re = new RegExp(`<field[^>]*\\skey="${key}"[^>]*>\\s*<content>([\\s\\S]*?)</content>`, 'i');
    const m = xml.match(re);
    return m ? decodeXml(m[1]).trim() : '';
}

function parseItemXml(xml) {
    const tagMatch = xml.match(/<item\s[^>]*>/);
    const tag = tagMatch ? tagMatch[0] : '';
    return {
        name: attr(tag, 'name'),
        id: attr(tag, 'id'),
        template: attr(tag, 'template'),
        sortorder: Number(attr(tag, 'sortorder')) || 0,
        displayName: field(xml, '__display name'),
        created: field(xml, '__created'),
        updated: field(xml, '__updated'),
        hasLayout: Boolean(field(xml, '__renderings') || field(xml, '__final renderings')),
    };
}

// Prefer the Dutch, then English version, and the highest version number.
function pickVersion(versions) {
    const rank = (lang) => (/^nl/i.test(lang) ? 0 : /^en/i.test(lang) ? 1 : 2);
    return [...versions].sort((a, b) => rank(a.lang) - rank(b.lang) || b.version - a.version)[0];
}

/**
 * Analyze a Sitecore package zip.
 * @returns {Promise<{nodes: object[], stats: object}>}
 *   nodes: one per kept item: { site, path, name, displayName, template, itemId,
 *          isPage, languages, sortorder, created, updated }
 *   path is relative to the site's Home item ('' for Home itself), '/'-separated.
 */
async function analyzePackage(zipPath, workDir, onProgress = () => {}) {
    fs.mkdirSync(workDir, { recursive: true });
    onProgress('Opening zip…');
    const { zip, entries } = await findItemsZip(zipPath, workDir, 0, onProgress);

    try {
        // Group entry files per item: key = "<site/path>|<id>".
        const items = new Map();
        for (const entry of entries) {
            const m = entry.fileName.match(ITEM_ENTRY);
            if (!m) continue;
            const [, database, itemPath, id, lang, version] = m;
            const key = `${itemPath}|${id.toUpperCase()}`;
            let item = items.get(key);
            if (!item) {
                item = { contentPath: itemPath, id: id.toUpperCase(), database, versions: [] };
                items.set(key, item);
            }
            item.versions.push({ lang, version: Number(version), entry });
        }

        // If a database other than master is present too, keep master only.
        const hasMaster = [...items.values()].some((i) => i.database.toLowerCase() === 'master');
        if (hasMaster) for (const [k, i] of items) if (i.database.toLowerCase() !== 'master') items.delete(k);

        // Determine site + path relative to Home.
        const sitesWithHome = new Set();
        for (const item of items.values()) {
            const seg = item.contentPath.split('/');
            if (seg.length >= 2 && seg[1].toLowerCase() === 'home') sitesWithHome.add(seg[0]);
        }
        for (const [key, item] of items) {
            const seg = item.contentPath.split('/');
            item.site = seg[0];
            if (sitesWithHome.has(item.site)) {
                if (seg.length < 2 || seg[1].toLowerCase() !== 'home') { items.delete(key); continue; }
                item.relPath = seg.slice(2).join('/');
            } else {
                item.relPath = seg.slice(1).join('/');
            }
        }

        // Component folders are recognised by name without reading XML, so
        // their (large) subtrees can be skipped before any reading happens.
        const isUnderComponentFolderByName = (relPath) =>
            relPath.split('/').some((s) => COMPONENT_FOLDER_NAME.test(s));
        const candidates = [...items.values()].filter((i) => !isUnderComponentFolderByName(i.relPath));

        onProgress(`Reading ${candidates.length} items…`);
        let done = 0;
        for (const item of candidates) {
            const chosen = pickVersion(item.versions);
            item.meta = parseItemXml(await readEntryText(zip, chosen.entry));
            item.languages = [...new Set(item.versions.map((v) => v.lang))].sort();
            if (++done % 2000 === 0) onProgress(`Reading items… ${done}/${candidates.length}`);
        }

        // Second pass: drop subtrees below component folders detected by template.
        const componentRoots = new Set(
            candidates
                .filter((i) => COMPONENT_FOLDER_TEMPLATE.test(i.meta.template))
                .map((i) => `${i.site}/${i.relPath}`)
        );
        const underComponentRoot = (item) => {
            const seg = item.relPath.split('/');
            for (let n = seg.length; n >= 0; n--) {
                if (componentRoots.has(`${item.site}/${seg.slice(0, n).join('/')}`)) return true;
            }
            return false;
        };
        const usable = candidates.filter((i) => !underComponentRoot(i));

        const isPage = (i) => i.meta.hasLayout || PAGE_TEMPLATE.test(i.meta.template);

        // Keep pages, plus every ancestor so the tree stays connected.
        const keep = new Map(); // "<site>/<relPath>" -> node
        const byPath = new Map();
        for (const i of usable) {
            const k = `${i.site}\u0000${i.relPath}`;
            if (!byPath.has(k)) byPath.set(k, i);
        }
        const toNode = (i, page) => ({
            site: i.site,
            path: i.relPath,
            name: i.meta.name || i.relPath.split('/').pop() || 'Home',
            displayName: i.meta.displayName || '',
            template: i.meta.template || '',
            itemId: i.id,
            isPage: page,
            languages: i.languages,
            sortorder: i.meta.sortorder,
            created: i.meta.created,
            updated: i.meta.updated,
        });

        const excludedTemplates = {};
        for (const i of usable) {
            if (!isPage(i)) continue;
            const seg = i.relPath ? i.relPath.split('/') : [];
            for (let n = 0; n <= seg.length; n++) {
                const relPath = seg.slice(0, n).join('/');
                const k = `${i.site}\u0000${relPath}`;
                if (keep.has(k)) continue;
                if (n === seg.length) { keep.set(k, toNode(i, true)); continue; }
                const anc = byPath.get(k);
                if (anc) {
                    keep.set(k, toNode(anc, isPage(anc)));
                } else {
                    // Ancestor not included in the package: add a placeholder.
                    keep.set(k, {
                        site: i.site, path: relPath, name: seg[n - 1] || 'Home', displayName: '',
                        template: '', itemId: '', isPage: false, languages: [], sortorder: 0,
                        created: '', updated: '', missing: true,
                    });
                }
            }
        }
        // A page that was reached via another item with the same path keeps its page flag.
        for (const i of usable) {
            const k = `${i.site}\u0000${i.relPath}`;
            if (isPage(i) && keep.has(k)) keep.get(k).isPage = true;
            if (!keep.has(k)) excludedTemplates[i.meta.template] = (excludedTemplates[i.meta.template] || 0) + 1;
        }

        const nodes = [...keep.values()].sort((a, b) =>
            a.site.localeCompare(b.site) || a.path.localeCompare(b.path));

        const sites = {};
        for (const n of nodes) {
            const s = (sites[n.site] ||= { pages: 0, folders: 0 });
            if (n.isPage) s.pages++; else s.folders++;
        }

        const stats = {
            totalItems: items.size,
            componentItems: items.size - usable.length,
            otherExcluded: usable.length - nodes.filter((n) => !n.missing).length,
            pages: nodes.filter((n) => n.isPage).length,
            folders: nodes.filter((n) => !n.isPage).length,
            sites,
            topExcludedTemplates: Object.entries(excludedTemplates)
                .sort((a, b) => b[1] - a[1]).slice(0, 15)
                .map(([template, count]) => ({ template, count })),
        };
        return { nodes, stats };
    } finally {
        zip.close();
    }
}

module.exports = { analyzePackage, parseItemXml };
