import type Database from "better-sqlite3";

/** A Needs you card's reference: three capital letters (this computer's code) and a number of at least four digits, like
 *  NWX-0141. Core mints it once, when a row is or becomes a person's ask, and keeps it as the row's own `ref:<REF>` tag. Every
 *  Studio, the network relay and an agent read that one tag, so the card has the same reference everywhere. The `ref:` tag is
 *  Core's own: a caller's `ref:` tags are dropped on every write (dropRefTags). */
export const REF = /^([A-Z]{2,4})-(\d{4,})$/;
export const REF_TAG_PREFIX = "ref:";
/** This computer's code: three capital letters. GEN is the workstream-less code Studio used for its own numbers; it isn't a
 *  computer's code. */
export const REF_CODE = /^[A-Z]{3}$/;
export const REF_CODE_KEY = "queue.ref_code";
const RESERVED_CODES = new Set(["GEN"]);

export const isRefTag = (tag: unknown): tag is string => typeof tag === "string" && tag.startsWith(REF_TAG_PREFIX);
export const refOfTags = (tags: readonly string[] | null | undefined): string | null =>
  (tags ?? []).map((t) => (isRefTag(t) ? t.slice(REF_TAG_PREFIX.length) : "")).find((v) => REF.test(v)) ?? null;

/** A caller's tags without any `ref:` tag: only Core numbers a card. */
export function dropRefTags(tags: readonly string[] | null | undefined): string[] | null | undefined {
  if (!tags) return tags as null | undefined;
  return tags.filter((t) => !isRefTag(t));
}

/** As a person types it: "nwx-141", "NWX-0141" and "#NWX0141" are the same reference. Null when it isn't one. */
export function normalizeRef(text: string): string | null {
  const m = /^#?([A-Za-z]{2,4})-?0*(\d{1,9})$/.exec(text.trim());
  if (!m) return null;
  const ref = `${m[1]!.toUpperCase()}-${m[2]!.padStart(4, "0")}`;
  return REF.test(ref) ? ref : null;
}

/** This computer's code when the person hasn't set one: its name's first letter, then two letters drawn from its host id
 *  ("studio-box1" → S and two more), so two computers named alike ("Mac mini 1", "Mac mini 2") don't share a code. A name with no letter, or
 *  the generated host-<hex> name, takes all three from the id. Never GEN. A person can set friendlier letters (queue.ref_code); two
 *  computers set to the same letters still work, and a reference both carry is reported as ambiguous, never guessed. */
export function defaultRefCode(hostName: string | null | undefined, hostId: string | null | undefined): string | null {
  const name = typeof hostName === "string" && hostName !== "localhost" && !/^host-[0-9a-f]{8}$/.test(hostName) ? hostName : "";
  const first = name.replace(/[^A-Za-z]/g, "").toUpperCase().slice(0, 1);
  const id = typeof hostId === "string" && hostId ? hostId : name;
  if (!id) return null;
  let h = 0x811c9dc5;                                   // FNV-1a over the id: stable for this computer
  for (const ch of id) { h ^= ch.charCodeAt(0); h = Math.imul(h, 0x01000193) >>> 0; }
  const letter = () => { const c = String.fromCharCode(65 + (h % 26)); h = Math.floor(h / 26); return c; };
  const code = (first || letter()) + letter() + letter();
  return RESERVED_CODES.has(code) ? `${code.slice(0, 2)}X` : code;
}

/** The code to mint with: the person's own setting when it is three capital letters, else the default. */
export function resolveRefCode(setting: unknown, hostName: string | null | undefined, hostId: string | null | undefined): string | null {
  const own = typeof setting === "string" ? setting.trim().toUpperCase() : "";
  if (REF_CODE.test(own) && !RESERVED_CODES.has(own)) return own;
  return defaultRefCode(hostName, hostId);
}

export function isValidRefCode(value: string): boolean {
  return REF_CODE.test(value) && !RESERVED_CODES.has(value);
}

/**
 * The next number for `code`, inside the caller's transaction: one more than the highest of the counter and every number of that code
 * already on a row's ref: tag, so a number is never handed out twice, whatever brought a row in (a transfer keeps rows as they were, a
 * counter can be lost or behind). The tags are read as an exact range on the tag index, which only holds this code's references.
 */
export function mintRef(db: Database.Database, code: string): string {
  const row = db.prepare("SELECT last FROM queue_ref_counters WHERE code = ?").get(code) as { last: number } | undefined;
  let last = row?.last ?? 0;
  const tags = db.prepare("SELECT tag FROM queue_item_tags WHERE tag >= ? AND tag < ?")
    .all(`${REF_TAG_PREFIX}${code}-`, `${REF_TAG_PREFIX}${code}.`) as Array<{ tag: string }>;
  for (const { tag } of tags) {
    const m = REF.exec(tag.slice(REF_TAG_PREFIX.length));
    if (m && m[1] === code) last = Math.max(last, Number(m[2]));
  }
  const n = last + 1;
  db.prepare("INSERT INTO queue_ref_counters (code, last) VALUES (?, ?) ON CONFLICT(code) DO UPDATE SET last = excluded.last").run(code, n);
  return `${code}-${String(n).padStart(4, "0")}`;
}
