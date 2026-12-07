// ============================================================================
// tests/nrs.test.js — sisi server NRS (protokol v1).
//
// Memakai WebSocket sungguhan di 127.0.0.1 (port acak) dengan "Agent tiruan" yang berbicara
// persis seperti aplikasi NRS (header, hello, session.*, webrtc.*, input) dan "dashboard
// tiruan". Tanpa Express, tanpa perangkat keras.
// ============================================================================
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const WebSocket = require('ws');

const createNrs = require('../services/nrs');

const DEVICE = '3f2b8c1e-5a7d-4e9a-9c11-7d2a6b0e4f10';
const OFFER = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=video 9 UDP/TLS/RTP/SAVPF 102\r\na=rtpmap:102 H264/90000\r\na=recvonly\r\n';
const OFFER_VP8 = OFFER.replace('H264', 'VP8');

const wait = ms => new Promise(r => setTimeout(r, ms));

// ---------- fixture ----------
async function boot(envOverrides = {}, dir) {
    const dataDir = dir || fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-test-'));
    const envMap = { NRS_ENABLED: 'true', NRS_ALLOW_PLAIN: 'true', NRS_NOTIFY: 'false', NRS_VIEWER_GRACE_MS: '150', NRS_KEEPALIVE_MS: '60', ...envOverrides };
    const saved = {};
    const changes = [];
    const hub = createNrs({
        env: (k, d) => (envMap[k] === undefined || envMap[k] === '' ? d : envMap[k]),
        saveEnv: (k, v) => { envMap[k] = v; saved[k] = v; },
        dataDir, onChange: v => changes.push(v), log: () => { }
    });
    const server = http.createServer((req, res) => { res.statusCode = 404; res.end(); });
    server.on('upgrade', (req, socket, head) => {
        if (hub.isAgentPath(req)) return hub.handleAgentUpgrade(req, socket, head);
        // "dashboard" tiruan: socket yang sudah dianggap terautentikasi
        const vwss = boot.vwss || (boot.vwss = new WebSocket.Server({ noServer: true }));
        vwss.handleUpgrade(req, socket, head, ws => { ws.auth = { ok: true, kind: 'web' }; ws.clientIp = '127.0.0.1'; hub.attachViewer(ws); });
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    return {
        hub, port, dataDir, envMap, saved, changes,
        close: async () => {
            hub.stop();
            if (boot.vwss) for (const c of boot.vwss.clients) c.terminate();
            server.closeAllConnections && server.closeAllConnections();
            await new Promise(r => server.close(r));
        }
    };
}

// Klien dengan antrean pesan supaya tidak ada pesan yang terlewat.
function client(url, headers = {}) {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(url, { headers });
        const q = [], waiters = [];
        const c = { ws, q, closed: null };
        ws.on('message', d => {
            const m = JSON.parse(d.toString());
            const i = waiters.findIndex(w => w.pred(m));
            if (i >= 0) waiters.splice(i, 1)[0].resolve(m); else q.push(m);
        });
        ws.on('close', (code, reason) => { c.closed = { code, reason: reason.toString() }; waiters.splice(0).forEach(w => w.resolve(null)); });
        c.send = o => ws.send(JSON.stringify(o));
        c.next = (type, ms = 1500) => new Promise((res, rej) => {
            const pred = m => m.type === type;
            const i = q.findIndex(pred);
            if (i >= 0) return res(q.splice(i, 1)[0]);
            const w = { pred, resolve: res };
            waiters.push(w);
            setTimeout(() => { const k = waiters.indexOf(w); if (k >= 0) { waiters.splice(k, 1); rej(new Error('timeout menunggu ' + type)); } }, ms);
        });
        c.state = async (name, ms = 1500) => {
            const end = Date.now() + ms;
            for (;;) { const m = await c.next('nrs.state', Math.max(1, end - Date.now())); if (m.state === name) return m; }
        };
        c.none = async (type, ms = 200) => { await wait(ms); assert.equal(q.filter(m => m.type === type).length, 0, 'tidak boleh ada ' + type); };
        c.waitClose = async (ms = 1500) => { const t = Date.now(); while (!c.closed && Date.now() - t < ms) await wait(10); return c.closed; };
        ws.on('open', () => resolve(c));
        ws.on('unexpected-response', (req, res) => reject(Object.assign(new Error('HTTP ' + res.statusCode), { status: res.statusCode })));
        ws.on('error', e => { if (!e.status) reject(e); });
    });
}

const helloMsg = (extra = {}) => ({
    type: 'hello', protocol: 1, deviceId: DEVICE, name: 'Samsung M20', version: '0.1.0', remoteDisabled: false, unattended: false, session: null,
    caps: { sdk: 34, model: 'SM-M205F', manufacturer: 'samsung', screenW: 1080, screenH: 2340, hwH264: true, maxProfile: 'NORMAL', accessibility: true, root: null },
    ...extra
});

async function pair(env) {
    const { code } = env.hub.createPairing();
    const c = await client(`ws://127.0.0.1:${env.port}/nrs/agent`, { 'X-NRS-Device-Id': DEVICE, 'X-NRS-Version': '0.1.0', 'X-NRS-Pairing-Code': code });
    c.send({ ...helloMsg(), type: 'pair.request' });
    const ok = await c.next('pair.ok');
    await c.waitClose(200).catch(() => { }); c.ws.close();
    return ok.token;
}

async function agentOnline(env, token, extra = {}) {
    const c = await client(`ws://127.0.0.1:${env.port}/nrs/agent`, { 'X-NRS-Device-Id': DEVICE, 'X-NRS-Version': '0.1.0', Authorization: 'Bearer ' + token });
    c.send(helloMsg(extra));
    await c.next('hello.ack');
    return c;
}
const viewer = env => client(`ws://127.0.0.1:${env.port}/`);

// ---------- unit ----------
test('desiredProfile: auto mengikuti batas, dibatasi kemampuan HP, optimasi menurunkan satu tingkat', () => {
    const { desiredProfile } = createNrs;
    const s = (o = {}) => ({ quality: 'auto', fps: 30, res: 720, optimize: true, ...o });
    assert.equal(desiredProfile(s(), { maxProfile: 'MAX' }, 0), 'ECO');
    assert.equal(desiredProfile(s({ res: 1080 }), { maxProfile: 'MAX' }, 0), 'NORMAL');
    assert.equal(desiredProfile(s({ res: 1080, fps: 60 }), { maxProfile: 'MAX' }, 0), 'MAX');
    assert.equal(desiredProfile(s({ res: 1080, fps: 60 }), { maxProfile: 'NORMAL' }, 0), 'NORMAL', 'dibatasi caps.maxProfile');
    assert.equal(desiredProfile(s({ res: 1080, fps: 60 }), { maxProfile: 'MAX' }, 2), 'NORMAL', 'optimasi: sesi lalu berat');
    assert.equal(desiredProfile(s({ res: 1080, fps: 60, optimize: false }), { maxProfile: 'MAX' }, 3), 'MAX');
    assert.equal(desiredProfile(s({ quality: 'max' }), { maxProfile: 'MAX' }, 3), 'MAX', 'manual tidak diubah optimasi');
    assert.equal(desiredProfile(s({ quality: 'eco' }), null, 0), 'ECO');
});

test('sanitizeSettings & buildInput menolak nilai berbahaya', () => {
    const { sanitizeSettings, buildInput } = createNrs;
    assert.equal(sanitizeSettings({ quality: 'ultra' }), null);
    assert.equal(sanitizeSettings({ fps: 120 }), null);
    assert.equal(sanitizeSettings({ res: 4000 }), null);
    assert.equal(sanitizeSettings({ optimize: 'yes' }), null);
    assert.deepEqual(sanitizeSettings({ fps: 60 }), { quality: 'auto', fps: 60, res: 720, optimize: true });

    assert.deepEqual(buildInput({ action: 'tap', x: 0.5, y: 0.25, evil: 'x' }), { action: 'tap', x: 0.5, y: 0.25 });
    for (const bad of [{ x: -0.1, y: 0 }, { x: 1.1, y: 0 }, { x: NaN, y: 0 }, { x: Infinity, y: 0 }, { x: '0.5', y: 0.1 }, { x: 0.5 }])
        assert.equal(buildInput({ action: 'tap', ...bad }), null);
    assert.equal(buildInput({ action: 'swipe', x: 0, y: 0, x2: 1, y2: 1, durationMs: 99999 }).durationMs, 2000);
    assert.equal(buildInput({ action: 'swipe', x: 0, y: 0, x2: 1, y2: 1, durationMs: 1 }).durationMs, 50);
    assert.equal(buildInput({ action: 'swipe', x: 0, y: 0, x2: 1 }), null);
    assert.equal(buildInput({ action: 'scroll', dir: 'sideways' }), null);
    assert.deepEqual(buildInput({ action: 'scroll', dir: 'down' }), { action: 'scroll', dir: 'down' });
    assert.equal(buildInput({ action: 'text', text: '' }), null);
    assert.equal(buildInput({ action: 'text', text: 'a'.repeat(257) }), null);
    assert.equal(buildInput({ action: 'text', text: 'halo\u0000dunia' }).text, 'halodunia');
    assert.equal(buildInput({ action: 'key', key: 'rm -rf /' }), null);
    assert.equal(buildInput({ action: 'key', key: 'home' }).key, 'home');
    assert.equal(buildInput({ action: 'shell', cmd: 'id' }), null);
});

// ---------- pairing ----------
test('pairing: kode sekali pakai -> token 43 karakter, tersimpan sebagai hash', async () => {
    const env = await boot();
    try {
        assert.equal(env.hub.view().pairing.active, false);
        const { code, expiresAt } = env.hub.createPairing();
        assert.match(code, /^\d{4}-\d{4}$/);
        assert.ok(expiresAt > Date.now());

        const c = await client(`ws://127.0.0.1:${env.port}/nrs/agent`, { 'X-NRS-Device-Id': DEVICE, 'X-NRS-Pairing-Code': code });
        c.send({ ...helloMsg(), type: 'pair.request' });
        const ok = await c.next('pair.ok');
        assert.equal(ok.token.length, 43);
        assert.match(ok.token, /^[A-Za-z0-9_-]+$/);
        c.ws.close();

        const file = fs.readFileSync(path.join(env.dataDir, 'nrs-devices.json'), 'utf8');
        assert.ok(!file.includes(ok.token), 'token mentah tidak boleh ditulis ke disk');
        assert.match(file, /"tokenHash": "[a-f0-9]{64}"/);
        assert.equal(fs.statSync(path.join(env.dataDir, 'nrs-devices.json')).mode & 0o077, 0, 'hak akses 600');
        const audit = fs.readFileSync(path.join(env.dataDir, 'nrs-audit.log'), 'utf8');
        assert.ok(!audit.includes(ok.token) && !audit.includes(code.replace('-', '')), 'audit tidak memuat rahasia');

        // sekali pakai: kode yang sama tidak aktif lagi (ditolak sebelum upgrade)
        await assert.rejects(client(`ws://127.0.0.1:${env.port}/nrs/agent`, { 'X-NRS-Device-Id': DEVICE, 'X-NRS-Pairing-Code': code }), { status: 401 });
    } finally { await env.close(); }
});

test('pairing: kode salah -> pair.error; 5 salah membuat kode hangus', async () => {
    const env = await boot();
    try {
        const { code } = env.hub.createPairing();
        const wrong = code === '0000-0000' ? '1111-1111' : '0000-0000';
        for (let i = 0; i < 5; i++) {
            const c = await client(`ws://127.0.0.1:${env.port}/nrs/agent`, { 'X-NRS-Device-Id': DEVICE, 'X-NRS-Pairing-Code': wrong });
            c.send({ ...helloMsg(), type: 'pair.request' });
            const e = await c.next('pair.error');
            assert.ok(e);
            c.ws.close();
        }
        assert.equal(env.hub.view().devices.length, 0);
        // percobaan ke-6 dengan kode BENAR tetap ditolak: kode sudah hangus
        const c = await client(`ws://127.0.0.1:${env.port}/nrs/agent`, { 'X-NRS-Device-Id': DEVICE, 'X-NRS-Pairing-Code': code }).catch(e => e);
        if (c instanceof Error) assert.equal(c.status, 401);
        else { c.send({ ...helloMsg(), type: 'pair.request' }); await c.next('pair.error'); c.ws.close(); }
        assert.equal(env.hub.view().devices.length, 0);
    } finally { await env.close(); }
});

test('pairing tanpa kode aktif / format deviceId rusak / tanpa TLS ditolak saat handshake', async () => {
    const env = await boot();
    try {
        await assert.rejects(client(`ws://127.0.0.1:${env.port}/nrs/agent`, { 'X-NRS-Device-Id': DEVICE, 'X-NRS-Pairing-Code': '1234-5678' }), { status: 401 });
        await assert.rejects(client(`ws://127.0.0.1:${env.port}/nrs/agent`, { 'X-NRS-Device-Id': '../x', Authorization: 'Bearer ' + 'a'.repeat(43) }), { status: 400 });
    } finally { await env.close(); }
    const strict = await boot({ NRS_ALLOW_PLAIN: 'false' });
    try {
        await assert.rejects(client(`ws://127.0.0.1:${strict.port}/nrs/agent`, { 'X-NRS-Device-Id': DEVICE, Authorization: 'Bearer ' + 'a'.repeat(43) }), { status: 426 });
    } finally { await strict.close(); }
});

// ---------- koneksi normal ----------
test('hello: Bearer sah -> hello.ack, ONLINE; token salah 401; heartbeat dicatat', async () => {
    const env = await boot();
    try {
        const token = await pair(env);
        await assert.rejects(client(`ws://127.0.0.1:${env.port}/nrs/agent`, { 'X-NRS-Device-Id': DEVICE, Authorization: 'Bearer ' + 'x'.repeat(43) }), { status: 401 });
        await assert.rejects(client(`ws://127.0.0.1:${env.port}/nrs/agent`, { 'X-NRS-Device-Id': DEVICE }), { status: 401 });

        const a = await agentOnline(env, token);
        let d = env.hub.view().devices[0];
        assert.equal(d.online, true);
        assert.equal(d.name, 'Samsung M20');
        assert.equal(d.model, 'SM-M205F');
        assert.equal(d.hwH264, true);
        assert.equal(d.maxProfile, 'NORMAL');
        assert.equal(d.root, null);
        a.send({ type: 'heartbeat', ts: Date.now(), stream: 'STREAMING' });
        await wait(50);
        assert.equal(env.hub.view().devices[0].stream, 'STREAMING');
        a.send({ type: 'heartbeat', ts: Date.now(), stream: 'HACK' });
        await wait(50);
        assert.equal(env.hub.view().devices[0].stream, 'STREAMING', 'nilai stream tak dikenal diabaikan');
        a.ws.close(); await a.waitClose();
        await wait(50);
        assert.equal(env.hub.view().devices[0].online, false);
    } finally { await env.close(); }
});

test('hello yang rusak (protocol salah / deviceId tidak cocok) ditutup tanpa ack', async () => {
    const env = await boot();
    try {
        const token = await pair(env);
        for (const bad of [{ protocol: 2 }, { deviceId: 'other-device-id-123' }]) {
            const c = await client(`ws://127.0.0.1:${env.port}/nrs/agent`, { 'X-NRS-Device-Id': DEVICE, Authorization: 'Bearer ' + token });
            c.send(helloMsg(bad));
            const closed = await c.waitClose();
            assert.ok(closed, 'harus ditutup');
            await c.none('hello.ack', 20);
        }
        assert.equal(env.hub.view().devices[0].online, false);
    } finally { await env.close(); }
});

test('pesan selain hello diabaikan sebelum hello.ack', async () => {
    const env = await boot();
    try {
        const token = await pair(env);
        const c = await client(`ws://127.0.0.1:${env.port}/nrs/agent`, { 'X-NRS-Device-Id': DEVICE, Authorization: 'Bearer ' + token });
        c.send({ type: 'status', remoteDisabled: true });
        c.send({ type: 'heartbeat', stream: 'STREAMING' });
        await wait(80);
        assert.equal(env.hub.view().devices[0].online, false);
        c.ws.close();
    } finally { await env.close(); }
});

test('pencabutan: token.revoked + close 4403, lalu koneksi berikutnya 403', async () => {
    const env = await boot();
    try {
        const token = await pair(env);
        const a = await agentOnline(env, token);
        assert.equal(env.hub.revokeDevice(DEVICE), true);
        await a.next('token.revoked');
        const closed = await a.waitClose();
        assert.equal(closed.code, 4403);
        await assert.rejects(client(`ws://127.0.0.1:${env.port}/nrs/agent`, { 'X-NRS-Device-Id': DEVICE, Authorization: 'Bearer ' + token }), { status: 403 });
        assert.equal(env.hub.revokeDevice('tidak-ada-123'), false);
        // hapus total: token lama kini 401
        assert.equal(env.hub.removeDevice(DEVICE), true);
        await assert.rejects(client(`ws://127.0.0.1:${env.port}/nrs/agent`, { 'X-NRS-Device-Id': DEVICE, Authorization: 'Bearer ' + token }), { status: 401 });
    } finally { await env.close(); }
});

test('token tetap sah setelah server dimulai ulang (disimpan sebagai hash)', async () => {
    const env = await boot();
    const token = await pair(env);
    const dir = env.dataDir;
    await env.close();
    const env2 = await boot({}, dir);
    try {
        const a = await agentOnline(env2, token);
        assert.equal(env2.hub.view().devices[0].online, true);
        a.ws.close();
    } finally { await env2.close(); }
});

test('sambung ulang dari perangkat yang sama menggantikan koneksi lama', async () => {
    const env = await boot();
    try {
        const token = await pair(env);
        const a1 = await agentOnline(env, token);
        const a2 = await agentOnline(env, token);
        const closed = await a1.waitClose();
        assert.equal(closed.code, 4000);
        assert.equal(env.hub.view().devices[0].online, true);
        a2.ws.close();
    } finally { await env.close(); }
});

// ---------- sesi remote ----------
test('alur sesi penuh: request -> pending -> accept -> offer/answer/ICE -> input -> end', async () => {
    const env = await boot({ NRS_STUN: 'stun:192.168.1.10:3478,http://evil' });
    try {
        const token = await pair(env);
        const agent = await agentOnline(env, token);
        const v = await viewer(env);
        await v.next('NRS');

        v.send({ type: 'nrs.open', role: 'ADMIN' });
        const req = await agent.next('session.request');
        assert.match(req.sessionId, /^[a-f0-9]{32}$/);
        assert.equal(req.role, 'ADMIN');
        assert.ok(req.label.length <= 48);
        assert.deepEqual(req.iceServers, [{ urls: ['stun:192.168.1.10:3478'] }], 'hanya skema stun/turn');
        assert.equal((await v.next('nrs.state')).state, 'requesting');

        agent.send({ type: 'session.pending', sessionId: req.sessionId });
        assert.equal((await v.next('nrs.state')).state, 'pending');

        agent.send({ type: 'session.accept', sessionId: req.sessionId, role: 'ADMIN', width: 720, height: 1560 });
        const acc = await v.next('nrs.accepted');
        assert.equal(acc.width, 720); assert.equal(acc.height, 1560); assert.equal(acc.role, 'ADMIN');
        assert.deepEqual(acc.iceServers, [{ urls: ['stun:192.168.1.10:3478'] }]);
        const prof = await agent.next('admin.profile');
        assert.equal(prof.sessionId, req.sessionId);
        assert.equal(prof.profile, 'ECO', 'default = ECO (sesuai keputusan pemilik)');

        // offer: harus H264
        v.send({ type: 'nrs.offer', sdp: OFFER_VP8 });
        assert.equal((await v.next('nrs.error')).code, 'no_h264');
        v.send({ type: 'nrs.offer', sdp: 'bukan sdp' });
        assert.equal((await v.next('nrs.error')).code, 'bad_offer');
        v.send({ type: 'nrs.offer', sdp: OFFER });
        const off = await agent.next('webrtc.offer');
        assert.equal(off.sessionId, req.sessionId); assert.equal(off.sdp, OFFER);

        agent.send({ type: 'webrtc.answer', sessionId: req.sessionId, sdp: 'v=0 answer' });
        assert.equal((await v.next('nrs.answer')).sdp, 'v=0 answer');
        agent.send({ type: 'webrtc.ice', sessionId: req.sessionId, sdpMid: '0', sdpMLineIndex: 0, candidate: 'candidate:1 1 udp 1 192.168.1.5 5000 typ host' });
        assert.equal((await v.next('nrs.ice')).sdpMid, '0');
        v.send({ type: 'nrs.ice', sdpMid: '0', sdpMLineIndex: 0, candidate: 'candidate:2 1 udp 1 192.168.1.9 6000 typ host' });
        const ice = await agent.next('webrtc.ice');
        assert.equal(ice.sessionId, req.sessionId); assert.match(ice.candidate, /192\.168\.1\.9/);

        // input: seq dibuat server, naik ketat
        v.send({ type: 'nrs.input', action: 'tap', x: 0.5, y: 0.25, seq: 999, sessionId: 'palsu' });
        v.send({ type: 'nrs.input', action: 'swipe', x: 0.1, y: 0.9, x2: 0.1, y2: 0.1, durationMs: 300 });
        v.send({ type: 'nrs.input', action: 'key', key: 'home' });
        const i1 = await agent.next('input'), i2 = await agent.next('input'), i3 = await agent.next('input');
        assert.deepEqual([i1.seq, i2.seq, i3.seq], [1, 2, 3]);
        assert.equal(i1.sessionId, req.sessionId, 'sessionId dari server, bukan dari klien');
        assert.equal(i1.action, 'tap'); assert.equal(i2.action, 'swipe'); assert.equal(i3.key, 'home');

        // input tidak valid tidak diteruskan
        v.send({ type: 'nrs.input', action: 'tap', x: 5, y: 0 });
        assert.equal((await v.next('nrs.error')).code, 'bad_request');
        v.send({ type: 'nrs.input', action: 'shell', cmd: 'id' });
        assert.equal((await v.next('nrs.error')).code, 'bad_request');
        await agent.none('input', 100);

        // perf diteruskan ke dashboard
        agent.send({ type: 'perf', level: 1, cpuPct: 30, tempC: 37.5, fps: 29, rttMs: 12 });
        const perf = await v.next('nrs.perf');
        assert.equal(perf.tempC, 37.5); assert.equal(perf.level, 1);
        assert.equal(env.hub.view().session.perf.cpuPct, 30);

        // keepalive berkala selama sesi (interval uji 60 ms)
        const ka = await agent.next('session.keepalive');
        assert.equal(ka.sessionId, req.sessionId);

        v.send({ type: 'nrs.close' });
        assert.equal((await agent.next('session.end')).sessionId, req.sessionId);
        const ended = await v.next('nrs.ended');
        assert.equal(ended.reason, 'ended_by_viewer');
        assert.equal(env.hub.view().session, null);
        // setelah Agent membalas session.ended untuk id lama, tidak terjadi apa-apa
        agent.send({ type: 'session.ended', sessionId: req.sessionId, reason: 'ended_by_server' });
        agent.ws.close(); v.ws.close();
    } finally { await env.close(); }
});

test('sesi: ditolak bila dimatikan / Agent offline / remote dimatikan di HP / sibuk', async () => {
    const env = await boot({ NRS_ENABLED: 'false' });
    try {
        const token = await pair(env);
        const v = await viewer(env);
        await v.next('NRS');
        v.send({ type: 'nrs.open' });
        assert.equal((await v.next('nrs.error')).code, 'disabled');

        env.hub.setEnabled(true);
        assert.equal(env.saved.NRS_ENABLED, 'true');
        v.send({ type: 'nrs.open' });
        assert.equal((await v.next('nrs.error')).code, 'agent_offline');

        const agent = await agentOnline(env, token, { remoteDisabled: true });
        v.send({ type: 'nrs.open' });
        assert.equal((await v.next('nrs.error')).code, 'remote_disabled');
        agent.send({ type: 'status', remoteDisabled: false });
        await wait(50);

        v.send({ type: 'nrs.open' });
        await agent.next('session.request');
        const v2 = await viewer(env);
        v2.send({ type: 'nrs.open' });
        assert.equal((await v2.next('nrs.error')).code, 'busy');
        v.ws.close(); v2.ws.close(); agent.ws.close();
    } finally { await env.close(); }
});

test('Agent menolak / mengakhiri sesi -> alasan sampai ke dashboard', async () => {
    const env = await boot();
    try {
        const token = await pair(env);
        const agent = await agentOnline(env, token);
        const v = await viewer(env);
        v.send({ type: 'nrs.open' });
        const r1 = await agent.next('session.request');
        agent.send({ type: 'session.reject', sessionId: r1.sessionId, reason: 'denied_by_owner' });
        const e1 = await v.next('nrs.ended');
        assert.equal(e1.reason, 'denied_by_owner'); assert.equal(e1.accepted, false);

        v.send({ type: 'nrs.open' });
        const r2 = await agent.next('session.request');
        // pesan dengan sessionId lain diabaikan
        agent.send({ type: 'session.accept', sessionId: 'lain', width: 1, height: 1 });
        agent.send({ type: 'session.pending', sessionId: r2.sessionId });
        agent.send({ type: 'session.accept', sessionId: r2.sessionId, role: 'ADMIN', width: 720, height: 1560 });
        await v.next('nrs.accepted');
        agent.send({ type: 'session.ended', sessionId: r2.sessionId, reason: 'emergency_stop' });
        const e2 = await v.next('nrs.ended');
        assert.equal(e2.reason, 'emergency_stop'); assert.equal(e2.accepted, true);
        await agent.none('session.end', 100);   // Agent yang mengakhiri: server tidak mengirim balik
        v.ws.close(); agent.ws.close();
    } finally { await env.close(); }
});

test('role VIEW: input ditolak server; hanya ADMIN yang boleh mengubah profil', async () => {
    const env = await boot();
    try {
        const token = await pair(env);
        const agent = await agentOnline(env, token);
        const v = await viewer(env);
        v.send({ type: 'nrs.open', role: 'VIEW' });
        const r = await agent.next('session.request');
        assert.equal(r.role, 'VIEW');
        agent.send({ type: 'session.pending', sessionId: r.sessionId });
        agent.send({ type: 'session.accept', sessionId: r.sessionId, role: 'VIEW', width: 720, height: 1560 });
        await v.next('nrs.accepted');
        v.send({ type: 'nrs.input', action: 'tap', x: 0.5, y: 0.5 });
        assert.equal((await v.next('nrs.error')).code, 'forbidden_role');
        v.send({ type: 'nrs.profile', settings: { fps: 60 } });
        assert.equal((await v.next('nrs.error')).code, 'forbidden_role');
        await agent.none('input', 100);
        await agent.none('admin.profile', 50);
        v.ws.close(); agent.ws.close();
    } finally { await env.close(); }
});

test('rate limit input: tidak lebih dari burst 60 yang diteruskan sekaligus', async () => {
    const env = await boot();
    try {
        const token = await pair(env);
        const agent = await agentOnline(env, token);
        const v = await viewer(env);
        v.send({ type: 'nrs.open' });
        const r = await agent.next('session.request');
        agent.send({ type: 'session.pending', sessionId: r.sessionId });
        agent.send({ type: 'session.accept', sessionId: r.sessionId, role: 'ADMIN', width: 720, height: 1560 });
        await v.next('nrs.accepted');
        for (let i = 0; i < 150; i++) v.send({ type: 'nrs.input', action: 'tap', x: 0.5, y: 0.5 });
        await wait(300);
        const got = agent.q.filter(m => m.type === 'input').length;
        assert.ok(got >= 55 && got <= 75, 'diteruskan: ' + got);
        v.ws.close(); agent.ws.close();
    } finally { await env.close(); }
});

test('pengaturan kualitas: profil dikirim ke Agent (ADMIN) sekali, dibatasi caps, tersimpan', async () => {
    const env = await boot();
    try {
        const token = await pair(env);
        const agent = await agentOnline(env, token);   // maxProfile NORMAL
        assert.equal(env.hub.updateSettings({ quality: 'bogus' }), null);
        env.hub.updateSettings({ quality: 'auto', res: 1080, fps: 60 });
        const v = await viewer(env);
        v.send({ type: 'nrs.open' });
        const r = await agent.next('session.request');
        agent.send({ type: 'session.pending', sessionId: r.sessionId });
        agent.send({ type: 'session.accept', sessionId: r.sessionId, role: 'ADMIN', width: 1080, height: 2340 });
        assert.equal((await agent.next('admin.profile')).profile, 'NORMAL', 'MAX dibatasi caps.maxProfile=NORMAL');
        // pengaturan sama lagi: tidak dikirim ulang
        v.send({ type: 'nrs.profile', settings: { quality: 'auto' } });
        await agent.none('admin.profile', 120);
        // ganti ke hemat: dikirim
        v.send({ type: 'nrs.profile', settings: { quality: 'eco' } });
        assert.equal((await agent.next('admin.profile')).profile, 'ECO');
        assert.equal(env.hub.view().settings.quality, 'eco');
        env.hub.flush();
        const saved = JSON.parse(fs.readFileSync(path.join(env.dataDir, 'nrs-devices.json'), 'utf8'));
        assert.equal(saved.settings.quality, 'eco');
        v.ws.close(); agent.ws.close();
    } finally { await env.close(); }
});

test('dashboard tertutup: sesi bertahan sebentar (bisa diambil alih), lalu berakhir', async () => {
    const env = await boot();
    try {
        const token = await pair(env);
        const agent = await agentOnline(env, token);
        let v = await viewer(env);
        v.send({ type: 'nrs.open' });
        const r = await agent.next('session.request');
        agent.send({ type: 'session.pending', sessionId: r.sessionId });
        agent.send({ type: 'session.accept', sessionId: r.sessionId, role: 'ADMIN', width: 720, height: 1560 });
        await v.next('nrs.accepted');

        v.ws.close(); await v.waitClose();
        await wait(40);
        assert.equal(env.hub.view().session.viewerAttached, false);

        v = await viewer(env);                         // tab dimuat ulang
        v.send({ type: 'nrs.open' });
        assert.equal((await v.next('nrs.accepted')).width, 720, 'sesi diambil alih tanpa persetujuan ulang');
        await agent.none('session.request', 80);

        v.ws.close(); await v.waitClose();
        const end = await agent.next('session.end', 1500);
        assert.equal(end.sessionId, r.sessionId);
        assert.equal(env.hub.view().session, null);
        agent.ws.close();
    } finally { await env.close(); }
});

test('Agent putus lalu sambung ulang membawa sesi aktif: dipertahankan; sesi tak dikenal dilepas', async () => {
    const env = await boot();
    try {
        const token = await pair(env);
        let agent = await agentOnline(env, token);
        const v = await viewer(env);
        v.send({ type: 'nrs.open' });
        const r = await agent.next('session.request');
        agent.send({ type: 'session.pending', sessionId: r.sessionId });
        agent.send({ type: 'session.accept', sessionId: r.sessionId, role: 'ADMIN', width: 720, height: 1560 });
        await v.next('nrs.accepted');

        agent.ws.close(); await agent.waitClose();
        await v.state('agent_disconnected');
        agent = await agentOnline(env, token, { session: r.sessionId });
        await v.state('agent_reconnected');
        assert.ok(env.hub.view().session, 'sesi masih ada');
        agent.ws.close(); await agent.waitClose();

        // Agent mengaku punya sesi yang server tidak kenal -> session.end
        const stale = await agentOnline(env, token, { session: 'sesi-lama-yang-tak-dikenal' });
        assert.equal((await stale.next('session.end')).sessionId, 'sesi-lama-yang-tak-dikenal');
        stale.ws.close(); v.ws.close();
    } finally { await env.close(); }
});

test('Agent kembali tanpa sesi (mis. aplikasi restart): sesi di server diakhiri', async () => {
    const env = await boot();
    try {
        const token = await pair(env);
        let agent = await agentOnline(env, token);
        const v = await viewer(env);
        v.send({ type: 'nrs.open' });
        const r = await agent.next('session.request');
        agent.send({ type: 'session.pending', sessionId: r.sessionId });
        agent.ws.close(); await agent.waitClose();
        agent = await agentOnline(env, token);          // hello.session = null
        const e = await v.next('nrs.ended');
        assert.equal(e.reason, 'agent_lost_session');
        agent.ws.close(); v.ws.close();
    } finally { await env.close(); }
});

test('mematikan Remote Screen mengakhiri sesi; Agent tetap ONLINE', async () => {
    const env = await boot();
    try {
        const token = await pair(env);
        const agent = await agentOnline(env, token);
        const v = await viewer(env);
        v.send({ type: 'nrs.open' });
        await agent.next('session.request');
        env.hub.setEnabled(false);
        assert.equal(env.saved.NRS_ENABLED, 'false');
        assert.equal((await v.next('nrs.ended')).reason, 'service_disabled');
        await agent.next('session.end');
        assert.equal(env.hub.view().devices[0].online, true);
        v.ws.close(); agent.ws.close();
    } finally { await env.close(); }
});

test('tanpa respons dari Agent: sesi berakhir agent_no_response', async () => {
    const env = await boot();
    const realSetTimeout = global.setTimeout;
    try {
        const token = await pair(env);
        const agent = await agentOnline(env, token);
        const v = await viewer(env);
        // percepat timer 15 dtk (hanya untuk panggilan dengan jeda tepat 15000)
        global.setTimeout = (fn, ms, ...a) => realSetTimeout(fn, ms === 15000 ? 60 : ms, ...a);
        v.send({ type: 'nrs.open' });
        await agent.next('session.request');
        const e = await v.next('nrs.ended', 1500);
        assert.equal(e.reason, 'agent_no_response');
        v.ws.close(); agent.ws.close();
    } finally { global.setTimeout = realSetTimeout; await env.close(); }
});

// ---------- REST ----------
test('REST: rute terdaftar, validasi, dan tidak membocorkan token/hash', async () => {
    const env = await boot();
    try {
        const routes = {};
        const app = {};
        for (const m of ['get', 'post', 'delete']) app[m] = (p, fn) => { routes[m.toUpperCase() + ' ' + p] = fn; };
        env.hub.registerRoutes(app);
        const call = (key, { body, params, query } = {}) => {
            const out = { status: 200, headers: {}, body: null };
            const res = {
                status(c) { out.status = c; return this; }, setHeader(k, v) { out.headers[k] = v; },
                json(b) { out.body = b; return this; }, send(b) { out.body = b; return this; }
            };
            routes[key]({ body, params: params || {}, query: query || {} }, res);
            return out;
        };
        assert.deepEqual(Object.keys(routes).sort(), [
            'DELETE /api/nrs/devices/:id', 'DELETE /api/nrs/pairing', 'GET /api/nrs/audit', 'GET /api/nrs/ca', 'GET /api/nrs/status',
            'POST /api/nrs/devices/:id/revoke', 'POST /api/nrs/enabled', 'POST /api/nrs/pairing', 'POST /api/nrs/settings'
        ]);
        assert.equal(call('POST /api/nrs/enabled', { body: { enabled: 'ya' } }).status, 400);
        assert.equal(call('POST /api/nrs/enabled', { body: { enabled: false } }).body.enabled, false);
        assert.equal(call('POST /api/nrs/settings', { body: { fps: 999 } }).status, 400);
        assert.equal(call('POST /api/nrs/settings', { body: { fps: 60 } }).body.settings.fps, 60);

        const p = call('POST /api/nrs/pairing');
        assert.match(p.body.code, /^\d{4}-\d{4}$/);
        assert.equal(p.headers['Cache-Control'], 'no-store');
        assert.equal(call('GET /api/nrs/status').body.pairing.active, true);
        call('DELETE /api/nrs/pairing');
        assert.equal(call('GET /api/nrs/status').body.pairing.active, false);

        const token = await pair(env);
        const st = JSON.stringify(call('GET /api/nrs/status').body);
        assert.ok(!st.includes(token) && !/tokenHash/.test(st), 'status tidak boleh memuat token/hash');
        assert.equal(call('POST /api/nrs/devices/:id/revoke', { params: { id: 'tidak-ada-1' } }).status, 404);
        assert.equal(call('POST /api/nrs/devices/:id/revoke', { params: { id: DEVICE } }).body.devices[0].revoked, true);
        assert.equal(call('DELETE /api/nrs/devices/:id', { params: { id: DEVICE } }).body.devices.length, 0);
        assert.equal(call('GET /api/nrs/ca').status, 404);
        assert.ok(call('GET /api/nrs/audit', { query: { limit: '5' } }).body.rows.length > 0);
    } finally { await env.close(); }
});

test('pembatas: terlalu banyak token salah dari satu IP -> 429', async () => {
    const env = await boot();
    try {
        let last;
        for (let i = 0; i < 9; i++) {
            last = await client(`ws://127.0.0.1:${env.port}/nrs/agent`, { 'X-NRS-Device-Id': DEVICE, Authorization: 'Bearer ' + 'z'.repeat(43) }).catch(e => e);
        }
        assert.equal(last.status, 429);
    } finally { await env.close(); }
});

test('jumlah perangkat dibatasi (NRS_MAX_DEVICES)', async () => {
    const env = await boot({ NRS_MAX_DEVICES: '1' });
    try {
        await pair(env);
        const { code } = env.hub.createPairing();
        const c = await client(`ws://127.0.0.1:${env.port}/nrs/agent`, { 'X-NRS-Device-Id': 'perangkat-kedua-123456', 'X-NRS-Pairing-Code': code });
        c.send({ ...helloMsg({ deviceId: 'perangkat-kedua-123456' }), type: 'pair.request' });
        const e = await c.next('pair.error');
        assert.equal(e.reason, 'too_many_devices');
        c.ws.close();
    } finally { await env.close(); }
});
