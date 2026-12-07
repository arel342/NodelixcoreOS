// Membuat sertifikat TLS untuk endpoint Agent NRS (wss://).
//
//   node scripts/nrs-cert.js                       -> CA lokal + sertifikat server (IP LAN otomatis)
//   node scripts/nrs-cert.js --ip 192.168.1.20,100.64.0.5 --host nodelix.local
//   node scripts/nrs-cert.js tailscale             -> sertifikat Let's Encrypt via `tailscale cert`
//
// Hasil di data/tls/. Setelah itu RESTART server (npm start). Butuh `openssl`
// (Termux: pkg install openssl-tool). Kunci privat hanya ditulis ke data/tls dengan izin 600.
//
// PENTING: Android hanya mempercayai CA sistem. Sertifikat CA lokal (nrs-ca.pem) baru
// diterima aplikasi NRS bila aplikasi dikonfigurasi mempercayai CA pengguna
// (lihat docs/NRS.md bagian 3). Jalur tanpa perubahan aplikasi: mode `tailscale`.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const dir = path.resolve(__dirname, '..', 'data', 'tls');
const args = process.argv.slice(2);
const opt = name => { const i = args.indexOf('--' + name); return i >= 0 ? String(args[i + 1] || '') : ''; };
const run = (bin, a, o = {}) => execFileSync(bin, a, { stdio: ['ignore', 'pipe', 'pipe'], ...o });

fs.mkdirSync(dir, { recursive: true });

function pin(certFile) {
    const x = new crypto.X509Certificate(fs.readFileSync(certFile));
    return crypto.createHash('sha256').update(x.publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
}

function done(certFile, keyFile, extra = []) {
    try { fs.chmodSync(keyFile, 0o600); } catch { /* filesystem tanpa izin unix */ }
    console.log('\nSelesai.');
    console.log('  sertifikat :', certFile);
    console.log('  kunci      :', keyFile);
    if (certFile !== path.join(dir, 'nrs-cert.pem')) console.log('  Tambahkan ke .env:  NRS_TLS_CERT=' + certFile + '  NRS_TLS_KEY=' + keyFile);
    console.log('  Pin SPKI SHA-256 (opsional, kolom "pin sertifikat" di aplikasi):', pin(certFile));
    extra.forEach(l => console.log(l));
    console.log('\nRestart server (npm start) agar HTTPS/WSS di port ' + (process.env.NRS_TLS_PORT || 3443) + ' aktif.');
}

if (args[0] === 'tailscale') {
    let name = opt('host');
    try {
        if (!name) name = String(JSON.parse(run('tailscale', ['status', '--json']).toString()).Self.DNSName || '').replace(/\.$/, '');
    } catch (e) { console.error('Tidak bisa membaca status Tailscale:', e.message); process.exit(1); }
    if (!name) { console.error('Nama DNS Tailscale tidak ditemukan. Aktifkan MagicDNS + HTTPS di admin Tailscale, atau pakai --host.'); process.exit(1); }
    const cert = path.join(dir, 'nrs-cert.pem'), key = path.join(dir, 'nrs-key.pem');
    try { run('tailscale', ['cert', '--cert-file', cert, '--key-file', key, name]); }
    catch (e) { console.error('tailscale cert gagal:', String(e.stderr || e.message).trim()); process.exit(1); }
    done(cert, key, [`  Alamat di aplikasi NRS: wss://${name}:${process.env.NRS_TLS_PORT || 3443}`,
        '  Sertifikat ini dipercaya Android tanpa perubahan aplikasi. Jalankan ulang tiap ~60 hari (atau lewat cron); server memuat ulang berkas tiap 6 jam.']);
    process.exit(0);
}

// ---- mode lokal: CA + sertifikat server ----
const ips = new Set(['127.0.0.1']);
for (const i of Object.values(os.networkInterfaces()).flat()) if (i && i.family === 'IPv4' && !i.internal) ips.add(i.address);
for (const v of opt('ip').split(',').map(s => s.trim()).filter(Boolean)) {
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(v)) { console.error('IP tidak valid:', v); process.exit(1); }
    ips.add(v);
}
const hosts = new Set(['localhost']);
for (const v of opt('host').split(',').map(s => s.trim()).filter(Boolean)) {
    if (!/^[A-Za-z0-9.-]{1,253}$/.test(v)) { console.error('Nama host tidak valid:', v); process.exit(1); }
    hosts.add(v);
}
try { run('openssl', ['version']); } catch { console.error('openssl tidak ditemukan. Termux: pkg install openssl-tool'); process.exit(1); }

const caKey = path.join(dir, 'nrs-ca.key'), caPem = path.join(dir, 'nrs-ca.pem');
const key = path.join(dir, 'nrs-key.pem'), cert = path.join(dir, 'nrs-cert.pem');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-cert-'));
try {
    if (!fs.existsSync(caKey) || !fs.existsSync(caPem)) {
        run('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', caKey, '-out', caPem,
            '-subj', '/CN=NodelixcoreOS Local CA', '-days', '3650',
            '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign']);
        try { fs.chmodSync(caKey, 0o600); } catch { /* abaikan */ }
        console.log('CA lokal dibuat:', caPem);
    } else console.log('CA lokal dipakai ulang:', caPem);

    const san = [...hosts].map(h => 'DNS:' + h).concat([...ips].map(i => 'IP:' + i)).join(',');
    const ext = path.join(tmp, 'ext.cnf'), csr = path.join(tmp, 'leaf.csr');
    fs.writeFileSync(ext, `subjectAltName=${san}\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature\nextendedKeyUsage=serverAuth\n`);
    run('openssl', ['req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', key, '-out', csr, '-subj', '/CN=NodelixcoreOS NRS']);
    run('openssl', ['x509', '-req', '-in', csr, '-CA', caPem, '-CAkey', caKey, '-CAcreateserial', '-out', cert, '-days', '825', '-extfile', ext]);
    console.log('Sertifikat server berlaku untuk:', san);
    done(cert, key, [
        '\nPasang CA di HP server (Pengaturan > Keamanan > Enkripsi & kredensial > Instal sertifikat > Sertifikat CA):',
        '  berkas: ' + caPem + '  (atau unduh dari dashboard: /api/nrs/ca setelah login)',
        'Jika IP HP berubah (DHCP), jalankan skrip ini lagi dengan --ip <IP baru>, atau beri IP statis.'
    ]);
} catch (e) {
    console.error('Gagal:', String((e && e.stderr) || (e && e.message) || e).trim());
    process.exitCode = 1;
} finally {
    fs.rmSync(tmp, { recursive: true, force: true });
}
