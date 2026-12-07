// Tab "Remote Screen" (NRS): lihat + kontrol layar HP server dari dashboard.
// Signaling lewat WebSocket dashboard (pesan 'nrs.*'); video WebRTC langsung browser <-> HP
// (H.264, DTLS-SRTP), TIDAK lewat Node.js. Protokol: docs/NRS.md.
// Semua teks lewat t() supaya mengikuti bahasa yang dipilih di Pengaturan.
const rs = {
    v: null,               // status terakhir dari server (/api/nrs/status atau WS {type:'NRS'})
    sess: 'idle',          // idle | requesting | pending | accepted | live
    role: 'ADMIN', size: null, perf: null, st: null,
    pc: null, queue: [], remoteIceQueue: [], offerSent: false, last: null,
    endReason: null, note: null, startedHere: false,
    pair: null, timer: null, saveT: null,
    down: null, textBuf: '', textT: null, wheelAt: 0, ready: false
};
const $r = id => document.getElementById(id);
const rsEsc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const rsSend = o => { if (typeof ws !== 'undefined' && ws && ws.readyState === 1) { ws.send(JSON.stringify(o)); return true; } return false; };

async function rsApi(method, url, body) {
    try {
        const r = await fetch(url, { method, headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
        const j = await r.json().catch(() => ({}));
        if (!r.ok || j.success === false) { if (window.uiToast) uiToast(j.error || j.message || t('nrs.err.generic'), 'error'); return null; }
        return j;
    } catch (e) { if (window.uiToast) uiToast(t('nrs.err.generic'), 'error'); return null; }
}

const reasonText = r => {
    const base = String(r || '').split(':')[0];
    const key = 'nrs.reason.' + base;
    const txt = t(key);
    return txt === key ? t('nrs.reason.unknown', { r: String(r || '?').slice(0, 40) }) : txt;
};
const errText = c => { const key = 'nrs.err.' + c; const txt = t(key); return txt === key ? t('nrs.err.generic') : txt; };

// ---------------------------------------------------------------- status dari server
function nrsFromServer(view) {
    rs.v = view;
    const s = view && view.session;
    if (rs.sess !== 'idle') {
        if (!s) nrsTeardown(null);                                   // sesi sudah tidak ada di server
        else if (!s.viewerAttached) rsSend({ type: 'nrs.open' });    // WS dashboard tersambung ulang: ambil alih sesi
    }
    nrsRender();
}

async function nrsLoad() {
    const j = await rsApi('GET', '/api/nrs/status');
    if (j) { rs.v = j; nrsRender(); }
}

// ---------------------------------------------------------------- pesan realtime
function nrsMessage(m) {
    switch (m.type) {
        case 'nrs.state':
            if (m.state === 'requesting' || m.state === 'pending') { rs.sess = m.state; rs.note = null; }
            else if (m.state === 'agent_disconnected') rs.note = 'nrs.stAgentLost';
            else if (m.state === 'agent_reconnected') rs.note = null;
            break;
        case 'nrs.accepted':
            rs.role = m.role; rs.size = { w: m.width, h: m.height };
            rs.sess = 'accepted'; rs.note = null;
            nrsPeer(m.iceServers);
            break;
        case 'nrs.answer':
            if (rs.pc && m.sdp) {
                const pc = rs.pc;
                pc.setRemoteDescription({ type: 'answer', sdp: m.sdp }).then(async () => {
                    // Trickle ICE can arrive before setRemoteDescription resolves. Flush in order.
                    if (rs.pc !== pc) return;
                    const pending = rs.remoteIceQueue.splice(0);
                    for (const candidate of pending) {
                        try { await pc.addIceCandidate(candidate); }
                        catch (e) { console.warn('NRS: queued ICE candidate rejected', e); }
                    }
                }).catch(e => {
                    console.warn('NRS: remote SDP answer rejected', e);
                    rs.note = 'nrs.stFailed'; nrsRender();
                });
            }
            break;
        case 'nrs.ice':
            if (rs.pc && m.candidate) {
                const candidate = { candidate: m.candidate, sdpMid: m.sdpMid, sdpMLineIndex: m.sdpMLineIndex };
                if (!rs.pc.remoteDescription) {
                    // Keep early remote candidates; dropping them can leave ICE with no pair.
                    if (rs.remoteIceQueue.length < 128) rs.remoteIceQueue.push(candidate);
                } else {
                    rs.pc.addIceCandidate(candidate).catch(e => console.warn('NRS: ICE candidate rejected', e));
                }
            }
            break;
        case 'nrs.perf': rs.perf = m; break;
        case 'nrs.ended': {
            const was = rs.startedHere || rs.sess !== 'idle';
            nrsTeardown(m.reason);
            if (was && window.uiToast) uiToast(reasonText(m.reason), m.accepted ? 'warn' : 'error');
            break;
        }
        case 'nrs.error':
            if (rs.sess === 'requesting') { rs.sess = 'idle'; rs.startedHere = false; }
            if (window.uiToast) uiToast(errText(m.code), 'error');
            break;
        default: break;
    }
    nrsRender();
}

// ---------------------------------------------------------------- WebRTC (browser = offerer, recvonly H.264)
function h264Codecs() {
    try {
        const caps = RTCRtpReceiver.getCapabilities('video');
        if (!caps) return [];
        const h = caps.codecs.filter(c => /h264/i.test(c.mimeType));
        // Utamakan Constrained Baseline / packetization-mode=1: paling cocok dengan encoder hardware HP.
        const score = c => (/profile-level-id=42/i.test(c.sdpFmtpLine || '') ? 2 : 0) + (/packetization-mode=1/.test(c.sdpFmtpLine || '') ? 1 : 0);
        return h.sort((a, b) => score(b) - score(a));
    } catch (e) { return []; }
}

async function nrsPeer(ice) {
    nrsClosePc();
    const pc = new RTCPeerConnection({ iceServers: Array.isArray(ice) ? ice : [] });
    rs.pc = pc; rs.queue = []; rs.remoteIceQueue = []; rs.offerSent = false;
    const tr = pc.addTransceiver('video', { direction: 'recvonly' });
    const codecs = h264Codecs();
    if (!codecs.length) { rs.note = 'nrs.err.noH264Browser'; nrsStop(); return; }
    try { tr.setCodecPreferences(codecs); } catch (e) { }
    pc.ontrack = e => {
        const v = $r('rs-video');
        v.srcObject = e.streams && e.streams[0] ? e.streams[0] : new MediaStream([e.track]);
        v.play().catch(() => { });
    };
    pc.onicecandidate = e => {
        if (!e.candidate || !e.candidate.candidate) return;
        const msg = { type: 'nrs.ice', candidate: e.candidate.candidate, sdpMid: e.candidate.sdpMid, sdpMLineIndex: e.candidate.sdpMLineIndex };
        if (rs.offerSent) rsSend(msg); else rs.queue.push(msg);
    };
    pc.onconnectionstatechange = () => {
        if (rs.pc !== pc) return;
        const s = pc.connectionState;
        rsSend({ type: 'nrs.media', state: s });
        if (s === 'connected') { rs.sess = 'live'; rs.note = null; nrsFocus(); }
        else if (s === 'failed') rs.note = 'nrs.stFailed';
        nrsRender();
    };
    try {
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        rsSend({ type: 'nrs.offer', sdp: pc.localDescription.sdp });
        rs.offerSent = true;
        rs.queue.splice(0).forEach(rsSend);
        rsSend({ type: 'nrs.media', state: 'connecting' });
    } catch (e) { rs.note = 'nrs.stFailed'; nrsRender(); }
}

function nrsClosePc() {
    if (rs.pc) { try { rs.pc.close(); } catch (e) { } rs.pc = null; }
    rs.remoteIceQueue = [];
    const v = $r('rs-video');
    if (v) { try { v.srcObject = null; } catch (e) { } }
    rs.st = null; rs.last = null;
}

function nrsTeardown(reason) {
    nrsClosePc();
    rs.sess = 'idle'; rs.startedHere = false; rs.size = null; rs.perf = null;
    rs.endReason = reason || null; rs.note = null;
    if (document.fullscreenElement) { try { document.exitFullscreen(); } catch (e) { } }
}

// Statistik penerima (FPS, bitrate, resolusi, RTT, packet loss) tiap detik selama ada koneksi.
async function nrsStats() {
    const pc = rs.pc;
    if (!pc) return;
    try {
        const rep = await pc.getStats();
        let inb = null, pair = null;
        rep.forEach(s => {
            if (s.type === 'inbound-rtp' && (s.kind === 'video' || s.mediaType === 'video')) inb = s;
            if (s.type === 'candidate-pair' && (s.selected || (s.nominated && s.state === 'succeeded'))) pair = s;
        });
        if (!inb) return;
        const now = performance.now();
        let mbps = null;
        if (rs.last && now > rs.last.t) mbps = (inb.bytesReceived - rs.last.b) * 8 / ((now - rs.last.t) / 1000) / 1e6;
        rs.last = { t: now, b: inb.bytesReceived };
        const total = (inb.packetsReceived || 0) + (inb.packetsLost || 0);
        rs.st = {
            fps: inb.framesPerSecond != null ? Math.round(inb.framesPerSecond) : null,
            w: inb.frameWidth || null, h: inb.frameHeight || null,
            mbps: mbps != null && mbps >= 0 ? mbps : null,
            rtt: pair && pair.currentRoundTripTime != null ? pair.currentRoundTripTime * 1000 : null,
            loss: total > 0 ? (inb.packetsLost || 0) / total * 100 : 0
        };
    } catch (e) { }
}

// ---------------------------------------------------------------- aksi pengguna
function nrsStart() {
    if (!window.RTCPeerConnection || !h264Codecs().length) { if (window.uiToast) uiToast(t('nrs.err.noH264Browser'), 'error'); return; }
    rs.startedHere = true; rs.endReason = null; rs.sess = 'requesting';
    const view = $r('rs-mode').value === 'view';
    if (!rsSend({ type: 'nrs.open', role: view ? 'VIEW' : 'ADMIN' })) { rs.sess = 'idle'; rs.startedHere = false; if (window.uiToast) uiToast(t('nrs.err.generic'), 'error'); }
    nrsRender();
}
function nrsResume() { rs.startedHere = true; rs.sess = 'requesting'; rsSend({ type: 'nrs.open' }); nrsRender(); }
function nrsStop() { rsSend({ type: 'nrs.close' }); nrsTeardown('ended_by_viewer'); nrsRender(); }
function nrsReset() { nrsClosePc(); rs.sess = 'idle'; rs.startedHere = false; rs.v = null; clearInterval(rs.timer); rs.timer = null; }

async function nrsToggle() {
    const on = !(rs.v && rs.v.enabled);
    const ok = await uiConfirm(t(on ? 'nrs.confirmOn' : 'nrs.confirmOff'), { danger: !on });
    if (!ok) return;
    const j = await rsApi('POST', '/api/nrs/enabled', { enabled: on });
    if (j) { rs.v = j; if (!on && rs.sess !== 'idle') nrsTeardown('service_disabled'); nrsRender(); }
}

function nrsSettingChanged(src) {
    if (src === 'strip') $r('rs-q2').value = $r('rs-q1').value; else $r('rs-q1').value = $r('rs-q2').value;
    clearTimeout(rs.saveT);
    rs.saveT = setTimeout(async () => {
        const j = await rsApi('POST', '/api/nrs/settings', {
            quality: $r('rs-q2').value, fps: Number($r('rs-fps').value), res: Number($r('rs-resn').value), optimize: $r('rs-opt').checked
        });
        if (j) { rs.v = j; nrsRender(); }
    }, 250);
}

async function nrsPair() {
    const j = await rsApi('POST', '/api/nrs/pairing');
    if (!j) return;
    rs.pair = { code: j.code, expiresAt: j.expiresAt };
    nrsRender();
}
async function nrsPairCancel() { await rsApi('DELETE', '/api/nrs/pairing'); rs.pair = null; nrsRender(); }

async function nrsDevAction(kind, id) {
    const d = rs.v && rs.v.devices.find(x => x.deviceId === id);
    if (!d) return;
    const name = d.name || id.slice(0, 8);
    if (!await uiConfirm(t(kind === 'revoke' ? 'nrs.revokeMsg' : 'nrs.deleteMsg', { name }), { danger: true })) return;
    const j = kind === 'revoke' ? await rsApi('POST', '/api/nrs/devices/' + encodeURIComponent(id) + '/revoke') : await rsApi('DELETE', '/api/nrs/devices/' + encodeURIComponent(id));
    if (j) { rs.v = j; nrsRender(); }
}

function nrsCopy(text) {
    const done = () => { if (window.uiToast) uiToast(t('nrs.copied'), 'ok'); };
    // Dashboard biasanya HTTP di LAN (bukan secure context): navigator.clipboard tidak tersedia.
    if (navigator.clipboard && window.isSecureContext) { navigator.clipboard.writeText(text).then(done, () => { }); return; }
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); done(); } catch (e) { }
    ta.remove();
}

async function nrsAudit() {
    const j = await rsApi('GET', '/api/nrs/audit?limit=40');
    const el = $r('rs-auditlist');
    if (!j || !el) return;
    el.innerHTML = j.rows.length ? j.rows.map(r => {
        const { t: ts, ev, ...rest } = r;
        return `<div>${rsEsc(new Date(ts).toLocaleString())} · <b>${rsEsc(ev)}</b> ${rsEsc(Object.entries(rest).map(([k, v]) => k + '=' + v).join(' '))}</div>`;
    }).join('') : `<div>${rsEsc(t('nrs.auditEmpty'))}</div>`;
}

function nrsFullscreen() {
    const st = $r('rs-stage');
    if (document.fullscreenElement) { document.exitFullscreen(); return; }
    (st.requestFullscreen || st.webkitRequestFullscreen || (() => { })).call(st);
}

// ---------------------------------------------------------------- input (tap, geser, scroll, teks, tombol)
const rsCanCtl = () => (rs.sess === 'live' || rs.sess === 'accepted') && rs.role !== 'VIEW';
const nrsFocus = () => { const s = $r('rs-stage'); if (s) s.focus({ preventScroll: true }); };
function rsInput(o) { return rsSend({ type: 'nrs.input', ...o }); }
function nrsKey(k) { if (rsCanCtl()) { rsFlushText(); rsInput({ action: 'key', key: k }); } }

// Area gambar sebenarnya di dalam <video> (object-fit: contain menyisakan pita hitam).
function rsRect() {
    const v = $r('rs-video'), r = v.getBoundingClientRect();
    if (!v.videoWidth || !v.videoHeight) return null;
    const k = Math.min(r.width / v.videoWidth, r.height / v.videoHeight), w = v.videoWidth * k, h = v.videoHeight * k;
    return { x: r.left + (r.width - w) / 2, y: r.top + (r.height - h) / 2, w, h };
}
const rsClamp = n => Math.max(0, Math.min(1, n));
function rsPoint(e, strict) {
    const c = rsRect();
    if (!c) return null;
    const x = (e.clientX - c.x) / c.w, y = (e.clientY - c.y) / c.h;
    if (strict && (x < 0 || x > 1 || y < 0 || y > 1)) return null;
    return { x: rsClamp(x), y: rsClamp(y) };
}

function rsFlushText() {
    clearTimeout(rs.textT); rs.textT = null;
    if (rs.textBuf) { rsInput({ action: 'text', text: rs.textBuf.slice(0, 256) }); rs.textBuf = ''; }
}

function nrsInitInput() {
    const st = $r('rs-stage');
    st.addEventListener('pointerdown', e => {
        if (!rsCanCtl() || (e.pointerType === 'mouse' && e.button !== 0)) return;
        const p = rsPoint(e, true);
        nrsFocus();
        if (!p) return;
        rs.down = { p, t: performance.now(), x: e.clientX, y: e.clientY, id: e.pointerId };
        try { st.setPointerCapture(e.pointerId); } catch (err) { }
        e.preventDefault();
    });
    st.addEventListener('pointerup', e => {
        const d = rs.down;
        if (!d || d.id !== e.pointerId) return;
        rs.down = null;
        if (!rsCanCtl()) return;
        const q = rsPoint(e, false) || d.p;
        const dt = performance.now() - d.t, dist = Math.hypot(e.clientX - d.x, e.clientY - d.y);
        rsFlushText();
        if (dist < 12) rsInput({ action: dt >= 600 ? 'long_press' : 'tap', x: d.p.x, y: d.p.y });
        else rsInput({ action: 'swipe', x: d.p.x, y: d.p.y, x2: q.x, y2: q.y, durationMs: Math.round(Math.max(50, Math.min(2000, dt))) });
    });
    st.addEventListener('pointercancel', () => { rs.down = null; });
    st.addEventListener('wheel', e => {
        if (!rsCanCtl()) return;
        e.preventDefault();
        const now = performance.now();
        if (now - rs.wheelAt < 300) return;
        rs.wheelAt = now;
        const dir = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? (e.deltaY > 0 ? 'down' : 'up') : (e.deltaX > 0 ? 'right' : 'left');
        rsInput({ action: 'scroll', dir });
    }, { passive: false });
    st.addEventListener('contextmenu', e => { if (rs.sess !== 'idle') e.preventDefault(); });

    const SPECIAL = { Backspace: 'delete', Enter: 'enter', Tab: 'tab', ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right', Escape: 'back', Home: 'home' };
    st.addEventListener('keydown', e => {
        if (!rsCanCtl() || e.ctrlKey || e.metaKey || e.altKey) return;
        if (SPECIAL[e.key]) { e.preventDefault(); nrsKey(SPECIAL[e.key]); return; }
        if (e.key.length === 1) {
            e.preventDefault();
            rs.textBuf += e.key;
            if (rs.textBuf.length >= 200) rsFlushText();
            else if (!rs.textT) rs.textT = setTimeout(rsFlushText, 120);   // gabung ketikan cepat (rate limit Agent 30/dtk)
        }
    });
    st.addEventListener('paste', e => {
        if (!rsCanCtl()) return;
        const txt = (e.clipboardData && e.clipboardData.getData('text')) || '';
        e.preventDefault();
        rsFlushText();
        for (let i = 0; i < txt.length && i < 1024; i += 256) rsInput({ action: 'text', text: txt.slice(i, i + 256) });
    });
    document.addEventListener('fullscreenchange', () => {
        const b = $r('rs-fsbtn');
        if (b) b.querySelector('span').textContent = t(document.fullscreenElement ? 'nrs.exitFs' : 'nrs.fullscreen');
    });
}

// ---------------------------------------------------------------- tampilan
function nrsPrimary() {
    const list = (rs.v && rs.v.devices) || [];
    return list.find(d => d.online && !d.revoked) || list.find(d => !d.revoked) || list[0] || null;
}

function nrsRender() {
    if (!$r('rs-stage')) return;
    const v = rs.v;
    const enabled = !!(v && v.enabled);
    const dev = nrsPrimary();
    const online = !!(dev && dev.online);
    const idle = rs.sess === 'idle';

    // judul: ON/OFF
    $r('rs-pill').classList.toggle('off', !enabled);
    $r('rs-pill-t').textContent = t(enabled ? 'nrs.on' : 'nrs.off');
    $r('rs-power').classList.toggle('on', !enabled);
    $r('rs-power-t').textContent = t(enabled ? 'nrs.btnOff' : 'nrs.btnOn');

    // lencana sidebar
    const dot = $r('nrs-dot');
    if (dot) { dot.style.display = enabled && online ? 'inline-block' : 'none'; dot.classList.toggle('live', !idle); dot.title = idle ? '' : t('nrs.live'); }

    // strip info
    const model = dev ? (dev.model ? dev.manufacturer ? dev.manufacturer + ' ' + dev.model : dev.model : dev.name) : '-';
    $r('rs-i-dev').textContent = dev ? (dev.name || model) : '-';
    const c = $r('rs-i-conn');
    c.textContent = !dev ? t('nrs.notPaired') : dev.revoked ? t('nrs.revokedS') : online ? t('nrs.connected') : t('nrs.offline');
    c.className = online ? 'ok' : (dev ? 'bad' : '');
    const st = rs.st;
    $r('rs-i-res').textContent = st && st.w ? `${st.w} × ${st.h}` : rs.size && rs.size.w ? `${rs.size.w} × ${rs.size.h}` : '-';
    $r('rs-i-fps').textContent = st && st.fps != null ? st.fps + ' FPS' : '-';
    $r('rs-i-br').textContent = st && st.mbps != null ? st.mbps.toFixed(1) + ' Mbps' : '-';

    // pengaturan (jangan menimpa kontrol yang sedang dipakai)
    if (v && v.settings) {
        const a = document.activeElement, s = v.settings;
        const set = (id, val) => { const el = $r(id); if (el && a !== el && String(el.value) !== String(val)) el.value = String(val); };
        set('rs-q1', s.quality); set('rs-q2', s.quality); set('rs-fps', s.fps); set('rs-resn', s.res);
        if (a !== $r('rs-opt')) $r('rs-opt').checked = !!s.optimize;
    }

    // panggung video + overlay
    const stage = $r('rs-stage');
    stage.classList.toggle('ctl', rsCanCtl());
    const ov = $r('rs-overlay'), msg = $r('rs-msg'), why = $r('rs-why'), start = $r('rs-start'), mode = $r('rs-mode'), spin = $r('rs-ovspin');
    const live = rs.sess === 'live' && !rs.note;
    ov.classList.toggle('hide', live);
    let text = '', showStart = false, showSpin = false, label = 'nrs.start';
    if (!live) {
        if (!idle) {
            showSpin = true;
            text = rs.note ? t(rs.note)
                : rs.sess === 'requesting' ? t('nrs.stRequesting')
                : rs.sess === 'pending' ? t('nrs.stPending') : t('nrs.stConnecting');
            if (rs.note === 'nrs.stFailed' || rs.note === 'nrs.err.noH264Browser') showSpin = false;
        } else if (!enabled) text = t('nrs.stDisabled');
        else if (!dev || dev.revoked) text = t('nrs.stNoAgent');
        else if (!online) text = t('nrs.stOffline');
        else if (dev.remoteDisabled) text = t('nrs.stPhoneOff');
        else if (v && v.session) { text = t('nrs.stResume'); showStart = true; label = 'nrs.resume'; }
        else { text = t('nrs.stReady'); showStart = true; }
    }
    msg.textContent = text;
    why.textContent = idle && rs.endReason ? reasonText(rs.endReason) : '';
    spin.style.display = showSpin ? 'block' : 'none';
    start.style.display = showStart ? '' : 'none';
    mode.style.display = showStart && label === 'nrs.start' ? '' : 'none';
    start.querySelector('span').textContent = t(label);
    start.onclick = label === 'nrs.resume' ? nrsResume : nrsStart;

    // tombol navigasi, hint, hentikan
    const ctl = rsCanCtl();
    const navT = [t('nrs.navBack'), t('nrs.navHome'), t('nrs.navRecents'), t('nrs.navNotif'), t('nrs.navWake')];
    document.querySelectorAll('#rs-nav button').forEach((b, i) => { b.disabled = !ctl; b.title = navT[i] || ''; });
    $r('rs-hint').textContent = t(!idle && rs.role === 'VIEW' ? 'nrs.hintView' : 'nrs.hint');
    $r('rs-stopbtn').disabled = idle;

    // status detail
    const net = $r('rs-d-net');
    const rtt = st && st.rtt != null ? st.rtt : rs.perf && rs.perf.rttMs != null ? rs.perf.rttMs : null;
    if (!live || (rtt == null && !st)) { net.textContent = '-'; net.className = ''; }
    else {
        const loss = st ? st.loss : 0;
        const lvl = (rtt != null && rtt > 200) || loss > 8 ? 'bad' : ((rtt != null && rtt > 80) || loss > 2 ? 'mid' : 'ok');
        net.textContent = t(lvl === 'ok' ? 'nrs.good' : lvl === 'mid' ? 'nrs.fair' : 'nrs.poor');
        net.className = lvl;
    }
    const sy = typeof sys !== 'undefined' ? sys.snap : null;
    $r('rs-d-cpu').textContent = sy && sy.cpu != null ? Math.round(sy.cpu) + '%' : '-';
    $r('rs-d-ram').textContent = sy && sy.ram && sy.ram.total ? ((sy.ram.total - sy.ram.used) / 1073741824).toFixed(1) + ' GB' : '-';
    const temp = rs.perf && rs.perf.tempC != null ? rs.perf.tempC : null;
    $r('rs-d-temp').textContent = temp != null ? Math.round(temp) + '°C' : '-';

    nrsRenderDevices();
}

function nrsRenderDevices() {
    const v = rs.v;
    if (!v) return;
    // TLS
    const tl = $r('rs-tls');
    const addr = v.tls && v.tls.ready ? `wss://${location.hostname}:${v.tls.port}` : '';
    tl.innerHTML = addr
        ? `${rsEsc(t('nrs.tlsOk', { port: v.tls.port }))} <span class="rs-addr">${rsEsc(addr)}</span> <button class="rs-btn ghost sm" data-copy="${rsEsc(addr)}"><i class="fa-regular fa-copy"></i> ${rsEsc(t('nrs.copy'))}</button>`
        : `<div class="rs-warn">${rsEsc(t('nrs.tlsMissing'))}</div>`;

    // daftar perangkat
    const fmt = ms => ms ? new Date(ms).toLocaleString() : '-';
    $r('rs-devlist').innerHTML = v.devices.length ? v.devices.map(d => {
        const tags = [
            d.hwH264 ? `<span class="rs-tag ok">${rsEsc(t('nrs.capH264'))}</span>` : '',
            d.accessibility ? `<span class="rs-tag ok">${rsEsc(t('nrs.capA11y'))}</span>` : '',
            d.root ? `<span class="rs-tag ok">${rsEsc(t('nrs.capRoot'))}</span>` : '',
            d.unattended ? `<span class="rs-tag">${rsEsc(t('nrs.capUnattended'))}</span>` : '',
            d.revoked ? `<span class="rs-tag bad">${rsEsc(t('nrs.revokedS'))}</span>` : `<span class="rs-tag ${d.online ? 'ok' : 'bad'}">${rsEsc(t(d.online ? 'nrs.connected' : 'nrs.offline'))}</span>`
        ].join('');
        const id = rsEsc(d.deviceId);
        return `<div class="rs-dev"><div><b>${rsEsc(d.name || d.model || d.deviceId.slice(0, 8))}</b> ${tags}<small>${rsEsc([d.manufacturer, d.model, d.sdk ? 'Android SDK ' + d.sdk : '', d.version ? 'NRS ' + d.version : ''].filter(Boolean).join(' · '))} · ${rsEsc(t('nrs.lastSeen', { t: fmt(d.lastSeen) }))}</small></div>
            <div style="display:flex;gap:8px">${d.revoked ? '' : `<button class="rs-btn ghost sm" data-dev="revoke" data-id="${id}">${rsEsc(t('nrs.revoke'))}</button>`}<button class="rs-btn red sm" data-dev="delete" data-id="${id}">${rsEsc(t('nrs.delete'))}</button></div></div>`;
    }).join('') : `<div class="rs-note">${rsEsc(t('nrs.noDevices'))}</div>`;

    // kode pairing + hitung mundur
    const box = $r('rs-pairbox');
    const left = rs.pair ? Math.max(0, Math.round((rs.pair.expiresAt - Date.now()) / 1000)) : 0;
    if (rs.pair && left <= 0) rs.pair = null;
    box.innerHTML = rs.pair
        ? `<div class="rs-pair"><div>${rsEsc(t('nrs.pairCode'))}</div><div class="rs-code">${rsEsc(rs.pair.code)}</div>
           <div style="font-size:13px;color:#47608a">${rsEsc(t('nrs.pairExpires', { s: left }))}</div>
           <div style="margin-top:8px;font-size:13px">${rsEsc(t('nrs.pairHelp'))}${addr ? `<br>${rsEsc(t('nrs.pairAddr'))}: <span class="rs-addr">${rsEsc(addr)}</span>` : ''}</div>
           <div style="margin-top:10px;display:flex;gap:8px;flex-wrap:wrap"><button class="rs-btn ghost sm" data-copy="${rsEsc(rs.pair.code)}"><i class="fa-regular fa-copy"></i> ${rsEsc(t('nrs.copy'))}</button><button class="rs-btn ghost sm" data-pair="cancel">${rsEsc(t('nrs.pairCancel'))}</button></div></div>`
        : '';
}

// ---------------------------------------------------------------- hidup/mati tab
function nrsOpen() {
    nrsLoad();
    nrsAudit();
    clearInterval(rs.timer);
    rs.timer = setInterval(async () => { if (rs.pc) await nrsStats(); nrsRender(); }, 1000);
}
function nrsClose() { clearInterval(rs.timer); rs.timer = null; }

document.addEventListener('DOMContentLoaded', () => {
    if (!$r('rs-stage')) return;
    nrsInitInput();
    $r('view-remote').addEventListener('click', e => {
        const b = e.target.closest('button');
        if (!b) return;
        if (b.dataset.copy) nrsCopy(b.dataset.copy);
        else if (b.dataset.dev) nrsDevAction(b.dataset.dev, b.dataset.id);
        else if (b.dataset.pair === 'cancel') nrsPairCancel();
    });
    // Status awal untuk lencana sidebar bisa datang dari WS ({type:'NRS'}); render kosong dulu.
    nrsRender();
});
