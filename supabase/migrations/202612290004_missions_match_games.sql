-- Misi harian disesuaikan dengan game yang benar-benar ada di aplikasi:
-- Sketch Challenge, Kenali Huruf, Hitung Hewan, Susun Gambar, dan
-- Sketch-to-Story.
--
-- `game_key` memakai nilai explore_questions.activity_type. Bila terisi, hanya
-- jawaban benar dari game itu yang menambah progres misi. Bila null, semua
-- aktivitas dengan activity_type yang sama dihitung.
--
-- Misi lama hanya dinonaktifkan karena riwayat progres dan misi selesai
-- masih merujuk ke sana.
--
-- Idempoten: aman dijalankan berulang kali.

begin;

alter table public.missions add column if not exists game_key text;

alter table public.missions drop constraint if exists missions_game_key_check;
alter table public.missions
  add constraint missions_game_key_check check (
    game_key is null
    or (
      activity_type = 'explore'
      and game_key in ('object_recognition', 'counting', 'puzzle')
    )
  );

update public.missions
set is_active = false, updated_at = now()
where is_active
  and title in (
    'Menggambar apel merah',
    'Selesaikan 3 permainan',
    'Ubah gambar jadi cerita',
    'Pakai 5 warna berbeda',
    'Kenali benda di sekitarmu',
    'Menggambar kucing lucu',
    'Buat cerita tentang hewan',
    'Main tebak angka',
    'Menggambar bunga warna-warni',
    'Pelajari bagian tubuh',
    'Tulis cerita pendek',
    'Selesaikan 5 permainan'
  );

-- 16 misi = 4 set harian x 4 misi, urut berdasarkan sort_order.
insert into public.missions (
  title, description, activity_type, game_key,
  target_count, reward_points, icon_key, sort_order
)
select
  seed.title, seed.description, seed.activity_type, seed.game_key,
  seed.target_count, seed.reward_points, seed.icon_key, seed.sort_order
from (
  values
    -- Set 1
    ('Selesaikan 1 gambar', 'Dapatkan bintang di satu level Sketch Challenge.',
      'sketch_challenge', null, 1, 20, 'sketch', 101),
    ('Tebak 3 huruf', 'Pilih huruf yang benar 3 kali di Kenali Huruf.',
      'explore', 'object_recognition', 3, 20, 'letters', 102),
    ('Susun 2 puzzle', 'Selesaikan 2 puzzle di Susun Gambar.',
      'explore', 'puzzle', 2, 20, 'puzzle', 103),
    ('Buat 1 cerita dari gambarmu', 'Ubah gambarmu jadi cerita di Sketch-to-Story.',
      'story', null, 1, 30, 'story', 104),
    -- Set 2
    ('Hitung 4 kelompok hewan', 'Jawab benar 4 kali di Hitung Hewan.',
      'explore', 'counting', 4, 25, 'counting', 105),
    ('Selesaikan 2 gambar', 'Dapatkan bintang 2 kali di Sketch Challenge.',
      'sketch_challenge', null, 2, 30, 'sketch', 106),
    ('Susun 3 puzzle hewan', 'Selesaikan 3 puzzle di Susun Gambar.',
      'explore', 'puzzle', 3, 25, 'puzzle', 107),
    ('Berhasil 6 kali di game apa saja', 'Menggambar, menebak, menyusun, atau bercerita.',
      'mixed', null, 6, 30, 'games', 108),
    -- Set 3
    ('Tebak 5 huruf', 'Pilih huruf yang benar 5 kali di Kenali Huruf.',
      'explore', 'object_recognition', 5, 25, 'letters', 109),
    ('Hitung 3 kelompok hewan', 'Jawab benar 3 kali di Hitung Hewan.',
      'explore', 'counting', 3, 20, 'counting', 110),
    ('Susun 4 puzzle', 'Selesaikan 4 puzzle di Susun Gambar.',
      'explore', 'puzzle', 4, 30, 'puzzle', 111),
    ('Bikin 1 cerita baru', 'Ubah gambar baru jadi cerita di Sketch-to-Story.',
      'story', null, 1, 30, 'story', 112),
    -- Set 4
    ('Selesaikan 3 gambar', 'Dapatkan bintang 3 kali di Sketch Challenge.',
      'sketch_challenge', null, 3, 40, 'sketch', 113),
    ('Hitung 5 kelompok hewan', 'Jawab benar 5 kali di Hitung Hewan.',
      'explore', 'counting', 5, 30, 'counting', 114),
    ('Tebak 4 huruf', 'Pilih huruf yang benar 4 kali di Kenali Huruf.',
      'explore', 'object_recognition', 4, 20, 'letters', 115),
    ('Berhasil 8 kali di game apa saja', 'Menggambar, menebak, menyusun, atau bercerita.',
      'mixed', null, 8, 40, 'games', 116)
) as seed(title, description, activity_type, game_key, target_count, reward_points, icon_key, sort_order)
where not exists (
  select 1 from public.missions as mission where mission.title = seed.title
);

commit;
