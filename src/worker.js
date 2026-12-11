'use strict';

// Runs the analysis off the main thread so a big upload never blocks requests.
const { parentPort, workerData } = require('worker_threads');
const fs = require('fs');
const { analyzePackage } = require('./analyze');

(async () => {
    const { zipPath, workDir } = workerData;
    try {
        const result = await analyzePackage(zipPath, workDir, (msg) => parentPort.postMessage({ type: 'progress', msg }));
        parentPort.postMessage({ type: 'done', ...result });
    } catch (e) {
        parentPort.postMessage({ type: 'error', error: e.message || String(e) });
    } finally {
        // Nested zips unpacked during analysis are only temporary.
        fs.rmSync(workDir, { recursive: true, force: true });
    }
})();
