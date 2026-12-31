// Kalibrasi per sel & rata-rata sampel baterai (tanpa hardware, data kalibrasi tidak disentuh).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const T = require('../services/lang');
const fwstate = require('../devices/fwstate');
const tick = () => new Promise(r => setImmediate(r));

// volts = tegangan yang dilaporkan ESP32 untuk tap [1S, 2S, 3S]
async function fixture(volts, { enabled = [1, 1, 1] } = {}) {
    const routes = {}, timers = new Map();
    let n = 0;
    const state = { volts };
    const ctx = {
        module: { exports: {} }, __dirname: root, AbortSignal, console: { log() { } },
        setTimeout(fn) { timers.set(++n, fn); return n; },
        clearTimeout(id) { timers.delete(id); },
        process: { env: { ESP32_IP: '10.0.0.2', TELEGRAM_ALERTS: 'false' } },
        require: m => m === '../services/lang' ? T : m === './fwstate' ? fwstate
            : m === 'fs' ? { readFileSync() { throw new Error('none'); }, mkdirSync() { }, writeFileSync() { } } : require(m),
        fetch: async () => ({
            ok: true, json: async () => ({
                ok: true, relays: [],
                battery: state.volts.map((v, i) => ({ id: 's' + (i + 1), en: enabled[i], v }))
            })
        })
    };
    vm.runInNewContext(fs.readFileSync(path.join(root, 'devices/esp32.js'), 'utf8'), ctx);
    const api = ctx.module.exports({
        app: { get() { }, post: (u, f) => { routes[u] = f; } }, broadcast() { }, notify() { }
    });
    const settle = async () => { for (let i = 0; i < 5; i++) await tick(); };
    api.start(); await settle();
    return {
        cells: () => Array.from(api.snapshot().battery.cells),
        battery: () => api.snapshot().battery,
        async read(v) {
            if (v) state.volts = v;
            const [id, fn] = [...timers][0]; timers.delete(id); fn(); await settle();
        },
        calibrate(id, actual) {
            const res = { code: 200, status(c) { this.code = c; return this; }, json(j) { this.body = j; return this; } };
            routes['/api/esp32/calibrate']({ body: { type: 'cell', id, actual } }, res);
            return res;
        }
    };
}
const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);
const fill = async (f, k = 6) => { for (let i = 0; i < k; i++) await f.read(); };

test('sel: noise dirata-rata, gangguan sesaat diabaikan, perubahan nyata diikuti', async () => {
    const f = await fixture([4, 8, 12]);
    for (let i = 0; i < 20; i++) await f.read([4, 8, 12 + (i % 2 ? 0.02 : -0.02)]);
    near(f.cells()[2], 4, 0.01);

    await f.read([4, 8, 9]);              // satu lonjakan
    near(f.cells()[2], 4, 0.01);
    await f.read([4, 8, 12]);

    await f.read([3.9, 7.8, 11.7]);       // beban masuk: bacaan kedua sudah diikuti
    await f.read([3.9, 7.8, 11.7]);
    f.cells().forEach(c => near(c, 3.9));
});

test('sel: kalibrasi tiap sel tepat dan tidak mengubah sel lain', async () => {
    const f = await fixture([4.05, 8.20, 12.00]);
    await fill(f);
    const before = f.cells();
    assert.equal(f.calibrate(2, 3.98).body.success, true);
    near(f.cells()[0], before[0]); near(f.cells()[1], 3.98); near(f.cells()[2], before[2]);
    assert.equal(f.calibrate(1, 3.97).body.success, true);
    assert.equal(f.calibrate(3, 3.95).body.success, true);
    [3.97, 3.98, 3.95].forEach((v, i) => near(f.cells()[i], v));
    near(f.battery().pack, 11.90);
    near(f.battery().diff[2], 0); near(f.battery().diff[1], 0.03);
    near(f.battery().correction[0], 3.97 - 4.05);
});

test('sel: input yang salah ditolak', async () => {
    const f = await fixture([4, 8, 12]);
    assert.equal(f.calibrate(1, 4).code, 400, 'sampel belum cukup');
    await fill(f);
    for (const [id, v] of [[4, 4], [1, 11.9], [1, ''], [1, 2.5]]) assert.equal(f.calibrate(id, v).code, 400, `${id}=${v}`);
    f.cells().forEach(c => near(c, 4));

    const pack = await fixture([0, 0, 12], { enabled: [0, 0, 1] });
    await fill(pack);
    assert.equal(pack.calibrate(1, 4).code, 400, 'hanya pack');
});
