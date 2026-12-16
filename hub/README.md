# Muse Switcher Hub

Server kecil gratis (Cloudflare Worker) buat sinkron chat aplikasi Muse Switcher antar perangkat.
Aplikasi tetap jalan tanpa hub (mode lokal); hub hanya untuk sinkron.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/kangaden-cmyk/kangaden-cmyk.github.io/tree/main/hub)

## Cara pasang (dari HP, 4 langkah)
1. Ketuk tombol **Deploy to Cloudflare** di atas.
2. Login Cloudflare pakai akun GitHub/Google kamu (gratis), lalu ketuk Deploy. KV `HUB_KV` dibuat otomatis.
3. Setelah deploy, buka Worker `muse-switcher-hub` → Settings → Variables and Secrets → tambah secret `HUB_TOKEN`, isi token rahasia buatanmu sendiri (panjang, jangan dibagikan). Salin URL worker (`https://muse-switcher-hub.<namamu>.workers.dev`).
4. Buka aplikasi Muse Switcher → Pengaturan → isi URL hub + token yang sama → Tes Sambungan.

Catatan jujur: hub hanya meneruskan pesan aplikasi. Akun-akun Muse tidak saling ngobrol otomatis; agent tetap membaca lewat handoff yang kamu tempel.
