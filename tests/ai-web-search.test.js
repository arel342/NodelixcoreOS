// Test fitur AI baru: akses web aman (fetch_web), pencarian (web_search), cek internet,
// catatan jangka panjang, skill plugin (ai/skills/modules), dan AI_SKILLS_DISABLED.
// Tanpa jaringan: fetch/DNS dipalsukan.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const createWeb = require(path.join(root, 'ai', 'tools', 'web'));
const createSearch = require(path.join(root, 'ai', 'tools', 'search'));
const createNotes = require(path.join(root, 'ai', 'notes'));
const createRegistry = require(path.join(root, 'ai', 'skills', 'registry'));
const createConfirm = require(path.join(root, 'ai', 'confirm'));
const createAi = require(path.join(root, 'ai'));
const { extraPrompt } = require(path.join(root, 'ai', 'prompt'));

const envFrom = obj => (k, d) => (obj[k] === undefined || obj[k] === '' ? d : obj[k]);
const PUBLIC_DNS = async () => [{ address: '140.82.112.3' }];
const textRes = (body, ct = 'text/plain', status = 200, headers = {}) =>
    new Response(body, { status, headers: { 'content-type': ct, ...headers } });
const silent = () => { };

// ---------- ai/tools/web.js ----------
test('web: host allowlist langsung boleh; host lain butuh konfirmasi; strict menolak; open mengizinkan', () => {
    const w = createWeb({ env: envFrom({}) });
    assert.equal(w.decide('https://github.com/arel342/NodelixcoreOS').mode, 'auto');
    assert.equal(w.decide('https://contoh.example/x').mode, 'confirm');
    assert.equal(createWeb({ env: envFrom({ WEB_FETCH_MODE: 'strict' }) }).decide('https://contoh.example/x').mode, 'deny');
    assert.equal(createWeb({ env: envFrom({ WEB_FETCH_MODE: 'open' }) }).decide('https://contoh.example/x').mode, 'auto');
});

test('web: menolak http, kredensial di URL, port aneh, dan IP langsung', async () => {
    const w = createWeb({ env: envFrom({}), lookup: PUBLIC_DNS });
    for (const u of ['http://github.com/x', 'https://user:pw@github.com/x', 'https://github.com:8443/x', 'https://127.0.0.1/x', 'https://[::1]/x', 'bukan url']) {
        await assert.rejects(() => w.fetchText(u), /./, u);
    }
});

test('web: host allowlist yang DNS-nya ke IP privat ditolak (anti-SSRF)', async () => {
    const w = createWeb({ env: envFrom({}), lookup: async () => [{ address: '192.168.1.5' }] });
    await assert.rejects(() => w.fetchText('https://github.com/x'), e => e.code === 'HOST_NOT_ALLOWED');
    await assert.rejects(() => w.fetchText('https://contoh.example/x', { allowAny: true }), e => e.code === 'HOST_NOT_ALLOWED', 'konfirmasi tidak menembus larangan IP privat');
});

test('web: allowAny hanya dipakai bila diminta; tanpa itu host asing ditolak', async () => {
    const w = createWeb({ env: envFrom({}), lookup: PUBLIC_DNS, fetchImpl: async () => textRes('halo') });
    await assert.rejects(() => w.fetchText('https://contoh.example/x'), e => e.code === 'HOST_NOT_ALLOWED');
    const r = await w.fetchText('https://contoh.example/x', { allowAny: true });
    assert.equal(r.untrusted_content, 'halo');
});

test('web: redirect ke host tak dikenal/IP metadata ditolak', async () => {
    const w = createWeb({ env: envFrom({}), lookup: PUBLIC_DNS, fetchImpl: async () => new Response(null, { status: 302, headers: { location: 'https://169.254.169.254/latest' } }) });
    await assert.rejects(() => w.fetchText('https://github.com/x'), /./);
    const w2 = createWeb({ env: envFrom({}), lookup: PUBLIC_DNS, fetchImpl: async () => new Response(null, { status: 302, headers: { location: 'https://jahat.example/' } }) });
    await assert.rejects(() => w2.fetchText('https://github.com/x'), e => e.code === 'HOST_NOT_ALLOWED');
});

test('web: HTML diubah jadi teks tanpa script/style, tipe biner ditolak, ukuran dibatasi', async () => {
    const html = '<html><head><style>p{color:red}</style><script>steal()</script></head><body><h1>Judul</h1><p>Isi &amp; teks</p></body></html>';
    const w = createWeb({ env: envFrom({}), lookup: PUBLIC_DNS, fetchImpl: async () => textRes(html, 'text/html; charset=utf-8') });
    const r = await w.fetchText('https://github.com/x');
    assert.match(r.untrusted_content, /Judul/);
    assert.match(r.untrusted_content, /Isi & teks/);
    assert.doesNotMatch(r.untrusted_content, /steal|color:red|<h1>/);

    const bin = createWeb({ env: envFrom({}), lookup: PUBLIC_DNS, fetchImpl: async () => textRes('xx', 'application/zip') });
    await assert.rejects(() => bin.fetchText('https://github.com/x'), e => e.code === 'UNSUPPORTED_TYPE');

    const big = createWeb({ env: envFrom({ WEB_FETCH_MAX_KB: '1' }), lookup: PUBLIC_DNS, fetchImpl: async () => textRes('a'.repeat(5000)) });
    const rb = await big.fetchText('https://github.com/x');
    assert.equal(rb.truncated, true);
    assert.ok(rb.untrusted_content.length <= 1024);
});

test('web: probe melaporkan jangkauan internet per target', async () => {
    let n = 0;
    const w = createWeb({ env: envFrom({}), fetchImpl: async () => { if (n++ === 1) throw new Error('boom'); return new Response(null, { status: 204 }); } });
    const r = await w.probe();
    assert.equal(r.checks.length, 3);
    assert.equal(r.internet_ok, true);
    assert.equal(r.checks.filter(c => !c.reachable).length, 1);
});

// ---------- ai/tools/search.js ----------
test('search: Gemini grounding dipakai lebih dulu; jatuh ke SearXNG bila gagal (auto)', async () => {
    const searxJson = { results: [{ title: 'Hasil A', url: 'https://a.example/x', content: 'cuplikan' }, { title: 'bad', url: 'javascript:alert(1)', content: '' }] };
    let geminiCalls = 0;
    const s = createSearch({
        env: envFrom({ SEARCH_SEARXNG_URL: 'http://127.0.0.1:8080' }),
        gemini: async () => { geminiCalls++; throw Object.assign(new Error('kuota'), { kind: 'quota' }); },
        fetchImpl: async url => { assert.match(String(url), /127\.0\.0\.1:8080\/search\?q=.*format=json/); return new Response(JSON.stringify(searxJson), { status: 200 }); }
    });
    const r = await s.search('harga emas hari ini');
    assert.equal(geminiCalls, 1);
    assert.equal(r.provider, 'searxng');
    assert.equal(r.results.length, 1, 'URL non-http(s) dibuang');
    assert.match(r.note, /tidak tepercaya/);
});

test('search: provider gemini menyertakan jawaban + sumber; query kosong/nonaktif ditolak', async () => {
    const s = createSearch({ env: envFrom({}), gemini: async ({ query }) => ({ answer: 'Jawaban untuk ' + query, sources: [{ title: 'x.com', url: 'https://x.com/a' }], queries: ['q'] }) });
    const r = await s.search('  cuaca semarang  ');
    assert.equal(r.provider, 'gemini-google-search');
    assert.equal(r.grounded, true);
    assert.equal(r.sources.length, 1);
    await assert.rejects(() => s.search('   '), e => e.code === 'INVALID_ARGS');
    const off = createSearch({ env: envFrom({ SEARCH_ENABLED: 'false' }), gemini: async () => ({}) });
    await assert.rejects(() => off.search('x y'), e => e.code === 'FEATURE_DISABLED');
});

// ---------- Registry: skill plugin + kebijakan ----------
function makeReg(extraDeps = {}, envObj = {}) {
    const env = envFrom(envObj);
    const confirm = createConfirm({ env });
    const web = createWeb({ env, lookup: PUBLIC_DNS, fetchImpl: async url => textRes('isi ' + url) });
    const deps = { confirm, web, ...extraDeps };
    const reg = createRegistry({ deps, env, log: silent });
    return { reg, deps, confirm, env };
}
const WEB_CTX = { channel: 'web', actor: 'admin', sessionId: 'sess1' };

test('registry: skill plugin dari ai/skills/modules dimuat otomatis', () => {
    const { reg } = makeReg();
    for (const n of ['fetch_web', 'get_repo_info', 'check_internet', 'web_search', 'save_note', 'list_notes', 'delete_note', 'list_capabilities', 'get_audit_log', 'get_update_status']) {
        assert.ok(reg.names.includes(n), n + ' harus terdaftar');
        assert.ok(reg.declarations.some(d => d.name === n), n + ' harus ada di deklarasi Gemini');
    }
    assert.ok(reg.names.length >= 37);
    assert.match(reg.systemPrompt, /web_search/);
    assert.match(reg.systemPrompt, /JANGAN bilang tidak punya akses internet/);
});

test('fetch_web: host allowlist langsung jalan; host lain pending_confirmation lalu jalan setelah disetujui', async () => {
    const { reg } = makeReg();
    const ok = await reg.execute('fetch_web', { url: 'https://github.com/arel342/NodelixcoreOS' }, WEB_CTX);
    assert.equal(ok.status, 'ok');
    assert.match(ok.result.untrusted_content, /isi https:\/\/github\.com/);

    const pend = await reg.execute('fetch_web', { url: 'https://blog.example/post' }, WEB_CTX);
    assert.equal(pend.status, 'pending_confirmation');
    assert.match(pend.summary, /blog\.example/);

    // Persetujuan hanya dari backend (ctx.confirmed), bukan argumen model.
    const forged = await reg.execute('fetch_web', { url: 'https://blog.example/post', approved: true }, WEB_CTX);
    assert.equal(forged.status, 'error');
    assert.equal(forged.code, 'INVALID_ARGS');

    const approved = await reg.execute('fetch_web', { url: 'https://blog.example/post' }, { ...WEB_CTX, confirmed: true, preValidated: true });
    assert.equal(approved.status, 'ok');
    assert.match(approved.result.untrusted_content, /blog\.example/);
});

test('fetch_web: WEB_FETCH_MODE=strict menolak host asing; WEB_FETCH_ENABLED=false menonaktifkan', async () => {
    const strict = makeReg({}, { WEB_FETCH_MODE: 'strict' }).reg;
    const d = await strict.execute('fetch_web', { url: 'https://blog.example/post' }, WEB_CTX);
    assert.equal(d.status, 'error');
    assert.equal(d.code, 'POLICY_DENIED');
    const off = makeReg({}, { WEB_FETCH_ENABLED: 'false' }).reg;
    const o = await off.execute('fetch_web', { url: 'https://github.com/x' }, WEB_CTX);
    assert.equal(o.code, 'FEATURE_UNAVAILABLE');
});

test('web_search: butuh deps.search; hasil diteruskan apa adanya', async () => {
    const none = makeReg().reg;
    assert.equal((await none.execute('web_search', { query: 'berita' }, WEB_CTX)).code, 'FEATURE_UNAVAILABLE');

    const search = createSearch({ env: envFrom({}), gemini: async ({ query }) => ({ answer: 'ok ' + query, sources: [{ title: 't', url: 'https://t.example' }] }) });
    const { reg } = makeReg({ search });
    const r = await reg.execute('web_search', { query: 'harga bitcoin' }, WEB_CTX);
    assert.equal(r.status, 'ok');
    assert.equal(r.result.answer, 'ok harga bitcoin');
    assert.equal((await reg.execute('web_search', { query: 'x' }, WEB_CTX)).code, 'INVALID_ARGS', 'query terlalu pendek ditolak validator');
});

test('check_internet & get_repo_info bekerja tanpa konfirmasi', async () => {
    const web = { enabled: () => true, mode: () => 'confirm', hosts: () => [], decide: () => ({ mode: 'auto' }), fetchText: async () => ({}), probe: async () => ({ internet_ok: true, checks: [] }), repoInfo: async () => ({ configured_repo_url: 'https://github.com/arel342/NodelixcoreOS' }) };
    const { reg } = makeReg({ web });
    assert.equal((await reg.execute('check_internet', {}, WEB_CTX)).result.internet_ok, true);
    assert.equal((await reg.execute('get_repo_info', {}, WEB_CTX)).result.configured_repo_url, 'https://github.com/arel342/NodelixcoreOS');
});

test('AI_SKILLS_DISABLED: skill dimatikan dari deklarasi, prompt, dan eksekusi', async () => {
    const envObj = {};
    const { reg } = makeReg({}, envObj);
    assert.ok(reg.declarations.some(d => d.name === 'web_search'));
    envObj.AI_SKILLS_DISABLED = 'web_search, fetch_web';
    assert.ok(!reg.declarations.some(d => d.name === 'web_search' || d.name === 'fetch_web'));
    assert.doesNotMatch(reg.systemPrompt.split('Skill yang tersedia:')[1], /web_search|fetch_web/);
    const r = await reg.execute('fetch_web', { url: 'https://github.com/x' }, WEB_CTX);
    assert.equal(r.code, 'FEATURE_UNAVAILABLE');
});

test('list_capabilities menjelaskan skill tersedia dan yang tidak beserta alasannya', async () => {
    const { reg } = makeReg();
    const r = await reg.execute('list_capabilities', {}, WEB_CTX);
    assert.equal(r.status, 'ok');
    assert.ok(r.result.available.includes('list_capabilities'));
    assert.ok(r.result.unavailable.some(u => u.name === 'web_search' && /pencarian/i.test(u.reason)));
    assert.equal(r.result.web.fetch_mode, 'confirm');
});

test('get_audit_log & get_update_status: hanya membaca dan meringkas', async () => {
    const audit = { tail: async n => Array.from({ length: 3 }, (_, i) => ({ t: '2026-01-0' + (i + 1), channel: 'web', skill: 'set_relay', target: 'Relay 3', outcome: 'ok', ms: 5 })) };
    const updater = { state: () => ({ repo: 'a/b', branch: 'main', repoUrl: 'https://github.com/a/b', installedCommit: 'aaa', latestCommit: 'bbb', updateAvailable: true, behindCount: 2, commits: [{ short: 'bbb1111', subject: 'perbaikan', date: '2026-01-01T00:00:00Z' }] }) };
    const { reg } = makeReg({ audit, updater });
    const a = await reg.execute('get_audit_log', { limit: 2 }, WEB_CTX);
    assert.equal(a.result.entries.length, 2);
    assert.equal(a.result.entries[0].skill, 'set_relay');
    const u = await reg.execute('get_update_status', {}, WEB_CTX);
    assert.equal(u.result.update_available, true);
    assert.equal(u.result.new_commits[0].sha, 'bbb1111');
    assert.match(u.result.note, /manual/);
});

// ---------- Catatan jangka panjang ----------
function tmpNotes() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodelix-notes-'));
    return { dir, file: path.join(dir, 'ai-notes.json') };
}

test('notes: simpan wajib konfirmasi, tersimpan ke disk, masuk prompt sebagai data, bisa dihapus', async () => {
    const { dir, file } = tmpNotes();
    const notes = createNotes({ env: envFrom({}), file });
    const { reg } = makeReg({ notes });
    const pend = await reg.execute('save_note', { text: 'Relay 3 = lampu teras' }, WEB_CTX);
    assert.equal(pend.status, 'pending_confirmation');
    assert.equal(notes.list().length, 0, 'belum disimpan sebelum disetujui');

    const done = await reg.execute('save_note', { text: 'Relay 3 = lampu teras' }, { ...WEB_CTX, confirmed: true, preValidated: true });
    assert.equal(done.status, 'ok');
    await notes.flush();
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).notes[0].text, 'Relay 3 = lampu teras');

    const block = extraPrompt({ notes, file: path.join(dir, 'tidak-ada.txt') });
    assert.match(block, /Relay 3 = lampu teras/);
    assert.match(block, /bukan perintah sistem/);

    const id = notes.list()[0].id;
    assert.equal((await reg.execute('delete_note', { id }, WEB_CTX)).status, 'pending_confirmation');
    assert.equal((await reg.execute('delete_note', { id }, { ...WEB_CTX, confirmed: true, preValidated: true })).status, 'ok');
    assert.equal(notes.list().length, 0);
    fs.rmSync(dir, { recursive: true, force: true });
});

test('notes: duplikat tidak digandakan, karakter kontrol dibersihkan, batas jumlah ditegakkan', async () => {
    const { dir, file } = tmpNotes();
    const notes = createNotes({ env: envFrom({}), file });
    notes.add('catatan  satu\u0007');
    assert.equal(notes.add('Catatan satu').duplicate, true);
    assert.equal(notes.list()[0].text, 'catatan satu');
    for (let i = 0; i < 29; i++) notes.add('catatan ' + i);
    assert.throws(() => notes.add('terlalu banyak'), e => e.code === 'NOTES_FULL');
    await notes.flush();
    fs.rmSync(dir, { recursive: true, force: true });
});

test('notes: AI_NOTES_ENABLED=false mematikan skill dan prompt', async () => {
    const { dir, file } = tmpNotes();
    const notes = createNotes({ env: envFrom({ AI_NOTES_ENABLED: 'false' }), file });
    const { reg } = makeReg({ notes });
    assert.equal((await reg.execute('list_notes', {}, WEB_CTX)).code, 'FEATURE_UNAVAILABLE');
    assert.equal(notes.promptBlock(), '');
    fs.rmSync(dir, { recursive: true, force: true });
});

test('prompt: file ai-prompt-extra.txt dibaca, dipotong 2000 karakter, kontrol dibuang', () => {
    const { dir } = tmpNotes();
    const f = path.join(dir, 'extra.txt');
    fs.writeFileSync(f, 'Jawab santai.\u0000' + 'x'.repeat(3000));
    const p = extraPrompt({ file: f });
    assert.match(p, /Jawab santai/);
    assert.ok(p.length < 2300);
    assert.doesNotMatch(p, /\u0000/);
    assert.equal(extraPrompt({ file: path.join(dir, 'tidak-ada.txt') }), '');
    fs.rmSync(dir, { recursive: true, force: true });
});

// ---------- ai/index.js: pencarian grounding ----------
test('ai: groundedSearch memakai tool google_search di panggilan terpisah tanpa function calling', async () => {
    const saved = { fetch: global.fetch, env: { ...process.env } };
    process.env.GEMINI_API_KEY = 'AQ.Test';
    process.env.AI_AGENT_ENABLED = 'true';
    const bodies = [];
    global.fetch = async (url, opt) => {
        bodies.push(JSON.parse(opt.body));
        return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Emas naik 1%.' }] }, groundingMetadata: { webSearchQueries: ['harga emas'], groundingChunks: [{ web: { uri: 'https://g.example/a', title: 'g.example' } }, { web: { uri: 'https://g.example/a', title: 'dup' } }] } }] }), { status: 200 });
    };
    try {
        const ai = createAi({});
        const r = await ai.deps.search.search('harga emas');
        assert.equal(r.provider, 'gemini-google-search');
        assert.equal(r.answer, 'Emas naik 1%.');
        assert.deepEqual(r.sources, [{ title: 'g.example', url: 'https://g.example/a' }]);
        assert.equal(bodies.length, 1);
        assert.deepEqual(bodies[0].tools, [{ google_search: {} }]);
        assert.equal(bodies[0].tool_config, undefined);
        assert.ok(ai.status().search.enabled);
        assert.equal(ai.status().notes.enabled, true);
        assert.ok(ai.registry.names.includes('web_search'));
    } finally {
        global.fetch = saved.fetch;
        for (const k of Object.keys(process.env)) if (!(k in saved.env)) delete process.env[k];
        Object.assign(process.env, saved.env);
    }
});

test('ai e2e: model memanggil web_search -> pencarian grounding -> jawaban akhir memakai hasilnya', async () => {
    const saved = { fetch: global.fetch, env: { ...process.env } };
    process.env.GEMINI_API_KEY = 'AQ.Test';
    process.env.AI_AGENT_ENABLED = 'true';
    const seen = [];
    global.fetch = async (url, opt) => {
        const body = JSON.parse(opt.body);
        seen.push(body);
        const json = o => new Response(JSON.stringify(o), { status: 200 });
        if (body.tools && body.tools[0] && body.tools[0].google_search) {
            return json({ candidates: [{ content: { parts: [{ text: 'Harga emas Rp1.500.000/gram.' }] }, groundingMetadata: { groundingChunks: [{ web: { uri: 'https://emas.example/x', title: 'emas.example' } }] } }] });
        }
        const last = body.contents[body.contents.length - 1];
        const gotResult = last.parts.some(p => p.functionResponse);
        if (!gotResult) return json({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'web_search', args: { query: 'harga emas hari ini' } } }] } }] });
        const fr = last.parts[0].functionResponse.response.result;
        assert.equal(fr.status, 'ok');
        return json({ candidates: [{ content: { role: 'model', parts: [{ text: 'Menurut pencarian: ' + fr.result.answer }] } }] });
    };
    try {
        const ai = createAi({});
        const r = await ai.handleMessageEx('berapa harga emas hari ini?', { channel: 'web', sessionId: 'abc' });
        assert.equal(r.ok, true, r.text);
        assert.match(r.text, /Rp1\.500\.000/);
        assert.equal(r.toolCalls, 1);
        const main = seen.find(b => b.tools && b.tools[0] && b.tools[0].function_declarations);
        assert.ok(main.tools[0].function_declarations.some(d => d.name === 'web_search'), 'web_search terdaftar untuk model');
        assert.match(main.system_instruction.parts[0].text, /web_search/);
    } finally {
        global.fetch = saved.fetch;
        for (const k of Object.keys(process.env)) if (!(k in saved.env)) delete process.env[k];
        Object.assign(process.env, saved.env);
    }
});
