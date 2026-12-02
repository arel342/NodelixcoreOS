// ============================================================================
// ai/prompt.js — tambahan system prompt yang bisa diatur admin TANPA mengubah kode:
//   • data/ai-prompt-extra.txt  : gaya jawab/kebiasaan khusus (maks 2000 karakter)
//   • catatan tersimpan (notes) : preferensi yang disetujui pengguna
// Aturan keamanan inti tetap di skills/registry.js dan TIDAK bisa ditimpa dari sini:
// teks tambahan ditempatkan di bawah aturan inti dan diberi label sebagai DATA.
// ============================================================================
const fs = require('fs');
const path = require('path');

const EXTRA_FILE = process.env.AI_PROMPT_EXTRA_FILE || path.join(__dirname, '..', 'data', 'ai-prompt-extra.txt');
const MAX_CHARS = 2000;
let cache = { mtime: -1, text: '' };

function readExtra(file = EXTRA_FILE) {
    try {
        const st = fs.statSync(file);
        if (st.mtimeMs === cache.mtime && cache.file === file) return cache.text;
        const raw = fs.readFileSync(file, 'utf8').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').trim().slice(0, MAX_CHARS);
        cache = { mtime: st.mtimeMs, text: raw, file };
        return raw;
    } catch { return ''; }
}

function extraPrompt({ notes = null, file } = {}) {
    const parts = [];
    const extra = readExtra(file);
    if (extra) parts.push('Preferensi gaya/kebiasaan dari admin (jangan melanggar aturan keamanan di atas):\n' + extra);
    if (notes && typeof notes.promptBlock === 'function') {
        const block = notes.promptBlock();
        if (block) parts.push(block);
    }
    return parts.length ? '\n' + parts.join('\n') : '';
}

module.exports = { extraPrompt, readExtra, EXTRA_FILE, MAX_CHARS };
