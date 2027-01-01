import { describe, it, expect, afterAll } from "vitest";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { DiscoveryRepository } from "../src/domain/discovery-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { NodeLauncher } from "../src/domain/node-launcher.js";
import { SeatHandoverService } from "../src/domain/seat-handover-service.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { createDb } from "../src/db/connection.js";
import { tmuxFixtureName } from "../../../test/tmux-fixture-sweep.js";

// A handed-over seat's successor starts in the same shell a fresh launch of the seat gets: a login shell, so the seat's
// profile runs (on NixOS and similar systems that is what puts node on PATH). Real NodeLauncher and SeatHandoverService
// on an ISOLATED tmux server (a per-run -L socket, stopped with kill-server at the end), with real bash and a temporary
// HOME whose ~/.profile alone sets a variable and a PATH entry.

const pexec = promisify(execFile);
const SOCK = tmuxFixtureName("loginshell");
const cleanEnv: NodeJS.ProcessEnv = { ...process.env, SHELL: "/bin/bash" };
delete cleanEnv.TMUX;
const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const exec = async (cmd: string): Promise<string> => {
  const safe = cmd.startsWith("tmux ") ? `tmux -L ${SOCK} ${cmd.slice(5)}` : cmd;
  return (await pexec("sh", ["-c", safe], { env: cleanEnv })).stdout;
};
const tmux = (a: string) => exec(`tmux ${a}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const available = (() => {
  try { execFileSync("sh", ["-c", "command -v tmux && test -x /bin/bash"], { env: cleanEnv, stdio: "ignore" }); return true; } catch { return false; }
})();

const RIG = "login5222-rig";
const SEAT = `dev-impl@${RIG}`;
const scratch = mkdtempSync(path.join(tmpdir(), "loginshell-"));
const home = path.join(scratch, "home");
const work = path.join(scratch, "work");
afterAll(async () => {
  // tmux() always adds -L ${SOCK}, so this stops this file's private server and no other.
  await tmux("kill-server").catch(() => {});
  rmSync(scratch, { recursive: true, force: true });
});

/** What the pane's shell reports right now: login or not, its HOME, working directory and what its profile set. */
async function paneShell(pane: string, tag: string): Promise<{ login: string; home: string; cwd: string; profile: string; path: string }> {
  const file = path.join(scratch, `${tag}.out`);
  const line = `{ if shopt -q login_shell; then echo login; else echo nonlogin; fi; echo "$HOME"; pwd; echo "\${PROFILE_SEEN-absent}"; echo "$PATH"; } > ${q(file)}.part && mv ${q(file)}.part ${q(file)}`;
  await tmux(`send-keys -t ${q(pane)} -l -- ${q(line)}`);
  await tmux(`send-keys -t ${q(pane)} Enter`);
  for (let i = 0; i < 50 && !existsSync(file); i++) await sleep(100);
  const [login, h, cwd, profile, p] = readFileSync(file, "utf8").split("\n");
  return { login: login!, home: h!, cwd: cwd!, profile: profile!, path: p! };
}

describe("a handed-over seat's successor starts in a login shell, as a fresh launch does (real tmux, #5222)", () => {
  it.runIf(available)("runs the seat's profile, keeps HOME and the working directory, never replays a baked pane command, and a failed start says what the pane showed", async () => {
    mkdirSync(home, { recursive: true }); mkdirSync(work, { recursive: true });
    writeFileSync(path.join(home, ".profile"), `export PROFILE_SEEN=login-init\nexport PATH="$HOME/profile-bin:$PATH"\n`);
    // The server's default shell is bash, whatever the person running the test uses.
    await tmux(`-f /dev/null new-session -d -s anchor 'sleep 600'`);
    await tmux(`set-option -g default-shell /bin/bash`);

    const db = createDb(); db.pragma("foreign_keys = ON"); migrate(db, ALL_MIGRATIONS);
    const rigRepo = new RigRepository(db), sessionRegistry = new SessionRegistry(db);
    const discoveryRepo = new DiscoveryRepository(db), eventBus = new EventBus(db);
    const rig = rigRepo.createRig(RIG);
    rigRepo.addNode(rig.id, "dev.impl", { runtime: "codex", cwd: work });
    const adapter = new TmuxAdapter(exec);
    const launcher = new NodeLauncher({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: adapter, sessionEnv: { HOME: home } });
    expect((await launcher.launchNode(rig.id, "dev.impl", { sessionName: SEAT, cwd: work })).ok).toBe(true);
    await sleep(300);
    const pane = (await tmux(`list-panes -t ${q(SEAT)} -F '#{pane_id}'`)).trim();
    const allowGracefulExit = async () => {
      await tmux(`send-keys -t ${q(pane)} -l -- ${q("trap 'exit 0' TERM")}`);
      await tmux(`send-keys -t ${q(pane)} Enter`);
      await sleep(200);
    };

    // A fresh launch of the seat: a login shell, with the seat's HOME and working directory, and its profile ran.
    const fresh = await paneShell(pane, "fresh");
    expect(fresh).toMatchObject({ login: "login", home, cwd: work, profile: "login-init" });
    expect(fresh.path.split(":")[0]).toBe(path.join(home, "profile-bin"));
    await allowGracefulExit();

    const incumbent = sessionRegistry.getSessionsForRig(rig.id)[0]!;
    sessionRegistry.updateStartupStatus(incumbent.id, "ready", new Date("2026-12-31T09:00:00Z").toISOString());
    sessionRegistry.updateResumeToken(incumbent.id, "codex_id", "synthetic-parent", "scrape");
    let launchLine: string | null = null;
    let ready = true;
    let launches = 0;
    const runtime = {
      runtime: "codex",
      async launchHarness(binding: { tmuxPane: string }) {
        launches++;
        if (launchLine) {
          await tmux(`send-keys -t ${q(binding.tmuxPane)} -l -- ${q(launchLine)}`);
          await tmux(`send-keys -t ${q(binding.tmuxPane)} Enter`);
        }
        return { ok: true, resumeToken: `synthetic-next-${launches}`, resumeType: "codex_id" };
      },
      async checkReady() { return ready ? { ready: true } : { ready: false, reason: "the runner did not start" }; },
    };
    const service = new SeatHandoverService({
      db, rigRepo, sessionRegistry, discoveryRepo, eventBus,
      tmuxAdapter: adapter, runtimeAdapters: { codex: runtime as never },
      sessionEnv: { HOME: home },
      predecessorRecapResolver: () => ({ recap: [], recordPath: path.join(scratch, "none.jsonl") }),
      // Room for the slow profile below to finish well inside it (reads and waits count against the same budget).
      readinessTimeoutMs: 5000, sleep,
    });
    const handover = () => service.handover({ seatRef: SEAT, reason: "context ~85%", source: `fork:${SEAT}`, operator: "orch@seat" });

    // The successor: the same login shell, HOME, working directory and profile as the fresh launch.
    expect((await handover()).ok).toBe(true);
    expect(await paneShell(pane, "successor")).toEqual(fresh);
    await allowGracefulExit();

    // KI-14: a pane whose own start command is a harness invocation. The handover still starts a blank login shell, and
    // that becomes the pane's start command, so a later bare respawn doesn't replay the baked one.
    await tmux(`respawn-pane -k -t ${q(pane)} 'sleep 600'`);
    await expect.poll(async () => (await tmux(`display-message -p -t ${q(pane)} '#{pane_current_command}'`)).trim()).toBe("sleep");
    expect((await handover()).ok).toBe(true);
    expect(await paneShell(pane, "after-baked")).toEqual(fresh);
    await tmux(`respawn-pane -k -t ${q(pane)}`);
    await expect.poll(async () => (await tmux(`display-message -p -t ${q(pane)} '#{pane_current_command}'`)).trim()).toBe("bash");
    expect((await paneShell(pane, "bare-respawn")).profile).toBe("login-init");
    await allowGracefulExit();

    // A login profile that runs something in the foreground first (an initializer, here a 0.3 s sleep) is the shell still starting, not
    // another occupant: the handover waits for the shell, as a fresh pane would, and the successor gets the profile's exports.
    writeFileSync(path.join(home, ".profile"), `sleep 0.3\nexport PROFILE_SEEN=login-init\nexport PATH="$HOME/profile-bin:$PATH"\n`);
    expect((await handover()).ok).toBe(true);
    expect(await paneShell(pane, "slow-profile")).toEqual(fresh);
    await allowGracefulExit();
    writeFileSync(path.join(home, ".profile"), `export PROFILE_SEEN=login-init\nexport PATH="$HOME/profile-bin:$PATH"\n`);

    // A start that fails after the previous agent has stopped says what the pane showed and how to start the seat.
    launchLine = "env OPENRIG_LAUNCH_PATH=/nowhere openrig-absent-node-5222 /runner.js";
    ready = false;
    const failed = await handover();
    expect(failed.ok).toBe(false);
    const text = `${(failed as { message?: string }).message} ${(failed as { guidance?: string }).guidance}`;
    expect(text).toContain("openrig-absent-node-5222");
    expect(text).toContain("No such file or directory");
    expect(text).toContain("The previous agent has stopped");
    expect(text).toContain(`rig launch ${RIG} dev.impl`);
    db.close();
  }, 90_000);
});
