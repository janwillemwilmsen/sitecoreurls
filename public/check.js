'use strict';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtDate = (iso) => (iso ? new Date(iso).toLocaleString('nl-NL', { dateStyle: 'medium', timeStyle: 'short' }) : '');
const MAX_ROWS = 1000;

const CATEGORIES = {
    ok:       { label: 'OK',            cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
    redirect: { label: 'Redirected',    cls: 'bg-sky-50 text-sky-700 border-sky-200' },
    soft404:  { label: 'Soft 404',      cls: 'bg-orange-50 text-orange-700 border-orange-200' },
    notfound: { label: '404 / 410',     cls: 'bg-red-50 text-red-700 border-red-200' },
    client:   { label: 'Other 4xx',     cls: 'bg-amber-50 text-amber-700 border-amber-200' },
    server:   { label: '5xx',           cls: 'bg-fuchsia-50 text-fuchsia-700 border-fuchsia-200' },
    error:    { label: 'Error',         cls: 'bg-slate-100 text-slate-700 border-slate-300' },
    pending:  { label: 'Not checked',   cls: 'bg-white text-slate-500 border-slate-200' },
};

async function api(url, opts = {}) {
    if (opts.json !== undefined) {
        opts = { ...opts, method: opts.method || 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(opts.json) };
    }
    const res = await fetch(url, opts);
    if (res.status === 401) { location.href = '/login'; throw new Error('Not logged in'); }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
}

// ---------------------------------------------------------------- new check
const parseUrls = () => [...new Set($('urls').value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean))];

function fmtDuration(ms) {
    const m = Math.round(ms / 60000);
    if (m < 1) return 'under a minute';
    if (m < 90) return `about ${m} min`;
    return `about ${(m / 60).toFixed(1)} hours`;
}

function updateEstimate() {
    const n = parseUrls().length;
    $('urlCount').textContent = n;
    const delay = Number($('delayMs').value) || 0;
    const conc = Number($('concurrency').value) || 1;
    // ~400 ms per response is a rough guess for a CDN-backed site.
    const ms = (n / conc) * (delay + 400);
    const rate = (conc * 1000) / (delay + 400);
    $('estimate').textContent = n ? `Estimated ${fmtDuration(ms)} · roughly ${rate.toFixed(1)} requests per second.` : '';
}
for (const id of ['urls', 'delayMs', 'concurrency']) $(id).addEventListener('input', updateEstimate);

$('startBtn').addEventListener('click', async () => {
    const err = $('startError');
    err.classList.add('hidden');
    $('startBtn').disabled = true;
    try {
        const { id } = await api('/api/checks', {
            json: {
                name: $('name').value.trim(),
                urls: parseUrls(),
                settings: {
                    delayMs: Number($('delayMs').value),
                    concurrency: Number($('concurrency').value),
                    timeoutMs: Number($('timeoutS').value) * 1000,
                    method: $('method').value,
                    soft404Text: $('soft404Text').value,
                    userAgent: $('userAgent').value,
                },
            },
        });
        $('urls').value = '';
        $('name').value = '';
        updateEstimate();
        await loadJobs();
        openJob(id);
    } catch (e) {
        err.textContent = e.message;
        err.classList.remove('hidden');
    } finally {
        $('startBtn').disabled = false;
    }
});

// ---------------------------------------------------------------- jobs list
let openId = null;
let jobsTimer = null;

function chipsHtml(counts, pending) {
    return Object.entries(CATEGORIES)
        .map(([key, c]) => [key, c, key === 'pending' ? pending : counts[key] || 0])
        .filter(([, , n]) => n > 0)
        .map(([, c, n]) => `<span class="border rounded px-1.5 ${c.cls}">${c.label} ${n}</span>`).join(' ');
}

async function loadJobs() {
    const jobs = await api('/api/checks');
    $('noJobs').classList.toggle('hidden', jobs.length > 0);
    $('jobs').innerHTML = jobs.map((j) => {
        const pct = j.total ? Math.round((j.done / j.total) * 100) : 0;
        const statusCls = { running: 'text-teal-700', queued: 'text-slate-500', paused: 'text-amber-600', done: 'text-emerald-700', stopped: 'text-slate-500' }[j.status];
        const btn = (action, label, extra = '') => `<button data-action="${action}" data-id="${j.id}" class="px-2.5 py-1 rounded-md border border-slate-300 hover:bg-slate-50 ${extra}">${label}</button>`;
        return `
        <div class="py-3 ${j.id === openId ? 'bg-teal-50 -mx-3 px-3 rounded-lg' : ''}">
            <div class="flex flex-wrap items-center gap-x-4 gap-y-2">
                <div class="grow min-w-0">
                    <div class="font-medium truncate">${esc(j.name)}</div>
                    <div class="text-xs text-slate-500">${fmtDate(j.createdAt)} · <span class="${statusCls} font-medium">${j.status}</span> · ${j.done}/${j.total}
                        · delay ${j.settings.delayMs} ms × ${j.settings.concurrency} · ${j.settings.method}</div>
                    ${j.note ? `<div class="text-xs text-amber-700 mt-0.5">${esc(j.note)}</div>` : ''}
                </div>
                <div class="flex flex-wrap gap-2 text-xs">
                    <button data-action="open" data-id="${j.id}" class="px-2.5 py-1 rounded-md bg-teal-600 hover:bg-teal-700 text-white font-medium">Open</button>
                    ${['running', 'queued'].includes(j.status) ? btn('pause', 'Pause') : ''}
                    ${['paused', 'stopped'].includes(j.status) && j.done < j.total ? btn('resume', 'Resume') : ''}
                    ${['running', 'queued', 'paused'].includes(j.status) ? btn('stop', 'Stop') : ''}
                    ${btn('delete', 'Delete', 'confirm border-red-200 text-red-700 hover:bg-red-50')}
                </div>
            </div>
            <div class="mt-2 flex items-center gap-3">
                <div class="w-40 bg-slate-200 rounded-full h-1.5 shrink-0"><div class="bg-teal-600 h-1.5 rounded-full" style="width:${pct}%"></div></div>
                <div class="text-xs flex flex-wrap gap-1">${chipsHtml(j.counts, j.total - j.done)}</div>
            </div>
        </div>`;
    }).join('');

    clearTimeout(jobsTimer);
    if (jobs.some((j) => ['running', 'queued'].includes(j.status))) jobsTimer = setTimeout(refresh, 2000);
    return jobs;
}

async function refresh() {
    await loadJobs();
    if (openId) await openJob(openId, true);
}

$('jobs').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    const { action, id } = btn.dataset;
    if (action === 'open') return openJob(id);
    if (btn.classList.contains('confirm') && !btn.dataset.armed) {
        btn.dataset.armed = '1';
        btn.textContent = 'Click again';
        setTimeout(() => { if (btn.isConnected) { delete btn.dataset.armed; btn.textContent = 'Delete'; } }, 3000);
        return;
    }
    try {
        if (action === 'delete') {
            await api(`/api/checks/${id}`, { method: 'DELETE' });
            if (openId === id) closeDetail();
        } else {
            await api(`/api/checks/${id}/${action}`, { json: {} });
        }
    } catch (err) {
        alert(err.message);
    }
    refresh();
});

// ---------------------------------------------------------------- detail
let detail = null; // { job, results }
let activeCat = 'all';

async function openJob(id, quiet = false) {
    let data;
    try {
        data = await api(`/api/checks/${id}`);
    } catch {
        return closeDetail();
    }
    const first = openId !== id;
    openId = id;
    detail = data;
    if (first) { activeCat = 'all'; $('filter').value = ''; }
    $('detail').classList.remove('hidden');
    $('detailTitle').textContent = data.job.name;
    const j = data.job;
    $('detailMeta').textContent = `${j.status} · ${j.done} of ${j.total} checked` +
        (j.startedAt ? ` · started ${fmtDate(j.startedAt)}` : '') + (j.finishedAt ? ` · finished ${fmtDate(j.finishedAt)}` : '');
    renderDetail();
    if (!quiet) {
        loadJobs();
        $('detail').scrollIntoView({ behavior: 'smooth' });
    }
}

function closeDetail() {
    openId = null;
    detail = null;
    $('detail').classList.add('hidden');
    loadJobs();
}
$('closeDetail').addEventListener('click', closeDetail);

const catOf = (r) => r.category || 'pending';

function filteredRows() {
    const q = $('filter').value.trim().toLowerCase();
    return detail.results.filter((r) => {
        if (activeCat !== 'all' && catOf(r) !== activeCat) return false;
        if (!q) return true;
        return [r.url, r.finalUrl, r.title, r.error, r.statusCode].some((v) => v != null && String(v).toLowerCase().includes(q));
    });
}

function renderDetail() {
    const counts = {};
    for (const r of detail.results) counts[catOf(r)] = (counts[catOf(r)] || 0) + 1;
    const chip = (key, label, n, cls) => `<button data-cat="${key}" class="border rounded-md px-2.5 py-1 ${cls} ${activeCat === key ? 'ring-2 ring-teal-500' : ''}">${label} <b>${n}</b></button>`;
    $('chips').innerHTML = chip('all', 'All', detail.results.length, 'bg-white border-slate-300') +
        Object.entries(CATEGORIES).filter(([k]) => counts[k]).map(([k, c]) => chip(k, c.label, counts[k], c.cls)).join('');

    const rows = filteredRows();
    $('rows').innerHTML = rows.slice(0, MAX_ROWS).map((r) => {
        const c = CATEGORIES[catOf(r)];
        const chain = r.chain.length ? `${r.chain.map((h) => h.status).join(' → ')} → ` : '';
        let details = '';
        if (r.error) details = `<span class="text-slate-600">${esc(r.error)}</span>`;
        else if (r.finalUrl && r.finalUrl !== r.url) details = `<span class="text-slate-500">${esc(chain)}</span><a href="${esc(r.finalUrl)}" target="_blank" rel="noopener noreferrer" class="text-sky-700 hover:underline break-all">${esc(r.finalUrl)}</a>`;
        if (r.title) details += `<div class="text-slate-400 truncate max-w-md" title="${esc(r.title)}">${esc(r.title)}</div>`;
        return `<tr class="align-top hover:bg-slate-50">
            <td class="px-3 py-1.5 mono break-all"><a href="${esc(r.url)}" target="_blank" rel="noopener noreferrer" class="hover:underline">${esc(r.url)}</a></td>
            <td class="px-3 py-1.5 mono">${r.statusCode ?? ''}</td>
            <td class="px-3 py-1.5"><span class="border rounded px-1.5 whitespace-nowrap ${c.cls}">${c.label}</span></td>
            <td class="px-3 py-1.5">${details}</td>
            <td class="px-3 py-1.5 text-right mono text-slate-500">${r.timeMs ?? ''}</td>
        </tr>`;
    }).join('');
    $('rowsNote').textContent = rows.length > MAX_ROWS
        ? `Showing the first ${MAX_ROWS} of ${rows.length} rows. Copy includes all ${rows.length}.`
        : `${rows.length} rows`;
    $('recheckBtn').disabled = ['running', 'queued'].includes(detail.job.status);
    $('recheckBtn').classList.toggle('opacity-50', $('recheckBtn').disabled);
}

$('chips').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-cat]');
    if (!b) return;
    activeCat = b.dataset.cat;
    renderDetail();
});
let filterTimer;
$('filter').addEventListener('input', () => { clearTimeout(filterTimer); filterTimer = setTimeout(renderDetail, 200); });

async function copyText(text, btn) {
    try { await navigator.clipboard.writeText(text); } catch { /* clipboard blocked */ }
    const old = btn.textContent;
    btn.textContent = 'Copied ✓';
    setTimeout(() => { btn.textContent = old; }, 1500);
}

$('copyBtn').addEventListener('click', (e) => {
    const lines = [['URL', 'Status', 'Result', 'Final URL', 'Redirects', 'Title', 'Error', 'ms'].join('\t')];
    for (const r of filteredRows()) {
        lines.push([r.url, r.statusCode ?? '', CATEGORIES[catOf(r)].label, r.finalUrl ?? '', r.chain.map((h) => h.status).join(' > '),
            (r.title || '').replace(/\t/g, ' '), r.error || '', r.timeMs ?? ''].join('\t'));
    }
    copyText(lines.join('\n'), e.currentTarget);
});
$('copyUrlsBtn').addEventListener('click', (e) => copyText(filteredRows().map((r) => r.url).join('\n'), e.currentTarget));

$('recheckBtn').addEventListener('click', async () => {
    try {
        await api(`/api/checks/${openId}/recheck`, { json: { categories: ['error', 'server'] } });
    } catch (err) {
        alert(err.message);
    }
    refresh();
});

// ---------------------------------------------------------------- init
(async () => {
    const d = await api('/api/checks/defaults');
    $('delayMs').value = d.delayMs;
    $('concurrency').value = d.concurrency;
    $('timeoutS').value = d.timeoutMs / 1000;
    $('method').value = d.method;
    $('userAgent').value = d.userAgent;

    // URLs handed over from the Structure page.
    const handoff = sessionStorage.getItem('checkUrls');
    if (handoff) {
        const { name, urls } = JSON.parse(handoff);
        sessionStorage.removeItem('checkUrls');
        $('urls').value = urls.join('\n');
        $('name').value = name || '';
    }
    updateEstimate();
    await loadJobs();
})();
