-- Tautkan profil siswa di kelas ke akun Supabase Auth pembelajar agar
-- join kelas lewat kode langsung muncul di daftar siswa guru tanpa duplikat.
alter table public.students
  add column if not exists user_id uuid references auth.users (id) on delete set null;

create unique index if not exists students_school_user_uidx
  on public.students (school_id, user_id)
  where user_id is not null;

create index if not exists students_user_id_idx
  on public.students (user_id)
  where user_id is not null;
