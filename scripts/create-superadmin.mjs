// Membuat atau mempromosikan akun superadmin SKETCHOO melalui Supabase Admin API.
// Jalankan dari folder SKETCHOO-Backend:
//   node scripts/create-superadmin.mjs --email superadmin@sketchoo.id --password "PasswordKuat123" --name "Super Admin SKETCHOO"
import { createClient } from '@supabase/supabase-js';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function loadEnv() {
  const here = dirname(fileURLToPath(import.meta.url));
  const envPath = resolve(here, '..', '.env');
  const env = { ...process.env };
  if (!existsSync(envPath)) return env;

  for (const line of readFileSync(envPath, 'utf8').split('\n')) {
    const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (!match) continue;
    if (!env[match[1]]) {
      env[match[1]] = match[2].trim().replace(/^["']|["']$/g, '');
    }
  }
  return env;
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      args[key] = next;
      i += 1;
    } else {
      args[key] = 'true';
    }
  }
  return args;
}

function validatePassword(password) {
  if (password.length < 8) return false;
  if (!/[a-z]/.test(password)) return false;
  if (!/[A-Z]/.test(password)) return false;
  if (!/[0-9]/.test(password)) return false;
  return true;
}

async function findUserByEmail(client, email) {
  for (let page = 1; page <= 20; page += 1) {
    const { data, error } = await client.auth.admin.listUsers({
      page,
      perPage: 1000,
    });
    if (error) throw new Error(`Gagal membaca daftar user: ${error.message}`);
    const match = data.users.find(
      (candidate) => candidate.email?.toLowerCase() === email,
    );
    if (match) return match;
    if (data.users.length < 1000) return null;
  }
  return null;
}

const env = loadEnv();
const args = parseArgs(process.argv.slice(2));

const url = env.SUPABASE_URL;
const serviceKey = env.SUPABASE_SECRET_KEY || env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !serviceKey) {
  console.error(
    'SUPABASE_URL dan SUPABASE_SERVICE_ROLE_KEY (atau SUPABASE_SECRET_KEY) wajib diisi di .env.',
  );
  process.exit(1);
}

const rawEmail = args.email || env.SUPERADMIN_EMAIL;
const password = args.password || env.SUPERADMIN_PASSWORD;
const name = (args.name || env.SUPERADMIN_NAME || 'Super Admin SKETCHOO').trim();
const force = args.force === 'true';

if (!rawEmail || !rawEmail.includes('@')) {
  console.error(
    'Penggunaan: node scripts/create-superadmin.mjs --email <email> --password <password> [--name "<nama>"]',
  );
  process.exit(1);
}

const email = rawEmail.trim().toLowerCase();
if (password && !validatePassword(password)) {
  console.error(
    'Password minimal 8 karakter dan wajib mengandung huruf kecil, huruf besar, serta angka.',
  );
  process.exit(1);
}

const client = createClient(url, serviceKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const existing = await findUserByEmail(client, email);

if (existing) {
  const { count: membershipCount, error: membershipError } = await client
    .from('school_memberships')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', existing.id)
    .eq('is_active', true);

  if (membershipError) {
    console.error('Gagal memeriksa membership sekolah:', membershipError.message);
    process.exit(1);
  }

  if ((membershipCount ?? 0) > 0 && !force) {
    console.error(
      `Akun ${email} masih terhubung sebagai admin/guru sekolah aktif. Gunakan email khusus superadmin atau tambahkan --force.`,
    );
    process.exit(1);
  }

  const updatePayload = {
    email_confirm: true,
    app_metadata: {
      ...(existing.app_metadata ?? {}),
      role: 'superadmin',
    },
    user_metadata: {
      ...(existing.user_metadata ?? {}),
      name,
    },
  };
  if (password) {
    updatePayload.password = password;
  }

  const { data: updated, error: updateError } =
    await client.auth.admin.updateUserById(existing.id, updatePayload);
  if (updateError || !updated.user) {
    console.error('Gagal memperbarui akun superadmin:', updateError?.message);
    process.exit(1);
  }

  console.log(
    `Akun superadmin diperbarui: id=${updated.user.id} email=${updated.user.email} role=${updated.user.app_metadata?.role}`,
  );
  process.exit(0);
}

if (!password) {
  console.error(
    'Akun belum ada di Supabase Auth, jadi --password wajib diisi (min 8 karakter, huruf besar, huruf kecil, angka).',
  );
  process.exit(1);
}

const { data: created, error: createError } =
  await client.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: { name },
    app_metadata: { role: 'superadmin' },
  });

if (createError || !created.user) {
  console.error('Gagal membuat akun superadmin:', createError?.message);
  process.exit(1);
}

console.log(
  `Akun superadmin berhasil dibuat: id=${created.user.id} email=${created.user.email} role=${created.user.app_metadata?.role}`,
);
