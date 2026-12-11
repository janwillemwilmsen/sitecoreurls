'use strict';
// Usage: node scripts/analyze-cli.js <package.zip> [out.json]
const os = require('os');
const fs = require('fs');
const path = require('path');
const { analyzePackage } = require('../src/analyze');

(async () => {
    const [zipPath, outPath] = process.argv.slice(2);
    if (!zipPath) { console.error('Usage: node scripts/analyze-cli.js <package.zip> [out.json]'); process.exit(1); }
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scurls-'));
    const t = Date.now();
    try {
        const result = await analyzePackage(path.resolve(zipPath), workDir, (m) => console.error(m));
        console.error(`Done in ${((Date.now() - t) / 1000).toFixed(1)}s`);
        console.log(JSON.stringify(result.stats, null, 2));
        if (outPath) fs.writeFileSync(outPath, JSON.stringify(result, null, 1));
    } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
