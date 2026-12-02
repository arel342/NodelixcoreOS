// ============================================================================
// ai/tools/web.js — akses web READ-ONLY yang aman untuk AI Agent.
//   - hanya https, port 443, tanpa kredensial di URL
//   - host di allowlist (WEB_FETCH_ALLOWED_HOSTS) boleh langsung; host lain
//     tergantung WEB_FETCH_MODE: confirm (default: tanya pengguna) | strict
//     (tolak) | open (izinkan semua host publik)
//   - DNS diperiksa: IP privat/loopback/link-local ditolak (anti-SSRF)
//   - redirect diikuti manual (maks 3) dan setiap lompatan divalidasi ulang
//   - timeout + batas ukuran + hanya konten teks/JSON
// Hasilnya adalah DATA tidak tepercaya; jangan pernah dianggap instruksi.
// ============================================================================
const dns = require('dns').promises;
const net = require('net');
const path = require('path');
const { execFile } = require('child_process');

const DEFAULT_HOSTS = 'github.com,api.github.com,raw.githubusercontent.com,docs.github.com,en.wikipedia.org,id.wikipedia.org';
const PROBES = [
    { name: 'internet (generate_204)', url: 'https://www.google.com/generate_204' },
    { name: 'GitHub', url: 'https://api.github.com/' },
    { name: 'Gemini API', url: 'https://generativelanguage.googleapis.com/' }
];

function isPrivateIp(ip) {
    if (net.isIPv4(ip)) {
        const [a, b] = ip.split('.').map(Number);
        return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) ||
            (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
            (a === 100 && b >= 64 && b <= 127) || a >= 224;
    }
    if (net.isIPv6(ip)) {
        const s = ip.toLowerCase();
        if (s === '::1' || s === '::') return true;
        if (s.startsWith('::ffff:')) return isPrivateIp(s.slice(7));
        return /^f[cd]/.test(s) || /^fe[89ab]/.test(s);
    }
    return true;
}

module.exports = function createWebTools({
    env = (k, d) => (process.env[k] === undefined || process.env[k] === '') ? d : process.env[k],
    lookup = (h) => dns.lookup(h, { all: true }),
    fetchImpl = (...a) => fetch(...a),
    rootDir = path.join(__dirname, '..', '..')
} = {}) {
    const enabled = () => !/^(false|0|no|off)$/i.test(String(env('WEB_FETCH_ENABLED', 'true')).trim());
    const hosts = () => new Set(String(env('WEB_FETCH_ALLOWED_HOSTS', DEFAULT_HOSTS))
        .split(',').map(s => s.trim().toLowerCase()).filter(Boolean));
    const mode = () => {
        const m = String(env('WEB_FETCH_MODE', 'confirm')).trim().toLowerCase();
        return ['confirm', 'strict', 'open'].includes(m) ? m : 'confirm';
    };
    const maxBytes = () => Math.max(1024, Number(env('WEB_FETCH_MAX_KB', '200')) * 1024 || 204800);
    const timeoutMs = () => Math.max(1000, Number(env('WEB_FETCH_TIMEOUT_S', '15')) * 1000 || 15000);

    function err(code, message, status = 400) { return Object.assign(new Error(message), { code, status }); }

    function parseUrl(raw) {
        let u;
        try { u = new URL(String(raw)); } catch { throw err('INVALID_URL', 'URL tidak valid.'); }
        if (u.protocol !== 'https:') throw err('INVALID_URL', 'Hanya https yang diizinkan.');
        if (u.username || u.password) throw err('INVALID_URL', 'URL tidak boleh berisi kredensial.');
        if (u.port && u.port !== '443') throw err('INVALID_URL', 'Hanya port 443 yang diizinkan.');
        if (net.isIP(u.hostname.replace(/^\[|\]$/g, ''))) throw err('HOST_NOT_ALLOWED', 'Alamat IP langsung tidak diizinkan.', 403);
        return u;
    }

    const isAllowedHost = host => hosts().has(String(host).toLowerCase());

    // Keputusan kebijakan untuk skill: auto | confirm | deny
    function decide(raw) {
        const u = parseUrl(raw);
        if (isAllowedHost(u.hostname)) return { mode: 'auto', host: u.hostname };
        const m = mode();
        if (m === 'open') return { mode: 'auto', host: u.hostname };
        if (m === 'strict') return { mode: 'deny', host: u.hostname, reason: `Host "${u.hostname}" tidak ada di WEB_FETCH_ALLOWED_HOSTS dan WEB_FETCH_MODE=strict.` };
        return { mode: 'confirm', host: u.hostname };
    }

    async function checkUrl(raw, { allowAny = false } = {}) {
        const u = parseUrl(raw);
        const host = u.hostname.toLowerCase();
        if (!allowAny && !isAllowedHost(host) && mode() !== 'open')
            throw err('HOST_NOT_ALLOWED', `Host "${host}" tidak ada di WEB_FETCH_ALLOWED_HOSTS (${[...hosts()].join(', ')}).`, 403);
        let addrs;
        try { addrs = await lookup(host); } catch { throw err('DNS_FAILED', `Gagal resolve DNS ${host}. Periksa koneksi internet server.`, 502); }
        if (!addrs.length || addrs.some(a => isPrivateIp(a.address)))
            throw err('HOST_NOT_ALLOWED', 'Host mengarah ke alamat privat/lokal; ditolak.', 403);
        return u;
    }

    async function readLimited(res, limit) {
        const reader = res.body && res.body.getReader ? res.body.getReader() : null;
        if (!reader) return { text: (await res.text()).slice(0, limit), truncated: false };
        const chunks = []; let size = 0, truncated = false;
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.length;
            if (size > limit) { chunks.push(value.slice(0, value.length - (size - limit))); truncated = true; try { await reader.cancel(); } catch { } break; }
            chunks.push(value);
        }
        return { text: Buffer.concat(chunks.map(c => Buffer.from(c))).toString('utf8'), truncated };
    }

    // HTML dijadikan teks polos agar hemat token dan skrip/gaya tidak ikut terbaca model.
    function htmlToText(html) {
        return String(html)
            .replace(/<(script|style|noscript|svg|template)[\s\S]*?<\/\1>/gi, ' ')
            .replace(/<!--[\s\S]*?-->/g, ' ')
            .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr)\s*\/?>/gi, '\n')
            .replace(/<[^>]+>/g, ' ')
            .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
            .replace(/[ \t\f\v]+/g, ' ').replace(/\n\s*\n+/g, '\n\n').trim();
    }

    async function fetchText(rawUrl, { signal, allowAny = false } = {}) {
        if (!enabled()) throw err('FEATURE_DISABLED', 'Akses web dinonaktifkan (WEB_FETCH_ENABLED=false).', 403);
        let url = await checkUrl(rawUrl, { allowAny });
        for (let hop = 0; hop <= 3; hop++) {
            const ac = new AbortController();
            const timer = setTimeout(() => ac.abort(), timeoutMs());
            if (signal) signal.addEventListener('abort', () => ac.abort(), { once: true });
            let res;
            try {
                res = await fetchImpl(url.href, {
                    redirect: 'manual', signal: ac.signal,
                    headers: { 'User-Agent': 'NodelixcoreOS-agent', 'Accept': 'text/html, text/*, application/json, application/vnd.github+json' }
                });
            } catch (e) {
                throw err('NETWORK', 'Gagal menghubungi server: ' + (e && e.name === 'AbortError' ? 'timeout' : (e && e.message) || 'error jaringan'), 502);
            } finally { clearTimeout(timer); }
            if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
                // Redirect ke host lain tetap melewati aturan yang sama (allowAny hanya bila sudah dikonfirmasi).
                url = await checkUrl(new URL(res.headers.get('location'), url).href, { allowAny });
                continue;
            }
            const ct = String(res.headers.get('content-type') || '').toLowerCase();
            if (ct && !/^(text\/|application\/(json|xml|xhtml|vnd\.github))/.test(ct)) throw err('UNSUPPORTED_TYPE', `Tipe konten tidak didukung: ${ct.split(';')[0]}`, 415);
            const { text, truncated } = await readLimited(res, maxBytes());
            const isHtml = /html/.test(ct) || /^\s*<(!doctype|html)/i.test(text);
            const body = (isHtml ? htmlToText(text) : text).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
            return { url: url.href, http_status: res.status, content_type: ct.split(';')[0], truncated, untrusted_content: body.slice(0, maxBytes()) };
        }
        throw err('TOO_MANY_REDIRECTS', 'Terlalu banyak redirect.', 502);
    }

    // Uji jangkauan ke beberapa host tetap (bukan URL dari model).
    async function probe({ signal } = {}) {
        const out = [];
        for (const p of PROBES) {
            const t0 = Date.now();
            const ac = new AbortController();
            const timer = setTimeout(() => ac.abort(), 6000);
            if (signal) signal.addEventListener('abort', () => ac.abort(), { once: true });
            try {
                const res = await fetchImpl(p.url, { method: 'GET', redirect: 'manual', signal: ac.signal, headers: { 'User-Agent': 'NodelixcoreOS-agent' } });
                out.push({ target: p.name, reachable: true, http_status: res.status, ms: Date.now() - t0 });
                try { if (res.body && res.body.cancel) await res.body.cancel(); } catch { }
            } catch (e) {
                out.push({ target: p.name, reachable: false, error: e && e.name === 'AbortError' ? 'timeout' : String((e && e.cause && e.cause.code) || (e && e.message) || 'error'), ms: Date.now() - t0 });
            } finally { clearTimeout(timer); }
        }
        return { internet_ok: out.some(o => o.reachable), checks: out };
    }

    // Info repo: URL dari .env + remote git lokal (execFile tanpa shell, argumen tetap).
    function git(args) {
        return new Promise(resolve => {
            execFile('git', args, { cwd: rootDir, timeout: 8000, windowsHide: true }, (e, out) => resolve(e ? null : String(out).trim()));
        });
    }
    async function repoInfo() {
        const configured = String(env('UPDATE_REPO_URL', '') || '').trim() ||
            (env('UPDATE_REPO', '') ? `https://github.com/${env('UPDATE_REPO', '')}` : '');
        const remote = await git(['remote', 'get-url', 'origin']);
        const head = await git(['rev-parse', '--short', 'HEAD']);
        const branch = await git(['rev-parse', '--abbrev-ref', 'HEAD']);
        return {
            configured_repo_url: configured || null,
            git_remote_origin: remote ? remote.replace(/\/\/[^@/]+@/, '//***@') : null,   // sembunyikan token di URL
            git_commit: head, git_branch: branch,
            is_git_repo: !!head, project_dir: rootDir
        };
    }

    return { enabled, mode, hosts: () => [...hosts()], isAllowedHost, decide, checkUrl, fetchText, probe, repoInfo, htmlToText, isPrivateIp };
};
