# VideoBoost 1.0

Website kompresi dan konversi video client-side. **Proses kompresi tidak memakai library eksternal apa pun** (tanpa FFmpeg, tanpa Mediabunny), hanya API bawaan browser. File tidak diunggah ke server.

UI dibangun dengan React + TypeScript + Vite; ikon dari lucide-react. Library ini hanya untuk tampilan, tidak ikut dalam proses kompresi.

## Cara kerja kompresi (`src/format.ts`)

1. Elemen `<video>` membaca dan men-decode file sumber.
2. Setiap frame digambar ke `<canvas>` sesuai resolusi target (scale + letterbox hitam).
3. `canvas.captureStream(fps)` mengambil frame pada FPS yang dipilih.
4. Audio diambil lewat Web Audio API (`createMediaElementSource` → `MediaStreamDestination`) tanpa diputar ke speaker.
5. `MediaRecorder` meng-encode ulang video + audio dengan bitrate target (`videoBitsPerSecond`, `audioBitsPerSecond`).

Karena memakai pemutaran video, proses berjalan **real-time**: video 1 menit butuh sekitar 1 menit. Tab harus tetap terbuka dan terlihat selama proses.

## Fitur

- Drag & drop video dan pemilihan file.
- Preset TikTok HD, Instagram Reels, YouTube HD, dan custom.
- Output MP4 (H.264) dan WebM (VP9/VP8). Pilihan yang tidak didukung browser otomatis dinonaktifkan.
- Resolusi 480p, 720p, 1080p, 1440p, 4K, portrait.
- FPS 24, 30, 60, 120.
- Bitrate video 1–50 Mbps dan audio 96–320 kbps.
- Progress kompresi, tombol batal, estimasi ukuran, preview dan download.
- Ekspor frame yang sedang tampil menjadi gambar WebP.

## Persyaratan

- Node.js 20.19+ atau 22.12+ (disarankan LTS terbaru).
- Google Chrome atau Microsoft Edge versi terbaru (butuh `MediaRecorder` dengan dukungan MP4/H.264).
- RAM yang cukup. Video besar membutuhkan memori browser yang besar.

## Menjalankan di Windows

1. Install Node.js dari https://nodejs.org/
2. Ekstrak `videoboost.zip`.
3. Buka folder `videoboost` di VS Code.
4. Buka Terminal di VS Code.
5. Jalankan:

```bash
npm install
npm run dev
```

6. Buka URL yang ditampilkan Vite, biasanya `http://localhost:5173`.

## Membuat build produksi

```bash
npm run build
npm run preview
```

File hasil build akan berada di folder `dist/`. Upload isi folder `dist/` ke hosting static seperti Netlify, Vercel, Cloudflare Pages, atau server web biasa.

## Cara menggunakan

1. Buka VideoBoost melalui Chrome/Edge.
2. Tarik video ke area upload atau klik tombol pilih video.
3. Pilih preset atau atur format, resolusi, FPS, bitrate dan audio bitrate.
4. Klik **Mulai kompresi**.
5. Tunggu proses selesai, lalu klik Download.

Untuk mengambil gambar WebP, putar video atau geser ke frame yang diinginkan, lalu klik **Buat gambar WebP**.

## Catatan teknis penting

- Encoder yang dipakai adalah encoder bawaan browser (sering memakai akselerasi hardware). Bitrate adalah target, bukan jaminan ukuran akhir.
- MP4 selalu berisi video H.264. Audio AAC dipakai bila browser punya encodernya (umumnya Chrome/Edge di Windows dan macOS), jika tidak memakai Opus.
- Frame rate hasil MediaRecorder bersifat variabel (VFR). Memilih FPS lebih tinggi dari sumber tidak menambah detail gerakan.
- Input bisa diproses selama browser mampu memutarnya. File dengan codec yang tidak didukung (mis. sebagian AVI/MKV/HEVC) akan gagal.
- File WebM hasil MediaRecorder kadang tidak punya info durasi, sehingga sebagian pemutar tidak bisa di-seek. Pilih MP4 untuk kompatibilitas terbaik.
- Jangan minimize atau pindah tab saat proses berjalan; browser bisa memperlambat tab di latar belakang dan hasilnya patah-patah.
- WebP bukan container video. Fitur WebP mengekspor satu frame yang sedang tampil menjadi gambar WebP.
- Perkiraan ukuran memakai bitrate × durasi dan tidak memperhitungkan overhead container secara presisi.

## Struktur folder

```text
videoboost/
├── public/
├── src/
│   ├── App.tsx
│   ├── format.ts
│   ├── main.tsx
│   ├── styles.css
│   └── types.ts
├── index.html
├── package.json
├── postcss.config.js
├── tailwind.config.js
├── tsconfig.app.json
├── tsconfig.json
├── tsconfig.node.json
└── vite.config.ts
```

## Troubleshooting

**MediaRecorder tidak tersedia / format tidak didukung**
- Gunakan Chrome/Edge terbaru.
- Pastikan aplikasi dibuka melalui `localhost` atau HTTPS.

**Codec tidak didukung**
- Coba file MP4 H.264 + AAC.
- Coba output MP4 atau WebM.

**Tab browser kehabisan memori**
- Coba video lebih pendek atau resolusi lebih rendah.
- Tutup tab/aplikasi lain.
- Hasil disimpan di memori browser sampai di-download.

**File hasil lebih besar**
- Turunkan bitrate.
- Turunkan resolusi/FPS.
- Tidak semua video menjadi lebih kecil setelah transcoding.

## Referensi

- MediaRecorder API: https://developer.mozilla.org/en-US/docs/Web/API/MediaRecorder
- HTMLCanvasElement.captureStream: https://developer.mozilla.org/en-US/docs/Web/API/HTMLCanvasElement/captureStream
- Web Audio API: https://developer.mozilla.org/en-US/docs/Web/API/Web_Audio_API
