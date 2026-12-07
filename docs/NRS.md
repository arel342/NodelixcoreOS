# NRS (Nodelix Remote Screen) — sisi server

Dokumen ini menjelaskan bagian server NodelixcoreOS untuk **NRS Agent** (aplikasi Android
`com.nodelix.nrs`, protokol **v1**). Server hanya menjadi **relay signaling**; video WebRTC
(H.264, DTLS-SRTP) langsung antara browser dan HP, tidak lewat Node.js.

Berkas: `services/nrs.js` (hub), `public/remote.js` + `remote.css` (tab Remote Screen),
`scripts/nrs-cert.js` (sertifikat), `tests/nrs.test.js`.

## 1. Alur singkat

1. Dashboard → tab **Remote Screen** → tekan **ON** (default server: mati).
2. Bagian *Perangkat NRS Agent* → **Buat kode pairing** (8 digit, 10 menit, sekali pakai).
3. Di HP server (aplikasi NRS) → **Connect Server**: isi `wss://<IP-server>:3443` dan kode itu.
4. Agent mendapat token perangkat (disimpan server hanya sebagai hash), lalu otomatis ONLINE
   setiap HP/server menyala.
5. **Mulai Remote** → Agent meminta persetujuan pemilik di HP (Allow + dialog MediaProjection),
   lalu video tampil di dashboard. Sentuh/geser/ketik pada gambar untuk mengontrol.

## 2. Konfigurasi `.env`

| Kunci | Default | Arti |
|---|---|---|
| `NRS_ENABLED` | `false` | Remote Screen hidup/mati (tombol ON/OFF di dashboard). Saat mati Agent tetap ONLINE tetapi sesi ditolak |
| `NRS_TLS_PORT` | `3443` | Port HTTPS/WSS (aplikasi + endpoint Agent). Aktif bila berkas sertifikat ada |
| `NRS_TLS_CERT` / `NRS_TLS_KEY` | `data/tls/nrs-cert.pem` / `nrs-key.pem` | Sertifikat & kunci (dibaca ulang tiap 6 jam) |
| `NRS_ALLOW_PLAIN` | `false` | `true` hanya bila TLS diterminasi proxy di depan server (Agent tetap wajib `wss://` ke proxy) |
| `NRS_STUN` | kosong | `stun:host:3478` (pisahkan koma). Tanpa ini hanya jalur LAN/host |
| `NRS_TURN_URL` | kosong | `turn:host:3478` |
| `NRS_TURN_USER`/`NRS_TURN_PASS` | kosong | Kredensial TURN statis |
| `NRS_TURN_SECRET` | kosong | Rahasia coturn `use-auth-secret`; server membuat kredensial sementara 6 jam per sesi |
| `NRS_NOTIFY` | `true` | Notifikasi Telegram saat pairing, sesi mulai/berakhir, pencabutan |
| `NRS_MAX_DEVICES` | `5` | Batas perangkat terpasang |
| `NRS_VIEWER_GRACE_MS` | `20000` | Tenggang setelah tab dashboard tertutup sebelum sesi diakhiri |

## 3. TLS — wajib, dan inilah satu-satunya hal yang bergantung pada keputusan Anda

Aplikasi NRS **hanya** menerima `wss://` dan memvalidasi sertifikat dengan **CA sistem Android**.
Server NodelixcoreOS biasa berjalan di HTTP (`:3000`), jadi perlu sertifikat. Pilih satu:

**A. Tailscale Android app + CA NRS bawaan (jalur yang dipakai proyek ini).**
Tailscale Android membuat jalur VPN untuk aplikasi di perangkat, tetapi tidak menyediakan
perintah `tailscale` / `tailscale cert` di Termux. Karena itu jangan menjalankan mode CLI.

1. Pastikan aplikasi Tailscale aktif dan HP server serta perangkat browser berada di Tailnet yang sama.
2. Ambil IPv4 `100.x.y.z` dari detail perangkat HP server di aplikasi Tailscale.
3. Di Termux jalankan `node scripts/nrs-cert.js --ip 100.x.y.z` (tambahkan `--ip <IP-LAN>` bila perlu).
4. Restart NodelixcoreOS. Listener HTTPS/WSS aktif pada port `NRS_TLS_PORT` (default 3443).
5. Karena aplikasi NRS berjalan di HP yang sama dengan Termux/server, masukkan `wss://127.0.0.1:3443` di aplikasi NRS. Sertifikat selalu menyertakan SAN `127.0.0.1`; koneksi Agent tidak perlu memutar lewat VPN Tailscale.
6. Untuk membuka dashboard dari laptop/HP lain di Tailnet, gunakan `https://100.x.y.z:3443`. Sertifikat harus diterbitkan dengan `--ip 100.x.y.z` agar IP Tailnet tercantum pada SAN.
Kolom pin boleh kosong karena CA privat proyek sudah menjadi trust anchor APK.

CA publik yang cocok sudah disertakan pada `NRS/app/src/main/res/raw/nrs_ca.pem`. Kunci CA privat
berada di `data/tls/nrs-ca.key`; jaga file itu, jangan dibagikan atau dihapus. Jika sebelumnya
sudah ada CA lama di `data/tls`, salin CA baru dari paket ini ke `data/tls` sebelum menerbitkan
sertifikat, dan gunakan APK yang berisi CA publik pasangan tersebut.
Sertifikat server diterbitkan ulang untuk IP yang diberikan tanpa mengganti CA, sehingga APK
tidak perlu dibangun ulang saat IP Tailscale berubah. Jalankan ulang skrip dan restart server.
Status VPN tidak dapat dibaca langsung oleh Termux; `TAILSCALE_IP` di `.env` adalah alamat
manual untuk dashboard/banner, bukan bukti bahwa VPN sedang online.

**B. Reverse proxy/tunnel bersertifikat publik** dapat dipakai sebagai alternatif, tetapi
jangan aktifkan `NRS_ALLOW_PLAIN` kecuali TLS benar-benar diterminasi oleh proxy tepercaya.

**C. Reverse proxy/tunnel** yang sudah punya sertifikat publik → `NRS_ALLOW_PLAIN=true`.

## 4. Protokol (ringkas; sama dengan serah terima v1)

Agent → `wss://host:port/nrs/agent`. Header: `X-NRS-Device-Id`, `X-NRS-Version`, serta
`Authorization: Bearer <token>` atau `X-NRS-Pairing-Code`. Kode tutup `4401` (auth gagal) dan
`4403` (dicabut) membuat Agent berhenti reconnect; HTTP 401/403 saat handshake sama.

| Arah | Pesan |
|---|---|
| Agent→Server | `pair.request`, `hello`, `heartbeat`, `status`, `session.pending/accept/reject/ended`, `webrtc.answer`, `webrtc.ice`, `perf` |
| Server→Agent | `pair.ok/pair.error`, `hello.ack`, `token.revoked`, `session.request/keepalive/end`, `webrtc.offer`, `webrtc.ice`, `input`, `admin.profile` |

Perilaku server yang perlu diketahui:

- `hello.ack` dikirim segera (batas Agent 10 dtk). Agent dianggap mati bila 90 dtk tanpa kabar.
- `session.keepalive` dikirim tiap 30 dtk selama sesi (batas Agent 120 dtk).
- `sessionId` = 128 bit acak buatan server; `seq` input dibuat server (naik ketat), jadi klien
  tidak bisa memalsukan/mengulang. Rate limit 30/dtk (burst 60) sama dengan Agent.
- `hello.session` setelah reconnect: sesi dikenal → dilanjutkan; tidak dikenal → `session.end`;
  Agent kembali tanpa sesi → sesi server diakhiri (`agent_lost_session`).
- Hanya **ADMIN** yang boleh mengubah profil; `admin.profile` baru berlaku **di sesi berikutnya**
  (batasan Agent v1). Dashboard memakai role `ADMIN` (satu-satunya pengguna adalah admin).
- Penawaran WebRTC dari browser harus memuat H.264 (`nrs.err.no_h264` bila tidak).
- Pemetaan kualitas: Auto = profil tertinggi yang diizinkan batas FPS/resolusi dan `caps.maxProfile`
  (720p→ECO, 1080p30→NORMAL, 1080p60→MAX); *Optimasi* menurunkan satu tingkat bila sesi
  sebelumnya sempat dibatasi Agent (level ≥ 2). Default 720p30 = ECO (sesuai keputusan pemilik).

### Dashboard ↔ server (WebSocket dashboard yang sudah ada)

Klien→server: `nrs.open {role?, deviceId?}`, `nrs.offer {sdp}`, `nrs.ice`, `nrs.input {action,…}`,
`nrs.profile {settings}`, `nrs.media {state}`, `nrs.close`.
Server→klien: `NRS {data}` (status, disiarkan ke semua dashboard), `nrs.state`, `nrs.accepted`
(`width,height,iceServers`), `nrs.answer`, `nrs.ice`, `nrs.perf`, `nrs.ended {reason}`, `nrs.error {code}`.
Satu dashboard memegang satu sesi; tab yang dimuat ulang mengambil alih sesi yatim tanpa
persetujuan ulang (selama masih dalam masa tenggang).

### REST (wajib login)

`GET /api/nrs/status` · `POST /api/nrs/enabled {enabled}` · `POST /api/nrs/settings {quality,fps,res,optimize}` ·
`POST|DELETE /api/nrs/pairing` · `POST /api/nrs/devices/:id/revoke` · `DELETE /api/nrs/devices/:id` ·
`GET /api/nrs/audit?limit=` · `GET /api/nrs/ca`.

## 5. Keamanan

TLS wajib untuk Agent; token hanya hash; pairing sekali pakai + batas percobaan + pembatas per IP
(429 setelah banyak kegagalan); input divalidasi (rentang 0..1, teks ≤256, daftar tombol tetap, tanpa
shell); audit `data/nrs-audit.log` (tanpa rahasia); notifikasi Telegram; Remote **mati secara
default**; Emergency Stop di HP tetap berlaku dan tidak bisa dibatalkan dari server.

## 6. Batasan yang jujur

- Android 14+ meminta persetujuan lokal setiap sesi (token MediaProjection sekali pakai); sesi
  tanpa sentuhan hanya Android 7–13 selama proses Agent hidup.
- Perubahan profil baru terasa di sesi berikutnya. Saran perbaikan aplikasi (kompatibel v1):
  baca field opsional `profile` pada `session.request`.
- Tes server (`tests/nrs.test.js`) memakai Agent tiruan; **belum diuji dengan aplikasi NRS di HP**.
  Uji lapangan: pairing, reboot, remote tap/swipe/ketik, putus-nyambung, token dicabut.
