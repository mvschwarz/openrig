const MS_PER_DAY = 86_400_000;
const FIRST_STORED_DATE = Date.parse("0000-01-01T00:00:00.000Z");

/** A null cutoff leaves age-based retention disabled for this window. */
export function retentionCutoffIso(nowIso: string, days: number): string | null {
  const now = Date.parse(nowIso);
  if (Number.isNaN(now)) throw new Error(`retention: invalid nowIso ${JSON.stringify(nowIso)}`);

  const cutoff = now - days * MS_PER_DAY;
  // Retention queries compare four-digit timestamp strings. No stored date predates this range.
  return cutoff < FIRST_STORED_DATE ? null : new Date(cutoff).toISOString();
}
