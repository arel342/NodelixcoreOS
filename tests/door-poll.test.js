// Test ketahanan polling pintu (ESP8266): koneksi segar per permintaan, timeout lebih
// longgar, dan ambang offline lebih toleran agar komunikasi acak-acakan (Server ON/OFF
// di LCD + kontrol dashboard sulit) tidak terjadi.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
const source = name => fs.readFileSync(path.join(root, name), 'utf8');
const T = require('../services/lang');
const fwstate = require('../devices/fwstate');

function fixture(script) {
    let pollCount = 0;
    const routes = {}, timers = new Map(), messages = [], notes = [], requests = [];
    let id = 0;
    const disk = JSON.stringify({ ver: 1, enabled: true, openSec: 5, cards: [], log: [] });
    const fakeFs = { readFileSync: () => disk, mkdirSync() {}, renameSync() {}, writeFileSync() {} };
    const context = {
        module: { exports: {} }, __dirname: root, console, AbortSignal,
        setTimeout(fn, ms) { timers.set(++id, { fn, ms }); return id; },
        clearTimeout: i => timers.delete(i),
        require: n => n === 'fs' ? fakeFs
            : n === '../services/lang' ? T
            : n === './fwstate' ? fwstate
            : require(n),
        process: { env: { DOOR_IP: 'device.test', TELEGRAM_ALERTS: 'true' } },
        fetch: async (url, options) => {
            requests.push({ url, ...options });
            if (url.endsWith('/api/status')) {
                const step = script[Math.min(pollCount, script.length - 1)];
                pollCount++;
                if (step === 'fail') throw new Error('HTTP 500');
                return { ok: true, json: async () => ({ ver: 1, boot: 1, events: [], enroll: 0 }) };
            }
            return { ok: true, json: async () => ({ ok: true }) };
        }
    };
    vm.runInNewContext(source('devices/door.js'), context);
    const app = Object.fromEntries(['get', 'post', 'delete'].map(method => [method, (url, fn) => { routes[method + ' ' + url] = fn; }]));
    const door = context.module.exports({ app, broadcast: m => messages.push(m), notify: m => notes.push(m), verifyDashboardPassword: () => true });
    const flush = async () => { await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r)); };
    const tick = async () => {
        const entry = [...timers.entries()].find(([, t]) => t.ms === 1000);
        if (!entry) return;
        timers.delete(entry[0]);
        entry[1].fn();
        await flush();
    };
    return { door, notes, requests, tick, flush };
}

test('polling memakai header Connection: close dan signal timeout', async () => {
    const f = fixture(['ok']);
    f.door.start();
    await f.flush();
    const req = f.requests.find(r => r.url.endsWith('/api/status'));
    assert.ok(req, 'poll /api/status dilakukan');
    assert.equal(req.headers.Connection, 'close', 'header Connection: close dikirim tiap poll');
    assert.ok(req.signal, 'signal timeout dikirim');
});

test('device tetap online setelah 4 gagal berturut-turut, offline pada gagal ke-5', async () => {
    const f = fixture(['ok', 'fail', 'fail', 'fail', 'fail', 'fail']);
    f.door.start();
    await f.flush();                           // poll #1: ok -> online
    assert.equal(f.door.snapshot().online, true);

    await f.tick(); assert.equal(f.door.snapshot().online, true, 'masih online setelah 1 fail');
    await f.tick(); assert.equal(f.door.snapshot().online, true, 'masih online setelah 2 fail');
    await f.tick(); assert.equal(f.door.snapshot().online, true, 'masih online setelah 3 fail (ambang dinaikkan 3->5)');
    await f.tick(); assert.equal(f.door.snapshot().online, true, 'masih online setelah 4 fail');
    await f.tick(); assert.equal(f.door.snapshot().online, false, 'offline pada gagal ke-5');
});
