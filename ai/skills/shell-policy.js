// ============================================================================
// shell-policy.js — kebijakan run_command: deny / auto (allowlist sempit) / confirm.
// Ini BUKAN sandbox; hanya menentukan apa yang butuh konfirmasi pengguna.
// ============================================================================
// ---------- Kebijakan shell untuk run_command ----------
// Allowlist sangat sempit: hanya perintah status tanpa jalur/metakarakter yang
// boleh berjalan tanpa konfirmasi. Sisanya (termasuk `cat .env`, `find -delete`,
// `rm`, `cp`, `curl`, ...) wajib dikonfirmasi pengguna. Ini bukan sandbox.
const SAFE_COMMANDS = new Set(['uptime', 'date', 'whoami', 'id', 'hostname', 'uname', 'df', 'free', 'ps', 'ls', 'pwd', 'nproc']);
const SAFE_ARG = /^-[A-Za-z0-9]{1,5}$/;                 // hanya flag pendek sederhana: -h, -la, -aux
const SHELL_META = /[;&|$`<>(){}\[\]*?~\\!"'\n\r]/;    // metakarakter shell & baris baru
const SECRET_PATH_RE = /(?:^|[\s/'"-])(?:\.env(?:\.|$)|id_rsa|id_ed25519|\.pem\b|\.p12\b|\.pfx\b|credentials\b|audit\.log|door\.json|sensor-history|\.npmrc|\.netrc)/i;
const DISASTER_RE = /(?:^|\s)(?:rm\s+-[a-zA-Z]*[rf][a-zA-Z]*\s+\/(?:\s|$|\*)|mkfs(?:\.\w+)?\s|dd\s+[^\n]*of=\/dev\/(?:block|mmcblk|sda)|:\(\)\s*\{\s*:\|:&\s*\};?:)/i;

function commandPolicy(command) {
    const cmd = String(command || '').trim();
    if (!cmd) return { mode: 'deny', reason: 'Perintah kosong.' };
    if (cmd.length > 10000) return { mode: 'deny', reason: 'Perintah terlalu panjang.' };
    if (DISASTER_RE.test(cmd)) return { mode: 'deny', reason: 'Perintah destruktif tingkat sistem ditolak (rm -rf /, mkfs, dd ke blok perangkat, fork bomb).' };
    if (SECRET_PATH_RE.test(cmd)) return { mode: 'deny', reason: 'Perintah menyentuh file konfigurasi/rahasia aplikasi (.env, private key, data pintu, audit). Buka Pengaturan untuk mengubahnya.' };
    const single = !/[\n\r]/.test(cmd);
    if (single && !SHELL_META.test(cmd)) {
        const words = cmd.split(/\s+/).filter(Boolean);
        const base = words[0];
        const args = words.slice(1);
        if (SAFE_COMMANDS.has(base) && args.length <= 4 && args.every(a => SAFE_ARG.test(a))) {
            return { mode: 'auto', allowlisted: true };
        }
    }
    return {
        mode: 'confirm',
        allowlisted: false,
        reason: 'Perintah shell di luar daftar operasi aman harus dikonfirmasi pengguna.'
    };
}

module.exports = { commandPolicy, SAFE_COMMANDS };
