-- Tempat menyimpan gambar anak untuk cover History.
-- Bucket sengaja private tanpa policy: hanya backend (service_role) yang bisa
-- membaca, lalu memberi URL sementara kepada pemilik gambarnya.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'artworks',
  'artworks',
  false,
  10485760,
  array['image/png', 'image/jpeg', 'image/webp']
)
on conflict (id) do update set
  public = excluded.public,
  file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;
