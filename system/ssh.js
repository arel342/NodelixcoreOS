'use strict';
// ============================================================================
// ssh.js — SSH server BAWAAN NodelixcoreOS (berjalan di dalam proses Node, jadi
// `npm start` sudah cukup; tidak perlu memasang/menjalankan sshd terpisah).
//
// • Login memakai username & password DASHBOARD (ADMIN_USERNAME / ADMIN_PASSWORD di .env).
//   Ganti password di dashboard -> login SSH otomatis ikut berganti.
// • Hanya autentikasi password. Gagal 5x dari satu IP -> diblokir 5 menit; maks. 4 percobaan
//   per koneksi; koneksi yang tidak login dalam 30 dtk diputus.
// • Disediakan: shell interaktif, `ssh host perintah` (exec; scp lama `scp -O` ikut jalan bila
//   binary scp ada), dan port-forward lokal (-L) ke localhost saja (mis. ke dashboard).
//   SFTP & forward ke alamat lain DITOLAK.
// • Saklar ON/OFF: SSH_ENABLE di .env (Pengaturan > SSH di dashboard). Default MATI.
// • Bergantung pada paket npm `ssh2` (dimuat saat dibutuhkan; kalau belum terpasang, server
//   web tetap jalan dan status SSH melaporkan "jalankan npm install").
//
// Env: SSH_ENABLE (false) · SSH_PORT (2222) · SSH_HOST (0.0.0.0) · SSH_MAX_SESSIONS (4)
// ============================================================================
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');

const AUTH_TIMEOUT_MS = 30000;
const MAX_AUTH_TRIES = 4;
const MAX_CONNECTIONS = 16;
const MAX_EXEC_LEN = 10000;
const SECRET = /(PASSWORD|PASSWD|TOKEN|API_?KEY|SECRET)/i;

const boolValue = v => !/^(false|0|no|off|)$/i.test(String(v == null ? '' : v).trim());

function loadSsh2() {
    try { return require('ssh2'); } catch { return null; }
}

// ---------- helper murni (diuji terpisah) ----------
function parsePort(v, fallback = 2222) {
    const n = Number(v);
    return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : fallback;
}

function lanAddresses() {
    return Object.values(os.networkInterfaces()).flat()
        .filter(i => i && i.family === 'IPv4' && !i.internal && !/^169\.254\./.test(i.address)
            && !/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(i.address))   // 100.64/10 = Tailscale
        .map(i => i.address);
}

// Perintah siap-salin untuk klien (Kali dll). null bila host/user tidak aman dipakai di shell.
function buildCommands({ user, host, port, webPort = 3000 }) {
    if (!/^[A-Za-z0-9._:-]+$/.test(String(host || ''))) return null;
    if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/.test(String(user || ''))) return null;
    const p = port === 22 ? '' : ` -p ${port}`;
    const P = port === 22 ? '' : ` -P ${port}`;
    return {
        ssh: `ssh${p} ${user}@${host}`,
        sftpFree: `scp -O${P} ./file.txt ${user}@${host}:~/`,
        tunnel: `ssh${p} -N -L ${webPort}:localhost:${webPort} ${user}@${host}`
    };
}

const shq = s => `'${String(s).replace(/'/g, `'\\''`)}'`;

// Disiplin baris minimal untuk mode TANPA pty (saat util-linux/python tidak ada): gema ketikan,
// backspace, Enter mengirim satu baris, Ctrl-C = interupsi, Ctrl-D di baris kosong = EOF.
function createLineDiscipline({ echo, submit, interrupt, eof }) {
    let buf = '';
    return {
        feed(data) {
            for (const ch of String(data)) {
                const c = ch.charCodeAt(0);
                if (ch === '\r' || ch === '\n') { echo('\r\n'); const l = buf; buf = ''; submit(l); }
                else if (c === 0x7f || c === 0x08) { if (buf.length) { buf = buf.slice(0, -1); echo('\b \b'); } }
                else if (c === 0x03) { buf = ''; echo('^C\r\n'); interrupt(); }
                else if (c === 0x04) { if (!buf.length) eof(); }
                else if (c === 0x15) { while (buf.length) { buf = buf.slice(0, -1); echo('\b \b'); } }
                else if (c === 0x1b) { /* tombol panah/escape: diabaikan */ }
                else if (c >= 0x20) { buf += ch; echo(ch); }
            }
        },
        pending: () => buf
    };
}

function findBin(name, pathVar = process.env.PATH) {
    for (const d of String(pathVar || '').split(path.delimiter).filter(Boolean)) {
        const p = path.join(d, name);
        try { fs.accessSync(p, fs.constants.X_OK); if (fs.statSync(p).isFile()) return p; } catch { }
    }
    return null;
}

// Pilih cara membuat pty: `script` (util-linux) > python3/python (modul pty) > mode baris.
function detectPty() {
    const sc = findBin('script');
    if (sc) {
        try {
            const v = String(execFileSync(sc, ['--version'], { timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }));
            if (/util-linux/i.test(v)) return { kind: 'script', bin: sc };
        } catch { }
    }
    const py = findBin('python3') || findBin('python');
    if (py) return { kind: 'python', bin: py };
    return { kind: 'line', bin: null };
}

// ---------- server ----------
module.exports = function createSsh({
    env,                      // (key, default) -> string
    executor,                 // untuk shell & folder home (sama dengan terminal web)
    same,                     // perbandingan konstan-waktu dari auth.js
    createLimiter,
    dataDir,
    getWebPort = () => 3000,
    childEnv = (require('./executor').childEnv),
    log = console.log
}) {
    const limiter = createLimiter({ max: 5, blockMs: 5 * 60 * 1000 });
    const conns = new Set();              // semua koneksi (termasuk belum login)
    const sessions = new Map();           // client -> { ip, user, since, kids:Set }
    let server = null, running = false, lastError = null, ptyCache = null;
    const hostKeyFile = () => path.join(dataDir, 'ssh_host_ed25519');

    const enabled = () => boolValue(env('SSH_ENABLE', 'false'));
    const port = () => parsePort(env('SSH_PORT', '2222'));
    const loginUser = () => String(env('ADMIN_USERNAME', 'admin'));
    const pty = () => ptyCache || (ptyCache = detectPty());

    function checkLogin(username, password, ip) {
        const lim = limiter.check(ip);
        if (lim.blocked) return { ok: false, blocked: true, retryAfter: lim.retryAfter };
        const u = loginUser(), p = String(env('ADMIN_PASSWORD', ''));
        const ok = !!p && typeof username === 'string' && typeof password === 'string'
            && (same(username, u) & same(password, p)) === 1;
        if (!ok) { limiter.fail(ip); return { ok: false }; }
        limiter.reset(ip);
        return { ok: true };
    }

    function ensureHostKey(ssh2) {
        const f = hostKeyFile();
        if (fs.existsSync(f)) return fs.readFileSync(f);
        fs.mkdirSync(dataDir, { recursive: true });
        const kp = ssh2.utils.generateKeyPairSync('ed25519');
        fs.writeFileSync(f, kp.private, { mode: 0o600 });
        try { fs.chmodSync(f, 0o600); } catch { }
        fs.writeFileSync(f + '.pub', kp.public, { mode: 0o644 });
        return Buffer.from(kp.private);
    }

    function fingerprint() {
        const ssh2 = loadSsh2();
        if (!ssh2 || !fs.existsSync(hostKeyFile())) return null;
        try {
            const k = ssh2.utils.parseKey(fs.readFileSync(hostKeyFile()));
            const key = Array.isArray(k) ? k[0] : k;
            if (!key || key instanceof Error) return null;
            return 'SHA256:' + crypto.createHash('sha256').update(key.getPublicSSH()).digest('base64').replace(/=+$/, '');
        } catch { return null; }
    }

    function sessionEnv(user, term, ip) {
        const e = childEnv(env);
        e.HOME = executor.home(); e.USER = user; e.LOGNAME = user;
        e.TERM = term || 'xterm-256color';
        e.SSH_CONNECTION = `${ip} 0 0 ${port()}`;
        return e;
    }

    function killTree(child, sig = 'SIGHUP') {
        if (!child || child.exitCode !== null || child.killed) return;
        try { process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch { } }
        setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { } }, 1500).unref();
    }

    function track(rec, child) {
        rec.kids.add(child);
        child.on('close', () => rec.kids.delete(child));
    }

    function openShell(ch, rec, ptyInfo) {
        const shell = executor.shell(), home = executor.home();
        const e = sessionEnv(rec.user, ptyInfo && ptyInfo.term, rec.ip);
        const opts = { cwd: home, env: e, detached: true, stdio: ['pipe', 'pipe', 'pipe'] };
        const rows = ptyInfo && ptyInfo.rows > 0 ? Math.min(ptyInfo.rows, 500) : 24;
        const cols = ptyInfo && ptyInfo.cols > 0 ? Math.min(ptyInfo.cols, 500) : 80;
        const inner = `stty rows ${rows} cols ${cols} 2>/dev/null; exec ${shq(shell)} -i`;
        const p = pty();
        let child, lineMode = false;
        try {
            if (p.kind === 'script') child = spawn(p.bin, ['-qfc', inner, '/dev/null'], opts);
            else if (p.kind === 'python') child = spawn(p.bin, ['-c', 'import pty,sys;pty.spawn(sys.argv[1:])', shell, '-c', inner], opts);
            else { lineMode = true; child = spawn(shell, ['-i'], opts); }
        } catch (err) { ch.write(`Gagal menjalankan shell: ${err.message}\r\n`); ch.exit(127); ch.end(); return; }
        track(rec, child);

        if (lineMode) {
            ch.write('[Mode baris: pasang util-linux (pkg install util-linux) agar nano/vim/Tab/panah berfungsi]\r\n');
            const ld = createLineDiscipline({
                echo: s => ch.write(s),
                submit: l => { try { child.stdin.write(l + '\n'); } catch { } },
                interrupt: () => killTree(child, 'SIGINT'),
                eof: () => { try { child.stdin.end(); } catch { } }
            });
            ch.on('data', d => ld.feed(d.toString('utf8')));
            const out = d => ch.write(d.toString('utf8').replace(/\r?\n/g, '\r\n'));
            child.stdout.on('data', out);
            child.stderr.on('data', out);
        } else {
            ch.on('data', d => { try { child.stdin.write(d); } catch { } });
            child.stdout.on('data', d => ch.write(d));
            child.stderr.on('data', d => ch.write(d));
        }
        child.stdin.on('error', () => { });
        child.on('error', () => { });
        child.on('close', code => { try { ch.exit(code == null ? 0 : code); ch.end(); } catch { } });
        ch.on('close', () => killTree(child));
    }

    function openExec(ch, rec, command) {
        if (typeof command !== 'string' || !command.trim() || command.length > MAX_EXEC_LEN) {
            ch.stderr.write('Perintah kosong atau terlalu panjang.\n'); ch.exit(2); ch.end(); return;
        }
        const child = spawn(executor.shell(), ['-c', command], {
            cwd: executor.home(), env: sessionEnv(rec.user, null, rec.ip), detached: true, stdio: ['pipe', 'pipe', 'pipe']
        });
        track(rec, child);
        child.stdout.on('data', d => ch.write(d));
        child.stderr.on('data', d => ch.stderr.write(d));
        ch.on('data', d => { try { child.stdin.write(d); } catch { } });
        ch.on('end', () => { try { child.stdin.end(); } catch { } });
        child.stdin.on('error', () => { });
        child.on('error', err => { try { ch.stderr.write(err.message + '\n'); ch.exit(127); ch.end(); } catch { } });
        child.on('close', code => { try { ch.exit(code == null ? 1 : code); ch.end(); } catch { } });
        ch.on('close', () => killTree(child));
    }

    function onConnection(client, info) {
        const ip = String((info && info.ip) || 'unknown');
        if (conns.size >= MAX_CONNECTIONS) { client.end(); return; }
        conns.add(client);
        let fails = 0, user = null, rec = null;
        const authTimer = setTimeout(() => client.end(), AUTH_TIMEOUT_MS);
        authTimer.unref();

        client.on('authentication', ctx => {
            if (ctx.method !== 'password') return ctx.reject(['password']);   // termasuk 'none'
            const r = checkLogin(ctx.username, ctx.password, ip);
            if (r.ok) { user = ctx.username; return ctx.accept(); }
            log(`[SSH] login gagal dari ${ip}${r.blocked ? ' (diblokir sementara)' : ''}`);
            ctx.reject(['password']);
            if (r.blocked || ++fails >= MAX_AUTH_TRIES) client.end();
        });

        client.on('ready', () => {
            clearTimeout(authTimer);
            const max = Math.max(1, Number(env('SSH_MAX_SESSIONS', 4)) || 4);
            if (sessions.size >= max) { client.end(); return; }
            rec = { ip, user, since: Date.now(), kids: new Set() };
            sessions.set(client, rec);
            log(`[SSH] ${user} masuk dari ${ip}`);

            client.on('session', (accept) => {
                const session = accept();
                let ptyInfo = null;
                session.on('pty', (acc, rej, i) => { ptyInfo = i; acc && acc(); });
                session.on('window-change', (acc) => { acc && acc(); });
                session.on('env', (acc, rej) => { rej && rej(); });
                session.on('shell', (acc) => { const ch = acc(); if (ch) openShell(ch, rec, ptyInfo); });
                session.on('exec', (acc, rej, i) => { const ch = acc(); if (ch) openExec(ch, rec, i.command); });
                session.on('subsystem', (acc, rej) => { rej && rej(); });   // tanpa SFTP
            });

            // Port-forward lokal (ssh -L): hanya ke loopback server ini.
            client.on('tcpip', (acc, rej, i) => {
                const host = String(i.destIP);
                if (!['127.0.0.1', 'localhost', '::1'].includes(host)) return rej();
                const sock = net.connect(i.destPort, host === 'localhost' ? '127.0.0.1' : host);
                let accepted = false;
                sock.once('connect', () => {
                    const ch = acc();
                    if (!ch) return sock.destroy();
                    accepted = true;
                    ch.pipe(sock); sock.pipe(ch);
                    ch.on('close', () => sock.destroy());
                    sock.on('close', () => { try { ch.close(); } catch { } });
                });
                sock.on('error', () => { if (!accepted) rej(); else sock.destroy(); });
            });
        });

        client.on('error', () => { });
        client.on('close', () => {
            clearTimeout(authTimer);
            conns.delete(client);
            const r = sessions.get(client);
            if (r) { for (const k of r.kids) killTree(k); sessions.delete(client); log(`[SSH] ${r.user} keluar (${r.ip})`); }
        });
    }

    function start() {
        if (running) return Promise.resolve(true);
        const ssh2 = loadSsh2();
        if (!ssh2) { const e = new Error('Paket ssh2 belum terpasang. Jalankan: npm install'); e.code = 'NO_SSH2'; return Promise.reject(e); }
        if (!String(env('ADMIN_PASSWORD', ''))) { const e = new Error('Password dashboard belum dibuat.'); e.code = 'NO_PASSWORD'; return Promise.reject(e); }
        let hostKey;
        try { hostKey = ensureHostKey(ssh2); } catch (err) { lastError = err.message; return Promise.reject(err); }
        return new Promise((resolve, reject) => {
            const srv = new ssh2.Server({ hostKeys: [hostKey], ident: 'NodelixcoreOS' }, onConnection);
            const onErr = err => { srv.off('error', onErr); lastError = err.message; reject(err); };
            srv.once('error', onErr);
            srv.listen(port(), String(env('SSH_HOST', '0.0.0.0')), () => {
                srv.off('error', onErr);
                srv.on('error', err => { lastError = err.message; log('[SSH] error:', err.message); });
                server = srv; running = true; lastError = null;
                log(`[SSH] server aktif di port ${port()} (login = akun dashboard)`);
                resolve(true);
            });
        });
    }

    function stop() {
        if (!server) { running = false; return Promise.resolve(false); }
        const srv = server; server = null; running = false;
        for (const [c, r] of sessions) { for (const k of r.kids) killTree(k); try { c.end(); } catch { } }
        for (const c of conns) { try { c.end(); } catch { } }
        return new Promise(resolve => { srv.close(() => resolve(false)); setTimeout(() => resolve(false), 1500).unref(); });
    }

    function status() {
        return {
            enabled: enabled(), running, port: port(), user: loginUser(),
            ssh2: !!loadSsh2(), pty: pty().kind, fingerprint: fingerprint(),
            sessions: [...sessions.values()].map(r => ({ user: r.user, ip: r.ip, since: r.since })),
            error: lastError
        };
    }

    // Dipanggil saat server web naik: nyalakan bila SSH_ENABLE=true.
    function autostart() {
        if (!enabled()) return Promise.resolve(false);
        return start().catch(e => { log('[SSH] tidak bisa dinyalakan:', e.message); return false; });
    }

    return {
        start, stop, status, autostart, enabled, checkLogin,
        isRunning: () => running,
        _limiter: limiter
    };
};

module.exports.parsePort = parsePort;
module.exports.lanAddresses = lanAddresses;
module.exports.buildCommands = buildCommands;
module.exports.createLineDiscipline = createLineDiscipline;
module.exports.detectPty = detectPty;
module.exports.findBin = findBin;
module.exports.boolValue = boolValue;
