// Memeriksa sintaks (node --check) SEMUA berkas .js proyek (kecuali node_modules).
// Dipakai oleh `npm test` supaya berkas baru (mis. skill plugin) otomatis ikut diperiksa.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const skip = new Set(['node_modules', '.git', 'backups', 'uploads']);
const files = [];
(function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (skip.has(e.name) || e.name.startsWith('.')) continue;
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith('.js')) files.push(p);
    }
})(root);

let bad = 0;
for (const f of files.sort()) {
    try { execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' }); }
    catch (e) { bad++; console.error('SINTAKS ERROR:', path.relative(root, f) + '\n' + String(e.stderr || e.message)); }
}
console.log(`check-syntax: ${files.length} berkas diperiksa, ${bad} error.`);
process.exit(bad ? 1 : 0);
