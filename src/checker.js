'use strict';

// Background URL checker. Jobs and results live in SQLite; one job runs at a
// time, politely: a delay between requests, low concurrency, backing off on
// 429/503 (honouring Retry-After) and pausing itself if the site keeps refusing.

const dns = require('dns').promises;
const net = require('net');

const MAX_REDIRECTS = 10;
const BODY_SNIFF_BYTES = 64 * 1024;
const MAX_BACKOFF_MS = 120_000;
const AUTO_PAUSE_AFTER = 5; // consecutive 429/503/network errors
const DEFAULT_SOFT404 = /\b404\b|niet gevonden|not found|pagina bestaat niet|page not found/i;

const DEFAULT_SETTINGS = {
    delayMs: 1000,
    concurrency: 1,
    timeoutMs: 15000,
    method: 'GET',            // GET reads the page title (soft-404 detection), HEAD is lighter
    soft404Text: '',          // extra text that marks a "not found" page
    userAgent: 'SitecoreUrlExplorer/1.0 (internal link check)',
};

function clampSettings(input = {}) {
    const num = (v, def, min, max) => {
        const n = Number(v);
        return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : def;
    };
    return {
        delayMs: num(input.delayMs, DEFAULT_SETTINGS.delayMs, 0, 60000),
        concurrency: num(input.concurrency, DEFAULT_SETTINGS.concurrency, 1, 4),
        timeoutMs: num(input.timeoutMs, DEFAULT_SETTINGS.timeoutMs, 1000, 60000),
        method: input.method === 'HEAD' ? 'HEAD' : 'GET',
        soft404Text: String(input.soft404Text || '').slice(0, 200),
        userAgent: String(input.userAgent || DEFAULT_SETTINGS.userAgent).slice(0, 200),
    };
}

// --- SSRF guard: only public http(s) hosts unless explicitly allowed --------
function isPrivateIp(ip) {
    if (net.isIPv4(ip)) {
        const [a, b] = ip.split('.').map(Number);
        return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) ||
            (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
    }
    const v = ip.toLowerCase();
    if (v.startsWith('::ffff:')) return isPrivateIp(v.slice(7));
    return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80');
}

function blockedError(msg) {
    const e = new Error(msg);
    e.blocked = true;
    return e;
}

function makeHostGuard({ allowPrivate, allowedHosts }) {
    const cache = new Map();
    return async function checkHost(url) {
        if (!/^https?:$/.test(url.protocol)) throw blockedError('Only http and https URLs are allowed');
        const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
        if (allowedHosts.length && !allowedHosts.some((h) => host === h || host.endsWith(`.${h}`))) {
            throw blockedError(`Host ${host} is not in CHECK_ALLOWED_HOSTS`);
        }
        if (allowPrivate) return;
        if (!cache.has(host)) {
            cache.set(host, (async () => {
                const addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true });
                if (addrs.some((a) => isPrivateIp(a.address))) throw blockedError(`Host ${host} resolves to a private address`);
            })());
        }
        return cache.get(host);
    };
}

// --- One URL ----------------------------------------------------------------
async function readHead(res, limit) {
    if (!res.body) return '';
    const reader = res.body.getReader();
    const chunks = [];
    let size = 0;
    try {
        while (size < limit) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value);
            size += value.length;
        }
    } finally {
        reader.cancel().catch(() => {});
    }
    return Buffer.concat(chunks).toString('utf8');
}

async function checkUrl(rawUrl, settings, checkHost) {
    const started = Date.now();
    const chain = [];
    let url;
    try {
        url = new URL(rawUrl);
    } catch {
        return { category: 'error', error: 'Invalid URL', timeMs: 0, chain };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), settings.timeoutMs);
    try {
        for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
            await checkHost(url);
            const res = await fetch(url, {
                method: settings.method,
                redirect: 'manual',
                signal: controller.signal,
                headers: { 'User-Agent': settings.userAgent, 'Accept': 'text/html,*/*;q=0.8' },
            });
            const location = res.headers.get('location');
            if (res.status >= 300 && res.status < 400 && location) {
                chain.push({ status: res.status, url: url.href });
                res.body?.cancel().catch(() => {});
                url = new URL(location, url);
                continue;
            }

            let title = '';
            let body = '';
            if (settings.method === 'GET' && res.status < 300) {
                body = await readHead(res, BODY_SNIFF_BYTES);
                const m = body.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
                title = m ? m[1].replace(/\s+/g, ' ').trim().slice(0, 300) : '';
            } else {
                res.body?.cancel().catch(() => {});
            }

            const result = {
                statusCode: res.status,
                finalUrl: url.href,
                chain,
                title,
                timeMs: Date.now() - started,
                retryAfter: res.headers.get('retry-after'),
            };
            result.category = categorize(result, rawUrl, body, settings);
            return result;
        }
        return { category: 'error', error: `More than ${MAX_REDIRECTS} redirects`, chain, timeMs: Date.now() - started };
    } catch (e) {
        const error = e.name === 'AbortError' ? `Timeout after ${settings.timeoutMs} ms` : (e.cause?.code || e.message);
        return { category: 'error', error, chain, timeMs: Date.now() - started, blocked: Boolean(e.blocked) };
    } finally {
        clearTimeout(timer);
    }
}

// ok | redirect | soft404 | notfound | client | server
function categorize(r, rawUrl, body, settings) {
    const s = r.statusCode;
    if (s === 404 || s === 410) return 'notfound';
    if (s >= 500) return 'server';
    if (s >= 400) return 'client';
    const finalPath = new URL(r.finalUrl).pathname;
    const startPath = new URL(rawUrl).pathname;
    const softByUrl = finalPath !== startPath && /(^|\/)(404|not-?found|niet-gevonden|pagina-niet-gevonden)(\/|$|\.)/i.test(finalPath);
    const softByTitle = r.title && DEFAULT_SOFT404.test(r.title);
    const softByText = settings.soft404Text && body.toLowerCase().includes(settings.soft404Text.toLowerCase());
    if (softByUrl || softByTitle || softByText) return 'soft404';
    return r.chain.length ? 'redirect' : 'ok';
}

// --- Job runner ---------------------------------------------------------------
function createChecker(db, options = {}) {
    const raw = db.raw;
    raw.exec(`
        CREATE TABLE IF NOT EXISTS check_jobs (
            id           TEXT PRIMARY KEY,
            name         TEXT NOT NULL,
            created_at   TEXT NOT NULL,
            started_at   TEXT,
            finished_at  TEXT,
            status       TEXT NOT NULL,     -- queued | running | paused | done | stopped
            note         TEXT,              -- e.g. why it paused itself
            settings     TEXT NOT NULL,
            total        INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS check_results (
            job_id      TEXT NOT NULL REFERENCES check_jobs(id) ON DELETE CASCADE,
            idx         INTEGER NOT NULL,
            url         TEXT NOT NULL,
            checked_at  TEXT,
            category    TEXT,
            status_code INTEGER,
            final_url   TEXT,
            chain       TEXT,
            title       TEXT,
            time_ms     INTEGER,
            error       TEXT,
            PRIMARY KEY (job_id, idx)
        );
        UPDATE check_jobs SET status = 'paused', note = 'Paused by a server restart.' WHERE status = 'running';
    `);

    const q = {
        insertJob: raw.prepare(`INSERT INTO check_jobs (id, name, created_at, status, settings, total) VALUES (?, ?, ?, 'queued', ?, ?)`),
        insertUrl: raw.prepare(`INSERT INTO check_results (job_id, idx, url) VALUES (?, ?, ?)`),
        jobs: raw.prepare(`SELECT j.*, (SELECT COUNT(*) FROM check_results r WHERE r.job_id = j.id AND r.checked_at IS NOT NULL) AS done_count
                           FROM check_jobs j ORDER BY created_at DESC`),
        job: raw.prepare(`SELECT j.*, (SELECT COUNT(*) FROM check_results r WHERE r.job_id = j.id AND r.checked_at IS NOT NULL) AS done_count
                          FROM check_jobs j WHERE id = ?`),
        counts: raw.prepare(`SELECT category, COUNT(*) AS n FROM check_results WHERE job_id = ? AND checked_at IS NOT NULL GROUP BY category`),
        results: raw.prepare(`SELECT * FROM check_results WHERE job_id = ? ORDER BY idx`),
        pending: raw.prepare(`SELECT idx, url FROM check_results WHERE job_id = ? AND checked_at IS NULL ORDER BY idx LIMIT ?`),
        save: raw.prepare(`UPDATE check_results SET checked_at = ?, category = ?, status_code = ?, final_url = ?, chain = ?, title = ?, time_ms = ?, error = ?
                           WHERE job_id = ? AND idx = ?`),
        setStatus: raw.prepare(`UPDATE check_jobs SET status = ?, note = ? WHERE id = ?`),
        start: raw.prepare(`UPDATE check_jobs SET status = 'running', note = NULL, started_at = COALESCE(started_at, ?) WHERE id = ?`),
        finish: raw.prepare(`UPDATE check_jobs SET status = 'done', note = NULL, finished_at = ? WHERE id = ?`),
        nextQueued: raw.prepare(`SELECT id FROM check_jobs WHERE status = 'queued' ORDER BY created_at LIMIT 1`),
        del: raw.prepare(`DELETE FROM check_jobs WHERE id = ?`),
        recheck: raw.prepare(`UPDATE check_results SET checked_at = NULL WHERE job_id = ? AND category IN (SELECT value FROM json_each(?))`),
    };

    const checkHost = makeHostGuard(options);
    let runningId = null;
    let stopRequested = null; // 'paused' | 'stopped' | 'deleted'

    const toJob = (row) => {
        if (!row) return null;
        const counts = Object.fromEntries(q.counts.all(row.id).map((c) => [c.category, c.n]));
        return {
            id: row.id, name: row.name, createdAt: row.created_at, startedAt: row.started_at, finishedAt: row.finished_at,
            status: row.status, note: row.note, settings: JSON.parse(row.settings), total: row.total, done: row.done_count, counts,
        };
    };

    function createJob({ name, urls, settings }) {
        const id = require('crypto').randomUUID();
        const s = clampSettings(settings);
        raw.exec('BEGIN');
        try {
            q.insertJob.run(id, name || `Check ${new Date().toLocaleString('nl-NL')}`, new Date().toISOString(), JSON.stringify(s), urls.length);
            urls.forEach((u, i) => q.insertUrl.run(id, i, u));
            raw.exec('COMMIT');
        } catch (e) {
            raw.exec('ROLLBACK');
            throw e;
        }
        kick();
        return id;
    }

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    // Sleep in small steps so pause/stop react quickly.
    async function politeSleep(ms) {
        const end = Date.now() + ms;
        while (Date.now() < end && !stopRequested) await sleep(Math.min(250, end - Date.now()));
    }

    function retryAfterMs(header) {
        if (!header) return 0;
        const secs = Number(header);
        if (Number.isFinite(secs)) return secs * 1000;
        const date = Date.parse(header);
        return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0;
    }

    async function runJob(id) {
        const job = toJob(q.job.get(id));
        const s = job.settings;
        runningId = id;
        stopRequested = null;
        q.start.run(new Date().toISOString(), id);

        let delay = s.delayMs;
        let refusals = 0;
        try {
            while (!stopRequested) {
                const batch = q.pending.all(id, s.concurrency);
                if (!batch.length) { q.finish.run(new Date().toISOString(), id); return; }

                const results = await Promise.all(batch.map((row) => checkUrl(row.url, s, checkHost)));
                let backoff = 0;
                batch.forEach((row, i) => {
                    const r = results[i];
                    const refused = r.statusCode === 429 || r.statusCode === 503;
                    if (refused) {
                        // Don't record a refusal as the answer: retry this URL later.
                        backoff = Math.max(backoff, retryAfterMs(r.retryAfter));
                        return;
                    }
                    q.save.run(new Date().toISOString(), r.category, r.statusCode ?? null, r.finalUrl ?? null,
                        r.chain.length ? JSON.stringify(r.chain) : null, r.title || null, r.timeMs, r.error || null, id, row.idx);
                });

                const refusedCount = results.filter((r) => r.statusCode === 429 || r.statusCode === 503).length;
                const networkErrors = results.filter((r) => r.category === 'error' && !r.statusCode && !r.blocked).length;
                if (refusedCount || networkErrors === results.length) refusals++; else refusals = 0;

                if (refusals >= AUTO_PAUSE_AFTER) {
                    q.setStatus.run('paused', `Paused automatically: the site refused or failed ${refusals} times in a row. Resume later or raise the delay.`, id);
                    return;
                }
                if (refusedCount) {
                    delay = Math.min(MAX_BACKOFF_MS, Math.max(delay * 2, 1000));
                    await politeSleep(Math.min(MAX_BACKOFF_MS, Math.max(backoff, delay)));
                } else {
                    delay = Math.max(s.delayMs, Math.round(delay * 0.9)); // ease back towards the configured delay
                    await politeSleep(delay);
                }
            }
            if (stopRequested === 'paused') q.setStatus.run('paused', null, id);
            if (stopRequested === 'stopped') q.setStatus.run('stopped', null, id);
            if (stopRequested === 'deleted') q.del.run(id);
        } catch (e) {
            console.error('Check job failed', e);
            q.setStatus.run('paused', `Paused after an internal error: ${e.message}`, id);
        } finally {
            runningId = null;
            stopRequested = null;
        }
    }

    let kicking = false;
    async function kick() {
        if (kicking || runningId) return;
        kicking = true;
        try {
            let next;
            while (!runningId && (next = q.nextQueued.get())) await runJob(next.id);
        } finally {
            kicking = false;
        }
    }

    return {
        defaults: DEFAULT_SETTINGS,
        createJob,
        listJobs: () => q.jobs.all().map(toJob),
        getJob: (id) => toJob(q.job.get(id)),
        getResults: (id) => q.results.all(id).map((r) => ({
            idx: r.idx, url: r.url, checkedAt: r.checked_at, category: r.category, statusCode: r.status_code,
            finalUrl: r.final_url, chain: r.chain ? JSON.parse(r.chain) : [], title: r.title, timeMs: r.time_ms, error: r.error,
        })),
        pause(id) {
            if (runningId === id) stopRequested = 'paused';
            else q.setStatus.run('paused', null, id);
        },
        resume(id) {
            q.setStatus.run('queued', null, id);
            kick();
        },
        stop(id) {
            if (runningId === id) stopRequested = 'stopped';
            else q.setStatus.run('stopped', null, id);
        },
        // Re-queue URLs of the given categories (e.g. errors) and run again.
        recheck(id, categories) {
            if (runningId === id) return false;
            q.recheck.run(id, JSON.stringify(categories));
            q.setStatus.run('queued', null, id);
            kick();
            return true;
        },
        remove(id) {
            if (runningId === id) stopRequested = 'deleted';
            else q.del.run(id);
        },
        kick,
    };
}

module.exports = { createChecker, checkUrl, clampSettings };
