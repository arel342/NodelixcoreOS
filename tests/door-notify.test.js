// Isolated test: notifikasi Telegram "Modul pintu kembali online" harus dibatasi jeda
// (5 menit), sama seperti notifikasi offline dan modul ESP32. Sebelum perbaikan, notifikasi
// ini dikirim dengan jeda 0 (tanpa batas), sehingga setiap flap singkat offline->online
// (WiFi/respons lambat pada ESP8266 yang sehat) mengirim notifikasi terus-menerus.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
const source = name => fs.readFileSync(path.join(root, name), 'utf8');
const T = require('../services/lang');
const fwstate = require('../devices/fwstate');

const ONLINE_TEXT = T('door.tgOn');   // "✅ Modul pintu kembali online"
const OFFLINE_TEXT = T('door.tgOff', { e: 'HTTP 500' });

function fixture(script) {
    let pollCount = 0;
    const routes = {}, timers = new Map(), messages = [], notes = [], requests = [];
    let id = 0;
    const disk = JSON.stringify({ ver: 1, enabled: true, openSec: 5, cards: [], log: [] });
    const fakeFs = {
        readFileSync: () => disk, mkdirSync() {}, renameSync() {}, writeFileSync() {}
    };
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
            requests.push({ url, options });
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
    // Jalankan satu putaran polling berikutnya: tembak timer polling (1000 ms) yang
    // tertunda, lalu tunggu promise fetch-nya selesai sebelum poll menjadwalkan timer baru.
    const tick = async () => {
        const entry = [...timers.entries()].find(([, t]) => t.ms === 1000);
        if (!entry) return;
        timers.delete(entry[0]);
        entry[1].fn();
        await flush();
    };
    return { door, notes, tick, flush };
}

test('notifikasi "kembali online" dibatasi jeda 5 menit meski device flap berulang', async () => {
    // Pola: online -> 5 gagal (offline) -> online -> 5 gagal (offline) -> online.
    // Dengan ambang offline 5, device turun offline hanya setelah 5 gagal berturut-turut.
    // Tanpa jeda, dua transisi kembali-online akan mengirim dua notifikasi; dengan jeda
    // 5 menit, notifikasi kedua ditekan.
    const f = fixture(['ok', 'fail', 'fail', 'fail', 'fail', 'fail', 'ok', 'fail', 'fail', 'fail', 'fail', 'fail', 'ok']);
    f.door.start();
    await f.flush();                                   // poll #1: online pertama (tanpa notif)
    for (let i = 0; i < 12; i++) await f.tick();       // poll #2..#13

    const onlineCount = f.notes.filter(n => n.includes('kembali online')).length;
    const offlineCount = f.notes.filter(n => n.includes('tidak merespons')).length;
    assert.equal(onlineCount, 1, 'hanya satu notifikasi "kembali online" dalam jeda 5 menit');
    assert.equal(offlineCount, 1, 'hanya satu notifikasi offline dalam jeda 5 menit');
    assert.ok(f.notes.includes(ONLINE_TEXT), 'notifikasi online dikirim saat transisi pertama');
});

test('notifikasi offline->online tetap dikirim sekali saat flap pertama', async () => {
    const f = fixture(['ok', 'fail', 'fail', 'fail', 'fail', 'fail', 'ok']);
    f.door.start();
    await f.flush();
    for (let i = 0; i < 6; i++) await f.tick();

    const onlineNotes = f.notes.filter(n => n.includes('kembali online'));
    assert.equal(onlineNotes.length, 1, 'transisi kembali-online pertama tetap diberi tahu');
    assert.equal(f.door.snapshot().online, true);
});
