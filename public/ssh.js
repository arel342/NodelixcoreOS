// Kartu SSH di tab Pengaturan: saklar ON/OFF + perintah siap-salin (Tailscale / WiFi sama / terowongan).
// Login SSH memakai username & password dashboard (diatur server). Semua data dari server
// dimasukkan lewat textContent (bukan innerHTML), jadi aman dari injeksi HTML.
const sshUi = { info: null, busy: false };
const $ss = id => document.getElementById(id);

async function sshApi(url, body) {
    const r = await fetch(url, body === undefined ? undefined : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    let j = {};
    try { j = await r.json(); } catch (e) { }
    if (r.status === 401) { const e = new Error(t('term.sessionEnd')); e.status = 401; throw e; }
    if (!r.ok) { const e = new Error(j.error || ('HTTP ' + r.status)); e.status = r.status; throw e; }
    return j;
}

async function loadSsh() {
    try { sshUi.info = await sshApi('/api/ssh/info'); } catch (e) { if (window.uiToast && e.status !== 401) uiToast(e.message, 'error'); }
    sshRender();
}

function sshCopy(text, btn) {
    const done = () => { const old = btn.textContent; btn.textContent = t('ssh.copied'); setTimeout(() => { btn.textContent = t('ssh.copy'); }, 1200); };
    if (navigator.clipboard && window.isSecureContext) { navigator.clipboard.writeText(text).then(done, () => { }); return; }
    // HTTP lewat IP Tailscale/LAN bukan secure context: pakai cara lama.
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); done(); } catch (e) { }
    ta.remove();
}

function sshRow(label, cmd) {
    const row = document.createElement('div'); row.className = 'ssh-row';
    const l = document.createElement('div'); l.className = 'l'; l.textContent = label;
    const box = document.createElement('div'); box.className = 'ssh-cmd';
    const code = document.createElement('code'); code.textContent = cmd;
    const b = document.createElement('button'); b.type = 'button'; b.textContent = t('ssh.copy');
    b.addEventListener('click', () => sshCopy(cmd, b));
    box.append(code, b); row.append(l, box);
    return row;
}

function sshKv(box, k, v) {
    const a = document.createElement('span'); a.className = 'k'; a.textContent = k;
    const b = document.createElement('span'); b.className = 'v'; b.textContent = v;
    box.append(a, b);
}

function sshRender() {
    const sw = $ss('ssh-switch');
    if (!sw) return;
    const i = sshUi.info;
    const on = !!(i && i.enabled);
    sw.setAttribute('aria-checked', on ? 'true' : 'false');
    sw.setAttribute('aria-label', t('ssh.switch')); sw.title = t('ssh.switch');
    $ss('ssh-body').hidden = !on;
    $ss('ssh-offmsg').hidden = on;
    if (!i || !on) return;

    const st = $ss('ssh-state'); st.textContent = '';
    const dot = document.createElement('span'); dot.className = 'ssh-dot ' + (i.running ? 'on' : 'err');
    const txt = document.createElement('span');
    txt.textContent = i.running ? t('ssh.running', { port: i.port }) : t('ssh.stopped') + (i.error ? ' — ' + i.error : '');
    st.append(dot, txt);

    const kv = $ss('ssh-kv'); kv.textContent = '';
    sshKv(kv, t('ssh.user'), i.user);
    sshKv(kv, t('ssh.pass'), t('ssh.passVal'));
    if (i.fingerprint) sshKv(kv, t('ssh.fp'), i.fingerprint);
    if (i.running) sshKv(kv, '', t('ssh.sessions', { n: (i.sessions || []).length }));
    if (i.running) sshKv(kv, '', t(i.pty === 'line' ? 'ssh.ptyLine' : 'ssh.pty'));

    const box = $ss('ssh-cmds'); box.textContent = '';
    if (!i.ssh2) {
        const p = document.createElement('p'); p.className = 'dr-hint'; p.textContent = t('ssh.missingDep'); box.appendChild(p);
        return;
    }
    const ts = i.tailscale || i.tailscaleMagicDns;
    if (ts) { box.appendChild(sshRow(t('ssh.viaTs'), ts.ssh)); box.appendChild(sshRow(t('ssh.tunnel'), ts.tunnel)); }
    else { const p = document.createElement('p'); p.className = 'dr-hint'; p.textContent = t('ssh.noTs'); box.appendChild(p); }
    if (i.lan) box.appendChild(sshRow(t('ssh.viaLan'), i.lan.ssh));
}

async function sshToggle() {
    if (sshUi.busy) return;
    sshUi.busy = true;
    const want = !(sshUi.info && sshUi.info.enabled);
    try {
        const j = await sshApi('/api/ssh/enabled', { enabled: want });
        sshUi.info = j.info;
        if (window.uiToast) uiToast(j.message, 'ok');
    } catch (e) {
        if (window.uiToast) uiToast(e.message || t('ssh.toggleFail'), 'error');
        await loadSsh();
    }
    sshUi.busy = false;
    sshRender();
}
