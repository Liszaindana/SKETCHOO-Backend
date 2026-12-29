-- Badge permanen per user dan catatan misi selesai.
--
-- user_mission_progress hanya punya satu baris per (user, misi) yang dipakai
-- ulang setiap misi muncul lagi, jadi total misi selesai sepanjang waktu
-- dicatat terpisah di user_mission_completions.
--
-- Idempoten: aman dijalankan berulang kali.

create table if not exists public.user_badges (
  user_id uuid not null references auth.users (id) on delete cascade,
  badge_id text not null check (char_length(badge_id) between 1 and 80),
  obtained_at timestamptz not null default now(),
  -- Diisi saat popup badge baru sudah dikirim ke aplikasi.
  seen_at timestamptz,
  primary key (user_id, badge_id)
);

create table if not exists public.user_mission_completions (
  user_id uuid not null references auth.users (id) on delete cascade,
  mission_id uuid not null references public.missions (id) on delete cascade,
  -- Tanggal misi dalam zona Asia/Jakarta.
  completed_on date not null,
  created_at timestamptz not null default now(),
  primary key (user_id, mission_id, completed_on)
);

alter table public.user_badges enable row level security;
alter table public.user_mission_completions enable row level security;

grant all on public.user_badges, public.user_mission_completions to service_role;

-- Misi yang sudah telanjur selesai sebelum tabel ini ada tetap dihitung.
insert into public.user_mission_completions (user_id, mission_id, completed_on)
select user_id, mission_id, (completed_at at time zone 'Asia/Jakarta')::date
from public.user_mission_progress
where user_id is not null
  and status = 'completed'
  and completed_at is not null
on conflict do nothing;
