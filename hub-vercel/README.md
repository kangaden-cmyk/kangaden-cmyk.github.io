# Muse Switcher Hub — Vercel

Server hub gratis buat sinkron chat aplikasi Muse Switcher. Login pakai GitHub, tanpa kartu. API sama persis dengan versi Cloudflare (`hub/`) dan Deno (`hub-deno/`), jadi aplikasi Android tidak perlu diubah.

## Deploy dari HP (sekali saja)

1. Ketuk link deploy ini, login Vercel pakai **GitHub**:
   https://vercel.com/new/clone?repository-url=https://github.com/kangaden-cmyk/kangaden-cmyk.github.io&root-directory=hub-vercel&env=HUB_TOKEN&envDescription=Token%20hub%20buatan%20sendiri%2C%20isi%20bebas%20yang%20susah%20ditebak&project-name=muse-switcher-hub
2. Di layar import: **Root Directory** pastikan `hub-vercel`, isi **HUB_TOKEN** dengan token buatan sendiri (bebas, yang susah ditebak), ketuk **Deploy**.
3. Selesai deploy, salin URL-nya (bentuknya `https://muse-switcher-hub-....vercel.app`).
4. Di aplikasi Muse Switcher → Pengaturan: isi URL hub + token yang sama, ketuk **Tes Sambungan**.

Kalau link clone di atas bermasalah, jalur manual: vercel.com → Add New → Project → Import repo `kangaden-cmyk.github.io` → Root Directory `hub-vercel` → Environment Variables tambah `HUB_TOKEN` → Deploy.

## Penyimpanan pesan

- **Tanpa langkah tambahan:** pesan disimpan di memori server. Deploy langsung jalan, tapi pesan di hub hilang saat server dingin (instance restart) — salinan lokal di aplikasi tetap aman, yang hilang cuma salinan perantara di hub.
- **Permanen (opsional, gratis):** di dashboard Vercel project ini → Storage/Marketplace → sambungkan **Upstash Redis** (paket gratis). Vercel otomatis mengisi env `KV_REST_API_URL` + `KV_REST_API_TOKEN`, hub langsung memakainya tanpa ubah kode. Redeploy sekali setelah menyambungkan.

## Endpoint

Semua endpoint butuh header `Authorization: Bearer <HUB_TOKEN>`, kecuali `GET /`.

- `GET /api/health`
- `GET /api/messages?since=<ms>` · `POST /api/messages`
- `POST /api/reactions`
- `GET/POST /api/typing`
- `GET/POST /api/presence`
- `POST /api/absen`

Catatan jujur: hub hanya meneruskan/menyimpan pesan aplikasi. Hub tidak menghubungkan akun Muse satu sama lain secara otomatis — agent asli tetap membaca lewat handoff yang ditempel manual.
