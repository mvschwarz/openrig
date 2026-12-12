import type Database from "better-sqlite3";

/** How many compiled statements a connection keeps, least recently prepared first out. */
export const STATEMENT_CACHE_MAX = 512;

type Statement = Database.Statement<unknown[], unknown>;
type Methods = Record<string, (...args: unknown[]) => unknown>;

/** SQL that attaches a database. The schema cookies below cover main and temp only, so a connection that has ever
 *  attached one stops reusing statements. */
const ATTACHES = /(?:^|;)\s*attach\b/i;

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
 * cookies can't be read, or the connection has attached a database, the prepare is the driver's own, uncached.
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
  // The connection's default integer mode (the driver starts with it off; createDb never changes it before this).
  let safeIntegers = false;
  const notice = (source: string) => {
    if (!attached && ATTACHES.test(source)) { attached = true; cache.clear(); }
  };

  db.prepare = ((source: string) => {
    notice(source);
    if (!db.open || attached) return compile(source);
    let now: string;
    // A cookie read can fail (busy timeout, I/O error, a prepare inside a running user function) where a prepare
    // wouldn't: prepare as the driver does, uncached.
    try { now = schemaNow(); } catch { return compile(source); }
    if (now !== schema) { cache.clear(); schema = now; }
    let shared = cache.get(source);
    if (shared) {
      cache.delete(source); // most recently prepared last
    } else {
      shared = compile(source);
      if (cache.size >= STATEMENT_CACHE_MAX) cache.delete(cache.keys().next().value!);
    }
    cache.set(source, shared);
    const kept = shared;
    const preparedSafe = safeIntegers;
    return handle(source, shared, () => {
      const own = compile(source);
      if (safeIntegers !== preparedSafe) own.safeIntegers(preparedSafe);
      return own;
    }, () => { if (cache.get(source) === kept) cache.delete(source); });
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

function handle(source: string, shared: Statement, compile: () => Statement, failed: () => void): Statement {
  const proto = Object.getPrototypeOf(shared) as Methods;
  let own: Statement | null = null;
  // Modes and parameters given before the handle's own statement could be compiled (its table dropped, or the
  // connection closed, since the prepare): applied when it is, at the first run, where the driver's error would come.
  let pending: Array<[string, unknown[]]> | null = null;
  let iterating = false; // this handle's iteration of the shared statement is open
  const mine = () => {
    if (!own) {
      own = compile();
      for (const [method, args] of pending ?? []) (own as unknown as Methods)[method]!(...args);
      pending = null;
    }
    return own;
  };
  const target = () => (own || pending ? mine() : shared.busy ? mine() : shared);
  const guarded = <T>(fn: () => T): T => {
    try { return fn(); } catch (error) { failed(); throw error; }
  };
  const run = (method: "run" | "get" | "all") => (...args: unknown[]) =>
    guarded(() => (target() as unknown as Methods)[method]!(...args));
  const iterate = (...args: unknown[]) => {
    const statement = guarded(target);
    const rows = guarded(() => (statement as unknown as Methods).iterate!(...args) as IterableIterator<unknown>);
    const onShared = statement === shared;
    if (onShared) iterating = true;
    const end = <T>(result: T & { done?: boolean }) => { if (onShared && result.done) iterating = false; return result; };
    const step: IterableIterator<unknown> = {
      next: (...value: [] | [unknown]) => end(guarded(() => rows.next(...value))),
      return: (value?: unknown) => {
        try { return guarded(() => (rows.return ? rows.return(value) : { done: true as const, value })); }
        finally { if (onShared) iterating = false; }
      },
      [Symbol.iterator]() { return step; },
    };
    return step;
  };
  const configure = (method: string) => function (this: Statement, ...args: unknown[]) {
    if (!own) {
      try { mine(); } catch { (pending ??= []).push([method, args]); return this; }
    }
    (own as unknown as Methods)[method]!(...args);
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
    busy: getter(() => (own?.busy ?? false) || (iterating && shared.busy)),
    database: getter(() => shared.database),
  };
  // Any other function of the driver's Statement (toString at 13.0.3) runs on the statement this handle stands for.
  for (const name of Object.getOwnPropertyNames(proto)) {
    if (name === "constructor" || Object.hasOwn(members, name) || typeof proto[name] !== "function") continue;
    members[name] = value((...args: unknown[]) => proto[name]!.apply(own ?? shared, args));
  }
  // The handle keeps the driver's Statement prototype, so `instanceof` and prototype spies see what they did before.
  return Object.create(proto, members) as Statement;
}
