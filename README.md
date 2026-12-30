# Backend SKETCHOO

REST API berbasis NestJS untuk aplikasi SKETCHOO. NestJS menangani autentikasi, otorisasi, data aplikasi, dan orkestrasi. Layanan FastAPI yang terpisah dikhususkan untuk kebutuhan machine learning.

## Persiapan lokal

1. Pasang dependensi dengan `npm install`.
2. Salin `.env.example` menjadi `.env`, lalu isi nilai konfigurasi proyek Supabase.
3. Terapkan SQL di `supabase/migrations/` ke proyek Supabase.
4. Jalankan API dengan `npm run start:dev`.

Prefix API berversi secara default adalah `/api/v1`. Endpoint kesehatan adalah `GET /health` dan tidak memerlukan autentikasi. Telemetri Observe dinonaktifkan kecuali `OBSERVE_APP_KEY` dan `OBSERVE_APP_SECRET` sudah dikonfigurasi.

## Autentikasi

NestJS menyerahkan pengelolaan kata sandi dan sesi kepada Supabase Auth. Rute yang sudah tersedia:

- `POST /api/v1/auth/register`
- `POST /api/v1/auth/resend-verification`
- `POST /api/v1/auth/login`
- `POST /api/v1/auth/google`
- `POST /api/v1/auth/refresh`
- `POST /api/v1/auth/logout`
- `POST /api/v1/auth/forgot-password`
- `POST /api/v1/auth/verify-reset-code`
- `POST /api/v1/auth/reset-password`
- `GET` dan `PATCH /api/v1/users/me` (nama unik; 409 `NAME_TAKEN` bila sudah dipakai)
- `POST /api/v1/users/me/password` (ganti password; membalas token baru)

Saat konfirmasi email aktif di Supabase, `register` membalas `requires_email_confirmation: true` tanpa sesi, dan `login` menolak akun yang belum diverifikasi dengan `403 EMAIL_NOT_CONFIRMED`. `resend-verification` mengirim ulang tautan verifikasi dan sengaja membalas pesan generik agar status akun tidak bocor. Atur `SUPABASE_CONFIRM_REDIRECT_URL` untuk tujuan redirect setelah tautan verifikasi diklik.

Password saat daftar dan reset minimal 8 karakter serta wajib mengandung huruf kecil, huruf besar, dan angka. Simbol boleh digunakan, tetapi tidak wajib. Aturan yang sama dicontohkan di `supabase/config.toml`; pada Supabase cloud, sesuaikan juga bagian **Password Requirements** di pengaturan Auth project.

Login Google tersedia melalui `POST /api/v1/auth/google`. Aplikasi mobile harus memperoleh Google ID token dengan Google Sign-In SDK dan mengirimkannya sebagai `id_token`; backend menukar token tersebut menjadi sesi Supabase. Sebelum digunakan, aktifkan provider Google di **Supabase Dashboard → Authentication → Sign In / Providers → Google** dan masukkan OAuth Client ID serta Client Secret dari Google Cloud. Pastikan Client ID Android yang dipakai mobile juga diizinkan oleh provider Supabase. Tombol Google di aplikasi mobile perlu mengirim token ke endpoint ini dan menyimpan access/refresh token hasil respons seperti alur login biasa.

Reset kata sandi mengirim OTP empat digit melalui Brevo SMTP. OTP berlaku 10 menit, dibatasi hingga lima percobaan, dan hash-nya disimpan di `password_reset_codes`. Setelah terverifikasi, API menerbitkan reset token acak yang hanya dapat dipakai sekali dan menyimpan hash token di `password_reset_tokens`. Isi variabel `BREVO_SMTP_*` dan `BREVO_SENDER_*` di `.env`; sender harus diverifikasi di Brevo. Kredensial Supabase server dan SMTP hanya boleh disimpan di backend, jangan pernah di Flutter. Pembatas laju NestJS saat ini menggunakan penyimpanan di dalam proses, jadi deployment produksi dengan beberapa instance memerlukan penyimpanan pembatas laju bersama.

## Menjalankan dengan Docker

Repository menyediakan `Dockerfile` multi-stage untuk API dan Nginx sebagai reverse proxy di `compose.yaml`. Permintaan masuk melalui Nginx, lalu diteruskan ke API NestJS di jaringan internal Docker. Supabase PostgreSQL/Auth tetap layanan terkelola di luar Compose.

1. Salin `.env.example` menjadi `.env` dan isi kredensial Supabase serta Brevo.
2. Jalankan `docker compose up --build -d`.
3. Periksa `docker compose ps` dan buka `http://localhost:8080/health` atau `http://localhost:8080/docs`. Port Nginx dapat diubah lewat `NGINX_PORT`.
4. Hentikan dengan `docker compose down`.

VPS belum disediakan atau dideploy. Compose menyiapkan API dan Nginx untuk demo lokal maupun sebagai dasar deployment.

### Menyamakan versi Supabase lokal

Script `supabase:*` selalu menjalankan Supabase CLI `2.122.0`, dan `supabase/config.toml` mengunci PostgreSQL lokal ke major version `17`. Setelah clone dan `npm ci`, jalankan `npm run supabase:start`, lalu cek URL/key lokal dengan `npm run supabase:status`. Stack lokal Supabase dijalankan oleh CLI melalui Docker, sedangkan `compose.yaml` proyek menjalankan API dan reverse proxy Nginx.

`npm run supabase:reset` menghapus data database Supabase **lokal** lalu menerapkan migration dari repository. Jangan jalankan reset ke project cloud. Untuk API container yang mengakses Supabase lokal, set `SUPABASE_URL` ke URL lokal untuk proses host dan `SUPABASE_DOCKER_URL=http://host.docker.internal:54321` untuk container. Versi service Supabase cloud dikelola oleh Supabase, bukan oleh Docker Compose project ini.

## Fondasi Sekolah dan Smartboard

Terapkan migration sesuai urutan nama berkas. Migration tersebut membuat tabel token reset kata sandi sekali pakai, data sekolah dan keanggotaan, kelas, profil siswa, sesi dan peserta Smartboard, catatan aktivitas dan audit, serta fondasi data belajar untuk misi/progres, template dan kiriman sketsa, soal dan jawaban Explore, serta cerita. Kiriman belajar mendukung akun mandiri dan profil siswa dalam sesi Smartboard. RLS diaktifkan dan tidak ada kebijakan akses langsung untuk klien; key Supabase khusus server memperoleh hak akses tabel dan tidak pernah dikirim ke Flutter.

Rute sekolah/admin yang sudah tersedia:

- `GET /api/v1/admin/dashboard`
- `GET|POST /api/v1/admin/classrooms`; `PATCH /api/v1/admin/classrooms/:classroom_id`
- `GET|POST /api/v1/admin/students`; `GET|PATCH /api/v1/admin/students/:student_id`
- `GET /api/v1/admin/students/:student_id/progress`
- `GET /api/v1/admin/students/:student_id/history`
- `GET|POST /api/v1/admin/sessions`; `GET /api/v1/admin/sessions/:session_id`
- `POST /api/v1/admin/sessions/:session_id/participants`
- `POST /api/v1/admin/sessions/:session_id/complete`

Rute superadmin yang sudah tersedia:

- `GET /api/v1/superadmin/dashboard`
- `GET|POST /api/v1/superadmin/schools`; `GET|PATCH /api/v1/superadmin/schools/:school_id`
- `GET|POST /api/v1/superadmin/admins`; `PATCH /api/v1/superadmin/admins/:admin_id`
- `GET /api/v1/superadmin/audit-logs`

Profil siswa terpisah dari akun Supabase Auth, sesuai alur Smartboard terpandu dalam spesifikasi. Admin harus memiliki `app_metadata.role = "admin"` dan satu baris aktif di `school_memberships`; API menentukan cakupan sekolah dari keanggotaan tersebut. Akses superadmin menggunakan `app_metadata.role = "superadmin"`. Pendaftaran publik tidak dapat menetapkan peran-peran ini. Pembuatan admin mengaitkan akun Supabase Auth yang sudah ada dan menetapkan perannya; proses ini tidak mengirim email undangan selama SMTP belum dikonfigurasi.

Untuk superadmin pertama, gunakan sesi administrasi Supabase tepercaya untuk menetapkan peran pada pengguna Auth yang dimaksud. Jangan sediakan endpoint publik untuk menaikkan hak akses akun. Perubahan sekolah, perubahan kelas/siswa/sesi, penetapan admin, dan perubahan peran dicatat di `audit_logs`. Migration fondasi data belajar menyiapkan skema untuk API dashboard, misi, sketsa, Explore, dan cerita; endpoint serta alur fitur tersebut masih tahap implementasi berikutnya.

Contoh penyiapan awal untuk akun Auth yang sudah ada (ganti UUID, lalu jalankan satu kali di SQL Editor Supabase):

```sql
update auth.users
set raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb)
  || '{"role":"superadmin"}'::jsonb
where id = 'AUTH_USER_UUID';
```

Akun tersebut harus masuk kembali agar memperoleh token dengan peran barunya. `POST /api/v1/superadmin/admins` mengaitkan akun Auth yang sudah ada berdasarkan email. Karena SMTP sengaja belum diaktifkan, endpoint ini tidak mengirim undangan. Endpoint ini menetapkan `app_metadata.role` tepercaya pada akun dan membuat keanggotaan sekolahnya.

## API belajar

Endpoint berikut memerlukan Bearer token untuk akun pembelajar:

- `GET /api/v1/dashboard`
- `GET /api/v1/missions`
- `GET /api/v1/sketch/templates` dan `GET /api/v1/sketch/submissions`
- `GET /api/v1/badges` dan `POST /api/v1/badges/check` (badge baru untuk popup, masing-masing hanya dikirim sekali)
- `GET /api/v1/explore/activities`, `GET /api/v1/explore/questions`, dan `POST /api/v1/explore/attempts`
- `GET /api/v1/stories` dan `GET /api/v1/stories/:story_id`
- `POST /api/v1/sketch-challenge/submissions/:submission_id/artwork` (PNG, untuk cover History)
- `GET /api/v1/history` dan `GET /api/v1/progress/summary`
- `DELETE /api/v1/history` dan `DELETE /api/v1/history/:type/:item_id` (menyembunyikan riwayat; EXP dan bintang tetap)

Data misi, template, soal, kiriman, dan cerita dibaca dari tabel Supabase; daftar akan kosong jika datanya belum dimasukkan. `GET /api/v1/missions` menampilkan **4 misi harian**: daftar misi aktif diurutkan berdasarkan `sort_order` lalu dipecah per 4 misi, dan set yang tampil dipilih dari tanggal sehingga berganti setiap hari serta berulang setelah semua set terpakai (contoh: 12 misi = 3 set = ulang tiap 3 hari). Batas hari memakai zona `Asia/Jakarta`. Progres hanya dihitung bila `user_mission_progress.updated_at` jatuh pada hari berjalan, jadi reset harian tidak butuh cron atau penghapusan data; penulis progres wajib memperbarui `updated_at` dan mengulang `progress_count`/`status` bila baris berasal dari hari sebelumnya. Misi yang aktif ada di `supabase/migrations/202612290004_missions_match_games.sql` (16 misi; `game_key` membatasi progres ke satu game Explore). Seed awalnya ada di `202610260001_seed_missions.sql` (idempoten). Jawaban benar soal Explore tidak disertakan saat mengambil soal dan poin dihitung server saat jawaban dikirim. Upload gambar untuk Sketch Challenge dan pembuatan cerita dengan AI belum tersedia karena integrasi Storage dan layanan AI belum dibuat.

## Konvensi API

- DTO request menggunakan validation pipe global: field yang tidak dikenal akan ditolak dan nilai diubah sesuai tipe yang dideklarasikan.
- Format error menggunakan `{ "error": { "code", "message", "details", "request_id" } }`.
- Setiap respons menyertakan header `x-request-id` untuk menghubungkan log dan kebutuhan dukungan.
- Jangan commit `.env` atau menaruh Supabase service-role key di konfigurasi API publik/klien.

## Perintah yang sering digunakan

- `npm run start:dev` — menjalankan server pengembangan dengan reload otomatis
- `npm run build` — mengompilasi aplikasi
- `npm run lint` — memeriksa lint pada source dan tes
