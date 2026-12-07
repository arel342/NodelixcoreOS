'use strict';
// ============================================================================
// services/nrs.js — sisi SERVER untuk NRS (Nodelix Remote Screen), protokol v1.
//
// NRS Agent (aplikasi Android di HP server) tersambung ke  wss://host:port/nrs/agent .
// Modul ini:
//   • menerima koneksi Agent (pairing kode sekali pakai -> token per perangkat,
//     lalu Bearer token; hello/hello.ack; heartbeat; pencabutan token),
//   • mengelola SATU sesi remote per perangkat (session.request -> pending ->
//     accept -> WebRTC offer/answer/ICE -> input -> end),
//   • menjadi relay signaling antara dashboard (browser) dan Agent. Video TIDAK
//     melewati Node.js: WebRTC langsung antara browser dan HP (DTLS-SRTP).
//
// Pesan dashboard <-> server memakai WebSocket dashboard yang sudah ada (cookie/Bearer),
// tipe berawalan "nrs." (lihat docs/NRS.md). REST: /api/nrs/* (wajib login).
//
// Prinsip keamanan:
//   • Agent hanya diterima lewat TLS (kecuali NRS_ALLOW_PLAIN=true di belakang proxy TLS).
//   • Token Agent disimpan sebagai hash SHA-256; perbandingan waktu-tetap.
//   • Kode pairing: 8 digit, sekali pakai, 10 menit, maks 5 percobaan, dibatasi per IP.
//   • sessionId acak 128 bit dibuat server; seq input dibuat server (anti-replay
//     sisi Agent), input divalidasi ulang di sini (rentang, panjang, daftar tombol).
//   • Remote dimatikan secara default (NRS_ENABLED=false) dan bisa dimatikan kapan saja.
// ============================================================================
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');
const authMod = require('../auth/auth');
const T = require('./lang');

const PROTOCOL = 1;
const MAX_AGENT_MSG = 128 * 1024;
const MAX_VIEWER_MSG = 128 * 1024;
const DEVICE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{5,127}$/;
const ROLES = ['VIEW', 'CONTROL', 'ADMIN'];
const PROFILES = ['ECO', 'NORMAL', 'MAX'];
const RANK = { ECO: 0, NORMAL: 1, MAX: 2 };
const STREAMS = ['IDLE', 'WAITING_APPROVAL', 'STARTING', 'STREAMING'];
const KEYS = new Set(['back', 'home', 'recents', 'notifications', 'enter', 'delete', 'tab', 'up', 'down',
    'left', 'right', 'center', 'vol_up', 'vol_down', 'wakeup']);
const QUALITIES = ['auto', 'eco', 'normal', 'max'];
const DEFAULT_SETTINGS = Object.freeze({ quality: 'auto', fps: 30, res: 720, optimize: true });

// Pesan REST sesuai bahasa aktif (kamus ditambahkan ke services/lang.js saat modul dimuat).
Object.assign(T.DICT.id, {
    'nrs.saved': 'Pengaturan Remote Screen disimpan.',
    'nrs.enabledOn': 'Remote Screen diaktifkan.',
    'nrs.enabledOff': 'Remote Screen dimatikan.',
    'nrs.bad': 'Permintaan tidak valid.',
    'nrs.notFound': 'Perangkat NRS tidak ditemukan.',
    'nrs.rate': 'Terlalu banyak permintaan. Coba lagi nanti.',
    'nrs.pairMade': 'Kode pairing dibuat.',
    'nrs.revoked': 'Akses perangkat dicabut.',
    'nrs.removed': 'Perangkat dihapus.',
    'nrs.noCa': 'Sertifikat CA lokal belum dibuat (jalankan scripts/nrs-cert.js).'
});
Object.assign(T.DICT.en, {
    'nrs.saved': 'Remote Screen settings saved.',
    'nrs.enabledOn': 'Remote Screen enabled.',
    'nrs.enabledOff': 'Remote Screen disabled.',
    'nrs.bad': 'Invalid request.',
    'nrs.notFound': 'NRS device not found.',
    'nrs.rate': 'Too many requests. Try again later.',
    'nrs.pairMade': 'Pairing code created.',
    'nrs.revoked': 'Device access revoked.',
    'nrs.removed': 'Device removed.',
    'nrs.noCa': 'Local CA certificate has not been created (run scripts/nrs-cert.js).'
});
Object.assign(T.DICT.zh, {
    'nrs.saved': '远程屏幕设置已保存。',
    'nrs.enabledOn': '远程屏幕已启用。',
    'nrs.enabledOff': '远程屏幕已关闭。',
    'nrs.bad': '请求无效。',
    'nrs.notFound': '未找到 NRS 设备。',
    'nrs.rate': '请求过多，请稍后再试。',
    'nrs.pairMade': '配对码已生成。',
    'nrs.revoked': '设备访问权限已撤销。',
    'nrs.removed': '设备已删除。',
    'nrs.noCa': '尚未生成本地 CA 证书（请运行 scripts/nrs-cert.js）。'
});

const sha256 = v => crypto.createHash('sha256').update(String(v)).digest();
const clean = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
const num = (v, d = null) => (typeof v === 'number' && Number.isFinite(v)) ? v : d;

function atomicWrite(file, text) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch { /* filesystem tanpa izin unix */ }
    fs.renameSync(tmp, file);
}

// ---------------------------------------------------------------------------
// Profil kualitas yang dipilih server (Agent: ECO 720p30 / NORMAL 1080p30 / MAX 1080p60).
// Catatan Agent v1: profil hanya bisa diubah lewat admin.profile dan berlaku pada
// SESI BERIKUTNYA, jadi server mengirimnya saat sesi ADMIN berjalan.
// ---------------------------------------------------------------------------
function desiredProfile(settings, caps, lastPerfLevel) {
    const names = ['ECO', 'NORMAL', 'MAX'];
    let want;
    if (settings.quality === 'auto') {
        want = settings.res <= 720 ? 'ECO' : (settings.fps >= 60 ? 'MAX' : 'NORMAL');
        // Optimasi: bila sesi sebelumnya sempat berat (Agent menurunkan kualitas >= level 2),
        // mulai satu tingkat lebih hemat.
        if (settings.optimize && (lastPerfLevel || 0) >= 2 && RANK[want] > 0) want = names[RANK[want] - 1];
    } else {
        want = settings.quality.toUpperCase();
    }
    const cap = caps && PROFILES.includes(caps.maxProfile) ? caps.maxProfile : 'MAX';
    return RANK[want] > RANK[cap] ? cap : want;
}

function sanitizeSettings(input, base = DEFAULT_SETTINGS) {
    const o = isObj(input) ? input : {};
    const out = { ...base };
    if (o.quality !== undefined) { if (!QUALITIES.includes(o.quality)) return null; out.quality = o.quality; }
    if (o.fps !== undefined) { if (![30, 60].includes(o.fps)) return null; out.fps = o.fps; }
    if (o.res !== undefined) { if (![720, 1080].includes(o.res)) return null; out.res = o.res; }
    if (o.optimize !== undefined) { if (typeof o.optimize !== 'boolean') return null; out.optimize = o.optimize; }
    return out;
}

// Input dari dashboard -> pesan input Agent. Mengembalikan null bila tidak valid.
function buildInput(m) {
    const unit = v => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1) ? v : null;
    switch (m.action) {
        case 'tap':
        case 'long_press': {
            const x = unit(m.x), y = unit(m.y);
            return x === null || y === null ? null : { action: m.action, x, y };
        }
        case 'swipe': {
            const x = unit(m.x), y = unit(m.y), x2 = unit(m.x2), y2 = unit(m.y2);
            if ([x, y, x2, y2].includes(null)) return null;
            const d = Math.round(num(m.durationMs, 300));
            return { action: 'swipe', x, y, x2, y2, durationMs: Math.max(50, Math.min(2000, d)) };
        }
        case 'scroll':
            return ['up', 'down', 'left', 'right'].includes(m.dir) ? { action: 'scroll', dir: m.dir } : null;
        case 'text': {
            if (typeof m.text !== 'string') return null;
            const s = m.text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
            return s.length >= 1 && s.length <= 256 ? { action: 'text', text: s } : null;
        }
        case 'key':
            return typeof m.key === 'string' && KEYS.has(m.key) ? { action: 'key', key: m.key } : null;
        default:
            return null;
    }
}

module.exports = function createNrs({
    env = (k, d) => (process.env[k] === undefined || process.env[k] === '' ? d : process.env[k]),
    saveEnv = () => { },
    dataDir = path.join(__dirname, '..', 'data'),
    notify = async () => false,
    onChange = () => { },
    log = () => { },
    clock = Date.now
} = {}) {
    // Angka dari konfigurasi: kosong/tidak ada -> default (Number('') = 0 akan salah dibaca sebagai batas bawah).
    const N = (k, d, min, max) => {
        const raw = env(k, '');
        if (raw === '' || raw === null || raw === undefined) return d;
        const v = Number(raw);
        return Number.isFinite(v) ? Math.max(min, Math.min(max, Math.floor(v))) : d;
    };
    const enabled = () => String(env('NRS_ENABLED', 'false')).toLowerCase() === 'true';
    const allowPlain = () => String(env('NRS_ALLOW_PLAIN', 'false')).toLowerCase() === 'true';
    const notifyOn = () => String(env('NRS_NOTIFY', 'true')).toLowerCase() !== 'false';

    const STORE_FILE = path.join(dataDir, 'nrs-devices.json');
    const AUDIT_FILE = path.join(dataDir, 'nrs-audit.log');
    const CA_FILE = path.join(dataDir, 'tls', 'nrs-ca.pem');

    // ---------------- penyimpanan perangkat + pengaturan ----------------
    let store = { version: 1, devices: {}, settings: { ...DEFAULT_SETTINGS } };
    try {
        const raw = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
        if (isObj(raw)) {
            if (isObj(raw.devices)) {
                for (const [id, d] of Object.entries(raw.devices)) {
                    if (DEVICE_ID_RE.test(id) && isObj(d) && typeof d.tokenHash === 'string' && /^[a-f0-9]{64}$/.test(d.tokenHash)) {
                        store.devices[id] = {
                            deviceId: id, tokenHash: d.tokenHash, name: clean(d.name, 48),
                            pairedAt: num(d.pairedAt, 0), lastSeen: num(d.lastSeen, 0), revoked: d.revoked === true,
                            caps: isObj(d.caps) ? d.caps : {}, version: clean(d.version, 24), lastIp: clean(d.lastIp, 64),
                            lastPerfLevel: num(d.lastPerfLevel, 0), profileSent: PROFILES.includes(d.profileSent) ? d.profileSent : null
                        };
                    }
                }
            }
            store.settings = sanitizeSettings(raw.settings, DEFAULT_SETTINGS) || { ...DEFAULT_SETTINGS };
        }
    } catch { /* berkas belum ada / rusak: mulai kosong */ }

    let saveTimer = null;
    function flushStore() {
        if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
        try { atomicWrite(STORE_FILE, JSON.stringify(store, null, 1)); }
        catch (e) { log(`[NRS] gagal menyimpan: ${clean(e.message, 120)}`); }
    }
    function saveStore() {
        if (saveTimer) return;
        saveTimer = setTimeout(() => { saveTimer = null; flushStore(); }, 200);
        if (saveTimer.unref) saveTimer.unref();
    }

    // ---------------- audit sisi server ----------------
    function audit(ev, fields = {}) {
        try {
            const row = { t: new Date(clock()).toISOString(), ev };
            for (const [k, v] of Object.entries(fields)) row[k] = typeof v === 'string' ? clean(v, 120) : v;
            fs.mkdirSync(dataDir, { recursive: true });
            try { if (fs.statSync(AUDIT_FILE).size > 256 * 1024) fs.renameSync(AUDIT_FILE, AUDIT_FILE + '.1'); } catch { /* belum ada */ }
            fs.appendFileSync(AUDIT_FILE, JSON.stringify(row) + '\n', { mode: 0o600 });
        } catch { /* audit tidak boleh mematikan layanan */ }
    }
    function readAudit(limit = 50) {
        const n = Math.max(1, Math.min(200, Math.floor(Number(limit) || 50)));
        const rows = [];
        for (const f of [AUDIT_FILE + '.1', AUDIT_FILE]) {
            try {
                for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
                    if (!line) continue;
                    try { rows.push(JSON.parse(line)); } catch { /* baris rusak */ }
                }
            } catch { /* berkas belum ada */ }
        }
        return rows.slice(-n).reverse();
    }

    const tell = text => { if (notifyOn()) Promise.resolve(notify(text)).catch(() => { }); };

    // ---------------- status koneksi (memori) ----------------
    const agents = new Map();      // deviceId -> { ws, ip, acked, lastSeen, stream, remoteDisabled, unattended, name, caps, version }
    const sockets = new Set();     // semua socket Agent (termasuk yang belum hello)
    const sessions = new Map();    // deviceId -> sesi
    let pairing = null;            // { hash, exp, tries, createdAt }
    let tls = { ready: false, port: null, source: '' };
    let stopping = false;

    const failLimiter = authMod.createLimiter({ max: 8, blockMs: 5 * 60 * 1000, clock });
    const pairMakeLimiter = authMod.createLimiter({ max: 5, blockMs: 10 * 60 * 1000, clock });
    const sessionLimiter = authMod.createLimiter({ max: 8, blockMs: 5 * 60 * 1000, clock });

    const agentWss = new WebSocket.Server({ noServer: true, maxPayload: MAX_AGENT_MSG });

    // ---------------- ringkasan untuk dashboard ----------------
    function deviceView(d) {
        const a = agents.get(d.deviceId);
        const c = (a && a.caps) || d.caps || {};
        return {
            deviceId: d.deviceId, name: (a && a.name) || d.name || '', model: clean(c.model, 48),
            manufacturer: clean(c.manufacturer, 32), version: (a && a.version) || d.version || '',
            sdk: num(c.sdk), screenW: num(c.screenW), screenH: num(c.screenH),
            hwH264: c.hwH264 === true, maxProfile: PROFILES.includes(c.maxProfile) ? c.maxProfile : null,
            accessibility: c.accessibility === true, root: c.root === true ? true : (c.root === false ? false : null),
            online: !!(a && a.acked), revoked: d.revoked === true, pairedAt: d.pairedAt, lastSeen: (a && a.lastSeen) || d.lastSeen,
            lastIp: d.lastIp, remoteDisabled: !!(a && a.remoteDisabled), unattended: !!(a && a.unattended),
            stream: (a && a.stream) || 'IDLE'
        };
    }
    function sessionView(s) {
        if (!s) return null;
        return {
            id: s.id.slice(0, 8), deviceId: s.deviceId, role: s.role, state: s.state, media: s.media,
            startedAt: s.startedAt, createdAt: s.createdAt, width: s.width, height: s.height,
            perf: s.perf, viewerAttached: !!(s.viewer && s.viewer.readyState === WebSocket.OPEN)
        };
    }
    function view() {
        const list = Object.values(store.devices).map(deviceView);
        return {
            enabled: enabled(), protocol: PROTOCOL, tls: { ...tls }, now: clock(),
            pairing: { active: !!(pairing && pairing.exp > clock()), expiresAt: pairing && pairing.exp > clock() ? pairing.exp : null },
            settings: { ...store.settings },
            devices: list,
            session: sessionView([...sessions.values()][0] || null)
        };
    }
    let changeTimer = null;
    function changed() {
        if (changeTimer || stopping) return;
        changeTimer = setTimeout(() => {
            changeTimer = null;
            try { onChange(view()); } catch { /* penyiar tidak boleh melempar */ }
        }, 150);
        if (changeTimer.unref) changeTimer.unref();
    }

    // ---------------- util kirim ----------------
    function wsSend(ws, obj) {
        if (!ws || ws.readyState !== WebSocket.OPEN) return false;
        try { ws.send(JSON.stringify(obj)); return true; } catch { return false; }
    }
    const toAgent = (deviceId, obj) => {
        const a = agents.get(deviceId);
        return !!(a && a.acked && wsSend(a.ws, obj));
    };
    const toViewer = (s, obj) => s && s.viewer ? wsSend(s.viewer, obj) : false;

    // ---------------- ICE ----------------
    function iceServers() {
        const out = [];
        const urlOk = u => /^(stun|turn|turns):[^\s]{1,200}$/.test(u);
        const list = v => String(v || '').split(',').map(x => x.trim()).filter(urlOk);
        const stun = list(env('NRS_STUN', ''));
        if (stun.length) out.push({ urls: stun.slice(0, 4) });
        const turn = list(env('NRS_TURN_URL', ''));
        if (turn.length) {
            const secret = env('NRS_TURN_SECRET', '');
            if (secret) {   // kredensial sementara ala coturn "use-auth-secret"
                const username = `${Math.floor(clock() / 1000) + 6 * 3600}:nrs`;
                const credential = crypto.createHmac('sha1', secret).update(username).digest('base64');
                out.push({ urls: turn.slice(0, 4), username, credential });
            } else if (env('NRS_TURN_USER', '')) {
                out.push({ urls: turn.slice(0, 4), username: env('NRS_TURN_USER', ''), credential: env('NRS_TURN_PASS', '') });
            }
        }
        return out.slice(0, 8);
    }

    // ---------------- sesi ----------------
    function clearTimers(s) { for (const k of Object.keys(s.timers)) { clearTimeout(s.timers[k]); clearInterval(s.timers[k]); } s.timers = {}; }

    function endSession(s, reason, { notifyAgent = true } = {}) {
        if (!s || s.ended) return;
        s.ended = true;
        clearTimers(s);
        if (sessions.get(s.deviceId) === s) sessions.delete(s.deviceId);
        if (notifyAgent) toAgent(s.deviceId, { type: 'session.end', sessionId: s.id });
        toViewer(s, { type: 'nrs.ended', reason: clean(reason, 64), accepted: !!s.startedAt });
        const rec = store.devices[s.deviceId];
        if (rec) { rec.lastPerfLevel = s.maxLevel || 0; saveStore(); }
        audit('session.end', { sid: s.id.slice(0, 8), device: s.deviceId.slice(0, 8), reason, dur: s.startedAt ? Math.round((clock() - s.startedAt) / 1000) : 0 });
        if (s.startedAt) tell(`NRS: sesi remote layar berakhir (${clean(reason, 40)}).`);
        changed();
    }

    function sessionWatchStart(s) {
        // Keepalive wajib < 120 dtk (Agent mengakhiri sesi bila tidak ada).
        s.timers.keepalive = setInterval(() => {
            toAgent(s.deviceId, { type: 'session.keepalive', sessionId: s.id });   // Agent putus: ditangani onAgentClose
        }, N('NRS_KEEPALIVE_MS', 30000, 50, 90000));
        if (s.timers.keepalive.unref) s.timers.keepalive.unref();
        s.timers.noResponse = setTimeout(() => { if (s.state === 'requesting') endSession(s, 'agent_no_response'); }, 15000);
        s.timers.approval = setTimeout(() => { if (s.state !== 'accepted') endSession(s, 'approval_timeout'); }, 130000);
        for (const k of ['noResponse', 'approval']) if (s.timers[k].unref) s.timers[k].unref();
    }

    function pickAgent(deviceId) {
        if (deviceId) { const a = agents.get(deviceId); return a && a.acked ? { id: deviceId, a } : null; }
        for (const [id, a] of agents) if (a.acked) return { id, a };
        return null;
    }

    function startSession(ws, o) {
        const fail = code => { wsSend(ws, { type: 'nrs.error', code }); return null; };
        if (!enabled()) return fail('disabled');
        const pick = pickAgent(typeof o.deviceId === 'string' ? o.deviceId : '');
        if (!pick) return fail('agent_offline');
        if (pick.a.remoteDisabled) return fail('remote_disabled');
        const role = ROLES.includes(o.role) ? o.role : 'ADMIN';

        const existing = sessions.get(pick.id);
        if (existing) {
            const alive = existing.viewer && existing.viewer.readyState === WebSocket.OPEN;
            if (existing.viewer === ws) { wsSend(ws, { type: 'nrs.state', state: existing.state }); if (existing.state === 'accepted') sendAccepted(existing); return existing; }
            if (alive) return fail('busy');
            // Sesi yatim (tab dimuat ulang): ambil alih.
            existing.viewer = ws; ws.nrsAlive = true;
            clearTimeout(existing.timers.viewerGrace); delete existing.timers.viewerGrace;
            audit('session.adopt', { sid: existing.id.slice(0, 8) });
            wsSend(ws, { type: 'nrs.state', state: existing.state });
            if (existing.state === 'accepted') sendAccepted(existing);
            changed();
            return existing;
        }
        if (sessionLimiter.check(pick.id).blocked) return fail('rate_limited');
        sessionLimiter.hit(pick.id);

        const s = {
            id: crypto.randomBytes(16).toString('hex'), deviceId: pick.id, role, state: 'requesting', media: 'idle',
            createdAt: clock(), startedAt: 0, width: 0, height: 0, perf: null, maxLevel: 0, seq: 0,
            bucket: { tokens: 60, last: clock() }, viewer: ws, timers: {}, ended: false, ice: iceServers()
        };
        ws.nrsAlive = true;
        sessions.set(pick.id, s);
        const req = { type: 'session.request', sessionId: s.id, role, label: 'NodelixcoreOS Web' };
        if (s.ice.length) req.iceServers = s.ice;
        wsSend(pick.a.ws, req);
        sessionWatchStart(s);
        audit('session.request', { sid: s.id.slice(0, 8), device: pick.id.slice(0, 8), role, ip: ws.clientIp || '' });
        wsSend(ws, { type: 'nrs.state', state: 'requesting' });
        changed();
        return s;
    }

    function sendAccepted(s) {
        toViewer(s, { type: 'nrs.accepted', role: s.role, width: s.width, height: s.height, iceServers: s.ice });
    }

    function applyProfile(s) {
        // admin.profile hanya bermakna untuk role ADMIN & berlaku di sesi BERIKUTNYA.
        if (!s || s.role !== 'ADMIN' || !s.startedAt) return;
        const rec = store.devices[s.deviceId];
        const a = agents.get(s.deviceId);
        const want = desiredProfile(store.settings, (a && a.caps) || (rec && rec.caps), rec && rec.lastPerfLevel);
        if (rec && rec.profileSent === want) return;
        if (toAgent(s.deviceId, { type: 'admin.profile', sessionId: s.id, profile: want })) {
            if (rec) { rec.profileSent = want; saveStore(); }
            audit('profile.send', { sid: s.id.slice(0, 8), profile: want });
        }
    }

    // ---------------- pesan dari Agent ----------------
    function parseHello(m) {
        if (!isObj(m) || m.protocol !== PROTOCOL) return null;
        const c = isObj(m.caps) ? m.caps : {};
        return {
            name: clean(m.name, 48) || 'NRS Agent', version: clean(m.version, 24),
            remoteDisabled: m.remoteDisabled === true, unattended: m.unattended === true,
            session: typeof m.session === 'string' && m.session.length <= 64 ? m.session : null,
            caps: {
                sdk: num(c.sdk), model: clean(c.model, 48), manufacturer: clean(c.manufacturer, 32),
                screenW: num(c.screenW), screenH: num(c.screenH), hwH264: c.hwH264 === true,
                maxProfile: PROFILES.includes(c.maxProfile) ? c.maxProfile : null,
                accessibility: c.accessibility === true, root: typeof c.root === 'boolean' ? c.root : null
            }
        };
    }

    function doPair(a, m) {
        const reject = reason => {
            failLimiter.fail(a.ip);
            audit('pair.fail', { ip: a.ip, reason });
            wsSend(a.ws, { type: 'pair.error', reason });
            setTimeout(() => { try { a.ws.close(1000, 'pair_error'); } catch { } }, 50);
        };
        const h = parseHello(m);
        if (!h) return reject('bad_request');
        if (!pairing || pairing.exp <= clock()) return reject('no_code');
        if (++pairing.tries > 5) { pairing = null; changed(); return reject('too_many_tries'); }
        if (!crypto.timingSafeEqual(sha256(a.pairingCode), pairing.hash)) return reject('wrong_code');
        const isNew = !store.devices[a.deviceId];
        if (isNew && Object.keys(store.devices).length >= N('NRS_MAX_DEVICES', 5, 1, 20)) return reject('too_many_devices');

        const token = crypto.randomBytes(32).toString('base64url');   // 43 karakter (Agent: 16..512)
        const old = agents.get(a.deviceId);
        store.devices[a.deviceId] = {
            deviceId: a.deviceId, tokenHash: sha256(token).toString('hex'), name: h.name, pairedAt: clock(), lastSeen: clock(),
            revoked: false, caps: h.caps, version: h.version, lastIp: a.ip, lastPerfLevel: 0, profileSent: null
        };
        pairing = null;                                   // kode sekali pakai
        flushStore();
        failLimiter.reset(a.ip);
        if (old && old.ws !== a.ws) { try { old.ws.close(1000, 'repaired'); } catch { } }
        wsSend(a.ws, { type: 'pair.ok', token });
        audit('pair.ok', { device: a.deviceId.slice(0, 8), name: h.name, ip: a.ip });
        tell(`NRS: perangkat "${h.name}" berhasil dipasangkan.`);
        a.paired = true;
        // Agent menutup koneksi sendiri (1000) lalu masuk lagi dengan Bearer; jaga-jaga bila tidak.
        const t = setTimeout(() => { try { a.ws.close(1000, 'paired'); } catch { } }, 5000);
        if (t.unref) t.unref();
        changed();
    }

    function doHello(a, m) {
        const h = parseHello(m);
        if (!h || m.deviceId !== a.deviceId) { try { a.ws.close(1002, 'bad_hello'); } catch { } return; }
        const rec = store.devices[a.deviceId];
        if (!rec || rec.revoked) { try { a.ws.close(4403, 'revoked'); } catch { } return; }

        const prev = agents.get(a.deviceId);
        if (prev && prev.ws !== a.ws) { try { prev.ws.close(4000, 'replaced'); } catch { } }
        a.acked = true; a.name = h.name; a.version = h.version; a.caps = h.caps;
        a.remoteDisabled = h.remoteDisabled; a.unattended = h.unattended; a.stream = 'IDLE'; a.lastSeen = clock();
        clearTimeout(a.helloTimer);
        agents.set(a.deviceId, a);
        rec.name = h.name; rec.caps = h.caps; rec.version = h.version; rec.lastSeen = clock(); rec.lastIp = a.ip;
        saveStore();
        failLimiter.reset(a.ip);
        wsSend(a.ws, { type: 'hello.ack' });
        audit('agent.online', { device: a.deviceId.slice(0, 8), ip: a.ip, ver: h.version });

        // Rekonsiliasi sesi setelah sambung ulang.
        const s = sessions.get(a.deviceId);
        if (h.session) {
            if (s && s.id === h.session) {
                clearTimeout(s.timers.agentGone); delete s.timers.agentGone;
                toViewer(s, { type: 'nrs.state', state: 'agent_reconnected' });
                wsSend(a.ws, { type: 'session.keepalive', sessionId: s.id });
            } else {
                wsSend(a.ws, { type: 'session.end', sessionId: h.session });   // sesi tak dikenal: lepaskan
            }
        } else if (s) {
            endSession(s, 'agent_lost_session', { notifyAgent: false });
        }
        if (!h.remoteDisabled && !enabled()) { /* Agent tetap ONLINE; sesi ditolak server */ }
        changed();
    }

    function onAgentMessage(a, m) {
        const s = sessions.get(a.deviceId);
        const sameSession = () => s && typeof m.sessionId === 'string' && m.sessionId === s.id;
        switch (m.type) {
            case 'heartbeat':
                if (STREAMS.includes(m.stream)) a.stream = m.stream;
                break;
            case 'status':
                if (typeof m.remoteDisabled === 'boolean') {
                    a.remoteDisabled = m.remoteDisabled;
                    audit('agent.status', { device: a.deviceId.slice(0, 8), remoteDisabled: m.remoteDisabled });
                    changed();
                }
                break;
            case 'session.pending':
                if (sameSession() && s.state === 'requesting') {
                    s.state = 'pending';
                    clearTimeout(s.timers.noResponse);
                    toViewer(s, { type: 'nrs.state', state: 'pending' });
                    changed();
                }
                break;
            case 'session.accept': {
                if (!sameSession() || s.state === 'accepted') break;
                s.state = 'accepted'; s.startedAt = clock();
                s.width = Math.max(0, Math.min(8192, Math.floor(num(m.width, 0))));
                s.height = Math.max(0, Math.min(8192, Math.floor(num(m.height, 0))));
                clearTimeout(s.timers.approval); clearTimeout(s.timers.noResponse);
                audit('session.accept', { sid: s.id.slice(0, 8), w: s.width, h: s.height });
                tell(`NRS: sesi remote layar dimulai dari dashboard (${s.role}).`);
                sendAccepted(s);
                applyProfile(s);
                changed();
                break;
            }
            case 'session.reject':
            case 'session.ended':
                if (sameSession()) endSession(s, clean(m.reason, 64) || m.type, { notifyAgent: false });
                break;
            case 'webrtc.answer':
                if (sameSession() && typeof m.sdp === 'string' && m.sdp.length <= 65536) toViewer(s, { type: 'nrs.answer', sdp: m.sdp });
                break;
            case 'webrtc.ice':
                if (sameSession() && typeof m.candidate === 'string' && m.candidate.length <= 2048) {
                    toViewer(s, { type: 'nrs.ice', candidate: m.candidate, sdpMid: m.sdpMid == null ? null : clean(m.sdpMid, 32), sdpMLineIndex: Math.max(0, Math.floor(num(m.sdpMLineIndex, 0))) });
                }
                break;
            case 'perf':
                if (s && s.state === 'accepted') {
                    const level = Math.max(0, Math.min(3, Math.floor(num(m.level, 0))));
                    s.maxLevel = Math.max(s.maxLevel, level);
                    s.perf = { level, cpuPct: num(m.cpuPct), tempC: num(m.tempC), fps: num(m.fps), rttMs: num(m.rttMs), at: clock() };
                    toViewer(s, { type: 'nrs.perf', ...s.perf });
                    changed();
                }
                break;
            default: break;   // tipe tak dikenal diabaikan
        }
    }

    function onAgentClose(a) {
        sockets.delete(a);
        clearTimeout(a.helloTimer); clearTimeout(a.pairTimer);
        if (agents.get(a.deviceId) === a) {
            agents.delete(a.deviceId);
            const rec = store.devices[a.deviceId];
            if (rec) { rec.lastSeen = clock(); saveStore(); }
            audit('agent.offline', { device: a.deviceId.slice(0, 8) });
            // Agent memberi tenggang 20 dtk saat server putus; beri 30 dtk agar sempat sambung ulang.
            const s = sessions.get(a.deviceId);
            if (s && !stopping) {
                toViewer(s, { type: 'nrs.state', state: 'agent_disconnected' });
                clearTimeout(s.timers.agentGone);
                s.timers.agentGone = setTimeout(() => endSession(s, 'agent_disconnected', { notifyAgent: false }), 30000);
                if (s.timers.agentGone.unref) s.timers.agentGone.unref();
            }
            changed();
        }
    }

    // ---------------- handshake & koneksi Agent ----------------
    const isAgentPath = req => {
        try { return new URL(req.url, 'http://x').pathname === '/nrs/agent'; } catch { return false; }
    };

    function handleAgentUpgrade(req, socket, head) {
        socket.on('error', () => { try { socket.destroy(); } catch { } });
        const refuse = (code, text) => {
            try { socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); } catch { }
            try { socket.destroy(); } catch { }
        };
        if (stopping) return refuse(503, 'Service Unavailable');
        if (!req.socket.encrypted && !allowPlain()) return refuse(426, 'Upgrade Required');   // NRS wajib TLS
        const ip = String((req.socket && req.socket.remoteAddress) || 'unknown');
        if (failLimiter.check(ip).blocked) return refuse(429, 'Too Many Requests');

        const deviceId = String(req.headers['x-nrs-device-id'] || '');
        if (!DEVICE_ID_RE.test(deviceId)) return refuse(400, 'Bad Request');
        const perIp = [...sockets].filter(x => x.ip === ip).length;
        if (perIp >= N('NRS_MAX_SOCKETS_PER_IP', 4, 1, 50) || sockets.size >= 50) return refuse(429, 'Too Many Requests');

        const ctx = { deviceId, ip, mode: 'normal', pairingCode: '' };
        const code = req.headers['x-nrs-pairing-code'];
        if (typeof code === 'string' && code) {
            const norm = code.replace(/[^0-9A-Za-z]/g, '').slice(0, 32);
            if (!norm || !pairing || pairing.exp <= clock()) { failLimiter.fail(ip); return refuse(401, 'Unauthorized'); }
            ctx.mode = 'pairing'; ctx.pairingCode = norm;
        } else {
            const m = /^Bearer ([A-Za-z0-9._~+\/=-]{16,512})$/.exec(String(req.headers.authorization || ''));
            const rec = store.devices[deviceId];
            const ok = !!(m && rec && crypto.timingSafeEqual(sha256(m[1]), Buffer.from(rec.tokenHash, 'hex')));
            if (!ok) { failLimiter.fail(ip); return refuse(401, 'Unauthorized'); }
            if (rec.revoked) return refuse(403, 'Forbidden');
        }
        try {
            agentWss.handleUpgrade(req, socket, head, ws => onAgentConnection(ws, ctx));
        } catch (e) {
            log(`[NRS] upgrade ditolak: ${clean(e && e.message, 100)}`);
            try { socket.destroy(); } catch { }
        }
    }

    function onAgentConnection(ws, ctx) {
        const a = { ws, ip: ctx.ip, deviceId: ctx.deviceId, mode: ctx.mode, pairingCode: ctx.pairingCode, acked: false, paired: false, lastSeen: clock(), stream: 'IDLE' };
        sockets.add(a);
        ws.on('error', e => log(`[NRS] soket Agent bermasalah: ${clean(e && (e.message || e.code), 100)}`));
        ws.on('pong', () => { a.lastSeen = clock(); });
        ws.on('close', () => onAgentClose(a));
        // Agent mengirim pair.request/hello segera setelah terbuka; tidak ada pesan = tutup.
        const waitMs = a.mode === 'pairing' ? 15000 : 10000;
        const timer = setTimeout(() => { if (!a.acked && !a.paired) { try { ws.close(1008, 'handshake_timeout'); } catch { } } }, waitMs);
        if (timer.unref) timer.unref();
        a.helloTimer = timer;
        ws.on('message', (data, isBinary) => {
            if (isBinary) return;
            a.lastSeen = clock();
            let m;
            try { m = JSON.parse(data.toString()); } catch { return; }
            if (!isObj(m) || typeof m.type !== 'string' || m.type.length > 40) return;
            if (a.mode === 'pairing') { if (m.type === 'pair.request' && !a.paired) doPair(a, m); return; }
            if (m.type === 'hello') { if (!a.acked) doHello(a, m); return; }
            if (!a.acked) return;
            onAgentMessage(a, m);
        });
    }

    // Penjaga hidup: Agent kirim heartbeat 30 dtk; tanpa kabar 90 dtk = anggap mati.
    const sweeper = setInterval(() => {
        const t = clock();
        for (const a of sockets) {
            if (a.acked && t - a.lastSeen > 90000) { try { a.ws.terminate(); } catch { } continue; }
            try { if (a.ws.readyState === WebSocket.OPEN) a.ws.ping(); } catch { }
        }
        // Viewer yang memegang sesi: deteksi tab/jaringan yang mati diam-diam.
        for (const s of sessions.values()) {
            const v = s.viewer;
            if (!v || v.readyState !== WebSocket.OPEN) continue;
            if (v.nrsAlive === false) { try { v.terminate(); } catch { } continue; }
            v.nrsAlive = false;
            try { v.ping(); } catch { }
        }
    }, N('NRS_SWEEP_MS', 15000, 50, 60000));
    if (sweeper.unref) sweeper.unref();

    // ---------------- dashboard (viewer) ----------------
    function attachViewer(ws) {
        if (ws.nrsAttached) return;
        ws.nrsAttached = true;
        ws.nrsAlive = true;
        ws.on('pong', () => { ws.nrsAlive = true; });
        ws.on('message', (data, isBinary) => {
            if (isBinary) return;
            const s = data.toString();
            if (s.length > MAX_VIEWER_MSG || s.charCodeAt(0) !== 123 /* { */) return;
            onViewerMessage(ws, s);
        });
        ws.on('close', () => onViewerClose(ws));
        wsSend(ws, { type: 'NRS', data: view() });
    }

    function sessionOf(ws) {
        for (const s of sessions.values()) if (s.viewer === ws) return s;
        return null;
    }

    function onViewerMessage(ws, raw) {
        if (!ws.auth) return;
        let m;
        try { m = JSON.parse(raw); } catch { return; }
        if (!isObj(m) || typeof m.type !== 'string' || !m.type.startsWith('nrs.')) return;
        const err = code => wsSend(ws, { type: 'nrs.error', code });
        if (m.type === 'nrs.open') { startSession(ws, m); return; }
        const s = sessionOf(ws);
        if (!s) { if (m.type !== 'nrs.close' && m.type !== 'nrs.media') err('no_session'); return; }
        switch (m.type) {
            case 'nrs.close':
                endSession(s, 'ended_by_viewer');
                break;
            case 'nrs.offer': {
                if (s.state !== 'accepted') return err('no_session');
                const sdp = m.sdp;
                if (typeof sdp !== 'string' || sdp.length < 50 || sdp.length > 60000 || !sdp.startsWith('v=0') || !/\bm=video\b/.test(sdp)) return err('bad_offer');
                if (!/\bH264\b/i.test(sdp)) return err('no_h264');
                toAgent(s.deviceId, { type: 'webrtc.offer', sessionId: s.id, sdp });
                break;
            }
            case 'nrs.ice':
                if (s.state !== 'accepted' || typeof m.candidate !== 'string' || !m.candidate || m.candidate.length > 2048) return;
                toAgent(s.deviceId, {
                    type: 'webrtc.ice', sessionId: s.id, candidate: m.candidate,
                    sdpMid: m.sdpMid == null ? '' : clean(m.sdpMid, 32), sdpMLineIndex: Math.max(0, Math.min(8, Math.floor(num(m.sdpMLineIndex, 0))))
                });
                break;
            case 'nrs.input': {
                if (s.state !== 'accepted') return;
                if (s.role === 'VIEW') return err('forbidden_role');
                const t = clock();       // ember token: 30/dtk, burst 60 (sama dengan Agent)
                s.bucket.tokens = Math.min(60, s.bucket.tokens + (t - s.bucket.last) * 0.03);
                s.bucket.last = t;
                if (s.bucket.tokens < 1) return;
                const inp = buildInput(m);
                if (!inp) return err('bad_request');
                s.bucket.tokens -= 1;
                toAgent(s.deviceId, { type: 'input', sessionId: s.id, seq: ++s.seq, ...inp });
                break;
            }
            case 'nrs.profile': {
                if (s.role !== 'ADMIN' || s.state !== 'accepted') return err('forbidden_role');
                const patch = sanitizeSettings(m.settings, store.settings);
                if (!patch) return err('bad_request');
                store.settings = patch; saveStore();
                applyProfile(s);
                changed();
                break;
            }
            case 'nrs.media':
                if (['connecting', 'connected', 'disconnected', 'failed', 'closed'].includes(m.state)) { s.media = m.state; changed(); }
                break;
            default: break;
        }
    }

    function onViewerClose(ws) {
        const s = sessionOf(ws);
        if (!s || s.ended) return;
        s.viewer = null;
        const graceMs = N('NRS_VIEWER_GRACE_MS', 20000, 10, 120000);
        clearTimeout(s.timers.viewerGrace);
        s.timers.viewerGrace = setTimeout(() => endSession(s, 'viewer_gone'), graceMs);
        if (s.timers.viewerGrace.unref) s.timers.viewerGrace.unref();
        changed();
    }

    // ---------------- operasi admin (dipakai REST) ----------------
    function endAllSessions(reason) { for (const s of [...sessions.values()]) endSession(s, reason); }

    function setEnabled(value) {
        saveEnv('NRS_ENABLED', value ? 'true' : 'false');
        if (!value) endAllSessions('service_disabled');
        audit(value ? 'service.on' : 'service.off');
        changed();
    }

    function createPairing() {
        if (pairMakeLimiter.check('x').blocked) return null;
        pairMakeLimiter.hit('x');
        const raw = String(crypto.randomInt(0, 100000000)).padStart(8, '0');
        pairing = { hash: sha256(raw), exp: clock() + 10 * 60 * 1000, tries: 0, createdAt: clock() };
        audit('pair.code');
        changed();
        return { code: `${raw.slice(0, 4)}-${raw.slice(4)}`, expiresAt: pairing.exp };
    }
    function cancelPairing() { pairing = null; changed(); }

    function revokeDevice(id) {
        const rec = store.devices[id];
        if (!rec) return false;
        rec.revoked = true;
        flushStore();
        const s = sessions.get(id);
        if (s) endSession(s, 'device_revoked');
        const a = agents.get(id);
        if (a) { wsSend(a.ws, { type: 'token.revoked' }); setTimeout(() => { try { a.ws.close(4403, 'revoked'); } catch { } }, 100); }
        audit('device.revoke', { device: id.slice(0, 8) });
        tell(`NRS: akses perangkat "${rec.name || id.slice(0, 8)}" dicabut.`);
        changed();
        return true;
    }
    function removeDevice(id) {
        const rec = store.devices[id];
        if (!rec) return false;
        const s = sessions.get(id);
        if (s) endSession(s, 'device_removed');
        const a = agents.get(id);
        if (a) { wsSend(a.ws, { type: 'token.revoked' }); setTimeout(() => { try { a.ws.close(4403, 'revoked'); } catch { } }, 100); }
        delete store.devices[id];
        flushStore();
        audit('device.remove', { device: id.slice(0, 8) });
        changed();
        return true;
    }

    function updateSettings(body) {
        const next = sanitizeSettings(body, store.settings);
        if (!next) return null;
        store.settings = next;
        flushStore();
        for (const s of sessions.values()) applyProfile(s);
        audit('settings', next);
        changed();
        return view();
    }

    // ---------------- REST ----------------
    function registerRoutes(app) {
        const bad = (res, status, key) => res.status(status).json({ success: false, error: T(key), message: T(key) });
        const idOf = req => String(req.params.id || '');
        app.get('/api/nrs/status', (req, res) => { res.setHeader('Cache-Control', 'no-store'); res.json({ success: true, ...view() }); });
        app.post('/api/nrs/enabled', (req, res) => {
            const v = (req.body || {}).enabled;
            if (typeof v !== 'boolean') return bad(res, 400, 'nrs.bad');
            setEnabled(v);
            res.json({ success: true, message: T(v ? 'nrs.enabledOn' : 'nrs.enabledOff'), ...view() });
        });
        app.post('/api/nrs/settings', (req, res) => {
            const v = updateSettings(req.body || {});
            if (!v) return bad(res, 400, 'nrs.bad');
            res.json({ success: true, message: T('nrs.saved'), ...v });
        });
        app.post('/api/nrs/pairing', (req, res) => {
            res.setHeader('Cache-Control', 'no-store');
            const p = createPairing();
            if (!p) return bad(res, 429, 'nrs.rate');
            res.json({ success: true, message: T('nrs.pairMade'), ...p });
        });
        app.delete('/api/nrs/pairing', (req, res) => { cancelPairing(); res.json({ success: true }); });
        app.post('/api/nrs/devices/:id/revoke', (req, res) => {
            if (!revokeDevice(idOf(req))) return bad(res, 404, 'nrs.notFound');
            res.json({ success: true, message: T('nrs.revoked'), ...view() });
        });
        app.delete('/api/nrs/devices/:id', (req, res) => {
            if (!removeDevice(idOf(req))) return bad(res, 404, 'nrs.notFound');
            res.json({ success: true, message: T('nrs.removed'), ...view() });
        });
        app.get('/api/nrs/audit', (req, res) => res.json({ success: true, rows: readAudit(req.query && req.query.limit) }));
        // Sertifikat CA lokal (publik, bukan rahasia) untuk dipasang di HP bila memakai scripts/nrs-cert.js.
        app.get('/api/nrs/ca', (req, res) => {
            if (!fs.existsSync(CA_FILE)) return bad(res, 404, 'nrs.noCa');
            res.setHeader('Content-Type', 'application/x-pem-file');
            res.setHeader('Content-Disposition', 'attachment; filename="nodelix-nrs-ca.pem"');
            res.send(fs.readFileSync(CA_FILE));
        });
    }

    function disconnectAgents(code = 1001, reason = 'server_stop') {
        for (const a of [...sockets]) { try { a.ws.close(code, reason); } catch { } }
    }

    function stop() {
        if (stopping) return;
        stopping = true;
        clearInterval(sweeper);
        clearTimeout(changeTimer);
        endAllSessions('server_stop');
        disconnectAgents(1001, 'server_stop');
        flushStore();
        try { agentWss.close(); } catch { }
    }

    return {
        isAgentPath, handleAgentUpgrade, attachViewer, registerRoutes, view, stop, disconnectAgents,
        setTls: info => { tls = { ready: !!info.ready, port: info.port || null, source: clean(info.source, 80) }; changed(); },
        enabled, setEnabled, createPairing, cancelPairing, revokeDevice, removeDevice, updateSettings,
        readAudit, flush: flushStore,
        // Untuk pengujian
        _internals: { desiredProfile, sanitizeSettings, buildInput, sessions, agents, store: () => store }
    };
};

module.exports.desiredProfile = desiredProfile;
module.exports.buildInput = buildInput;
module.exports.sanitizeSettings = sanitizeSettings;
module.exports.PROTOCOL = PROTOCOL;
