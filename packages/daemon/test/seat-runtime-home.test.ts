import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import path from "node:path";
import Database from "better-sqlite3";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { userHome } from "../src/openrig-compat.js";
import { seatRuntimeHomeBySession, codexObservationHomeForSession, claudeConfigRootFor, daemonClaudeConfigDir, declaredRuntimeHomes, effectiveRuntimeHome, seatAccountHome, seatRuntimeHome, withoutRuntimeHomes, withoutIgnoredRuntimeHomes } from "../src/domain/seat-runtime-home.js";

// A seat's own runtime home comes from its stored `env:`: the member's value, else the rig's.
const open: Database.Database[] = [];
afterEach(() => { for (const db of open.splice(0)) db.close(); });

function db(rows: { rig?: object; members: Record<string, object | undefined> }) {
  const d = new Database(":memory:"); open.push(d);
  d.exec("CREATE TABLE rigs(id TEXT, env_json TEXT); CREATE TABLE nodes(id TEXT, rig_id TEXT, env_json TEXT);");
  d.prepare("INSERT INTO rigs VALUES ('rig', ?)").run(rows.rig ? JSON.stringify(rows.rig) : null);
  for (const [id, env] of Object.entries(rows.members)) {
    d.prepare("INSERT INTO nodes VALUES (?, 'rig', ?)").run(id, env ? JSON.stringify(env) : null);
  }
  return d;
}

describe("seatRuntimeHome", () => {
  it("does not fall back to daemon credentials when the stored account selection cannot be read", () => {
    const d = db({ members: { a: undefined } });
    d.exec("ALTER TABLE nodes ADD COLUMN account_home TEXT; ALTER TABLE nodes ADD COLUMN runtime TEXT");
    d.prepare("UPDATE nodes SET account_home = ?, runtime = 'codex' WHERE id = 'a'").run("/accounts/selected");
    expect(seatAccountHome(d, "a", "codex")).toBe("/accounts/selected");
    d.close(); open.splice(open.indexOf(d), 1);
    expect(() => effectiveRuntimeHome(d, "a", "codex", "/accounts/daemon")).toThrow();
  });

  it("refuses an invalid stored selection rather than silently choosing a different home", () => {
    const d = db({ members: { a: undefined } });
    d.exec("ALTER TABLE nodes ADD COLUMN account_home TEXT; ALTER TABLE nodes ADD COLUMN runtime TEXT");
    d.prepare("UPDATE nodes SET account_home = ?, runtime = 'codex' WHERE id = 'a'").run("relative-home");
    expect(() => effectiveRuntimeHome(d, "a", "codex", "/accounts/daemon")).toThrow(/stored account-home selection is invalid/);
  });

  it("takes the member's value over the rig's, per runtime", () => {
    const d = db({ rig: { CLAUDE_CONFIG_DIR: "/homes/rig-claude", CODEX_HOME: "/homes/rig-codex" },
      members: { a: { CODEX_HOME: "/homes/a-codex" }, b: undefined } });
    expect(seatRuntimeHome(d, "a", "codex")).toEqual({ home: "/homes/a-codex", source: "member" });
    expect(seatRuntimeHome(d, "a", "claude-code")).toEqual({ home: "/homes/rig-claude", source: "rig" });
    expect(seatRuntimeHome(d, "b", "codex")).toEqual({ home: "/homes/rig-codex", source: "rig" });
  });

  it("reports a value that isn't an absolute path instead of using it, and a member's ignored value still shadows the rig's", () => {
    const d = db({ rig: { CODEX_HOME: "/homes/rig-codex" }, members: { a: { CODEX_HOME: "relative/codex" } } });
    expect(seatRuntimeHome(d, "a", "codex")).toEqual({ ignored: { source: "member", value: "relative/codex" } });
    expect(effectiveRuntimeHome(d, "a", "codex", "/daemon/codex")).toBe("/daemon/codex");
  });

  it("is empty for a seat that declares nothing, an unknown node or no node", () => {
    const d = db({ members: { a: { FOO: "bar" } } });
    expect(seatRuntimeHome(d, "a", "claude-code")).toEqual({});
    expect(seatRuntimeHome(d, "missing", "claude-code")).toEqual({});
    expect(seatRuntimeHome(d, undefined, "claude-code")).toEqual({});
    expect(effectiveRuntimeHome(d, "a", "claude-code", undefined)).toBeUndefined();
    expect(effectiveRuntimeHome(d, "a", "claude-code", "/daemon/claude")).toBe("/daemon/claude");
  });

  it("normalizes a declared home", () => {
    const d = db({ members: { a: { CLAUDE_CONFIG_DIR: "/homes//seat/./claude/" } } });
    expect(seatRuntimeHome(d, "a", "claude-code").home).toBe("/homes/seat/claude/");
  });

  it("reads nothing from a database without stored env", () => {
    const d = new Database(":memory:"); open.push(d);
    d.exec("CREATE TABLE rigs(id TEXT); CREATE TABLE nodes(id TEXT, rig_id TEXT);");
    expect(seatRuntimeHome(d, "a", "codex")).toEqual({});
    expect(declaredRuntimeHomes(d, "codex")).toEqual([]);
  });
});

describe("withoutRuntimeHomes and claudeConfigRootFor", () => {
  it("leaves both home variables out of a one-off env and keeps the rest", () => {
    expect(withoutRuntimeHomes({ CODEX_HOME: "/homes/b", CLAUDE_CONFIG_DIR: "/homes/c", DEBUG: "1" })).toEqual({ DEBUG: "1" });
  });

  it("reads a seat's own Claude config dir, else the daemon's selection, else ~/.claude", () => {
    const d = db({ members: { own: { CLAUDE_CONFIG_DIR: "/homes/own" }, plain: undefined } });
    expect(claudeConfigRootFor(d, "own", { CLAUDE_CONFIG_DIR: "/daemon/claude" }, "/users/op")).toBe("/homes/own");
    expect(claudeConfigRootFor(d, "plain", { CLAUDE_CONFIG_DIR: "/daemon/claude" }, "/users/op")).toBe(path.resolve("/daemon/claude"));
    expect(claudeConfigRootFor(d, "plain", {}, "/users/op")).toBe(path.join("/users/op", ".claude"));
    expect(claudeConfigRootFor(d, undefined, {}, "/users/op")).toBe(path.join("/users/op", ".claude"));
  });

  it("delegates claudeConfigRootFor to daemonClaudeConfigDir when CLAUDE_CONFIG_DIR is unset, empty, or relative", () => {
    const d = db({ members: { own: { CLAUDE_CONFIG_DIR: "/homes/own" }, plain: undefined } });
    for (const env of [{}, { CLAUDE_CONFIG_DIR: "" }, { CLAUDE_CONFIG_DIR: "rel/claude" }]) {
      expect(claudeConfigRootFor(d, "plain", env, "/users/op")).toBe(daemonClaudeConfigDir(env, "/users/op"));
      expect(claudeConfigRootFor(d, undefined, env, "/users/op")).toBe(daemonClaudeConfigDir(env, "/users/op"));
      expect(claudeConfigRootFor(d, "own", env, "/users/op")).toBe("/homes/own");
    }
    expect(claudeConfigRootFor(d, "plain", {}, "/users/op")).toBe(path.join("/users/op", ".claude"));
    expect(claudeConfigRootFor(d, "plain", { CLAUDE_CONFIG_DIR: "" }, "/users/op")).toBe(path.join("/users/op", ".claude"));
    expect(claudeConfigRootFor(d, "plain", { CLAUDE_CONFIG_DIR: "rel/claude" }, "/users/op")).toBe(path.resolve("rel/claude"));
  });

  it("resolves daemonClaudeConfigDir from CLAUDE_CONFIG_DIR or falls back to ~/.claude when unset or empty", () => {
    expect(daemonClaudeConfigDir({}, "/users/op")).toBe(path.join("/users/op", ".claude"));
    expect(daemonClaudeConfigDir({ CLAUDE_CONFIG_DIR: "" }, "/users/op")).toBe(path.join("/users/op", ".claude"));
    expect(daemonClaudeConfigDir({ CLAUDE_CONFIG_DIR: "/daemon/claude" }, "/users/op")).toBe(path.resolve("/daemon/claude"));
    expect(daemonClaudeConfigDir({ CLAUDE_CONFIG_DIR: "rel/claude" }, "/users/op")).toBe(path.resolve("rel/claude"));
  });

  it.skipIf(process.platform === "win32")("preserves leading and trailing spaces in daemonClaudeConfigDir on POSIX", () => {
    expect(daemonClaudeConfigDir({ CLAUDE_CONFIG_DIR: "/daemon/claude " }, "/users/op")).toBe("/daemon/claude ");
    expect(daemonClaudeConfigDir({ CLAUDE_CONFIG_DIR: " /daemon/claude" }, "/users/op")).toBe(path.resolve(" /daemon/claude"));
  });

  it("with no home passed and HOME empty, reads ~/.claude under the account home seats are launched with", () => {
    const d = db({ members: { plain: undefined } });
    const saved = process.env.HOME;
    try {
      process.env.HOME = "";
      expect(claudeConfigRootFor(d, "plain", {})).toBe(path.join(userHome(), ".claude"));
      expect(path.isAbsolute(claudeConfigRootFor(d, "plain", {}))).toBe(true);
    } finally { if (saved === undefined) delete process.env.HOME; else process.env.HOME = saved; }
  });
});

it("resolves Pi member homes and clears a stored selection back to the configured home", () => {
  const d = db({ rig: { PI_CODING_AGENT_DIR: "/pi/rig" }, members: { a: { PI_CODING_AGENT_DIR: "/pi/member" }, b: undefined } });
  d.exec("ALTER TABLE nodes ADD COLUMN account_home TEXT; ALTER TABLE nodes ADD COLUMN runtime TEXT");
  d.prepare("UPDATE nodes SET account_home = ?, runtime = 'pi' WHERE id = 'a'").run("/pi/account");
  expect(effectiveRuntimeHome(d, "a", "pi", "/pi/daemon")).toBe("/pi/account");
  expect(effectiveRuntimeHome(d, "a", "pi", "/pi/daemon", true)).toBe("/pi/member");
  expect(seatRuntimeHome(d, "b", "pi")).toEqual({ home: "/pi/rig", source: "rig" });
  expect(withoutRuntimeHomes({ PI_CODING_AGENT_DIR: "/pi/account", DEBUG: "1" })).toEqual({ DEBUG: "1" });
});

describe("declaredRuntimeHomes", () => {
  it("lists each distinct absolute home declared on members and rigs, once", () => {
    const d = db({ rig: { CODEX_HOME: "/homes/shared" },
      members: { a: { CODEX_HOME: "/homes/shared" }, b: { CODEX_HOME: "/homes/b" }, c: { CODEX_HOME: "rel" }, d: { CLAUDE_CONFIG_DIR: "/homes/claude" } } });
    expect(declaredRuntimeHomes(d, "codex").sort()).toEqual(["/homes/b", "/homes/shared"]);
    expect(declaredRuntimeHomes(d, "claude-code")).toEqual(["/homes/claude"]);
  });
});

it("never selects an ambient daemon Pi home, including when clearing a stored selection", () => {
  const d = db({ members: { own: { PI_CODING_AGENT_DIR: "/pi/member" }, plain: undefined } });
  d.exec("ALTER TABLE nodes ADD COLUMN runtime TEXT; ALTER TABLE nodes ADD COLUMN account_home TEXT; UPDATE nodes SET runtime = 'pi', account_home = '/pi/selected';");
  expect(effectiveRuntimeHome(d, "own", "pi", "/pi/ambient")).toBe("/pi/selected");
  expect(effectiveRuntimeHome(d, "own", "pi", "/pi/ambient", true)).toBe("/pi/member");
  expect(effectiveRuntimeHome(d, "plain", "pi", "/pi/ambient", true)).toBeUndefined();
  d.exec("UPDATE nodes SET account_home = NULL;");
  expect(effectiveRuntimeHome(d, "own", "pi", "/pi/ambient")).toBe("/pi/member");
  expect(effectiveRuntimeHome(d, "plain", "pi", "/pi/ambient")).toBeUndefined();
});

it("preserves relative Pi homes for community harnesses", () => {
  expect(withoutIgnoredRuntimeHomes({ PI_CODING_AGENT_DIR: "relative/pi-home", CODEX_HOME: "relative/codex", DEBUG: "1" }))
    .toEqual({ PI_CODING_AGENT_DIR: "relative/pi-home", DEBUG: "1" });
});


describe("the running Codex observation home", () => {
  function running() {
    const d = db({ members: { a: { CODEX_HOME: "/next-launch" } } });
    d.exec(`CREATE TABLE sessions(id TEXT, node_id TEXT, session_name TEXT, status TEXT);
      CREATE TABLE bindings(node_id TEXT, tmux_session TEXT, tmux_pane TEXT, id TEXT, updated_at TEXT);
      INSERT INTO sessions VALUES ('session', 'a', 'seat@rig', 'running');
      INSERT INTO bindings VALUES ('a', 'seat@rig', '%1', 'binding', 'first');`);
    return d;
  }

  it.each(["running", "unknown"])("observes the same registered process around the home read (status %s), instead of the next-launch selection", async status => {
    const d = running(), targets: string[] = [];
    d.prepare("UPDATE sessions SET status = ?").run(status);
    expect(await codexObservationHomeForSession(d, "seat@rig", {
      observe: async target => { targets.push(target); return { pid: 42, fingerprint: "42:start" }; },
      readHome: async pid => { expect(pid).toBe(42); return "/running"; },
    })).toEqual({ kind: "home", home: "/running" });
    expect(targets).toEqual(["%1", "%1"]);
  });

  it.each(["process", "binding", "session"])("reuses a home only for a verified unchanged identity, then recaptures after %s replacement", async changed => {
    const d = running();
    let fingerprint = "42:original", actualHome = "/running";
    const readHome = vi.fn(async () => actualHome);
    const observe = vi.fn(async () => ({ pid: 42, fingerprint }));
    const io = { observe, readHome, cache: new Map<string, { identity: string; home: string }>() };
    expect(await codexObservationHomeForSession(d, "seat@rig", io)).toEqual({ kind: "home", home: "/running" });
    d.exec(`UPDATE nodes SET env_json = '{"CODEX_HOME":"/copied-next-home"}'`);
    expect(await codexObservationHomeForSession(d, "seat@rig", io)).toEqual({ kind: "home", home: "/running" });
    expect(readHome).toHaveBeenCalledTimes(1);
    expect(observe).toHaveBeenCalledTimes(4);
    actualHome = "/replacement";
    if (changed === "process") fingerprint = "42:reused";
    if (changed === "binding") d.exec("UPDATE bindings SET updated_at = 'changed'");
    if (changed === "session") d.exec("INSERT INTO sessions VALUES ('replacement', 'a', 'seat@rig', 'running')");
    expect(await codexObservationHomeForSession(d, "seat@rig", io)).toEqual({ kind: "home", home: "/replacement" });
    expect(readHome).toHaveBeenCalledTimes(2);
  });

  it("a failed post-check evicts the cached home, even if the old identity returns", async () => {
    const d = running();
    let invalid = false;
    const readHome = vi.fn(async () => "/running");
    const io = { cache: new Map<string, { identity: string; home: string }>(), readHome,
      observe: async (_target: string, fresh?: boolean) => ({ pid: 42, fingerprint: invalid && fresh ? "42:replacement" : "42:original" }) };
    await codexObservationHomeForSession(d, "seat@rig", io);
    invalid = true;
    expect(await codexObservationHomeForSession(d, "seat@rig", io)).toEqual({ kind: "unknown" });
    invalid = false;
    await codexObservationHomeForSession(d, "seat@rig", io);
    expect(readHome).toHaveBeenCalledTimes(2);
  });

  it.each(["process", "binding", "session", "missing home"])("does not select a home after a changed %s observation", async changed => {
    const d = running();
    let reads = 0;
    expect(await codexObservationHomeForSession(d, "seat@rig", {
      // A cached census can still name the old PID until the required post-read refresh.
      observe: async (_target, fresh) => ({ pid: 42, fingerprint: changed === "process" && reads && fresh ? "42:reused" : "42:start" }),
      readHome: async () => {
        reads++;
        if (changed === "binding") d.exec("UPDATE bindings SET tmux_pane = '%2'");
        if (changed === "session") d.exec("INSERT INTO sessions VALUES ('replacement', 'a', 'seat@rig', 'running')");
        return changed === "missing home" ? undefined : "/running";
      },
    })).toEqual({ kind: "unknown" });
  });

  it("uses the configured home for a stopped session without probing a process", async () => {
    const d = running(); d.exec("UPDATE sessions SET status = 'exited'");
    expect(await codexObservationHomeForSession(d, "seat@rig", {
      observe: async () => { throw new Error("must not probe"); }, readHome: async () => { throw new Error("must not read"); },
    })).toEqual({ kind: "stopped", home: "/next-launch" });
  });

  it("returns unknown for an unregistered session instead of selecting the daemon's default", async () => {
    const d = running();
    expect(await codexObservationHomeForSession(d, "not-registered@rig", {
      observe: async () => { throw new Error("must not probe"); }, readHome: async () => { throw new Error("must not read"); },
    })).toEqual({ kind: "unknown" });
  });
});


it("retains another node's stopped session spelling when the same logical seat is replaced", () => {
  const d = createAllMigrationsTestDb(); open.push(d);
  const rigs = new RigRepository(d), sessions = new SessionRegistry(d);
  const oldRig = rigs.createRig("replacement"), old = rigs.addNode(oldRig.id, "dev.worker", { runtime: "codex", env: { CODEX_HOME: "/old" } });
  const previous = sessions.registerSession(old.id, "dev-worker@replacement");
  sessions.updateStatus(previous.id, "exited"); rigs.archiveRig(oldRig.id);
  const nextRig = rigs.createRig("replacement"), next = rigs.addNode(nextRig.id, "dev.worker", { runtime: "codex", env: { CODEX_HOME: "/current" } });
  const current = sessions.registerSession(next.id, "dev-worker@replacement");
  expect(next.id).not.toBe(old.id);
  expect(d.prepare("SELECT COUNT(*) AS n FROM sessions WHERE session_name = 'dev-worker@replacement'").get()).toEqual({ n: 2 });
  d.prepare("UPDATE sessions SET created_at = ? WHERE id = ?").run("2027-01-01", previous.id);
  d.prepare("UPDATE sessions SET created_at = ? WHERE id = ?").run("2025-01-01", current.id);
  expect(seatRuntimeHomeBySession(d, "dev-worker@replacement", "codex")).toBe("/current");
});
