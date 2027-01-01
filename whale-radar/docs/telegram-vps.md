# Smart Whale LP Radar di VPS

Jalankan dari checkout `screeningLP` yang digunakan kedua proses PM2. Pertahankan `.env`, `data/`, `whale-radar/data/`, dan jalur `RADAR_DB` yang sudah aktif. Cadangkan database aktif dengan SQLite `.backup` agar salinan menyertakan transaksi dari WAL.

```bash
set -e
: "${RADAR_DB_PATH:?Set RADAR_DB_PATH ke file SQLite yang sedang dipakai whale-radar}"
test -f "$RADAR_DB_PATH"
export RADAR_DB="$(realpath -- "$RADAR_DB_PATH")"
backup_dir="data/backup-radar-$(date +%Y%m%d-%H%M%S)"
mkdir -m 700 -p "$backup_dir"
sqlite3 "$RADAR_DB" ".backup '$backup_dir/radar.sqlite'"
if [ -f data/smart-whale-config.json ]; then
  cp -p data/smart-whale-config.json "$backup_dir/"
fi
git status --short
git pull --ff-only origin main
npm ci --omit=dev
npm --prefix whale-radar ci --include=dev
npm --prefix whale-radar run build:web
pm2 startOrRestart whale-radar/ecosystem.config.cjs --only whale-radar --update-env
pm2 startOrRestart whale-radar/ecosystem.config.cjs --only whale-radar-web --update-env
curl -fsS -u radar http://127.0.0.1:9011/web/public-status
curl -fsS -u radar http://127.0.0.1:9011/web/diagnostics
```

Ganti `radar` dengan username dashboard yang aktif. Tinjau modifikasi tracked di VPS jika `git pull --ff-only` berhenti. Simpan setting modifikasi lokal sebelum melanjutkan.

## Setting dan mode shadow

**/menu → Filter alert Whale Radar** dan **Web → Settings** memakai `data/smart-whale-config.json`. Pada startup pertama atau saat penyimpanan pertama, konfigurasi mengimpor `data/user-config.json` dan `data/radar-alert-filters.json`. Minimum lama diimpor dari field `minDepositUsd`, `minUsd`, `thresholdUsd`, atau `minimumDepositUsd` per kategori, dari `minDepositUsd` global, atau dari `RADAR_PUBLIC_MIN_DEGEN_USD`, `RADAR_PUBLIC_MIN_SEMI_USD`, `RADAR_PUBLIC_MIN_SAVE_USD`, `RADAR_PUBLIC_MIN_FAVORITE_USD`, `RADAR_PUBLIC_MIN_DEPOSIT_USD` dan `RADAR_PUBLIC_OPENING_MIN_USD`. Jika US$500 sebelumnya berasal dari perubahan source atau nama setting lain, masukkan nilai aktif itu sebelum pengiriman diaktifkan. Minimum alert berlaku untuk deposit per posisi dalam satu transaksi. Agregat whale tetap lebih dari US$2.000 per wallet–pool.

Untuk shadow, jalankan worker dengan `RADAR_PUBLIC_TELEGRAM=0`. Periksa Health, lalu cocokkan event sampel di History dengan transfer dan instruksi DLMM di Solscan. Nyalakan pengiriman melalui `RADAR_PUBLIC_TELEGRAM=1` di `whale-radar/.env` setelah hasil diperiksa. Restart hanya `whale-radar` untuk perubahan kredensial atau mode env. Pengaturan dari **/menu** dan **Web → Settings** berlaku langsung. Established Scanner ada di Advanced dan default OFF. Konfigurasi Established lama tetap disimpan.

Whale Radar mengirim opening terverifikasi oleh RPC dan nominal transaksi yang memenuhi minimum tier. Market cap yang belum tersedia memakai tier UNKNOWN. TVL, volume, fee/TVL, holder, dan usia hanya dipakai sebagai konteks atau filter Early Watch. Security mint/freeze dan blacklist pool dapat diwajibkan dari Settings. Add, remove, dan close ada di History dan pengirimannya dapat diaktifkan di pengaturan alert.

Wallet verified, favorit, dan watchlist dipantau langsung lintas pool. Watchlist token memantau mint dan sampai 12 pool terbaru per sisi pasangan. Discovery umum mencakup 12 pool DLMM terbaru dan sampel pool lama untuk mencari wallet baru.

Telegram mendahulukan event 10 menit terakhir. Event yang terlambat dapat dikirim hingga 60 menit dari waktu transaksi dan ditandai `Delayed` di History. Status `sent` memerlukan respons sukses dari Telegram. Jika jaringan putus setelah Telegram menerima pesan, retry bisa menghasilkan duplikat karena Telegram tidak menyediakan kunci idempotensi untuk `sendMessage`. Closing tanpa pengembalian likuiditas tidak memiliki nominal deposit.

## Dashboard iPhone dan sesi

Buka dashboard lewat HTTPS, pilih **Remember this device** saat sign in, lalu pilih **Share → Add to Home Screen** di Safari. Jalankan sign in dari ikon Home Screen jika iOS meminta login untuk konteks aplikasi itu. Sesi perangkat disimpan selama 30 hari di database Radar dan tetap berlaku setelah proses direstart memakai database yang sama. **Sign out** mencabut sesi tersebut. Endpoint Basic dan Bearer yang sudah digunakan tetap tersedia.

## Coverage alert

Early Watch memilih pool dengan aktivitas smart whale dan usia yang memenuhi pengaturan. **Discovery** menampilkan sampel dan opening yang masih menunggu data pool. Health menunjukkan status stream dan kelengkapan enrichment. Pengiriman deposit memakai nominal USD transaksi dan aturan tier, termasuk UNKNOWN.

**Whale quality** memakai logika OR. Konfigurasi baru memilih **Historically Qualified** dan **Verified**. Konfigurasi lama mempertahankan pilihan yang setara dengan ambang sebelumnya. Kosongkan semua checkbox untuk menjeda alert. **Favorite** bisa cocok lewat wallet atau token di watchlist. Statistik bulanan memakai posisi closed pada bulan WITA dan menampilkan coverage valuasi. P&L historis yang tampil berasal dari data posisi terindeks.

Gunakan `npm --prefix whale-radar run check:wallet -- "$WALLET" month` untuk rekonsiliasi posisi closed Meteora dan LP Agent. Masukkan alamat wallet lengkap dan gunakan `LP_AGENT_API_KEY` yang sudah terpasang. Hasil menyertakan posisi yang hanya ditemukan satu provider, jumlah win/loss/breakeven, coverage, dan perbandingan SOL dengan rumus yang sama pada posisi yang cocok.

Worker live memakai Meteora dan Solana RPC tanpa `LP_AGENT_API_KEY`. Antrean menyimpan hasil per wallet dan per bulan WITA. Jika histori RPC, transfer, atau harga historis belum dapat direkonsiliasi, wallet tetap di Discovery. Riwayat evaluasi dan watchlist tetap tersimpan.

`whale-radar` memproses data dan alert. `whale-radar-web` melayani Nginx di port yang sama seperti sebelumnya. Keduanya harus memakai SQLite aktif yang sama, termasuk override `RADAR_DB` lama. Jika checkout sebelumnya belum menerapkan perubahan bot Telegram, jalankan `pm2 restart lp-scanner --update-env` setelah instalasi.

Untuk diagnosis 504, bandingkan loopback dengan URL HTTPS. Periksa `pm2 monit`, `sudo nginx -t`, dan `sudo tail -n 80 /var/log/nginx/error.log`. Endpoint `/web/diagnostics` menyediakan p50/p95 SSR dan login, penggunaan RAM dan CPU, serta p95 event-loop. Jalankan login dan navigasi beberapa kali selama worker aktif agar sampel terisi. Periksa masa berlaku sertifikat dengan `openssl s_client -connect HOST:PORT -servername HOST </dev/null 2>/dev/null | openssl x509 -noout -dates`.

DLMM Pro kini dikenali melalui instruksi dan event CPI SDK resmi yang cocok dengan pool, posisi, akun NFT, dan event authority. Histori menampilkan lifecycle dan transfer token tanpa mengisi USD dari harga saat ini. Belum ada jalur valuasi transaksi USD Pro yang divalidasi untuk alert deposit.

## Buka dashboard melalui IP dan port

Radar tetap mendengarkan di `127.0.0.1:9011`. Gunakan Nginx untuk menyajikan `https://VPS_IP:9443/web`. Gunakan port 9443 yang kosong dan izinkan TCP 9443 di firewall VPS serta firewall cloud. Ganti `VPS_IP` dengan alamat publik VPS pada contoh berikut.

Jika Nginx dan Certbot 5.4+ sudah terpasang, jalankan `bash whale-radar/docs/setup-ip-https.sh VPS_IP` dari folder `screeningLP`. Skrip menguji konfigurasi Nginx, meminta sertifikat, dan memeriksa respons HTTPS. Panduan manual di bawah bisa dipakai jika sudah ada konfigurasi Nginx untuk IP yang sama.

### 1. Siapkan validasi sertifikat

Gunakan [Certbot 5.4 atau lebih baru](https://letsencrypt.org/2026/03/11/shorter-certs-certbot) dan Nginx. Buat direktori challenge di VPS:

```bash
sudo install -d -m 755 /var/www/radar-acme
```

Tambahkan konfigurasi berikut di `/etc/nginx/conf.d/whale-radar-acme.conf`. Jika konfigurasi yang aktif sudah punya blok port 80 untuk IP ini, tambahkan lokasi challenge di blok itu.

```nginx
server {
    listen 80;
    server_name VPS_IP;

    location ^~ /.well-known/acme-challenge/ {
        root /var/www/radar-acme;
    }

    location / { return 404; }
}
```

Izinkan TCP 80 ke Nginx untuk validasi otomatis. Jalankan:

```bash
sudo nginx -t && sudo systemctl reload nginx
sudo certbot certonly --webroot -w /var/www/radar-acme \
  --preferred-profile shortlived --ip-address VPS_IP --cert-name whale-radar-ip \
  --deploy-hook 'nginx -t && systemctl reload nginx'
```

### 2. Aktifkan HTTPS Radar

Setelah sertifikat terbit, simpan blok ini di `/etc/nginx/conf.d/whale-radar-ip.conf`:

```nginx
server {
    listen 9443 ssl;
    server_name VPS_IP;
    ssl_certificate /etc/letsencrypt/live/whale-radar-ip/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/whale-radar-ip/privkey.pem;

    location ~ ^/web(?:/|$) {
        proxy_pass http://127.0.0.1:9011;
        proxy_set_header Authorization $http_authorization;
    }

    location / { return 404; }
}
```

```bash
sudo nginx -t && sudo systemctl reload nginx
sudo certbot renew --cert-name whale-radar-ip --dry-run
systemctl list-timers --all | grep -i certbot
curl -fsS -u radar https://VPS_IP:9443/web/public-status
```

Sertifikat IP berumur sekitar enam hari. Pastikan timer renewal aktif dan biarkan lokasi challenge di port 80 tersedia.

Terakhir, set `RADAR_PUBLIC_URL=https://VPS_IP:9443` di `whale-radar/.env`. Restart `whale-radar` agar tombol di alert memakai URL baru. Bot scanner membaca URL saat perintah `/web` dipakai. Setelah kedua proses berjalan, jalankan `pm2 save`.
