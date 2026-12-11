'use strict';
require('dotenv').config();

const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Worker } = require('worker_threads');
const { openDb } = require('./src/db');
const { createChecker } = require('./src/checker');

const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
const WORK_DIR = path.join(DATA_DIR, 'work');
const MAX_UPLOAD_MB = Number(process.env.MAX_UPLOAD_MB) || 1024;

const APP_PASSPHRASE = process.env.APP_PASSPHRASE;
if (!APP_PASSPHRASE) {
    console.error('FATAL: APP_PASSPHRASE is not set. Copy .env.example to .env and set a passphrase.');
    process.exit(1);
}
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
if (!process.env.SESSION_SECRET) {
    console.warn('WARNING: SESSION_SECRET is not set; using a random one. Logins are invalidated on restart.');
}

for (const dir of [DATA_DIR, UPLOADS_DIR, WORK_DIR]) fs.mkdirSync(dir, { recursive: true });
// Leftover temp files from an interrupted run are useless.
for (const f of fs.readdirSync(WORK_DIR)) fs.rmSync(path.join(WORK_DIR, f), { recursive: true, force: true });

const db = openDb(path.join(DATA_DIR, 'sitecoreurls.db'));
db.markInterrupted();

const checker = createChecker(db, {
    allowPrivate: /^(1|true|yes)$/i.test(process.env.CHECK_ALLOW_PRIVATE_HOSTS || ''),
    allowedHosts: (process.env.CHECK_ALLOWED_HOSTS || '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean),
});
const MAX_CHECK_URLS = Number(process.env.MAX_CHECK_URLS) || 20000;

const app = express();
app.set('trust proxy', 1); // Coolify/Traefik terminates TLS in front of us.
app.use(express.json({ limit: '10mb' })); // URL lists for the checker can be large

// --- Authentication: single shared passphrase -------------------------------
// Stateless signed cookie "<expiry>.<hmac>": survives restarts as long as
// SESSION_SECRET is stable, no session store needed.
const AUTH_COOKIE = 'scu_auth';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const sign = (v) => crypto.createHmac('sha256', SESSION_SECRET).update(v).digest('hex');
const safeEqual = (a, b) => {
    const x = Buffer.from(String(a));
    const y = Buffer.from(String(b));
    return x.length === y.length && crypto.timingSafeEqual(x, y);
};
function issueToken() {
    const exp = String(Date.now() + SESSION_TTL_MS);
    return `${exp}.${sign(exp)}`;
}
function verifyToken(token) {
    if (typeof token !== 'string') return false;
    const dot = token.indexOf('.');
    if (dot === -1) return false;
    const exp = token.slice(0, dot);
    return safeEqual(token.slice(dot + 1), sign(exp)) && Number(exp) > Date.now();
}
function getCookie(req, name) {
    for (const part of (req.headers.cookie || '').split(';')) {
        const eq = part.indexOf('=');
        if (eq !== -1 && part.slice(0, eq).trim() === name) return decodeURIComponent(part.slice(eq + 1).trim());
    }
    return undefined;
}
const isAuthed = (req) => verifyToken(getCookie(req, AUTH_COOKIE));

app.get('/login', (req, res) => {
    if (isAuthed(req)) return res.redirect('/');
    res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

app.post('/login', async (req, res) => {
    const passphrase = req.body && req.body.passphrase;
    if (typeof passphrase !== 'string' || !safeEqual(passphrase, APP_PASSPHRASE)) {
        await new Promise((r) => setTimeout(r, 750)); // slow down guessing
        return res.status(401).json({ error: 'Incorrect passphrase.' });
    }
    res.cookie(AUTH_COOKIE, issueToken(), {
        httpOnly: true, sameSite: 'lax', secure: req.secure, path: '/', maxAge: SESSION_TTL_MS,
    });
    res.json({ success: true });
});

app.all('/logout', (req, res) => {
    res.clearCookie(AUTH_COOKIE, { path: '/' });
    if (req.method === 'GET') return res.redirect('/login');
    res.json({ success: true });
});

app.get('/healthz', (req, res) => res.json({ ok: true }));

// Everything registered below requires a valid login.
app.use((req, res, next) => {
    if (isAuthed(req)) return next();
    if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Authentication required' });
    res.redirect('/login');
});
app.use(express.static(path.join(__dirname, 'public')));

// --- Analyses ---------------------------------------------------------------
const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const zipPathFor = (id) => path.join(UPLOADS_DIR, `${id}.zip`);

function requireAnalysis(req, res, next) {
    const { id } = req.params;
    if (!ID_PATTERN.test(id)) return res.status(400).json({ error: 'Invalid id' });
    const analysis = db.getAnalysis(id);
    if (!analysis) return res.status(404).json({ error: 'Not found' });
    req.analysis = analysis;
    next();
}

const upload = multer({
    dest: UPLOADS_DIR,
    limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024 },
    fileFilter: (req, file, cb) => cb(null, /\.zip$/i.test(file.originalname)),
});

app.post('/api/upload', (req, res) => {
    upload.single('zipfile')(req, res, (err) => {
        if (err) {
            const msg = err.code === 'LIMIT_FILE_SIZE' ? `File is larger than ${MAX_UPLOAD_MB} MB.` : err.message;
            return res.status(400).json({ error: msg });
        }
        if (!req.file) return res.status(400).json({ error: 'Please upload a .zip file.' });

        const id = crypto.randomUUID();
        const zipPath = zipPathFor(id);
        fs.renameSync(req.file.path, zipPath);
        // multer decodes the filename as latin1; restore UTF-8 names.
        const originalName = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
        db.createAnalysis({ id, originalName, size: req.file.size, uploadedAt: new Date().toISOString() });
        startAnalysis(id, zipPath);
        res.json({ success: true, id });
    });
});

function startAnalysis(id, zipPath) {
    const worker = new Worker(path.join(__dirname, 'src', 'worker.js'), {
        workerData: { zipPath, workDir: path.join(WORK_DIR, id) },
    });
    let settled = false;
    const fail = (msg) => {
        if (settled) return;
        settled = true;
        db.failAnalysis(id, msg);
    };
    worker.on('message', (m) => {
        if (settled) return;
        if (m.type === 'progress') return db.setProgress(id, m.msg);
        if (m.type === 'error') return fail(m.error);
        if (m.type === 'done') {
            if (!db.getAnalysis(id)) { settled = true; return; } // deleted while processing
            try {
                db.saveResult(id, m.nodes, m.stats);
                settled = true;
            } catch (e) {
                fail(`Could not save results: ${e.message}`);
            }
        }
    });
    worker.on('error', (e) => { console.error('Worker error', e); fail(e.message); });
    worker.on('exit', (code) => { if (code !== 0) fail(`Analysis stopped unexpectedly (exit ${code}).`); });
}

app.get('/api/analyses', (req, res) => res.json(db.listAnalyses()));

app.get('/api/analyses/:id', requireAnalysis, (req, res) => {
    res.json({ analysis: req.analysis, nodes: req.analysis.status === 'ready' ? db.getNodes(req.analysis.id) : [] });
});

app.get('/api/analyses/:id/zip', requireAnalysis, (req, res) => {
    const file = zipPathFor(req.analysis.id);
    if (!req.analysis.zipPresent || !fs.existsSync(file)) return res.status(404).json({ error: 'Zip was deleted' });
    res.download(file, req.analysis.originalName);
});

// Remove only the uploaded zip; results stay.
app.delete('/api/analyses/:id/zip', requireAnalysis, (req, res) => {
    if (req.analysis.status === 'processing') return res.status(409).json({ error: 'Still processing, try again when it is done.' });
    fs.rmSync(zipPathFor(req.analysis.id), { force: true });
    db.markZipDeleted(req.analysis.id);
    res.json({ success: true });
});

// Remove everything: zip and results.
app.delete('/api/analyses/:id', requireAnalysis, (req, res) => {
    fs.rmSync(zipPathFor(req.analysis.id), { force: true });
    db.deleteAnalysis(req.analysis.id);
    res.json({ success: true });
});

// --- URL checker --------------------------------------------------------------
function requireJob(req, res, next) {
    if (!ID_PATTERN.test(req.params.id)) return res.status(400).json({ error: 'Invalid id' });
    const job = checker.getJob(req.params.id);
    if (!job) return res.status(404).json({ error: 'Not found' });
    req.job = job;
    next();
}

app.get('/api/checks/defaults', (req, res) => res.json(checker.defaults));
app.get('/api/checks', (req, res) => res.json(checker.listJobs()));

app.post('/api/checks', (req, res) => {
    const { name, urls, settings } = req.body || {};
    if (!Array.isArray(urls)) return res.status(400).json({ error: 'urls must be a list' });
    const clean = [...new Set(urls.map((u) => String(u).trim()).filter(Boolean))];
    const invalid = clean.filter((u) => { try { return !/^https?:$/.test(new URL(u).protocol); } catch { return true; } });
    if (!clean.length) return res.status(400).json({ error: 'No URLs given.' });
    if (invalid.length) return res.status(400).json({ error: `${invalid.length} line(s) are not full http(s) URLs, e.g. "${invalid[0].slice(0, 100)}". Use the "Full URLs" format or add a base URL.` });
    if (clean.length > MAX_CHECK_URLS) return res.status(400).json({ error: `Too many URLs (${clean.length}); the maximum is ${MAX_CHECK_URLS}.` });
    const id = checker.createJob({ name: typeof name === 'string' ? name.slice(0, 200) : '', urls: clean, settings });
    res.json({ success: true, id });
});

app.get('/api/checks/:id', requireJob, (req, res) => {
    res.json({ job: req.job, results: checker.getResults(req.job.id) });
});

app.post('/api/checks/:id/:action', requireJob, (req, res) => {
    const { id, status } = req.job;
    switch (req.params.action) {
        case 'pause': if (['running', 'queued'].includes(status)) checker.pause(id); break;
        case 'resume': if (['paused', 'stopped'].includes(status)) checker.resume(id); break;
        case 'stop': if (['running', 'queued', 'paused'].includes(status)) checker.stop(id); break;
        case 'recheck': {
            const cats = Array.isArray(req.body?.categories) ? req.body.categories.map(String) : ['error', 'server'];
            if (!checker.recheck(id, cats)) return res.status(409).json({ error: 'Pause the job first.' });
            break;
        }
        default: return res.status(404).json({ error: 'Unknown action' });
    }
    res.json({ success: true });
});

app.delete('/api/checks/:id', requireJob, (req, res) => {
    checker.remove(req.job.id);
    res.json({ success: true });
});

checker.kick();

app.listen(PORT, () => console.log(`Sitecore URL explorer running on http://localhost:${PORT}`));
