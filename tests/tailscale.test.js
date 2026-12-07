// Test modul Tailscale: status harus melaporkan IPv4 (bukan IPv6) agar dashboard dapat
// dijangkau dari klien Tailnet. `TailscaleIPs` sering berurutan IPv6 lebih dulu; sebelumnya
// modul mengambil elemen pertama (bisa IPv6 yang tidak terrouting langsung).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nlx-tailscale-'));
const bin = path.join(tmpDir, 'tailscale');
// TailscaleIPs sengaja diurutkan IPv6 lebih dulu untuk memverifikasi modul memilih IPv4.
fs.writeFileSync(bin, [
    '#!/bin/sh',
    'if [ "$1" = "status" ] && [ "$2" = "--json" ]; then',
    '  printf \'{"BackendState":"Running","Self":{"TailscaleIPs":["fd7a:115c:a1e9::1","100.64.0.1"],"DNSName":"node.tailnet.ts.net.","Online":true}}\'',
    '  exit 0',
    'fi',
    'if [ "$1" = "ip" ] && [ "$2" = "-4" ]; then',
    '  printf \'100.64.0.1\'',
    '  exit 0',
    'fi',
    'exit 1',
    ''
].join('\n'));
fs.chmodSync(bin, 0o755);
process.env.PATH = tmpDir + path.delimiter + process.env.PATH;

const ts = require('../system/tailscale');

test('tailscaleStatus memilih IPv4 dari TailscaleIPs, bukan IPv6', async () => {
    const s = await ts.tailscaleStatus();
    assert.equal(s.ok, true);
    assert.equal(s.tailscaleIp, '100.64.0.1', 'IP yang dilaporkan harus IPv4 (bukan IPv6)');
    assert.notEqual(s.tailscaleIp, 'fd7a:115c:a1e9::1');
    assert.equal(s.online, true);
    assert.equal(s.dnsName, 'node.tailnet.ts.net.');
    assert.equal(s.backendState, 'Running');
});

test('tailscaleIp mengembalikan IPv4 kanonik via "tailscale ip -4"', async () => {
    const ip = await ts.tailscaleIp();
    assert.equal(ip, '100.64.0.1');
});

test('mode aplikasi Tailscale Android memakai IP manual tanpa memanggil CLI', async () => {
    const env = { TAILSCALE_IP: '100.64.0.9' };
    const status = await ts.tailscaleStatus(env);
    assert.equal(status.ok, true);
    assert.equal(status.tailscaleIp, '100.64.0.9');
    assert.equal(status.online, null, 'status VPN tidak boleh dikarang dari proses Termux');
    assert.equal(status.source, 'TAILSCALE_IP');
    assert.equal(await ts.tailscaleIp(env), '100.64.0.9');
    assert.equal(ts.validIpv4('100.64.0.9'), true);
    assert.equal(ts.validIpv4('999.64.0.9'), false);
});

test('tailscaleOrigin memakai TAILSCALE_IP/PORT bila ditetapkan', () => {
    assert.equal(ts.tailscaleOrigin({ TAILSCALE_IP: '100.64.0.1', TAILSCALE_PORT: '3000' }), 'http://100.64.0.1:3000');
    assert.equal(ts.tailscaleOrigin({ TAILSCALE_ORIGIN: 'http://100.64.0.1:3000' }), 'http://100.64.0.1:3000');
    assert.equal(ts.tailscaleOrigin({}), null);
});

test.after(() => {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { }
});
