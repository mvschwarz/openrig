import { afterEach, describe, expect, it, vi } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import Database from "better-sqlite3";
import { CLAUDE_FEEDBACK_SURVEY_ENV, ClaudeManagedLaunch } from "../src/domain/claude-managed-launch.js";
import { ClaudeCodeAdapter, type ClaudeAdapterFsOps } from "../src/adapters/claude-code-adapter.js";
import { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";

// A Claude seat that OpenRig launches gets CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY=1 unless its own environment names the
// variable. These run the command each launch path builds in a real shell and read back what the (fake) claude process
// was given: "absent" when the variable didn't reach it.
const exec = promisify(execFile);
const cleanup: Array<() => void> = [];
afterEach(() => { for (const f of cleanup.splice(0)) f(); });

function fixture(opts: { rigEnv?: object; memberEnv?: object; sessionMarker?: string; sessionEnv?: Record<string, string>; daemonValue?: string } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "claude-survey-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, "bin"); const home = path.join(root, "home"); const cwd = path.join(root, "work");
  for (const dir of [bin, home, cwd]) mkdirSync(dir);
  const claude = path.join(bin, "claude");
  writeFileSync(claude, `#!/bin/sh
if [ "$1" = --help ]; then printf '%s\\n' '--permission-mode <mode> (choices: "auto", "default")'; exit 0; fi
printf '%s' "\${${CLAUDE_FEEDBACK_SURVEY_ENV}-absent}"
`);
  chmodSync(claude, 0o700);
  const db = new Database(":memory:"); cleanup.push(() => { db.close(); });
  db.exec(`CREATE TABLE rigs(id TEXT, env_json TEXT);
    CREATE TABLE nodes(id TEXT, rig_id TEXT, runtime TEXT, cwd TEXT, env_json TEXT);
    CREATE TABLE bindings(id TEXT, node_id TEXT, tmux_session TEXT, tmux_pane TEXT);
    CREATE TABLE occupant_tenures(node_id TEXT, generation_uuid TEXT, generation_ordinal INTEGER);`);
  db.prepare("INSERT INTO rigs VALUES ('rig', ?)").run(opts.rigEnv ? JSON.stringify(opts.rigEnv) : null);
  db.prepare("INSERT INTO nodes VALUES ('node', 'rig', 'claude-code', ?, ?)").run(cwd, opts.memberEnv ? JSON.stringify(opts.memberEnv) : null);
  db.exec("INSERT INTO bindings VALUES ('b', 'node', 'seat@rig', '%1'); INSERT INTO occupant_tenures VALUES ('node', 'gen', 1)");
  // The third argument is the daemon's Claude launch settings, as startup passes them: its own survey value, when it has one.
  const managed = new ClaudeManagedLaunch(db, { PATH: `${bin}:/usr/bin:/bin`, HOME: home, ...opts.sessionEnv },
    opts.daemonValue !== undefined ? { [CLAUDE_FEEDBACK_SURVEY_ENV]: opts.daemonValue } : {}, async () => opts.sessionMarker);
  // The pane shell's environment: what the seat's terminal holds when the command is typed into it.
  const run = async (command: string, paneEnv: Record<string, string> = {}) =>
    (await exec("/bin/sh", ["-c", command], { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, ...paneEnv }, timeout: 5000 })).stdout;
  return { managed, run, cwd };
}

const target = { nodeId: "node", session: "seat@rig", pane: "%1" };
const managedCommand = async (f: ReturnType<typeof fixture>, launchEnv?: Record<string, string>) =>
  (await f.managed.prepare(target, "auto")).command(["--permission-mode", "auto"], launchEnv);

describe.skipIf(process.platform === "win32")("Claude's session-quality survey is off by default for an OpenRig launch", () => {
  describe("managed launch (an explicit permission mode)", () => {
    it("gives Claude 1 when nothing names the variable", async () => {
      const f = fixture();
      expect(await f.run(await managedCommand(f))).toBe("1");
    });

    it("replaces a value only the pane shell has, as it removes any name the seat didn't declare", async () => {
      const f = fixture();
      expect(await f.run(await managedCommand(f), { [CLAUDE_FEEDBACK_SURVEY_ENV]: "0" })).toBe("1");
    });

    // A spec's env: refuses empty values, so 0 is the declared opt-back-in. The pane holds the member's value over the rig's.
    it("keeps a value the rig or member declares, 0 included", async () => {
      const rig = fixture({ rigEnv: { [CLAUDE_FEEDBACK_SURVEY_ENV]: "0" } });
      expect(await rig.run(await managedCommand(rig), { [CLAUDE_FEEDBACK_SURVEY_ENV]: "0" })).toBe("0");
      const member = fixture({ rigEnv: { [CLAUDE_FEEDBACK_SURVEY_ENV]: "1" }, memberEnv: { [CLAUDE_FEEDBACK_SURVEY_ENV]: "0" } });
      expect(await member.run(await managedCommand(member), { [CLAUDE_FEEDBACK_SURVEY_ENV]: "0" })).toBe("0");
    });

    it("keeps a one-off name recorded on the session", async () => {
      const f = fixture({ sessionMarker: CLAUDE_FEEDBACK_SURVEY_ENV });
      expect(await f.run(await managedCommand(f), { [CLAUDE_FEEDBACK_SURVEY_ENV]: "0" })).toBe("0");
    });

    it("keeps a name in the daemon's launch environment", async () => {
      const f = fixture({ sessionEnv: { [CLAUDE_FEEDBACK_SURVEY_ENV]: "0" } });
      expect(await f.run(await managedCommand(f), { [CLAUDE_FEEDBACK_SURVEY_ENV]: "0" })).toBe("0");
    });

    it("gives a seat that names none the daemon's own value, and a seat's own value still wins", async () => {
      const plain = fixture({ daemonValue: "0" });
      expect(await plain.run(await managedCommand(plain), { [CLAUDE_FEEDBACK_SURVEY_ENV]: "1" })).toBe("0");
      const own = fixture({ daemonValue: "0", rigEnv: { [CLAUDE_FEEDBACK_SURVEY_ENV]: "1" } });
      expect(await own.run(await managedCommand(own), { [CLAUDE_FEEDBACK_SURVEY_ENV]: "1" })).toBe("1");
    });

    it("keeps a value the launch itself sets", async () => {
      const f = fixture();
      expect(await f.run(await managedCommand(f, { [CLAUDE_FEEDBACK_SURVEY_ENV]: "0" }))).toBe("0");
    });
  });

  describe("classic launch (no explicit permission mode)", () => {
    function mockTmux(): TmuxAdapter {
      return {
        sendText: vi.fn(async () => ({ ok: true as const })), sendKeys: vi.fn(async () => ({ ok: true as const })),
        hasSession: vi.fn(async () => true), getPaneCommand: vi.fn(async () => "claude"), capturePaneContent: vi.fn(async () => ""),
        listPanes: vi.fn(async () => []), getPanePid: vi.fn(async () => null),
      } as unknown as TmuxAdapter;
    }
    const fsOps = { readFile: () => { throw new Error("Not found"); }, readBytes: () => { throw new Error("Not found"); },
      writeFile: () => {}, exists: () => false, mkdirp: () => {}, copyFile: () => {}, listFiles: () => [] } as unknown as ClaudeAdapterFsOps;
    const sent = (tmux: TmuxAdapter) => vi.mocked(tmux.sendText).mock.calls.at(-1)![1] as string;
    const launch = async (f: ReturnType<typeof fixture>, kind: "fresh" | "resume" | "fork") => {
      const tmux = mockTmux();
      const adapter = new ClaudeCodeAdapter({ tmux, fsOps, sleep: async () => {}, claudeManagedLaunch: f.managed });
      const binding: NodeBinding = { id: "b", nodeId: "node", tmuxSession: "seat@rig", tmuxWindow: null, tmuxPane: "%1",
        cmuxWorkspace: null, cmuxSurface: null, updatedAt: "", cwd: f.cwd };
      const result = await adapter.launchHarness(binding, { name: "seat@rig", ...(kind === "resume" ? { resumeToken: "previous" } : {}),
        ...(kind === "fork" ? { forkSource: { kind: "native_id" as const, value: "parent" } } : {}) });
      expect(result).toMatchObject({ ok: true });
      return sent(tmux);
    };

    it.each(["fresh", "resume", "fork"] as const)("%s: gives Claude 1, over a value only the pane shell has", async kind => {
      const f = fixture();
      const command = await launch(f, kind);
      expect(command).toContain(`${CLAUDE_FEEDBACK_SURVEY_ENV}='1' `);
      expect(await f.run(command, { [CLAUDE_FEEDBACK_SURVEY_ENV]: "0" })).toBe("1");
    });

    it.each(["fresh", "resume", "fork"] as const)("%s: leaves a declared value to the pane, 0 included", async kind => {
      const f = fixture({ memberEnv: { [CLAUDE_FEEDBACK_SURVEY_ENV]: "0" } });
      const command = await launch(f, kind);
      expect(command).not.toContain(CLAUDE_FEEDBACK_SURVEY_ENV);
      expect(await f.run(command, { [CLAUDE_FEEDBACK_SURVEY_ENV]: "0" })).toBe("0");
    });

    it("a restore's resume gives Claude 1, and leaves a one-off name to the pane", async () => {
      const resume = async (f: ReturnType<typeof fixture>) => {
        const tmux = mockTmux();
        await new ClaudeResumeAdapter(tmux, { claudeManagedLaunch: f.managed, pollMs: 0, maxWaitMs: 0, sleep: async () => {} })
          .resume("seat@rig", "claude_name", "previous", f.cwd, undefined, undefined, undefined, "node");
        return sent(tmux);
      };
      const plain = fixture();
      expect(await plain.run(await resume(plain), { [CLAUDE_FEEDBACK_SURVEY_ENV]: "0" })).toBe("1");
      const oneOff = fixture({ sessionMarker: CLAUDE_FEEDBACK_SURVEY_ENV });
      expect(await oneOff.run(await resume(oneOff), { [CLAUDE_FEEDBACK_SURVEY_ENV]: "0" })).toBe("0");
    });

    it.each(["fresh", "resume", "fork"] as const)("%s: gives the daemon's own value to a seat that names none", async kind => {
      const f = fixture({ daemonValue: "0" });
      const command = await launch(f, kind);
      expect(command).toContain(`${CLAUDE_FEEDBACK_SURVEY_ENV}='0' `);
      expect(await f.run(command, { [CLAUDE_FEEDBACK_SURVEY_ENV]: "1" })).toBe("0");
    });

    it("without the managed launch wiring, the classic command is unchanged", async () => {
      const tmux = mockTmux();
      await new ClaudeCodeAdapter({ tmux, fsOps, sleep: async () => {} }).launchHarness({ id: "b", nodeId: "node", tmuxSession: "seat@rig",
        tmuxWindow: null, tmuxPane: null, cmuxWorkspace: null, cmuxSurface: null, updatedAt: "", cwd: "/project" }, { name: "seat@rig" });
      expect(sent(tmux)).not.toContain(CLAUDE_FEEDBACK_SURVEY_ENV);
    });
  });
});
