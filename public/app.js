'use strict';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const DEFAULT_BASE_URLS = {
    'essent': 'https://www.essent.nl',
    'energiedirect': 'https://www.energiedirect.nl',
};

async function api(url, opts = {}) {
    const res = await fetch(url, opts);
    if (res.status === 401) { location.href = '/login'; throw new Error('Not logged in'); }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
}

function fmtSize(bytes) {
    if (bytes > 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
    return `${Math.round(bytes / 1024)} KB`;
}
const fmtDate = (iso) => (iso ? new Date(iso).toLocaleString('nl-NL', { dateStyle: 'medium', timeStyle: 'short' }) : '');

// ---------------------------------------------------------------- upload
const dropzone = $('dropzone');
const fileInput = $('fileInput');
dropzone.addEventListener('click', () => fileInput.click());
dropzone.addEventListener('dragover', (e) => { e.preventDefault(); dropzone.classList.add('drag-active'); });
dropzone.addEventListener('dragleave', () => dropzone.classList.remove('drag-active'));
dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('drag-active');
    if (e.dataTransfer.files[0]) uploadFile(e.dataTransfer.files[0]);
});
fileInput.addEventListener('change', () => { if (fileInput.files[0]) uploadFile(fileInput.files[0]); fileInput.value = ''; });

function uploadFile(file) {
    const errBox = $('uploadError');
    errBox.classList.add('hidden');
    if (!/\.zip$/i.test(file.name)) {
        errBox.textContent = 'Please choose a .zip file.';
        errBox.classList.remove('hidden');
        return;
    }
    const form = new FormData();
    form.append('zipfile', file);
    const xhr = new XMLHttpRequest();
    $('progress').classList.remove('hidden');
    $('progressText').textContent = `Uploading ${file.name}…`;
    xhr.upload.onprogress = (e) => {
        if (!e.lengthComputable) return;
        const pct = Math.round((e.loaded / e.total) * 100);
        $('progressBar').style.width = `${pct}%`;
        $('progressPct').textContent = `${pct}%`;
        if (pct === 100) $('progressText').textContent = 'Upload complete, starting analysis…';
    };
    xhr.onload = () => {
        $('progress').classList.add('hidden');
        $('progressBar').style.width = '0%';
        if (xhr.status === 401) { location.href = '/login'; return; }
        let data = {};
        try { data = JSON.parse(xhr.responseText); } catch { /* ignore */ }
        if (xhr.status !== 200) {
            errBox.textContent = data.error || `Upload failed (${xhr.status})`;
            errBox.classList.remove('hidden');
        }
        loadAnalyses();
    };
    xhr.onerror = () => {
        $('progress').classList.add('hidden');
        errBox.textContent = 'Network error during upload.';
        errBox.classList.remove('hidden');
    };
    xhr.open('POST', '/api/upload');
    xhr.send(form);
}

// ---------------------------------------------------------------- analyses list
let pollTimer = null;
let openId = null;

async function loadAnalyses() {
    const list = await api('/api/analyses');
    const box = $('analyses');
    $('noAnalyses').classList.toggle('hidden', list.length > 0);
    box.innerHTML = list.map((a) => {
        let status;
        if (a.status === 'processing') status = `<span class="text-amber-600">⏳ ${esc(a.progress || 'Processing…')}</span>`;
        else if (a.status === 'error') status = `<span class="text-red-600">Error: ${esc(a.error)}</span>`;
        else status = `<span class="text-teal-700">${a.stats.pages} pages${a.stats.folders ? `, ${a.stats.folders} folders` : ''} · ${Object.keys(a.stats.sites).map(esc).join(', ')}</span>`;
        const zip = a.zipPresent
            ? `<a href="/api/analyses/${a.id}/zip" class="text-slate-500 hover:text-slate-800">zip ${fmtSize(a.size)}</a>`
            : '<span class="text-slate-400">zip deleted</span>';
        return `
        <div class="py-3 flex flex-wrap items-center gap-x-4 gap-y-2 ${a.id === openId ? 'bg-teal-50 -mx-3 px-3 rounded-lg' : ''}">
            <div class="grow min-w-0">
                <div class="font-medium truncate">${esc(a.originalName)}</div>
                <div class="text-xs text-slate-500 flex flex-wrap gap-x-3">${fmtDate(a.uploadedAt)} · ${zip} · ${status}</div>
            </div>
            <div class="flex gap-2 text-sm">
                ${a.status === 'ready' ? `<button data-open="${a.id}" class="px-3 py-1 rounded-md bg-teal-600 hover:bg-teal-700 text-white font-medium">Open</button>` : ''}
                ${a.zipPresent && a.status !== 'processing' ? `<button data-delzip="${a.id}" class="confirm px-3 py-1 rounded-md border border-slate-300 hover:bg-slate-50" title="Delete the uploaded zip but keep the results">Delete zip</button>` : ''}
                <button data-delall="${a.id}" class="confirm px-3 py-1 rounded-md border border-red-200 text-red-700 hover:bg-red-50" title="Delete zip and results">Delete all</button>
            </div>
        </div>`;
    }).join('');

    clearTimeout(pollTimer);
    if (list.some((a) => a.status === 'processing')) pollTimer = setTimeout(loadAnalyses, 1500);
}

// Destructive buttons need a second click within 3s instead of a dialog.
$('analyses').addEventListener('click', async (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    if (btn.dataset.open) return openAnalysis(btn.dataset.open);
    if (btn.classList.contains('confirm') && !btn.dataset.armed) {
        btn.dataset.armed = '1';
        btn.dataset.label = btn.textContent;
        btn.textContent = 'Click again to confirm';
        setTimeout(() => { if (btn.isConnected) { delete btn.dataset.armed; btn.textContent = btn.dataset.label; } }, 3000);
        return;
    }
    try {
        if (btn.dataset.delzip) await api(`/api/analyses/${btn.dataset.delzip}/zip`, { method: 'DELETE' });
        if (btn.dataset.delall) {
            await api(`/api/analyses/${btn.dataset.delall}`, { method: 'DELETE' });
            if (openId === btn.dataset.delall) closeResults();
        }
    } catch (err) {
        alert(err.message);
    }
    loadAnalyses();
});

// ---------------------------------------------------------------- results
let current = null; // { analysis, nodes, sites: { name: rootNode } }

function buildTrees(nodes) {
    const sites = {};
    const byKey = new Map();
    for (const n of nodes) {
        const node = { ...n, children: [], depth: n.path ? n.path.split('/').length : 0 };
        byKey.set(`${n.site}\u0000${n.path}`, node);
    }
    for (const node of byKey.values()) {
        if (node.path === '') { sites[node.site] = node; continue; }
        const parentPath = node.path.includes('/') ? node.path.slice(0, node.path.lastIndexOf('/')) : '';
        const parent = byKey.get(`${node.site}\u0000${parentPath}`);
        if (parent) parent.children.push(node);
    }
    return sites;
}

async function openAnalysis(id) {
    const { analysis, nodes } = await api(`/api/analyses/${id}`);
    openId = id;
    current = { analysis, sites: buildTrees(nodes) };
    $('results').classList.remove('hidden');
    $('resultTitle').textContent = analysis.originalName;
    $('resultMeta').textContent = `Uploaded ${fmtDate(analysis.uploadedAt)} · ${analysis.stats.pages} pages, ${analysis.stats.folders} non-page folders · ${analysis.stats.componentItems} component items ignored`;
    $('statsBox').textContent = JSON.stringify(analysis.stats, null, 2);
    const siteNames = Object.keys(current.sites);
    $('siteSelect').innerHTML = (siteNames.length > 1 ? '<option value="">All sites</option>' : '') +
        siteNames.map((s) => `<option value="${esc(s)}">${esc(s)}</option>`).join('');
    syncBaseUrl();
    render();
    loadAnalyses();
    $('results').scrollIntoView({ behavior: 'smooth' });
}

function closeResults() {
    openId = null;
    current = null;
    $('results').classList.add('hidden');
    loadAnalyses();
}
$('closeResults').addEventListener('click', closeResults);

function opts() {
    return {
        site: $('siteSelect').value,
        query: $('search').value.trim().toLowerCase(),
        maxDepth: Number($('maxDepth').value),
        sort: $('sortMode').value,
        urlStyle: $('urlStyle').checked,
        pagesOnly: $('pagesOnly').checked,
        format: $('format').value,
        baseUrl: $('baseUrl').value.trim().replace(/\/+$/, ''),
    };
}

const segment = (name, o) => (o.urlStyle ? name.toLowerCase().replace(/\s+/g, '-') : name);
const urlPath = (node, o) => '/' + (node.path ? node.path.split('/').map((s) => segment(s, o)).join('/') : '');

function matches(node, q) {
    return node.name.toLowerCase().includes(q) || node.path.toLowerCase().includes(q) ||
        node.template.toLowerCase().includes(q) || node.itemId.toLowerCase().includes(q) ||
        node.displayName.toLowerCase().includes(q);
}

// Returns a filtered copy of the tree: matching nodes plus their ancestors;
// non-page folders are flattened away when "pages only" is on.
function filterTree(node, o) {
    const sorted = [...node.children].sort(o.sort === 'sitecore'
        ? (a, b) => a.sortorder - b.sortorder || a.name.localeCompare(b.name)
        : (a, b) => a.name.localeCompare(b.name, 'nl', { sensitivity: 'base' }));
    let kids = [];
    for (const c of sorted) {
        if (o.maxDepth && c.depth > o.maxDepth) continue;
        const f = filterTree(c, o);
        if (!f) continue;
        if (o.pagesOnly && !c.isPage) kids.push(...f.children); else kids.push(f);
    }
    const selfMatch = !o.query || matches(node, o.query);
    if (!selfMatch && kids.length === 0) return null;
    return { ...node, children: kids, selfMatch };
}

function visibleTrees(o) {
    const names = o.site ? [o.site] : Object.keys(current.sites);
    return names.map((s) => filterTree(current.sites[s], o) || { ...current.sites[s], children: [], selfMatch: false });
}

function countNodes(n) { return 1 + n.children.reduce((s, c) => s + countNodes(c), 0); }

function highlight(text, q) {
    if (!q) return esc(text);
    const i = text.toLowerCase().indexOf(q);
    if (i === -1) return esc(text);
    return esc(text.slice(0, i)) + '<mark>' + esc(text.slice(i, i + q.length)) + '</mark>' + esc(text.slice(i + q.length));
}

function treeHtml(n, o, open) {
    const label = n.path === '' ? `${n.site} / Home` : n.name;
    const badge = n.isPage
        ? ''
        : `<span class="text-[10px] uppercase tracking-wide text-slate-400 border border-slate-200 rounded px-1">${n.missing ? 'not in package' : 'folder'}</span>`;
    const title = [urlPath(n, o), n.template && `template: ${n.template}`, n.itemId && `id: ${n.itemId}`,
        n.displayName && n.displayName !== n.name && `display name: ${n.displayName}`,
        n.languages.length && `languages: ${n.languages.join(', ')}`].filter(Boolean).join('\n');
    const line = `<span class="${n.isPage ? 'text-slate-800' : 'text-slate-500 italic'}" title="${esc(title)}">${highlight(label, o.query)}</span>
        ${badge}<span class="text-xs text-slate-400 ml-1">${esc(n.template)}</span>`;
    if (!n.children.length) return `<div class="py-0.5 pl-4">${line}</div>`;
    return `<details ${open ? 'open' : ''}><summary class="py-0.5 flex items-center gap-1">
        <svg class="chev w-3 h-3 text-slate-400 shrink-0" viewBox="0 0 20 20" fill="currentColor"><path d="M7 5l6 5-6 5z"/></svg>${line}
        <span class="text-xs text-slate-400">(${n.children.length})</span></summary>
        <div class="children">${n.children.map((c) => treeHtml(c, o, Boolean(o.query))).join('')}</div></details>`;
}

// ---------------------------------------------------------------- text output
function textFor(root, o) {
    const lines = [];
    const walkTree = (n, prefix, isLast, isRoot) => {
        const name = isRoot ? (o.urlStyle ? '/' : `${n.site} / Home`) : segment(n.name, o);
        lines.push(isRoot ? name : `${prefix}${isLast ? '└── ' : '├── '}${name}`);
        const childPrefix = isRoot ? '' : prefix + (isLast ? '    ' : '│   ');
        n.children.forEach((c, i) => walkTree(c, childPrefix, i === n.children.length - 1, false));
    };
    const walkTabs = (n, level) => {
        lines.push('\t'.repeat(level) + (level === 0 && !o.urlStyle ? `${n.site} / Home` : level === 0 ? '/' : segment(n.name, o)));
        n.children.forEach((c) => walkTabs(c, level + 1));
    };
    const walkFlat = (n, fn) => { fn(n); n.children.forEach((c) => walkFlat(c, fn)); };

    switch (o.format) {
        case 'tree': walkTree(root, '', true, true); break;
        case 'tabs': walkTabs(root, 0); break;
        case 'paths': walkFlat(root, (n) => lines.push(urlPath(n, o))); break;
        case 'urls': walkFlat(root, (n) => lines.push((o.baseUrl || '') + urlPath(n, o))); break;
        case 'tsv':
            lines.push(['Site', 'URL path', 'Depth', 'Name', 'Display name', 'Is page', 'Template', 'Item ID', 'Languages', 'Updated'].join('\t'));
            walkFlat(root, (n) => lines.push([n.site, urlPath(n, o), n.depth, n.name, n.displayName, n.isPage ? 'yes' : 'no',
                n.template, n.itemId, n.languages.join(' '), n.updated].join('\t')));
            break;
    }
    return lines.join('\n');
}

function render() {
    if (!current) return;
    const o = opts();
    const roots = visibleTrees(o);
    const total = roots.reduce((s, r) => s + countNodes(r), 0);
    $('treeCount').textContent = `(${total} items)`;
    $('tree').innerHTML = roots.map((r) => treeHtml(r, o, true)).join('') || '<p class="text-slate-500">No matches.</p>';

    const multi = roots.length > 1;
    $('output').value = roots.map((r, i) => {
        const text = textFor(r, o);
        if (!multi) return text;
        if (o.format === 'tsv' && i > 0) return text.split('\n').slice(1).join('\n');
        return o.format === 'tsv' ? text : `# ${r.site}\n${text}`;
    }).join(o.format === 'tsv' ? '\n' : '\n\n');
    $('baseUrlRow').classList.toggle('hidden', o.format !== 'urls');
}

function syncBaseUrl() {
    const site = $('siteSelect').value || Object.keys(current?.sites || {})[0] || '';
    const saved = localStorage.getItem(`baseUrl:${site}`);
    $('baseUrl').value = saved ?? DEFAULT_BASE_URLS[site.toLowerCase()] ?? '';
}

$('baseUrl').addEventListener('input', () => {
    const site = $('siteSelect').value || Object.keys(current?.sites || {})[0] || '';
    localStorage.setItem(`baseUrl:${site}`, $('baseUrl').value);
    render();
});
$('siteSelect').addEventListener('change', () => { syncBaseUrl(); render(); });
let searchTimer;
$('search').addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(render, 200); });
for (const id of ['maxDepth', 'sortMode', 'urlStyle', 'pagesOnly', 'format']) $(id).addEventListener('change', render);

$('expandAll').addEventListener('click', () => $('tree').querySelectorAll('details').forEach((d) => { d.open = true; }));
$('collapseAll').addEventListener('click', () => $('tree').querySelectorAll('details').forEach((d) => { d.open = false; }));

$('copyBtn').addEventListener('click', async () => {
    const text = $('output').value;
    try {
        await navigator.clipboard.writeText(text);
    } catch {
        $('output').select();
        document.execCommand('copy');
    }
    const btn = $('copyBtn');
    btn.textContent = 'Copied ✓';
    setTimeout(() => { btn.textContent = 'Copy'; }, 1500);
});

// Hand the visible pages (full URLs) over to the URL checker page.
$('checkBtn').addEventListener('click', () => {
    const o = { ...opts(), format: 'urls' };
    if (!o.baseUrl) {
        $('format').value = 'urls';
        render();
        $('baseUrl').focus();
        alert('Fill in the base URL (e.g. https://www.essent.nl) first.');
        return;
    }
    const urls = visibleTrees(o).flatMap((r) => textFor(r, o).split('\n')).filter(Boolean);
    const site = o.site || Object.keys(current.sites).join(', ');
    sessionStorage.setItem('checkUrls', JSON.stringify({ name: `${site} · ${current.analysis.originalName}`, urls }));
    location.href = '/check.html';
});

$('downloadBtn').addEventListener('click', () => {
    const o = opts();
    const ext = o.format === 'tsv' ? 'tsv' : 'txt';
    const base = (current.analysis.originalName || 'sitecore').replace(/\.zip$/i, '');
    const blob = new Blob([$('output').value], { type: 'text/plain;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${base}-${o.format}.${ext}`;
    a.click();
    URL.revokeObjectURL(a.href);
});

loadAnalyses();
