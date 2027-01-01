// D12 base-health + WRITE-leak containment (broadcast-leak atom).
//
// The Node test suites MUST NOT inherit the seat's live-daemon connection. Two holes:
//
// 1. Connection-redirect env (OPENRIG_URL / OPENRIG_PORT / OPENRIG_HOST + RIGGED_*
//    aliases) — honored as a real operator override in production, but ambient inside
//    a seat it bypasses each test's injected mock daemon (up.test.ts: 29 fails ambient
//    vs 1 hermetic). Scrubbed below. Production behavior is untouched.
//
// 2. The DEFAULT STATE_FILE discovery — `OPENRIG_HOME/daemon.json` (daemon-lifecycle
//    `OPENRIG_DIR = OPENRIG_HOME`). Scrubbing the env is NOT enough: with URL/PORT
//    unset, the CLI falls back to the live daemon's state file. This is exactly how
//    `broadcast.test.ts` emitted REAL 'System maintenance' broadcasts to 14 seats.
//    The READ direction (results pollution) was known; the WRITE direction (emitting
//    into the live topology) is strictly worse.
//
// FORCE + ASSERT (unwritable-by-omission — the guarantee lives where it cannot be
// skipped, so a new test file inherits safety from the setup that runs first, not
// from a runner or a per-file convention that 145/164 files already omit):
//   FORCE  — establish a fixture-scoped OPENRIG_HOME (a fresh temp dir carrying the
//            `.openrig-fixture` marker) BEFORE any daemon-resolving module loads and
//            captures the eager `OPENRIG_HOME` const, so default discovery finds no
//            live daemon.
//   ASSERT — `assertFixtureScopedHome` throws LOUD if the home is NOT fixture-scoped
//            (mkdtemp failure, or OPENRIG_HOME captured before this ran via an
//            import-order regression). Forcing alone silently fixes and proves
//            nothing; the assert makes it evidence. Its known-negative lives in
//            live-daemon-guard.test.ts.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { realRuntimesRequested, writeRuntimeStubs } from "./stub-runtimes.js";
import {
  OWNER_PID_FILE, installTmuxFixtureSweep, killTmuxServersUnder, sweepStaleTmpdirTmuxServers, sweepStaleTmuxServers,
} from "./tmux-fixture-sweep.js";

export function fixtureUserHomeEnv(userHome: string, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  return { HOME: userHome, ...(platform === "win32" ? { USERPROFILE: userHome } : {}) };
}

// Scrub inherited instance selectors before product modules capture their defaults.
// Tests can still set explicit overrides after setup; test/provider opt-in flags
// are not instance selectors and remain untouched.
for (const key of [
  "URL", "PORT", "HOST", "BIND_HOST", "HOST_SELECTED", "DB", "TMUX_SERVER",
  "TRANSCRIPTS_PATH", "WORKSPACE_ROOT", "WORKSPACE_SLICES_ROOT",
  "WORKSPACE_STEERING_PATH", "WORKSPACE_SPECS_ROOT", "WORKSPACE_PROJECTS_ROOT",
  "WORKSPACE_CATALOG_PATH", "TOPOLOGY_ROOT", "CONTEXT_ROOT", "CONTEXT_PACKS_ROOT",
  "SKILLS_ROOT", "SHARED_DOCS_ROOT", "FILES_ALLOWLIST", "PROGRESS_SCAN_ROOTS",
  "SESSION_NAME", "NODE_ID", "RIG_ID", "OCCUPANT_GENERATION", "AUTH_BEARER_TOKEN", "TERMINAL_BEARER_TOKEN",
  // Slice 15: a seat with compact output on must not change what the suite prints.
  "OUTPUT_COMPACT",
  // Slice 01: a seat with usage windows on must not change what the suite reads.
  "PROVIDER_USAGE_WINDOWS",
  // A seat whose setup recorded a provider choice must not change which kernel variant the suite picks.
  "PROVIDER_SELECTED",
  // A seat with input-box verification on must not change what the transport suites verify.
  "TRANSPORT_VERIFY_INPUT_BOX",
  "TRANSPORT_LOCAL_USER_GUARD",
]) {
  delete process.env[`OPENRIG_${key}`];
  delete process.env[`RIGGED_${key}`];
}
// A suite run from a Rex block must not make the CLI and TUI pick Rex, or reach the person's Rex server.
for (const key of ["REX_SESSION", "REX_BLOCK", "REX_SERVER", "REX_BIN_DIR", "REX_CLIENT"]) delete process.env[key];
if (process.env["TERM_PROGRAM"] === "rex") delete process.env["TERM_PROGRAM"];
// Likewise, an Orca terminal running the suite is not a test fixture's placement target.
for (const key of ["ORCA_TERMINAL_HANDLE", "ORCA_WORKSPACE_ID", "ORCA_WORKTREE_ID"]) delete process.env[key];
if (process.env["TERM_PROGRAM"]?.toLowerCase() === "orca") delete process.env["TERM_PROGRAM"];

// (2) FORCE a fixture-scoped home — BEFORE importing openrig-compat (whose
// OPENRIG_HOME const is eager). Node builtins above do not load it; the dynamic

// Native-suite tmux fixtures leak as daemons past the worker: sweep this worker's own
// fixtures (openrig-fx-<pid>-…, see tmux-fixture-sweep.ts) on exit/signals and reap
// dead-worker residue now (idempotent; servers without the fixture prefix, including
// the operator's default socket, are never touched).
installTmuxFixtureSweep();
sweepStaleTmuxServers();
// imports below run only AFTER this assignment, so the const captures the fixture.
// ONE stable fixture home per worker. setupFiles runs per test FILE, but
// openrig-compat's OPENRIG_HOME const is captured ONCE per worker — a fresh per-file
// home would diverge from that captured const (env says home N, the const holds home
// 1), which flakes any test reading one vs the other under suite ordering. So reuse a
// fixture home already established in this worker. Named as a realistic `.openrig`-style
// home (still fixture-scoped via the marker) so path-shape assertions hold against it.
// Where the fixture home and the worker TMPDIR go: the given temp folder with its symlinks resolved, so a path a
// test builds and the same path the product resolves are spelled alike. macOS's default is a per-user folder under
// /var/folders, ~57 characters once resolved, which leaves too little of the 104-byte Unix socket cap for the tmux
// and daemon sockets under it; in its place the base is /tmp, resolved (/private/tmp), as the CI job gets by running
// with a short resolved TMPDIR. This includes explicit overrides under /private/var/folders; set
// OPENRIG_TEST_KEEP_TMPDIR=1 to preserve those exactly. Other roots are kept. mkdtemp makes each folder 0700.
// A package that keeps its TMPDIR (OPENRIG_TEST_KEEP_TMPDIR=1) keeps it here too, unresolved.
const keepTmpdir = process.env["OPENRIG_TEST_KEEP_TMPDIR"] === "1";
const givenTmp = fs.realpathSync(os.tmpdir());
const tmpBase = keepTmpdir ? os.tmpdir()
  : process.platform === "darwin" && givenTmp.startsWith("/private/var/folders/") ? fs.realpathSync("/tmp") : givenTmp;
// `tmux -S` servers left inside a killed worker's TMPDIR (its cleanup below never ran) are reaped here.
sweepStaleTmpdirTmuxServers(tmpBase);
const existingHome = process.env["OPENRIG_HOME"];
let createdHome: string | undefined;
let createdTmp: string | undefined;
const fixtureHome =
  existingHome && fs.existsSync(path.join(existingHome, ".openrig-fixture"))
    ? existingHome
    : (() => {
        const h = fs.mkdtempSync(path.join(tmpBase, ".openrig-test-fixture-home-"));
        fs.writeFileSync(path.join(h, ".openrig-fixture"), "");
        createdHome = h;
        // The worker's own TMPDIR, so every os.tmpdir() mkdtemp a test makes lands in a directory removed with
        // the homes. The name is short on purpose: it adds 9 characters ("o-" + 6 + "/") to each such path,
        // and a Unix socket path is capped (104 bytes on macOS, where TMPDIR is already ~49 long).
        // A package whose tests are tied to the length of the temp path (the tui's Unix socket tests) opts out with
        // test.env OPENRIG_TEST_KEEP_TMPDIR=1 in its vitest config and keeps the TMPDIR it was given.
        if (!keepTmpdir) {
          createdTmp = fs.mkdtempSync(path.join(tmpBase, "o-"));
          fs.writeFileSync(path.join(createdTmp, OWNER_PID_FILE), String(process.pid));
          process.env["TMPDIR"] = createdTmp;
        }
        return h;
      })();
// Remove the homes (and the worker TMPDIR) this process created when it ends: nothing else ever does, and a full run leaves two per
// worker (a run on 2026-10-14 left ~65,000, 6.2 GB, in the RAM-backed /tmp). A hook here, not a globalSetup
// teardown: the homes are made inside the workers, which a teardown in the runner cannot name. Vitest ends a
// finished worker with SIGTERM, which skips "exit" hooks, so the signals clean up too and then take their
// default effect again. Only the creating file registers (later files in the worker reuse the home), and only
// a home this process made, still carrying the marker: a reused home from the environment, say a parent
// run's, is never ours to remove.
if (createdHome) {
  const home = createdHome;
  const tmp = createdTmp;
  // What of the worker TMPDIR to remove: all of it, unless a test retained a folder in it (a scenario scaffold whose
  // daemon isn't confirmed gone). Then that folder stays and the rest goes. A retained folder is registered on
  // `process`, which outlasts a test file's module registry and needs no disk, and marked `.openrig-retained`.
  const registered = () =>
    [...((process as unknown as Record<symbol, Set<string> | undefined>)[Symbol.for("openrig.test.retained-roots")] ?? [])];
  const disposable = (dir: string) => {
    const isKept = (entry: string) => fs.existsSync(path.join(entry, ".openrig-retained"))
      || registered().some((root) => root === entry || root.startsWith(entry + path.sep));
    try {
      const entries = fs.readdirSync(dir).map((entry) => path.join(dir, entry));
      const others = entries.filter((entry) => !isKept(entry));
      return others.length === entries.length ? [dir] : others;
    } catch { return registered().length ? [] : [dir]; }
  };
  const remove = () => {
    if (!fs.existsSync(path.join(home, ".openrig-fixture"))) return;
    // A failed removal (busy, permissions) must not turn a signal or a clean exit into a crash.
    const tmpEntries = tmp ? disposable(tmp) : [];
    // A tmux server whose `-S` socket is in there would outlive the removal, unreachable: stop it first.
    for (const dir of tmpEntries) {
      try { killTmuxServersUnder(dir); } catch { /* leave it: the worker is ending */ }
    }
    for (const dir of [home, `${home}-user-home`, ...tmpEntries]) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* leave it: the worker is ending */ }
    }
  };
  process.once("exit", remove);
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    process.once(signal, () => { remove(); process.kill(process.pid, signal); });
  }
}
process.env["OPENRIG_HOME"] = fixtureHome;
delete process.env["RIGGED_HOME"];
// Compaction packets default to the OpenRig home's run/compaction-restore. Give every test its own folder under the
// fixture home as well (removed with it), so a test that forgets its own root can't share one and a seat's value
// can't reach the suite. Tests that set their own root still do.
process.env["OPENRIG_COMPACTION_OUT_ROOT"] = path.join(fixtureHome, "compaction-packets");
// A seat's launch names its own packet folder; a suite run from a seat never inherits it.
delete process.env["OPENRIG_COMPACTION_PACKET_ROOT"];
// Legacy ~/.rigged discovery and ordinary home-based config must also stay local
// to this fixture. Merely changing HOME would not override OPENRIG_HOME or DB.
// Keep ordinary user files outside the state root, as in a real installation.
// Otherwise file-transfer correctly rejects every ~/ path as OpenRig state.
// Vitest sets testPath before setupFiles. Plain Node setup consumers have no native-runtime exception.
const testPath = process.env["VITEST"] ? (await import("vitest")).expect.getState().testPath : undefined;
const realCodexTest = realRuntimesRequested(process.env, testPath);
// These files exercise Codex only; an inherited Claude override never belongs to their fixture.
delete process.env["CLAUDE_CONFIG_DIR"];
if (!realCodexTest) {
  const userHome = `${fixtureHome}-user-home`;
  fs.mkdirSync(userHome, { recursive: true });
  // Windows finds a user's own folders (AppData) under USERPROFILE, which is this home now. A program a test starts, such
  // as Windows PowerShell, gets an empty path for a folder that doesn't exist, and then writes its files (PowerShell's
  // `Microsoft\Windows\PowerShell\...` cache) into the test's working folder, inside the checkout. Here they exist.
  if (process.platform === "win32") for (const dir of ["Local", "Roaming"]) fs.mkdirSync(path.join(userHome, "AppData", dir), { recursive: true });
  Object.assign(process.env, fixtureUserHomeEnv(userHome));
  delete process.env["CODEX_HOME"];
  for (const [key, suffix] of Object.entries({
    XDG_CONFIG_HOME: ".config", XDG_STATE_HOME: ".local/state",
    XDG_DATA_HOME: ".local/share", XDG_CACHE_HOME: ".cache",
  })) process.env[key] = path.join(userHome, suffix);

  if (os.homedir() !== userHome || process.env["CODEX_HOME"] !== undefined
    || process.env["CLAUDE_CONFIG_DIR"] !== undefined) {
    throw new Error("test provider homes must stay inside the fixture");
  }

  // codex and claude resolve to stubs that answer at once, so no test runs the host's real
  // binaries (a codex wrapper that hangs under a fixture HOME leaves its probes running).
  // The stubs live beside the fixture home and go away with it. One PATH entry per worker.
  const stubDir = writeRuntimeStubs(userHome);
  const pathEntries = (process.env["PATH"] ?? "").split(path.delimiter);
  if (pathEntries[0] !== stubDir) {
    process.env["PATH"] = [stubDir, ...pathEntries.filter((entry) => entry !== stubDir)].join(path.delimiter);
  }
}

// (3) ASSERT — capture the resolved home + fail loud if it is not fixture-scoped.
const { OPENRIG_HOME } = await import("../packages/cli/src/openrig-compat.js");
const { assertFixtureScopedHome } = await import("../packages/cli/test/live-daemon-guard.js");
assertFixtureScopedHome(OPENRIG_HOME);

// (4) P37 REQUEST-LAYER GUARD — the universal outbound-request chokepoint. The two
// guards above close the DISCOVERY paths (connection env, state-file home); this closes
// the REQUEST layer, where a hardcoded :7433 literal, a mocked URL getter with an
// un-mocked client, or a production default constant still issues a real request that
// no env-scrub or fixture-home can catch. Fail-closed on any unregistered target; an
// in-process fixture registers its origin (allowFetchTarget) when it binds.
const { installFetchGuard } = await import("../packages/cli/test/fetch-guard.js");
installFetchGuard();

// Close-all discovers tmux sessions even in an otherwise Herdr-only test.
// Consumer suites own their scopes and clean their servers before retiring roots.
// Reject sockets outside registered roots before the service reaches an executor.
// This is a test-only dependency wrapper; the production class remains real.
if (process.env["VITEST"]) {
  const { vi } = await import("vitest");
  const { assertPrivateTerminalTmux } = await import("./terminal-tmux-isolation.js");
  vi.doMock("../packages/daemon/src/domain/terminal/terminal-service.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../packages/daemon/src/domain/terminal/terminal-service.js")>();
    const server = await import("../packages/daemon/src/adapters/tmux-server.js");
    return { ...actual, TerminalService: class TerminalService extends actual.TerminalService {
      private closeAllDepth = 0;
      constructor(deps: import("../packages/daemon/src/domain/terminal/terminal-service.js").TerminalServiceDeps) {
        let instance: TerminalService;
        // Keep live fixture mutations visible, as the production constructor does.
        super(new Proxy(deps, { get(target, property, receiver) {
          if (property !== "tmuxServerArgs") return Reflect.get(target, property, receiver);
          return () => {
            const args = target.tmuxServerArgs?.() ?? server.daemonTmuxServerArgs();
            // Composition only embeds this value in a plan. Close-all can execute
            // against it, so every read during that operation remains guarded.
            if (instance.closeAllDepth > 0) assertPrivateTerminalTmux(args, process.env);
            return args;
          };
        } }));
        instance = this;
      }
      override async closeAll(req: Parameters<typeof actual.TerminalService.prototype.closeAll>[0]) {
        this.closeAllDepth++;
        try { return await super.closeAll(req); }
        finally { this.closeAllDepth--; }
      }
    } };
  });
}
