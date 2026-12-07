'use strict';
const { execFile } = require('child_process');
const path = require('path');
const fs = require('fs');

function validIpv4(value) {
    const parts = String(value || '').split('.');
    return parts.length === 4 && parts.every(x => /^\d{1,3}$/.test(x) && Number(x) >= 0 && Number(x) <= 255);
}

function findTailscaleBin() {
    const pathDirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
    for (const d of pathDirs) {
        const p = path.join(d, 'tailscale');
        if (fs.existsSync(p)) return p;
    }
    return 'tailscale';
}

function tailscaleStatus(envMap = process.env) {
    const configuredIp = String((envMap || {}).TAILSCALE_IP || '').trim();
    // Tailscale Android adalah VPN app, bukan CLI Termux. IP dapat diisi manual dari
    // halaman detail perangkat Tailscale; jangan memanggil CLI bila sudah dikonfigurasi.
    if (configuredIp && validIpv4(configuredIp)) {
        return Promise.resolve({ ok: true, online: null, backendState: 'manual-config',
            tailscaleIp: configuredIp, dnsName: null, source: 'TAILSCALE_IP' });
    }
    return new Promise(resolve => {
        const bin = findTailscaleBin();
        execFile(bin, ['status', '--json'], { timeout: 10000, maxBuffer: 1024 * 1024 },
            (err, stdout) => {
                if (err) return resolve({ ok: false, error: err.message });
                try {
                    const data = JSON.parse(stdout);
                    const self = data.Self || {};
                    // TailscaleIPs bisa berurutan IPv6 lebih dulu; ambil IPv4 yang dapat
                    // dijangkau klien Tailnet (IPv6 sering tidak terrouting langsung). Fungsi
                    // tailscaleIp() (`tailscale ip -4`) tetap dipakai server sebagai sumber
                    // IPv4 kanonik di banner/status.
                    const ips = Array.isArray(self.TailscaleIPs) ? self.TailscaleIPs : [];
                    const v4 = ips.find(x => /^\d{1,3}(\.\d{1,3}){3}$/.test(String(x)));
                    const ip = v4 || ips[0] || (self.DNSName || '');
                    resolve({
                        ok: true,
                        online: self.Online !== undefined ? self.Online : null,
                        backendState: data.BackendState || null,
                        tailscaleIp: ip,
                        dnsName: self.DNSName || null
                    });
                } catch (e) { resolve({ ok: false, error: e.message }); }
            });
    });
}

function tailscaleIp(envMap = process.env) {
    const configuredIp = String((envMap || {}).TAILSCALE_IP || '').trim();
    if (configuredIp && validIpv4(configuredIp)) return Promise.resolve(configuredIp);
    return new Promise(resolve => {
        const bin = findTailscaleBin();
        execFile(bin, ['ip', '-4'], { timeout: 8000, maxBuffer: 16384 }, (err, stdout) => {
            if (err) return resolve(null);
            const ip = String(stdout || '').trim();
            resolve(ip || null);
        });
    });
}

function tailscaleOrigin(envMap = {}) {
    const env = envMap || process.env;
    const explicit = String(env.TAILSCALE_ORIGIN || '').trim();
    if (explicit) return explicit;
    const ip = String(env.TAILSCALE_IP || '').trim();
    if (ip) {
        const port = env.TAILSCALE_PORT || env.PORT || '3000';
        return `http://${ip}:${port}`;
    }
    return null;
}

module.exports = { findTailscaleBin, tailscaleStatus, tailscaleIp, tailscaleOrigin, validIpv4 };
