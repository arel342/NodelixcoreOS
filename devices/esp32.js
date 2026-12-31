const fs = require('fs');
const path = require('path');
const T = require('../services/lang');
const fwstate = require('./fwstate');   // penanda sedang update firmware (alarm offline ditahan)

const E = (k, d) => (process.env[k] === undefined || process.env[k] === '') ? d : process.env[k];
const N = (k, d) => { const v = parseFloat(process.env[k]); return Number.isFinite(v) ? v : d; };

// Kurva tegangan -> SoC per sel Li-ion 4.2 V (kondisi istirahat).
// Hanya estimasi: tegangan turun saat ada beban dan naik saat charging.
const SOC = [[3.0, 0], [3.45, 5], [3.68, 10], [3.74, 20], [3.77, 30], [3.79, 40], [3.82, 50], [3.87, 60], [3.92, 70], [3.98, 80], [4.06, 90], [4.2, 100]];
function soc(v) {
    if (v <= SOC[0][0]) return 0;
    for (let i = 1; i < SOC.length; i++) {
        if (v <= SOC[i][0]) {
            const a = SOC[i - 1], b = SOC[i];
            return a[1] + (b[1] - a[1]) * (v - a[0]) / (b[0] - a[0]);
        }
    }
    return 100;
}

const defaults = () => ({
    taps: { s1: { gain: 1, offset: 0 }, s2: { gain: 1, offset: 0 }, s3: { gain: 1, offset: 0 } },
    i: { floor: 0, gain: 1 }   // floor = noise arus saat tanpa beban (A), gain = faktor skala arus
});

module.exports = ({ app, broadcast, notify, sensorHistory }) => {
    // ---------- Kalibrasi (disimpan di data/calibration.json) ----------
    const CAL_FILE = path.join(__dirname, '..', 'data', 'calibration.json');
    let cal = defaults();
    try {
        const j = JSON.parse(fs.readFileSync(CAL_FILE, 'utf8'));
        cal = { taps: { ...cal.taps, ...j.taps }, i: { ...cal.i, ...j.i } };
    } catch { }
    const saveCal = () => {
        fs.mkdirSync(path.dirname(CAL_FILE), { recursive: true });
        fs.writeFileSync(CAL_FILE, JSON.stringify(cal, null, 2));
    };

    let raw = null, online = false, everOnline = false, fails = 0, lastOk = 0, zeroing = null, timer = null, relaySeq = 0;
    let gen = 0;                           // penanda rantai polling aktif (start/stop)
    let lastError = '', lastErrorAt = 0;   // error terakhir (dipakai diagnose_device)
    const hist = [], cnt = {}, act = {}, lastMsg = {};
    const DEFAULT_RELAYS = [
        { id: 1, ch: 1, name: 'Relay 1 & 2', pin: 26 },
        { id: 3, ch: 2, name: 'Relay 3', pin: 27 },
        { id: 4, ch: 3, name: 'Relay 4', pin: 32 }
    ];
    // Nama relay dibaca saat dipakai, jadi perubahan RELAY_LABELS dari web langsung terlihat.
    // Nilai generik ("Relay 1", "Relay 1, Relay 2", dll.) dinormalisasi agar "Relay 3" tidak hilang/tertukar.
    const labels = () => {
        const parts = E('RELAY_LABELS', '').split(',').map(s => s.trim()).filter(Boolean);
        if (!parts.length) return [];
        if (parts.every(s => /^relay\s*\d+(\s*[&,-]\s*\d+)?$/i.test(s))) {
            return DEFAULT_RELAYS.map(r => r.name);
        }
        if (parts.length === 4) return [`${parts[0]} & ${parts[1]}`, parts[2], parts[3]];
        return parts;
    };
    const base = () => `http://${E('ESP32_IP', '')}:${N('ESP32_PORT', 80)}`;
    const target = () => base();        // alamat yang sedang dipantau (untuk memutuskan perlu log ulang)
    let lastTarget = '';

    async function call(p, method = 'GET') {
        const r = await fetch(base() + p, { method, headers: { 'X-API-Key': E('ESP32_API_KEY', '') }, signal: AbortSignal.timeout(2500) });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
    }

    // Faktor kalibrasi untuk satu tap. Nilai yang hilang/rusak (mis. data/calibration.json
    // disunting manual) TIDAK boleh membuat pembacaan sensor gagal: dipakai faktor netral.
    function tapCal(id) {
        const c = cal && cal.taps ? cal.taps[id] : null;
        return {
            gain: c && Number.isFinite(c.gain) ? c.gain : 1,
            offset: c && Number.isFinite(c.offset) ? c.offset : 0
        };
    }

    // ---------- Peredam noise: rata-rata beberapa pembacaan terakhir ----------
    // Satu "frame" = tegangan semua tap dari satu pembacaan, supaya selisih antar tap
    // (= tegangan sel) selalu dirata-rata dari waktu yang sama.
    let frames = [], pending = null;
    const avgSamples = () => Math.round(Math.min(60, Math.max(1, N('CELL_AVG_SAMPLES', 10))));
    const resetSmooth = () => { frames = []; pending = null; };

    // Rata-rata satu tap; bila sampel >= 5, nilai tertinggi & terendah dibuang.
    function meanTap(id) {
        const a = frames.map(f => f[id]).sort((x, y) => x - y);
        const cut = a.length >= 5 ? a.slice(1, -1) : a;
        return cut.reduce((s, v) => s + v, 0) / cut.length;
    }

    function smooth(battery) {
        const f = {};
        (Array.isArray(battery) ? battery : []).forEach(b => {
            if (b && b.en && Number.isFinite(b.v)) f[b.id] = b.v;
        });
        const ids = Object.keys(f);
        const same = frames.length && ids.length === Object.keys(frames[0]).length && ids.every(id => id in frames[0]);
        if (!same) { frames = ids.length ? [f] : []; pending = null; return; }

        // Lompatan besar: satu kali dianggap gangguan sesaat, dua kali berturut-turut
        // dianggap perubahan nyata (beban/charger) sehingga rata-rata dimulai ulang.
        const step = N('CELL_AVG_RESET_V', 0.1);
        if (ids.some(id => Math.abs(f[id] - meanTap(id)) > step)) {
            if (!pending) { pending = f; return; }
            frames = ids.every(id => Math.abs(f[id] - pending[id]) <= step) ? [pending, f] : [f];
            pending = null;
        } else {
            pending = null;
            frames.push(f);
        }
        while (frames.length > avgSamples()) frames.shift();
    }

    // ---------- Hitung nilai terkoreksi ----------
    // Payload perangkat divalidasi per bagian: bagian yang tidak masuk akal diabaikan,
    // bukan membuat seluruh pembacaan dianggap gagal (perangkat tetap online).
    function compute() {
        if (!raw || typeof raw !== 'object') return null;
        const t = {};
        if (Array.isArray(raw.battery)) {
            raw.battery.forEach(b => {
                if (!b || typeof b !== 'object' || !b.en) return;
                if (!Number.isFinite(b.v)) return;              // tegangan tidak valid -> abaikan tap ini
                const c = tapCal(b.id);
                const r = frames.length && b.id in frames[0] ? meanTap(b.id) : b.v;
                t[b.id] = { raw: r, v: r * c.gain + c.offset };
            });
        }

        let cells = null, mode = 'pack';
        if (t.s1 && t.s2 && t.s3) { cells = [t.s1.v, t.s2.v - t.s1.v, t.s3.v - t.s2.v]; mode = 'cells'; }   // 3 tap terpasang: tegangan per sel
        else if (t.s3) cells = Array(3).fill(t.s3.v / 3);                                                     // hanya pack: rata-rata sel

        let battery = null;
        if (cells) {
            const socs = cells.map(soc), avg = socs.reduce((a, b) => a + b, 0) / 3;
            const lo = Math.min(...cells), hi = Math.max(...cells);
            let statusKey = 'normal', level = 'ok';
            if (hi > N('CELL_V_MAX', 4.25)) { statusKey = 'high'; level = 'bad'; }
            else if (lo < N('CELL_V_CRIT', 3.2)) { statusKey = 'crit'; level = 'bad'; }
            else if (lo < N('CELL_V_LOW', 3.4) || avg < 20) { statusKey = 'low'; level = 'warn'; }
            else if (avg >= 95) statusKey = 'full';
            // Koreksi = seberapa jauh nilai terkalibrasi dari bacaan ADC (hanya mode per sel).
            const rawCells = mode === 'cells' ? [t.s1.raw, t.s2.raw - t.s1.raw, t.s3.raw - t.s2.raw] : null;
            battery = {
                mode, pack: t.s3.v, cells, socs, soc: avg, min: lo, max: hi, delta: hi - lo,
                diff: cells.map(v => v - lo),
                correction: rawCells ? cells.map((v, i) => v - rawCells[i]) : null,
                samples: frames.length, samplesMax: avgSamples(),
                status: T('bat.' + statusKey), statusKey, level,
                raw: Object.fromEntries(Object.entries(t).map(([k, v]) => [k, v.raw]))
            };
        }

        // Arus: kurangi noise (kuadrat), kalikan gain, lalu dead-band.
        // Tanpa pembacaan arus yang sah (irms bukan angka), current = null dan bagian
        // arus dilewati — bukan NaN yang bocor ke dashboard.
        const c = raw.current;
        let current = null;
        if (c && typeof c === 'object' && Number.isFinite(c.irms)) {
            const floor = cal && cal.i && Number.isFinite(cal.i.floor) ? cal.i.floor : 0;
            const gain = cal && cal.i && Number.isFinite(cal.i.gain) ? cal.i.gain : 1;
            let i = Math.sqrt(Math.max(0, c.irms ** 2 - floor ** 2)) * gain;
            if (i < N('I_DEADBAND_A', 0.05)) i = 0;
            current = { a: i, peak: (Number.isFinite(c.ipk) ? c.ipk : 0) * gain, clip: !!c.clip, va: i * N('AC_VOLTAGE_NOMINAL', 220) * N('AC_POWER_FACTOR', 1) };
        }
        return { battery, current };
    }

    // ---------- Alarm (butuh 3 pembacaan berturut-turut, notifikasi Telegram maks 1x / 5 menit per jenis) ----------
    function note(text, key) {
        console.log('[ESP32]', text);
        if (E('TELEGRAM_ALERTS', 'true') === 'false') return;
        if (key && lastMsg[key] && Date.now() - lastMsg[key] < 300000) return;
        if (key) lastMsg[key] = Date.now();
        notify(text);
    }
    // Alarm menyimpan key + variabel (v) supaya web bisa menampilkan pesan dalam bahasa yang dipilih
    function chk(key, cond, k, v, level = 'warn') {
        cnt[key] = cond ? (cnt[key] || 0) + 1 : 0;
        if (cnt[key] >= 3 && !act[key]) { act[key] = { k, v, level }; note('⚠️ ' + T('esp.alert.' + k, v), key); }
        else if (act[key] && cond) { act[key].k = k; act[key].v = v; }
        else if (act[key] && !cond) { note(T('esp.tgRecover') + T('esp.alert.' + act[key].k, act[key].v), key + '_ok'); delete act[key]; }
    }
    function evaluate(c) {
        const b = c.battery;
        if (b) {
            chk('crit', b.min < N('CELL_V_CRIT', 3.2), 'crit', { v: b.min.toFixed(2) }, 'crit');
            chk('low', b.min < N('CELL_V_LOW', 3.4) && b.min >= N('CELL_V_CRIT', 3.2), 'low', { v: b.min.toFixed(2) });
            chk('high', b.max > N('CELL_V_MAX', 4.25), 'high', { v: b.max.toFixed(2) }, 'crit');
            if (b.mode === 'cells') chk('delta', b.delta > N('CELL_DELTA_WARN', 0.1), 'delta', { v: b.delta.toFixed(2) });
        }
        if (c.current) {
            chk('amp', c.current.a > N('I_WARN_A', 5), 'amp', { a: c.current.a.toFixed(2) });
            chk('clip', c.current.clip, 'clip', {}, 'crit');
        }
    }

    // ---------- DHT11 (suhu & kelembapan) ----------
    // Firmware lama belum mengirim "dht" -> null (web menampilkan petunjuk, bukan error).
    function dhtOf(j) {
        const d = j && j.dht;
        if (!d) return null;
        const ok = !!d.ok && Number.isFinite(d.t) && Number.isFinite(d.h);
        return { ok, t: ok ? d.t : null, h: ok ? d.h : null, pin: d.pin, age: d.age, err: d.err };
    }

    // ---------- Keluaran pendamping Relay 1 & 2 (aktif HIGH: GPIO 23 = ON, GPIO 22 = OFF) ----------
    // Relay 1 & 2 ON  -> GPIO 23 ON (HIGH), GPIO 22 OFF (LOW)
    // Relay 1 & 2 OFF -> GPIO 22 ON (HIGH), GPIO 23 OFF (LOW)
    function auxOf(j) {
        if (!j) return null;
        const r0 = Array.isArray(j.relays) && j.relays[0] ? !!j.relays[0].on : (j.aux ? !!j.aux.on : null);
        if (r0 === null && !j.aux) return null;
        const a = j.aux || {};
        const on = r0 !== null ? r0 : !!a.on;
        const onPin = (a.on_pin && a.on_pin !== 12) ? a.on_pin : 23;
        const offPin = (a.off_pin && a.off_pin !== 13) ? a.off_pin : 22;
        return {
            relay: a.relay || 1,
            on_pin: onPin,
            off_pin: offPin,
            on: on ? 1 : 0,
            off: on ? 0 : 1
        };
    }

    function relaysOf(j) {
        if (!j || !Array.isArray(j.relays)) return [];
        const lbs = labels();
        return j.relays.map((r, i) => {
            const def = DEFAULT_RELAYS[i] || { id: i + 1, ch: i + 1, name: r.name || `Relay ${i + 1}`, pin: r.pin };
            return {
                ...r,
                id: def.id,
                ch: def.ch,
                pin: r.pin || def.pin,
                on: !!r.on,
                name: lbs[i] || def.name || r.name
            };
        });
    }

    // ---------- Snapshot untuk dashboard ----------
    function snapshot() {
        const c = compute() || {};
        return {
            online, lastOk, fails, lastError, lastErrorAt, updating: fwstate.isBusy('esp32'),
            esp: (raw && raw.ip) ? { ip: raw.ip, rssi: raw.rssi, uptime: raw.uptime, fw: raw.fw, heap: raw.heap } : null,
            battery: c.battery || null,
            current: c.current || null,
            dht: dhtOf(raw),
            aux: auxOf(raw),   // GPIO pendamping Relay 1 & 2 (GPIO 23 = ON, GPIO 22 = OFF, aktif HIGH)
            relays: relaysOf(raw),
            alerts: Object.entries(act).map(([key, a]) => ({ key, ...a })),
            cal, zeroing: !!zeroing,
            limits: { iWarn: N('I_WARN_A', 5) }
        };
    }
    const push = () => broadcast({ type: 'SENSOR', data: snapshot() });

    function ingest(j) {
        // Balasan yang bukan objek JSON (mis. halaman login portal ESP saat masih mode
        // setup) diperlakukan sebagai kegagalan pembacaan, bukan sebagai data sensor.
        if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error(T('esp.badData'));
        // Data lama (sebelum ESP sempat putus) tidak boleh ikut dirata-rata.
        if (Date.now() - lastOk > Math.max(5000, 3 * N('ESP32_POLL_MS', 1000))) resetSmooth();
        smooth(j.battery);
        raw = j; fails = 0; lastOk = Date.now(); lastError = ''; lastErrorAt = 0;
        if (!online) {
            online = true;
            // Saat OTA, ESP memang berhenti menjawab sejenak -> jangan kirim pesan "kembali online"
            if (everOnline && !fwstate.isBusy('esp32')) note(T('esp.tgBack'), 'online');
            everOnline = true;
        }
        if (zeroing) {   // kalibrasi nol: abaikan 5 pembacaan awal (filter masih menyesuaikan), rata-ratakan 5 berikutnya
            const irms = j.current && Number.isFinite(j.current.irms) ? j.current.irms : null;
            if (irms == null) {
                zeroing = null;                       // data arus tidak tersedia: batalkan kalibrasi
            } else {
                zeroing.push(irms);
                if (zeroing.length >= 10) {
                    cal.i.floor = zeroing.slice(5).reduce((a, b) => a + b, 0) / 5;
                    zeroing = null; saveCal();
                }
            }
        }
        const c = compute();
        if (c) {
            const d = dhtOf(j);
            const t = Date.now();
            hist.push({ t, v: c.battery ? c.battery.pack : null, i: c.current ? c.current.a : null, tc: d ? d.t : null, h: d ? d.h : null });
            if (hist.length > 300) hist.shift();
            // Riwayat sensor bertimestamp untuk skill get_sensor_history & automasi.
            if (sensorHistory && typeof sensorHistory.ingest === 'function') {
                try {
                    sensorHistory.ingest({
                        t, online: true,
                        temp: d && d.ok ? d.t : null, hum: d && d.ok ? d.h : null,
                        battery: c.battery ? c.battery.pack : null,
                        soc: c.battery ? c.battery.soc : null,
                        current: c.current ? c.current.a : null,
                        rssi: j && Number.isFinite(j.rssi) ? j.rssi : null
                    });
                } catch { }
            }
            evaluate(c);
        }
        push();
    }

    async function poll() {
        const my = gen;                  // penanda siklus ini (start()/stop() menaikkan gen)
        const seq = relaySeq;
        try {
            const j = await call('/api/data');
            if (seq !== relaySeq && raw && Array.isArray(raw.relays)) {
                j.relays = raw.relays;
                j.aux = raw.aux;
            }
            ingest(j);
        } catch (e) {
            fails++;
            lastError = e.message; lastErrorAt = Date.now();
            if (fails >= N('ESP32_OFFLINE_AFTER', 3) && online) {
                online = false;
                if (!fwstate.isBusy('esp32')) note(T('esp.tgOff', { e: e.message }), 'offline');   // saat OTA wajar tidak menjawab
            }
            push();
        }
        // Siklus yang sudah digantikan start()/stop() berhenti di sini, supaya
        // memuat ulang pengaturan tidak pernah membuat dua rantai polling berjalan.
        if (my !== gen) return;
        timer = setTimeout(poll, N('ESP32_POLL_MS', 1000));
    }

    // ---------- Routes (semua sudah dilindungi login di server.js) ----------
    app.get('/api/esp32/status', (req, res) => res.json({ ...snapshot(), history: hist }));

    // Petakan id relay ke kanal HTTP ESP32 (/api/relay?ch=1..3|all):
    //   ch=1 -> relays[0] = Relay 1 & 2 (GPIO 26)
    //   ch=2 -> relays[1] = Relay 3     (GPIO 27)
    //   ch=3 -> relays[2] = Relay 4     (GPIO 32)
    function resolveChannel(id) {
        const max = (raw && Array.isArray(raw.relays) && raw.relays.length) ? raw.relays.length : 3;
        const s = String(id == null ? '' : id).trim().toLowerCase();
        if (!s) return null;
        if (s === 'all' || s === 'semua') return 'all';
        if (/^(?:r(?:elay)?\s*)?1\s*[&,-]\s*2$/.test(s)) return 1;
        const pm = /^(?:gpio|pin)\s*(\d+)$/.exec(s);
        if (pm) {
            const p = parseInt(pm[1], 10);
            if (p === 26) return 1;
            if (p === 27) return 2;
            if (p === 32) return 3;
        }
        const m = /^(?:r(?:elay)?\s*)?(\d+)$/.exec(s);
        if (m) {
            const n = parseInt(m[1], 10);
            if (max === 3) {
                if (n === 1) return 1;              // Relay 1 & 2 (GPIO 26)
                if (n === 2 || n === 3) return 2;   // Relay 3 (GPIO 27, kanal ke-2 di ESP32)
                if (n === 4) return 3;              // Relay 4 (GPIO 32, kanal ke-3 di ESP32)
                if (n === 26) return 1;
                if (n === 27) return 2;
                if (n === 32) return 3;
                return null;
            }
            if (n >= 1 && n <= max) return n;
            return null;
        }
        const rels = relaysOf(raw || { relays: DEFAULT_RELAYS });
        const byName = rels.find(r => r.name && r.name.toLowerCase() === s);
        if (byName) return byName.ch;
        return null;
    }

    function parseState(state) {
        if (state === true || state === 1 || state === '1') return true;
        if (state === false || state === 0 || state === '0') return false;
        if (typeof state === 'string') {
            const s = state.trim().toLowerCase();
            if (s === 'on' || s === 'true' || s === 'high' || s === 'nyala' || s === 'hidup') return true;
            if (s === 'off' || s === 'false' || s === 'low' || s === 'mati') return false;
        }
        return null;
    }

    async function setRelay(id, state) {
        const ch = resolveChannel(id);
        const st = parseState(state);
        if (ch === null || st === null) throw new Error(T('esp.badChannel'));
        relaySeq++;
        let j;
        try {
            j = await call(`/api/relay?ch=${ch}&state=${st ? 1 : 0}`, 'POST');
        } finally {
            relaySeq++;
        }
        // Perintah hanya dilaporkan berhasil setelah ESP32 mengonfirmasi. Balasan HTTP 200
        // dengan {"ok":false} berarti firmware MENOLAK perintah, jadi bukan keberhasilan.
        if (!j || typeof j !== 'object') throw new Error(T('esp.relayNoConfirm'));
        if (j.ok === false) throw new Error(T('esp.relayRejected'));
        if (!raw) raw = { relays: DEFAULT_RELAYS.map(r => ({ ...r, on: 0 })) };
        if (Array.isArray(j.relays)) {
            const want = st ? 1 : 0;
            const observed = ch === 'all' ? j.relays.map(r => (r && r.on ? 1 : 0)) : [j.relays[ch - 1] && j.relays[ch - 1].on ? 1 : 0];
            if (observed.length && observed.some(v => v !== want)) {
                raw.relays = j.relays;            // tampilkan keadaan sebenarnya yang dilaporkan ESP
                if (j.aux) raw.aux = j.aux;
                push();
                throw new Error(T('esp.relayNoConfirm'));
            }
            raw.relays = j.relays;
        } else if (Array.isArray(raw.relays)) {
            // Firmware lama yang tidak mengembalikan daftar relay: tidak ada konfirmasi
            // per-kanal, jadi status lokal tidak diklaim berubah lebih dulu.
            throw new Error(T('esp.relayNoConfirm'));
        }
        if (j.aux) raw.aux = j.aux;
        else if (Array.isArray(raw.relays) && raw.relays[0]) raw.aux = auxOf(raw);
        push();
        return snapshot();
    }

    app.post('/api/esp32/relay', async (req, res) => {
        const { id, state } = req.body || {};
        if (parseState(state) === null || resolveChannel(id) === null) return res.status(400).json({ success: false, message: T('esp.badChannel') });
        setRelay(id, state).then(data => res.json({ success: true, relays: data.relays, aux: data.aux }))
            .catch(e => {
                // Pesan yang sudah jelas (kanal salah / perangkat menolak / status tidak
                // dikonfirmasi) diteruskan apa adanya; hanya gangguan jaringan yang
                // dibungkus "tidak merespons".
                const known = [T('esp.badChannel'), T('esp.relayRejected'), T('esp.relayNoConfirm')].includes(e.message);
                const status = e.message === T('esp.badChannel') ? 400 : 502;
                res.status(status).json({ success: false, message: known ? e.message : T('esp.noResp', { e: e.message }) });
            });
    });

    app.post('/api/esp32/calibrate', (req, res) => {
        const { type, id, actual } = req.body || {};
        const a = parseFloat(actual);
        const bad = m => res.status(400).json({ success: false, message: m });
        const okGain = g => g >= 0.5 && g <= 2;

        if (type === 'tap') {
            const b = raw && Array.isArray(raw.battery) ? raw.battery.find(x => x && x.id === id && x.en) : null;
            if (!b || !(a > 0) || !(b.v > 0)) return bad(T('esp.calNoData'));
            if (!okGain(a / b.v)) return bad(T('esp.calBigDiff'));
            const r = frames.length && id in frames[0] ? meanTap(id) : b.v;
            if (!okGain(a / r)) return bad(T('esp.calBigDiff'));
            cal.taps[id] = { gain: a / r, offset: 0 };
        } else if (type === 'cell') {
            // Kalibrasi satu sel (1, 2, 3). Diterjemahkan ke gain tap kumulatif (1S, 2S, 3S),
            // sehingga sel lain yang sedang tampil tidak ikut berubah.
            const k = Number(id) - 1;
            if (![0, 1, 2].includes(k)) return bad(T('esp.calUnknown'));
            const bat = online ? (compute() || {}).battery : null;
            if (!bat || bat.mode !== 'cells') return bad(T('esp.calNeedCells'));
            if (bat.samples < Math.min(5, bat.samplesMax)) return bad(T('esp.calWait'));
            if (!(a >= 2 && a <= 4.5)) return bad(T('esp.calCellRange'));
            if (Math.abs(a - bat.cells[k]) > 1) return bad(T('esp.calCellFar'));
            const cells = bat.cells.slice();
            cells[k] = a;
            const next = {};
            let sum = 0;
            for (const [i, tap] of ['s1', 's2', 's3'].entries()) {
                sum += cells[i];
                const g = sum / bat.raw[tap];
                if (!okGain(g)) return bad(T('esp.calBigDiff'));
                next[tap] = { gain: g, offset: 0 };
            }
            cal.taps = { ...cal.taps, ...next };
        } else if (type === 'i-zero') {
            if (!online) return bad(T('esp.offline'));
            zeroing = [];
            push();
            return res.json({ success: true, message: T('esp.zeroing') });
        } else if (type === 'i-gain') {
            const irms = raw && raw.current && Number.isFinite(raw.current.irms) ? raw.current.irms : null;
            const floor = cal && cal.i && Number.isFinite(cal.i.floor) ? cal.i.floor : 0;
            const cur = irms == null ? null : Math.sqrt(Math.max(0, irms ** 2 - floor ** 2));
            if (!cur || cur < 0.2 || !(a > 0)) return bad(T('esp.calSmall'));
            if (!okGain(a / cur)) return bad(T('esp.calBigDiff2'));
            cal.i.gain = a / cur;
        } else if (type === 'reset') {
            cal = defaults();
        } else return bad(T('esp.calUnknown'));

        saveCal(); push();
        res.json({ success: true, message: T('esp.calSaved') });
    });

    // stop() menaikkan gen: siklus poll() yang sedang menunggu balasan HTTP tidak akan
    // menjadwalkan putaran berikutnya, jadi hanya ada SATU rantai polling pada satu waktu.
    function stop() { gen++; clearTimeout(timer); timer = null; }

    // Dipanggil saat aplikasi dijalankan dan setelah pengaturan diubah dari web: mulai/ulangi
    // pemantauan dengan IP, port, kunci API, dan interval yang sedang berlaku. Tanpa IP,
    // pemantauan tidak jalan (dashboard menampilkan perangkat offline).
    function start() {
        stop();
        if (!E('ESP32_IP', '')) { console.log('[ESP32] Alamat ESP32 belum diisi (isi dari web: Pengaturan > ESP32).'); return; }
        if (target() === lastTarget) return poll();
        lastTarget = target();
        console.log(`[ESP32] Memantau http://${E('ESP32_IP', '')}:${N('ESP32_PORT', 80)} tiap ${N('ESP32_POLL_MS', 1000)} ms`);
        poll();
    }

    // Ulangi pemantauan tanpa menunggu siklus berikutnya (dipakai settings.js & setup.js)
    function reload() {
        online = false; everOnline = false; fails = 0;
        resetSmooth();
        start();
        push();
    }

    return { snapshot, setRelay, start, reload, stop, resolveChannel };
};
