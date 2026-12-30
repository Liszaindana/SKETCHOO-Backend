-- Nama tampilan unik: satu nama hanya bisa dipakai satu akun.
--
-- name_key adalah nama yang sudah diseragamkan (huruf kecil, spasi rapi),
-- jadi "Pasya", "pasya", dan " PASYA " dianggap nama yang sama.
--
-- Idempoten: aman dijalankan berulang kali.

create table if not exists public.usernames (
  name_key text primary key check (char_length(name_key) between 1 and 160),
  user_id uuid not null unique references auth.users (id) on delete cascade,
  created_at timestamptz not null default now()
);

alter table public.usernames enable row level security;
grant all on public.usernames to service_role;

-- Akun lama: pemilik pertama mendapat namanya.
insert into public.usernames (name_key, user_id)
select name_key, id
from (
  select
    id,
    created_at,
    lower(btrim(regexp_replace(
      normalize(
        coalesce(
          nullif(btrim(raw_user_meta_data ->> 'display_name'), ''),
          nullif(btrim(raw_user_meta_data ->> 'name'), ''),
          nullif(btrim(raw_user_meta_data ->> 'full_name'), '')
        ),
        NFKC
      ),
      '\s+', ' ', 'g'
    ))) as name_key
  from auth.users
) as named
where name_key is not null
  and char_length(name_key) between 1 and 160
order by created_at
on conflict do nothing;

-- Hadiah level adalah EXP; bintang hanya untuk nilai gambar 1-3.
update public.sketch_challenge_levels
set subtitle = 'Sampai 20 EXP'
where subtitle = '+20 Bintang';
