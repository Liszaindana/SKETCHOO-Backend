-- Soal Explore untuk game Kenali Huruf (object_recognition) dan Hitung Hewan
-- (counting). Tanpa soal ini, poin kedua game tidak pernah tercatat.
--
-- Prompt harus memuat "huruf X" atau nama hewan karena aplikasi memakainya
-- untuk mencocokkan soal dan progres dengan stage. Jawaban mengikuti gambar di
-- aplikasi (hitung_hewan_level.dart).
--
-- Idempoten: aman dijalankan berulang kali.

insert into public.explore_questions (
  activity_type, prompt, options, correct_answer, difficulty
)
select seed.activity_type, seed.prompt, seed.options::jsonb, seed.correct_answer, 'easy'
from (
  values
    ('object_recognition', 'Pilih huruf A untuk Apel',
      '[{"key":"A","label":"A"},{"key":"B","label":"B"},{"key":"C","label":"C"}]', 'A'),
    ('object_recognition', 'Pilih huruf B untuk Bola',
      '[{"key":"A","label":"A"},{"key":"B","label":"B"},{"key":"C","label":"C"}]', 'B'),
    ('object_recognition', 'Pilih huruf C untuk Ceri',
      '[{"key":"A","label":"A"},{"key":"B","label":"B"},{"key":"C","label":"C"}]', 'C'),
    ('counting', 'Hitung jumlah bebek',
      '[{"key":"4","label":"4"},{"key":"5","label":"5"},{"key":"6","label":"6"}]', '5'),
    ('counting', 'Hitung jumlah kucing',
      '[{"key":"1","label":"1"},{"key":"2","label":"2"},{"key":"3","label":"3"}]', '2'),
    ('counting', 'Hitung jumlah ikan',
      '[{"key":"2","label":"2"},{"key":"3","label":"3"},{"key":"4","label":"4"}]', '3'),
    ('counting', 'Hitung jumlah kelinci',
      '[{"key":"3","label":"3"},{"key":"4","label":"4"},{"key":"5","label":"5"}]', '4')
) as seed(activity_type, prompt, options, correct_answer)
where not exists (
  select 1
  from public.explore_questions as question
  where question.activity_type = seed.activity_type
    and question.prompt = seed.prompt
);
