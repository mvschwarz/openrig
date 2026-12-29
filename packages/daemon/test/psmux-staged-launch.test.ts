import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { refuseEnterDuringLaunch } from "./helpers/launch-cleanup-guard.js";
import { PsmuxAdapter, defaultPsmuxFileOps } from "../src/adapters/psmux.js";
import { hasOnlyWindowsTerminalResponseDraft, renderWindowsLaunchArgv } from "../src/adapters/windows-launch.js";

describe("PsmuxAdapter staged launch", () => {
  let dir: string | undefined;
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  it("recognizes only a colour reply alone in the ruled Codex box", () => {
    const rule = "─".repeat(80);
    const reply = "› ]11;rgb:0000/0000/0000\\";
    const pane = (rows: string[]) => [...rows, rule, "  GPT-6.3-Astra default · C:\\work"].join("\r\n");
    expect(hasOnlyWindowsTerminalResponseDraft(pane([rule, reply]))).toBe(true);
    expect(hasOnlyWindowsTerminalResponseDraft(pane([reply]))).toBe(false);
    expect(hasOnlyWindowsTerminalResponseDraft(pane(["• Done", reply]))).toBe(false);
    expect(hasOnlyWindowsTerminalResponseDraft(pane([rule, "› my draft", "  " + reply]))).toBe(false);
    expect(hasOnlyWindowsTerminalResponseDraft(pane([rule, reply, "  my draft"]))).toBe(false);
  });

  it.runIf(process.platform === "win32").each([0, 23])("returns child exit %i to a cmd pane", async (status) => {
    dir = mkdtempSync(join(tmpdir(), "psmux-staged-"));
    const script = join(dir, "openrig-tmux-send-123-01234567-89ab-cdef-0123-456789abcdef.txt");
    const names = [script, join(dir, "paste-buffer")];
    const adapter = new PsmuxAdapter(async () => { throw new Error("no shell"); }, {
      ...defaultPsmuxFileOps(),
      tmpName: () => names.shift()!,
      writeFile: async (file, content) => writeFileSync(file, content, { flag: "wx" }),
    }, async argv => argv.includes("#{pane_current_command}") ? "cmd.exe\n" : "");
    const session = "owned-session";
    const command = renderWindowsLaunchArgv([process.execPath, "-e", `process.exit(${status})`]);
    expect(await adapter.sendShellCommand(session, command)).toEqual({ ok: true });
    const invocation = adapter.stagedLaunchTypedLine(session);
    const bridge = spawnSync(process.env.ComSpec!, ["/d", "/s", "/c", `"${invocation}"`], {
      cwd: dir, windowsHide: true, windowsVerbatimArguments: true, timeout: 10_000, encoding: "utf8",
    });
    expect(bridge.error).toBeUndefined();
    expect(bridge.status, bridge.stderr).toBe(status);
    expect(existsSync(script)).toBe(false);
  });

  it("records the launch it staged once Enter succeeds, as the base adapter does", async () => {
    dir = mkdtempSync(join(tmpdir(), "psmux-staged-"));
    const names: string[] = [];
    const adapter = new PsmuxAdapter(async () => { throw new Error("no shell"); }, {
      ...defaultPsmuxFileOps(),
      tmpName: () => { names.push(join(dir!, `staged-${names.length}`)); return names.at(-1)!; },
      writeFile: async (path, content) => writeFileSync(path, content, { flag: "wx" }),
    }, async argv => argv.includes("#{pane_current_command}") ? "pwsh\n" : "");
    expect(adapter.stagedLaunchUnread("owned-session")).toBe(false);
    expect(await adapter.sendShellCommand("owned-session", "codex")).toEqual({ ok: true });
    const script = names[0]!;
    // The pane's shell has not read the script yet: it is still there.
    expect(adapter.stagedLaunchUnread("owned-session")).toBe(true);
    expect(adapter.stagedLaunchTypedLine("owned-session")).toBe(`& ([scriptblock]::Create([IO.File]::ReadAllText('${script}')))`);
    rmSync(script);
    expect(adapter.stagedLaunchUnread("owned-session")).toBe(false);
  });

  describe("when the caller's check refuses the Enter after the invocation was pasted", () => {
    // `screen` is what the pane shows once the invocation is typed; `failKey` makes that key's send fail; `refuses` is
    // whether the caller's check refuses the Enter.
    const attempt = async (screen: (typed: string) => string, failKey?: string, refuses = true, duringLookup?: () => void, baseline = "PS C:\\work>") => {
      dir = mkdtempSync(join(tmpdir(), "psmux-staged-"));
      const names: string[] = [];
      const pasted: string[] = [];
      const keys: string[] = [];
      const adapter = new PsmuxAdapter(async () => { throw new Error("no shell"); }, {
        ...defaultPsmuxFileOps(),
        tmpName: () => { names.push(join(dir!, `staged-${names.length}`)); return names.at(-1)!; },
        writeFile: async (path, content) => { if (names.length > 1 && path === names[1]) pasted.push(String(content)); writeFileSync(path, content, { flag: "wx" }); },
      }, async argv => {
        if (argv.includes("#{pane_current_command}")) return "pwsh\n";
        // psmux omits the empty prompt's trailing space, but the cursor includes it.
        if (argv.includes("capture-pane")) return pasted.length ? screen(pasted[0]!) : baseline + "\n";
        if (argv.some(arg => arg.includes("#{cursor_x}"))) return "12|0|80|24\n";
        if (argv.includes("send-keys")) {
          keys.push(argv.at(-1)!);
          if (argv.at(-1) === failKey) throw new Error("transport refused");
        }
        return "";
      });
      // The check passes for the paste and refuses the Enter that follows it, as a selection that changed in between does.
      let calls = 0;
      const check = duringLookup ? refuseEnterDuringLaunch(adapter, duringLookup) : () => { if (++calls > 1 && refuses) throw new Error("selection changed"); };
      const result = await adapter.sendShellCommand("owned-session", "codex", check);
      return { result, keys, script: names[0]! };
    };

    it.each(["unchanged", "prefix edit", "edit during lookup"])("checks the complete input after pane lookup: %s", async scenario => {
      let prefix = scenario === "prefix edit" ? "mine " : "";
      const { result, keys } = await attempt(typed => `PS C:\\work> ${prefix}${typed}\n`, undefined, true, () => {
        if (scenario === "edit during lookup") prefix = "mine ";
      });
      expect(keys).toEqual(scenario === "unchanged" ? ["C-c"] : []);
      expect(result).toMatchObject({ ok: false, message: scenario === "unchanged" ? "selection changed" : expect.stringContaining("remains in the pane") });
    });

    it.each(["PS C:\\work> mine ", "PS C:\\work> mine > "])("preserves a draft present before the paste: %s", async baseline => {
      const { result, keys } = await attempt(typed => baseline + typed + "\n", undefined, true, undefined, baseline);
      expect(keys).toEqual([]);
      expect(result).toMatchObject({ ok: false, message: expect.stringContaining("remains in the pane") });
    });

    it("waits for a partial PowerShell echo before clearing the unchanged invocation", async () => {
      let reads = 0;
      const { keys } = await attempt(typed => "PS C:\\work> " + (++reads === 1 ? "&" : typed) + "\n");
      expect(keys).toEqual(["C-c"]);
      expect(reads).toBe(2);
    });

    it("clears the typed invocation while the pane's input is still exactly it", async () => {
      const { result, keys, script } = await attempt(typed => `PS C:\\work> ${typed}\n`);
      expect(result).toMatchObject({ ok: false, message: "selection changed" });
      expect(keys).toEqual(["C-c"]);
      expect(existsSync(script)).toBe(false);
    });

    it.each([
      ["the pane's input is not exactly it any more", undefined, (typed: string) => `PS C:\\work> ${typed} && calc\n`, "no longer exactly"],
      ["the clearing key is refused", "C-c", (typed: string) => `PS C:\\work> ${typed}\n`, "transport refused"],
    ])("reports that the invocation remains when %s", async (_name, failKey, screen, why) => {
      const { result, keys, script } = await attempt(screen, failKey);
      expect(result).toMatchObject({ ok: false, message: expect.stringContaining("selection changed") });
      expect(result).toMatchObject({ ok: false, message: expect.stringContaining(why) });
      expect(result).toMatchObject({ ok: false, message: expect.stringContaining("remains in the pane's input") });
      expect(keys).toEqual(failKey ? ["C-c"] : []);
      expect(existsSync(script)).toBe(false);
    });

    it("clears it too when the Enter itself fails while the check still allows input", async () => {
      const { result, keys } = await attempt(typed => `PS C:\\work> ${typed}\n`, "Enter", false);
      expect(result).toMatchObject({ ok: false });
      expect(keys).toEqual(["Enter", "C-c"]);
    });
  });
});
