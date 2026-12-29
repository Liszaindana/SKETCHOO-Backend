-- Tambah aktivitas Explore 'puzzle' (game Susun Gambar) beserta 4 stage-nya.
--
-- Aplikasi mengirim jawaban 'selesai' ketika semua kepingan sudah terpasang.
-- Prompt harus memuat kata "puzzle" dan nama hewannya karena aplikasi memakai
-- keduanya untuk mencocokkan soal dan progres dengan stage.
--
-- Idempoten: aman dijalankan berulang kali.

alter table public.explore_questions
  drop constraint if exists explore_questions_activity_type_check;

alter table public.explore_questions
  add constraint explore_questions_activity_type_check
  check (activity_type in ('object_recognition', 'body_parts', 'counting', 'puzzle'));

insert into public.explore_questions (
  activity_type, prompt, options, correct_answer, difficulty
)
select
  'puzzle',
  seed.prompt,
  '[{"key": "selesai", "label": "Selesai"}, {"key": "belum", "label": "Belum selesai"}]'::jsonb,
  'selesai',
  seed.difficulty
from (
  values
    ('Susun puzzle bebek', 'easy'),
    ('Susun puzzle panda', 'easy'),
    ('Susun puzzle dinosaurus', 'medium'),
    ('Susun puzzle rubah', 'hard')
) as seed(prompt, difficulty)
where not exists (
  select 1
  from public.explore_questions as question
  where question.activity_type = 'puzzle'
    and question.prompt = seed.prompt
);
