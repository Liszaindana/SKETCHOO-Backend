/**
 * Menjumlah nilai terbaik per level. Mengulang level hanya menambah
 * selisihnya bila hasilnya lebih baik, jadi EXP tidak bisa dikumpulkan
 * dengan mengulang level yang sama.
 */
export function sumBestScores<Row>(
  rows: Row[] | null | undefined,
  keyOf: (row: Row) => string,
  scoreOf: (row: Row) => number | null | undefined,
): number {
  const best = new Map<string, number>();
  for (const row of rows ?? []) {
    const key = keyOf(row);
    best.set(key, Math.max(best.get(key) ?? 0, scoreOf(row) ?? 0));
  }
  return [...best.values()].reduce((total, score) => total + score, 0);
}
