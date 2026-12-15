# Survival 3D Open-World — Proyek Aplikasi Android (APK) + Netlify + Supabase

Proyek ini sudah dikonfigurasi menggunakan **Capacitor Android** dan **GitHub Actions Auto-Build APK**, sehingga kamu bisa langsung menghasilkan file **`.apk` Android asli** tanpa harus meng-install Android Studio di komputer/HP!

## Fitur Khusus Versi Aplikasi Android (`.apk`)
- **Otomatis Layar Miring Native (`sensorLandscape`)** begitu ikon aplikasi dibuka.
- **Layar Penuh Sejati (*Immersive Fullscreen*):** Bar status & tombol navigasi HP otomatis tersembunyi.
- **Layar Tetap Menyala (`FLAG_KEEP_SCREEN_ON`):** Layar HP tidak mati sendiri saat bermain.
- **Ikon Aplikasi Khusus Survival 3D** untuk semua resolusi layar Android.
- **Seluruh Fitur Game v8 Lengkap:** Grafik HD PBR, 6 mobil & 6 motor berjalan otomatis + bisa dinaiki dengan IK tangan presisi, Sound Game lengkap, siklus 24 menit Pagi–Siang–Sore–Malam, berenang di 3 danau, 4 pedagang pinggir jalan + makan di tempat, dan multiplayer + cloud save **Supabase**.

---

## Cara Membuat File `.apk` GRATIS Tanpa Android Studio (Lewat GitHub Actions)

1. *(Opsional)* Isi **Project URL** & **Anon Public Key** Supabase kamu di `public/supabase-config.js` agar multiplayer aktif di dalam APK.
2. Buat repositori baru di **GitHub** (bisa dari HP atau PC), lalu upload seluruh isi folder ini (termasuk folder `.github/workflows/build-apk.yml`).
3. Buka tab **Actions** di repositori GitHub kamu → workflow **"Build Android APK (Otomatis)"** akan langsung berjalan (tunggu sekitar 3–5 menit hingga centang hijau).
   - *Jika belum berjalan otomatis, klik workflow tersebut lalu tekan tombol **Run workflow**.*
4. Klik hasil build yang sudah centang hijau → gulir ke bawah ke bagian **Artifacts** → klik **`Survival-3D-Android-APK`** untuk mengunduh file ZIP berisi **`app-debug.apk`**.
5. Ekstrak lalu install **`app-debug.apk`** langsung di HP Android kamu! *(Aktifkan izin "Install dari sumber tidak dikenal / Unknown sources" jika diminta).*

---

## Cara Build APK di Komputer Sendiri (Jika Sudah Ada Node.js & Android Studio)

```bash
npm install
npm run android:init
npm run android:open
```
Di Android Studio: pilih menu **Build → Build Bundle(s) / APK(s) → Build APK(s)** (atau jalankan `npm run android:build` di terminal).
