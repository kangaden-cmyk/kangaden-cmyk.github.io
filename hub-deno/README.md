# Muse Switcher Hub — versi Deno Deploy

Hub sinkron chat aplikasi Muse Switcher, versi yang login-nya pakai GitHub
(bukan Cloudflare). Gratis, tanpa kartu. API sama persis dengan versi
Cloudflare Worker, jadi aplikasi tidak perlu diubah.

## Deploy dari HP (beberapa ketukan)

1. Buka **https://console.deno.com** di Chrome HP.
2. Login pakai **GitHub** (akun kangaden-cmyk), izinkan aksesnya.
3. Buat organisasi kalau diminta (nama bebas, misal `kangaden`), lalu
   **New App** → pilih repo **kangaden-cmyk.github.io**.
4. Di pengaturan app: folder/entrypoint arahkan ke **`hub-deno/main.ts`**
   (kalau ada pilihan workspace/folder, pilih `hub-deno`).
5. Di bagian **Environment Variables**, tambah:
   - Nama: `HUB_TOKEN`
   - Isi: token buatanmu sendiri (acak, panjang, jangan dibagikan)
6. Ketuk **Deploy**. Setelah selesai kamu dapat URL seperti
   `https://nama-app.deno.dev`.
7. Buka aplikasi **Muse Switcher** → tab **Pengaturan** → isi
   **URL hub** dengan URL itu dan **Token Hub** dengan token yang sama →
   ketuk **Tes Sambungan**.

## Catatan jujur

- Hub hanya meneruskan/menyimpan pesan aplikasi antar perangkat.
  Akun-akun Muse tidak saling ngobrol otomatis; agent asli tetap
  membaca lewat handoff yang ditempel manual.
- Token jangan ditulis di repo ini dan jangan dibagikan ke siapa pun.
- Deno mengumumkan Deploy akan berhenti beroperasi sekitar April 2027;
  sampai saat itu hub ini jalan gratis. Nanti bisa pindah lagi, API-nya
  sama, aplikasi tidak perlu diubah.
