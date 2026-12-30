-- Riwayat yang dibersihkan anak hanya disembunyikan dari History. Barisnya
-- tetap ada karena EXP, badge, stage Jelajah Cilik, dan laporan guru
-- dihitung dari data yang sama.
--
-- Idempoten: aman dijalankan berulang kali.
alter table public.sketch_submissions add column if not exists hidden_at timestamptz;
alter table public.sketch_challenge_submissions add column if not exists hidden_at timestamptz;
alter table public.explore_attempts add column if not exists hidden_at timestamptz;
alter table public.stories add column if not exists hidden_at timestamptz;
