'use strict';

// SQLite via Node's built-in node:sqlite (no native module to compile).
const { DatabaseSync } = require('node:sqlite');

function openDb(file) {
    const db = new DatabaseSync(file);
    db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA foreign_keys = ON;

        CREATE TABLE IF NOT EXISTS analyses (
            id            TEXT PRIMARY KEY,
            original_name TEXT NOT NULL,
            size          INTEGER NOT NULL,
            uploaded_at   TEXT NOT NULL,
            finished_at   TEXT,
            status        TEXT NOT NULL,          -- processing | ready | error
            progress      TEXT,
            error         TEXT,
            zip_present   INTEGER NOT NULL DEFAULT 1,
            stats         TEXT                    -- JSON
        );

        CREATE TABLE IF NOT EXISTS nodes (
            analysis_id  TEXT NOT NULL REFERENCES analyses(id) ON DELETE CASCADE,
            site         TEXT NOT NULL,
            path         TEXT NOT NULL,           -- relative to Home, '' = Home
            name         TEXT NOT NULL,
            display_name TEXT,
            template     TEXT,
            item_id      TEXT,
            is_page      INTEGER NOT NULL,
            languages    TEXT,                    -- comma separated
            sortorder    INTEGER,
            created      TEXT,
            updated      TEXT,
            missing      INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS nodes_analysis ON nodes(analysis_id);
    `);

    const stmts = {
        insertAnalysis: db.prepare(`INSERT INTO analyses (id, original_name, size, uploaded_at, status, progress)
                                    VALUES (?, ?, ?, ?, 'processing', 'Queued')`),
        list: db.prepare(`SELECT * FROM analyses ORDER BY uploaded_at DESC`),
        get: db.prepare(`SELECT * FROM analyses WHERE id = ?`),
        progress: db.prepare(`UPDATE analyses SET progress = ? WHERE id = ?`),
        fail: db.prepare(`UPDATE analyses SET status = 'error', error = ?, progress = NULL, finished_at = ? WHERE id = ?`),
        finish: db.prepare(`UPDATE analyses SET status = 'ready', stats = ?, progress = NULL, finished_at = ? WHERE id = ?`),
        zipGone: db.prepare(`UPDATE analyses SET zip_present = 0 WHERE id = ?`),
        remove: db.prepare(`DELETE FROM analyses WHERE id = ?`),
        nodes: db.prepare(`SELECT site, path, name, display_name, template, item_id, is_page, languages, sortorder, created, updated, missing
                           FROM nodes WHERE analysis_id = ? ORDER BY site, path`),
        insertNode: db.prepare(`INSERT INTO nodes (analysis_id, site, path, name, display_name, template, item_id,
                                is_page, languages, sortorder, created, updated, missing)
                                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
        interrupted: db.prepare(`UPDATE analyses SET status = 'error', progress = NULL,
                                 error = 'Processing was interrupted by a server restart. Upload the zip again.'
                                 WHERE status = 'processing'`),
    };

    const toAnalysis = (row) => row && {
        id: row.id,
        originalName: row.original_name,
        size: row.size,
        uploadedAt: row.uploaded_at,
        finishedAt: row.finished_at,
        status: row.status,
        progress: row.progress,
        error: row.error,
        zipPresent: Boolean(row.zip_present),
        stats: row.stats ? JSON.parse(row.stats) : null,
    };

    return {
        raw: db,
        markInterrupted: () => stmts.interrupted.run(),
        createAnalysis: ({ id, originalName, size, uploadedAt }) =>
            stmts.insertAnalysis.run(id, originalName, size, uploadedAt),
        listAnalyses: () => stmts.list.all().map(toAnalysis),
        getAnalysis: (id) => toAnalysis(stmts.get.get(id)),
        setProgress: (id, msg) => stmts.progress.run(msg, id),
        failAnalysis: (id, error) => stmts.fail.run(String(error), new Date().toISOString(), id),
        markZipDeleted: (id) => stmts.zipGone.run(id),
        deleteAnalysis: (id) => stmts.remove.run(id).changes > 0,
        getNodes: (id) => stmts.nodes.all(id).map((r) => ({
            site: r.site,
            path: r.path,
            name: r.name,
            displayName: r.display_name || '',
            template: r.template || '',
            itemId: r.item_id || '',
            isPage: Boolean(r.is_page),
            languages: r.languages ? r.languages.split(',') : [],
            sortorder: r.sortorder || 0,
            created: r.created || '',
            updated: r.updated || '',
            missing: Boolean(r.missing),
        })),
        // Store all nodes and mark the analysis ready in one transaction.
        saveResult(id, nodes, stats) {
            db.exec('BEGIN');
            try {
                for (const n of nodes) {
                    stmts.insertNode.run(id, n.site, n.path, n.name, n.displayName, n.template, n.itemId,
                        n.isPage ? 1 : 0, n.languages.join(','), n.sortorder, n.created, n.updated, n.missing ? 1 : 0);
                }
                stmts.finish.run(JSON.stringify(stats), new Date().toISOString(), id);
                db.exec('COMMIT');
            } catch (e) {
                db.exec('ROLLBACK');
                throw e;
            }
        },
    };
}

module.exports = { openDb };
