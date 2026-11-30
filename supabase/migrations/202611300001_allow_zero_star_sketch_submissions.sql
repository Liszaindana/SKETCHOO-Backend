-- Izinkan percobaan Sketch Challenge tanpa bintang (0) ketika gambar belum
-- mengikuti garis panduan. Rekor dan unlock tetap hanya memakai bintang > 0.
--
-- Backend tetap bisa berjalan sebelum migrasi ini dijalankan: submission
-- 0 bintang ditolak oleh constraint lama dan diabaikan, sementara progres
-- percobaan tetap dicatat. Setelah migrasi dijalankan, riwayat 0 bintang
-- juga tersimpan.

alter table public.sketch_challenge_submissions
  drop constraint if exists sketch_challenge_submissions_stars_earned_check;

alter table public.sketch_challenge_submissions
  add constraint sketch_challenge_submissions_stars_earned_check
  check (stars_earned between 0 and 3);
