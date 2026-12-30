/**
 * Nama tampilan user. `display_name` diisi saat nama diganti dari Profil;
 * `name` dan `full_name` bisa ditimpa ulang oleh Google setiap kali login.
 */
export function displayNameOf(metadata?: Record<string, unknown> | null): string | null {
  for (const key of ['display_name', 'name', 'full_name']) {
    const value = metadata?.[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return null;
}
