import type Database from "better-sqlite3";
import { compilingUnplanned } from "./bound-limit.js";

/** How many compiled statements a connection keeps, least recently prepared first out. */
export const STATEMENT_CACHE_MAX = 512;

type Statement = Database.Statement<unknown[], unknown>;
type Methods = Record<string, (...args: unknown[]) => unknown>;

/** Whether SQL has a statement that begins with ATTACH. Quoted text and comments are skipped as SQLite's tokenizer
 *  skips them, so a comment can't hide an ATTACH and a column such as attachment_type is no match. An over-match (in a
 *  trigger body, say) only stops reuse. The schema cookies cover main and temp only, so a connection that has ever
 *  attached a database stops reusing statements. */
export function attachesDatabase(sql: string): boolean {
  let i = 0;
  let atStart = true;
  const n = sql.length;
  while (i < n) {
    const c = sql[i]!;
    if (c === "-" && sql[i + 1] === "-") { const e = sql.indexOf("\n", i); i = e < 0 ? n : e + 1; continue; }
    if (c === "/" && sql[i + 1] === "*") { const e = sql.indexOf("*/", i + 2); i = e < 0 ? n : e + 2; continue; }
    if (/\s/.test(c)) { i++; continue; }
    if (c === ";") { atStart = true; i++; continue; }
    if (c === "'" || c === '"' || c === "`" || c === "[") {
      const close = c === "[" ? "]" : c;
      i++;
      while (i < n) {
        if (sql[i] === close) { if (close !== "]" && sql[i + 1] === close) { i += 2; continue; } i++; break; }
        i++;
      }
      atStart = false;
      continue;
    }
    if (atStart && /^attach\b/i.test(sql.slice(i, i + 7))) return true;
    atStart = false;
    i++;
  }
  return false;
}

/**
 * Compile each SQL text once per connection. better-sqlite3 compiles on every `db.prepare`, and the daemon prepares
 * inline at each call, so a busy daemon spent about as long compiling the same few dozen statements as running them.
 *
 * `db.prepare(sql)` returns a handle on the driver's Statement prototype. In its default mode the handle runs the
 * connection's one compiled statement for that text. A handle runs its own statement instead once it is given a mode
 * (`pluck`, `expand`, `raw`, `safeIntegers`) or bound parameters (`bind`), or when the shared statement is busy (an
 * iteration is open, including the handle's own: where the driver would refuse with "statement busy", the handle runs
 * on its own statement). That statement takes the integer mode the handle was prepared under.
 *
 * The driver's prepare contract is kept: a text is compiled again after any change to the main or temp schema (each
 * prepare reads their schema cookies), so SQL that no longer compiles throws at `prepare`; a prepare on a closed
 * connection throws; a change of connection default (`defaultSafeIntegers`, `unsafeMode`) applies to statements
 * prepared after it. A cached statement that fails in any way is dropped, so the next prepare compiles again. When the
 * cookies can't be read (a busy timeout or an I/O error), or the connection has attached a database, the prepare is
 * the driver's own, uncached.
 */
export function withStatementCache(db: Database.Database): Database.Database {
  const compile = db.prepare.bind(db) as (source: string) => Statement;
  const cache = new Map<string, Statement>();
  // The cache's own reads, with the driver's methods as they were at setup and untimed, so they never count as the
  // application's statements.
  const driverPrepare = (Object.getPrototypeOf(db) as { prepare: (source: string) => Statement }).prepare;
  const cookies = [driverPrepare.call(db, "PRAGMA main.schema_version").pluck(), driverPrepare.call(db, "PRAGMA temp.schema_version").pluck()];
  const read = (Object.getPrototypeOf(cookies[0]) as { get: (this: Statement) => unknown }).get;
  const schemaNow = () => `${read.call(cookies[0]!) as number}:${read.call(cookies[1]!) as number}`;
  let schema: string | null = null;
  let attached = false;
  // Shared statements a handle has taken as its own (below); other handles run their own statements instead.
  const taken = new WeakSet<Statement>();
  // The connection's default integer mode (the driver starts with it off; createDb never changes it before this).
  let safeIntegers = false;
  const notice = (source: string) => {
    if (!attached && attachesDatabase(source)) { attached = true; cache.clear(); }
  };

  db.prepare = ((source: string) => {
    if (!db.open || attached) return compile(source);
    let now: string;
    // A cookie read can fail (a busy timeout, an I/O error) where a prepare
    // wouldn't: prepare as the driver does, uncached.
    try {
      now = schemaNow();
    } catch {
      const statement = compile(source);
      notice(source);
      return statement;
    }
    if (now !== schema) { cache.clear(); schema = now; }
    let shared = cache.get(source);
    if (shared) {
      cache.delete(source); // most recently prepared last
    } else {
      // A bound LIMIT doesn't recompile the shared statement on each run (bound-limit.ts).
      shared = compilingUnplanned(db, () => compile(source));
      // Texts are looked at when first compiled; one that attaches is the driver's own from then on.
      notice(source);
      if (attached) return shared;
      if (cache.size >= STATEMENT_CACHE_MAX) cache.delete(cache.keys().next().value!);
    }
    cache.set(source, shared);
    const kept = shared;
    const preparedSafe = safeIntegers;
    const evict = () => { if (cache.get(source) === kept) cache.delete(source); };
    return handle(source, shared, () => {
      const own = compile(source);
      if (safeIntegers !== preparedSafe) own.safeIntegers(preparedSafe);
      return own;
    }, evict, () => {
      // The statement compiled at this handle's prepare becomes its own; no other handle runs it from now on.
      if (taken.has(kept) || kept.busy) return null;
      taken.add(kept);
      evict();
      return kept;
    }, () => taken.has(kept));
  }) as typeof db.prepare;

  const exec = db.exec.bind(db);
  db.exec = ((source: string) => { notice(source); return exec(source); }) as typeof db.exec;

  // A statement takes the connection's defaults when it is compiled, so a change of default starts the cache over:
  // statements prepared before keep their modes, as the driver's do, and those prepared after take the new default.
  for (const name of ["defaultSafeIntegers", "unsafeMode"] as const) {
    const setDefault = (db[name] as (...args: unknown[]) => Database.Database).bind(db);
    (db as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
      cache.clear();
      setDefault(...args);
      if (name === "defaultSafeIntegers") safeIntegers = args[0] === undefined ? true : Boolean(args[0]);
      return db;
    };
  }

  return db;
}

function handle(source: string, shared: Statement, compile: () => Statement, failed: () => void,
  adopt: () => Statement | null, isTaken: () => boolean): Statement {
  const proto = Object.getPrototypeOf(shared) as Methods;
  let own: Statement | null = null;
  // This handle's iterations of the shared statement still open; each leaves once, at its last row, a failed step or
  // its return, however often a finished one is called again.
  const live = new Set<object>();
  const mine = () => (own ??= compile());
  const target = () => own ?? (shared.busy || isTaken() ? mine() : shared);
  const guarded = <T>(fn: () => T): T => {
    try { return fn(); } catch (error) { failed(); throw error; }
  };
  const run = (method: "run" | "get" | "all") => (...args: unknown[]) =>
    guarded(() => (target() as unknown as Methods)[method]!(...args));
  const iterate = (...args: unknown[]) => {
    const statement = guarded(target);
    const rows = guarded(() => (statement as unknown as Methods).iterate!(...args) as IterableIterator<unknown>);
    const token = {};
    if (statement === shared && statement !== own) live.add(token);
    const leave = () => { live.delete(token); };
    // A step that ends the iteration, by its last row or by failing, ends this handle's hold on the shared statement.
    const step = <T>(fn: () => T & { done?: boolean }) => {
      try {
        const result = guarded(fn);
        if (result.done) leave();
        return result;
      } catch (error) {
        leave();
        throw error;
      }
    };
    const rowsOut: IterableIterator<unknown> = {
      next: (...value: [] | [unknown]) => step(() => rows.next(...value)),
      return: (value?: unknown) => {
        try { return guarded(() => (rows.return ? rows.return(value) : { done: true as const, value })); }
        finally { leave(); }
      },
      [Symbol.iterator]() { return rowsOut; },
    };
    return rowsOut;
  };
  // A mode or parameters go to the handle's own statement, by the driver's own setter, so values are copied and
  // checked at the call and errors come there. When that statement can't be compiled now (its table dropped or the
  // connection closed since the prepare), the statement compiled at the prepare is taken as the handle's own, as the
  // driver's handle would hold it; only if another handle has taken it, or it is busy, does the compile error stand.
  // An adopted statement was compiled for sharing, from the unplanned text (bound-limit.ts); unbound, its string is the
  // source as written, as the driver's would be.
  let adopted = false;
  let bound = false;
  const configure = (method: string) => function (this: Statement, ...args: unknown[]) {
    if (!own) {
      try {
        own = compile();
      } catch (error) {
        const kept = adopt();
        if (!kept) throw error;
        own = kept;
        adopted = true;
      }
    }
    (own as unknown as Methods)[method]!(...args);
    if (method === "bind") bound = true;
    return this;
  };
  const value = (v: unknown) => ({ value: v, enumerable: true, writable: true, configurable: true });
  const getter = (get: () => unknown) => ({ get, enumerable: true, configurable: true });
  const members: PropertyDescriptorMap = {
    run: value(run("run")), get: value(run("get")), all: value(run("all")), iterate: value(iterate),
    columns: value(() => (own ?? shared).columns()),
    pluck: value(configure("pluck")), expand: value(configure("expand")), raw: value(configure("raw")),
    safeIntegers: value(configure("safeIntegers")), bind: value(configure("bind")),
    source: getter(() => source),
    reader: getter(() => shared.reader),
    readonly: getter(() => shared.readonly),
    // Busy while the handle's own statement runs or any of its iterations of the shared statement is open.
    busy: getter(() => (own?.busy ?? false) || (live.size > 0 && shared.busy)),
    database: getter(() => shared.database),
  };
  // toString is the driver's text of the handle's statement: with its bound values once it has its own statement,
  // otherwise the source as written, since a handle without its own statement has no parameters bound (the shared
  // statement may be another handle's, bound, once taken).
  Object.defineProperty(members, "toString", { value: value(() => (own && !(adopted && !bound) ? String(own) : source)), enumerable: true });
  // Any other function of the driver's Statement runs on the statement this handle stands for (none at 13.0.3).
  for (const name of Object.getOwnPropertyNames(proto)) {
    if (name === "constructor" || Object.hasOwn(members, name) || typeof proto[name] !== "function") continue;
    members[name] = value((...args: unknown[]) => proto[name]!.apply(own ?? (isTaken() ? mine() : shared), args));
  }
  // The handle keeps the driver's Statement prototype, so `instanceof` and prototype spies see what they did before.
  return Object.create(proto, members) as Statement;
}
