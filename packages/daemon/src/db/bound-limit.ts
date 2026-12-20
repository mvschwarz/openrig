import type Database from "better-sqlite3";

/**
 * A bound LIMIT that doesn't recompile its statement on every run.
 *
 * SQLite (3.53 in better-sqlite3 13) reads a LIMIT given by a bound parameter, as in `LIMIT ?`, while it plans: the
 * statement records that its plan depends on that parameter, and each new binding expires it, so its next step
 * compiles the SQL again (sqlite3Reprepare). better-sqlite3 binds on every `run`, `get`, `all` and `iterate`, so such a
 * statement is compiled on every call, cached or not. `LIMIT +?` is the same limit to SQLite (the unary plus leaves
 * the value as it is, and a value that isn't an integer fails as before), but SQLite doesn't look into the expression
 * while planning, so the statement keeps the plan it was compiled with: the one it runs with on its first call already,
 * before any value is bound.
 *
 * `boundLimitsUnplanned` adds that plus to each parameter that is the count or offset of a LIMIT (`LIMIT ?`,
 * `LIMIT ? OFFSET ?`, `LIMIT ?, ?`, and the named forms). Quoted text, quoted names and comments are skipped as
 * SQLite's tokenizer skips them, and any other SQL is returned unchanged.
 */
export function boundLimitsUnplanned(sql: string): string {
  if (!/limit/i.test(sql)) return sql;
  const n = sql.length;
  let out = "";
  let from = 0;
  // Past whitespace and comments from i.
  const skip = (i: number): number => {
    while (i < n) {
      const c = sql[i]!;
      if (c === "-" && sql[i + 1] === "-") { const e = sql.indexOf("\n", i); i = e < 0 ? n : e + 1; continue; }
      if (c === "/" && sql[i + 1] === "*") { const e = sql.indexOf("*/", i + 2); i = e < 0 ? n : e + 2; continue; }
      if (/\s/.test(c)) { i++; continue; }
      break;
    }
    return i;
  };
  // The end of a parameter starting at i (`?`, `?NNN`, `:name`, `@name`, `$name`), or -1.
  const parameterEnd = (i: number): number => {
    const c = sql[i];
    if (c === "?") { i++; while (i < n && /[0-9]/.test(sql[i]!)) i++; return i; }
    if ((c === ":" || c === "@" || c === "$") && i + 1 < n && /[A-Za-z0-9_]/.test(sql[i + 1]!)) {
      i += 2;
      while (i < n && /[A-Za-z0-9_]/.test(sql[i]!)) i++;
      return i;
    }
    return -1;
  };
  const plus = (at: number) => { out += sql.slice(from, at) + "+"; from = at; };
  let i = 0;
  while (i < n) {
    const c = sql[i]!;
    if ((c === "-" && sql[i + 1] === "-") || (c === "/" && sql[i + 1] === "*") || /\s/.test(c)) { i = skip(i); continue; }
    if (c === "'" || c === '"' || c === "`" || c === "[") {
      const close = c === "[" ? "]" : c;
      i++;
      while (i < n) {
        if (sql[i] === close) { if (close !== "]" && sql[i + 1] === close) { i += 2; continue; } i++; break; }
        i++;
      }
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      const start = i;
      while (i < n && /[A-Za-z0-9_$]/.test(sql[i]!)) i++;
      if (i - start !== 5 || sql.slice(start, i).toLowerCase() !== "limit") continue;
      // LIMIT a [, b | OFFSET b]: each operand that is a lone parameter.
      for (let operand = 0; operand < 2; operand++) {
        const at = skip(i);
        const end = parameterEnd(at);
        if (end < 0) break;
        plus(at);
        i = end;
        const next = skip(i);
        if (sql[next] === ",") { i = next + 1; continue; }
        if (/^offset\b/i.test(sql.slice(next, next + 7))) { i = next + 6; continue; }
        break;
      }
      continue;
    }
    i++;
  }
  return from === 0 ? sql : out + sql.slice(from);
}

// Connections whose next prepare compiles the unplanned text. The prepare takes the mark as it starts, so a prepare
// made while it runs (a virtual-table constructor's, say), on this connection or another, compiles as written.
const armed = new WeakSet<object>();

/** Runs `compile`, whose first prepare on `db` (below) compiles `boundLimitsUnplanned` of its text. The statement cache
 *  compiles its shared statements this way: no caller holds a shared statement, only a handle, whose source and string
 *  are the text as written. Every other prepare compiles the text as written, so a statement a caller holds (one the
 *  cache doesn't keep, or a handle's own) has the driver's source and string. A handle that adopts the shared statement
 *  (statement-cache.ts) shows its source as written too, unless values were bound to it. */
export function compilingUnplanned<T>(db: Database.Database, compile: () => T): T {
  armed.add(db);
  try { return compile(); } finally { armed.delete(db); }
}

/** The connection's `prepare`, marked by `compilingUnplanned`, compiles `boundLimitsUnplanned` of its text; otherwise
 *  the text as given. Wrappers outside this one (timing tags, the statement cache) see and key on the text as written.
 *  A text that isn't a string goes to the driver untouched, which refuses it as before. As in sqlite-timing.ts, the
 *  driver's `prepare` is looked up on the prototype at each call, so a spy on it still sees every prepare. */
export function withUnplannedBoundLimits(db: Database.Database): Database.Database {
  type Prepare = (this: Database.Database, source: string) => Database.Statement;
  const own = Object.hasOwn(db, "prepare") ? (db.prepare as Prepare) : undefined;
  db.prepare = ((source: string) => {
    const text = armed.delete(db) && typeof source === "string" ? boundLimitsUnplanned(source) : source;
    return (own ?? (Object.getPrototypeOf(db) as { prepare: Prepare }).prepare).call(db, text);
  }) as typeof db.prepare;
  return db;
}
