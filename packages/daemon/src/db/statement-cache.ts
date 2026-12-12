import type Database from "better-sqlite3";

/** How many compiled statements a connection keeps, least recently prepared first out. */
export const STATEMENT_CACHE_MAX = 512;

type Statement = Database.Statement<unknown[], unknown>;
type Methods = Record<string, (...args: unknown[]) => unknown>;

/**
 * Compile each SQL text once per connection. better-sqlite3 compiles on every `db.prepare`, and the daemon prepares
 * inline at each call, so a busy daemon spent about as long compiling the same few dozen statements as running them.
 *
 * `db.prepare(sql)` now returns a handle. In its default mode the handle runs the connection's one compiled statement
 * for that text. A handle gets its own statement, compiled when needed, once it is given a mode (`pluck`, `expand`,
 * `raw`, `safeIntegers`) or bound parameters (`bind`), or when the shared statement is busy (an iteration is open), so
 * no handle sees another's mode, parameters or open iteration. A text is compiled again after any schema change, so a
 * statement that doesn't compile throws at `prepare`, as before, and so does a prepare on a closed connection.
 */
export function withStatementCache(db: Database.Database): Database.Database {
  const compile = db.prepare.bind(db) as (source: string) => Statement;
  const cache = new Map<string, Statement>();
  // The schema cookies of main and temp: any schema change, by this connection or another, moves one. A cached
  // statement is reused only while both are as they were when it was compiled, so SQL that would no longer compile
  // (a dropped table) still throws at prepare.
  // These two reads are the cache's own: they use the driver's methods as they were at setup, untimed, so they never
  // count as the application's statements.
  let schema: string | null = null;
  const driverPrepare = (Object.getPrototypeOf(db) as { prepare: (source: string) => Statement }).prepare;
  const cookies = [driverPrepare.call(db, "PRAGMA main.schema_version").pluck(), driverPrepare.call(db, "PRAGMA temp.schema_version").pluck()];
  const read = (Object.getPrototypeOf(cookies[0]) as { get: (this: Statement) => unknown }).get;
  const schemaNow = () => `${read.call(cookies[0]!) as number}:${read.call(cookies[1]!) as number}`;

  // The connection's default integer mode, which a statement takes when it is compiled (the driver starts with it off;
  // createDb never changes it before this). A handle's own statement is compiled later, so it is given the mode the
  // handle was prepared under, as the driver's statement would have it.
  let safeIntegers = false;

  db.prepare = ((source: string) => {
    // A closed connection throws as the driver does.
    if (!db.open) return compile(source);
    const now = schemaNow();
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
    // A statement that fails to run (another connection's schema change surfaces there) is compiled again next time,
    // so the prepare after it reports what the driver's would.
    const preparedSafe = safeIntegers;
    return handle(source, shared, () => {
      const own = compile(source);
      if (safeIntegers !== preparedSafe) own.safeIntegers(preparedSafe);
      return own;
    }, () => { if (cache.get(source) === kept) cache.delete(source); });
  }) as typeof db.prepare;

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
  let own: Statement | null = null;
  const mine = () => (own ??= compile());
  const target = () => own ?? (shared.busy ? mine() : shared);
  const run = (method: string) => (...args: unknown[]) => {
    const statement = target();
    try {
      return (statement as unknown as Methods)[method]!(...args);
    } catch (error) {
      if (statement === shared) failed();
      throw error;
    }
  };
  const configure = (method: string) => function (this: Statement, ...args: unknown[]) {
    (mine() as unknown as Methods)[method]!(...args);
    return this;
  };
  // The handle keeps the driver's Statement prototype, so `instanceof` and prototype spies see what they did before.
  const value = (v: unknown) => ({ value: v, enumerable: true, writable: true, configurable: true });
  const getter = (get: () => unknown) => ({ get, enumerable: true, configurable: true });
  return Object.create(Object.getPrototypeOf(shared) as object, {
    run: value(run("run")), get: value(run("get")), all: value(run("all")), iterate: value(run("iterate")),
    columns: value(() => target().columns()),
    pluck: value(configure("pluck")), expand: value(configure("expand")), raw: value(configure("raw")),
    safeIntegers: value(configure("safeIntegers")), bind: value(configure("bind")),
    source: getter(() => source),
    reader: getter(() => shared.reader),
    readonly: getter(() => shared.readonly),
    busy: getter(() => (own ?? shared).busy),
    database: getter(() => shared.database),
  }) as Statement;
}
