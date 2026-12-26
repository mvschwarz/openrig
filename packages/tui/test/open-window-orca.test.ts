import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonClient } from "../src/daemon-client.js";
import { demoSnapshot } from "../src/demo-data.js";
import { parseCommand } from "../src/grammar.js";
import { renderScreen } from "../src/render.js";
import { createViewState } from "../src/state.js";
import { openTerminalInWindow, terminalWindowNotice, topologyTerminalPlan, windowTarget } from "../src/terminals/open-window.js";
import { readTerminals, terminalLines } from "../src/terminals/terminal-model.js";

const platform = process.platform;
const roots: string[] = [];
const workspace = "folder:orca-fixture";
const view = "rig:demo";
const endpoint = "http://127.0.0.1:7433";
const viewer = async () => undefined;
const remote = { seat: "remote", label: "Remote", host: "other", readOnly: true, paneCommand: "ssh other tmux attach" };
const local = { seat: "local", label: "Local", readOnly: true, paneCommand: "tmux attach -r" };
type Pane = typeof local & { host?: string };

function terminalFixture(pages: Pane[][], planId: string | null = "current-plan", baseUrl = endpoint) {
  const preview = { view, provider: "herdr", planId, status: { available: false },
    composed: { id: view, pages, opened: pages.flat(), absent: [], degraded: [], columns: 2 },
    grids: pages.map(() => ({ columns: 2, rows: 1, blanks: 0 })) };
  const fetchImpl = vi.fn<typeof fetch>(async input => {
    if (String(input) === `${baseUrl}/api/terminal/views`) return Response.json({ saved: [], rigs: ["demo"] });
    const previewUrl = `${baseUrl}/api/terminal/preview?view=rig%3Ademo&provider=herdr`;
    if (input === previewUrl || (baseUrl !== endpoint && String(input).startsWith(`${previewUrl}&viewportColumns=`))) return Response.json(preview);
    throw new Error(`Unexpected request: ${String(input)}`);
  });
  const client = new DaemonClient({ baseUrl, fetchImpl });
  return { client, preview, fetchImpl };
}

function cliFixture(result: object, exitCode = 0) {
  const root = mkdtempSync(join(tmpdir(), "tui-orca-cli-")); roots.push(root);
  const entry = join(root, "cli.mjs"), calls = join(root, "calls.jsonl");
  writeFileSync(entry, `import {appendFileSync} from 'node:fs';
appendFileSync(${JSON.stringify(calls)},JSON.stringify({args:process.argv.slice(2),url:process.env.OPENRIG_URL,workspace:process.env.ORCA_WORKSPACE_ID})+'\\n');
console.log(${JSON.stringify(JSON.stringify(result))});process.exitCode=${exitCode};`);
  return { entry, calls: () => existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [] };
}

beforeEach(() => {
  Object.defineProperty(process, "platform", { value: "darwin" });
  for (const key of ["TMUX", "TMUX_PANE", "HERDR_ENV", "HC_TERMINAL_ID", "HC_TERMINAL_SOCKET", "REX_SESSION", "REX_BLOCK", "REX_SERVER", "CMUX_SOCKET_PATH", "CMUX_SURFACE_ID", "ORCA_WORKTREE_ID", "WSL_DISTRO_NAME", "WSL_INTEROP"]) vi.stubEnv(key, undefined);
  vi.stubEnv("TERM_PROGRAM", "Orca");
  vi.stubEnv("ORCA_TERMINAL_HANDLE", "term_fixture");
  vi.stubEnv("ORCA_WORKSPACE_ID", workspace);
});
afterEach(() => {
  vi.unstubAllEnvs();
  Object.defineProperty(process, "platform", { value: platform });
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function terminalState() {
  const state = createViewState({ instanceId: "orca-test" });
  state.dispatch({ type: "terminal-preview", view });
  return state.get();
}

describe("TUI Orca placement", () => {
  it("detects a direct Orca terminal and preserves the worktree marker fallback", async () => {
    expect(await windowTarget(viewer)).toEqual({ provider: "orca" });
    vi.stubEnv("ORCA_WORKSPACE_ID", " ");
    vi.stubEnv("ORCA_WORKTREE_ID", "repo::/work/demo");
    expect(await windowTarget(viewer)).toEqual({ provider: "orca" });
  });

  it.each([["TERM_PROGRAM", "ghostty"], ["ORCA_TERMINAL_HANDLE", undefined], ["ORCA_WORKSPACE_ID", undefined], ["TMUX", "/tmp/shared,1,0"], ["TMUX_PANE", "%1"]])(
    "does not infer Orca from incomplete or inherited markers (%s)", async (key, value) => {
      vi.stubEnv(key!, value);
      expect(await windowTarget(viewer)).toEqual({ provider: "herdr" });
    });

  it("detects a direct Orca terminal on Linux, but not in WSL or on Windows", async () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    expect(await windowTarget(viewer)).toEqual({ provider: "orca" });
    vi.stubEnv("WSL_DISTRO_NAME", "Ubuntu");
    expect(await windowTarget(viewer)).toEqual({ provider: "herdr" });
    vi.stubEnv("WSL_DISTRO_NAME", undefined);
    Object.defineProperty(process, "platform", { value: "win32" });
    expect(await windowTarget(viewer)).toEqual({ provider: "herdr" });
  });

  it("does not override cmux and Herdr when they already own the terminal", async () => {
    Object.defineProperty(process, "platform", { value: "darwin" });
    vi.stubEnv("CMUX_SOCKET_PATH", "/tmp/cmux.sock");
    vi.stubEnv("CMUX_SURFACE_ID", "surface:3");
    expect(await windowTarget(viewer)).toEqual({ provider: "cmux" });
    vi.stubEnv("HERDR_ENV", "1");
    vi.stubEnv("HERDR_PANE_ID", "pane-1");
    vi.stubEnv("HERDR_SOCKET_PATH", "/tmp/herdr.sock");
    expect(await windowTarget(viewer)).toEqual({ provider: "herdr" });
  });

  it("opens from the shared Topology link once, using a fresh plan without navigating to a preview", async () => {
    const f = terminalFixture([[local]]);
    const cli = cliFixture({ provider: "orca", ok: true, opened: ["local"], absent: [], degraded: [], pages: 1 });
    const snapshot = demoSnapshot();
    snapshot.hosts[0]!.rigs.find(rig => rig.name === "openrig-build")!.id = "demo";
    const state = createViewState({ instanceId: "orca-topology", getSnapshot: () => snapshot });
    state.dispatch(parseCommand("rig openrig-build"));
    const screen = renderScreen(state.get(), snapshot, { cols: 140, rows: 42 });
    const line = screen.lines.findIndex(text => text.includes("Open terminals ▸ rig openrig-build"));
    const shortcut = screen.contentTargets.find(hit => hit.y === line + 1)?.action;
    expect(shortcut).toEqual({ type: "act", act: "open-terminal", view });
    if (shortcut?.type !== "act" || shortcut.act !== "open-terminal") throw new Error("Topology Open link missing");
    const plan = await topologyTerminalPlan(f.client, shortcut.view, (await windowTarget(viewer)).provider, shortcut.expectedPlan);
    expect(f.fetchImpl.mock.calls.map(([url]) => url)).toEqual([`${endpoint}/api/terminal/preview?view=rig%3Ademo&provider=herdr`]);
    await expect(openTerminalInWindow(shortcut.view, endpoint, cli.entry, plan)).resolves.toMatchObject({ provider: "orca", ok: true });
    expect(cli.calls()).toEqual([{ url: endpoint, workspace,
      args: ["terminal", "open", "--provider", "orca", "--orca-reveal", "--json", "--expected-plan", "current-plan", "--", view] }]);
  });

  it("does not read a new plan for other providers, remote endpoints or a plan already previewed", async () => {
    const f = terminalFixture([[local]]);
    await expect(topologyTerminalPlan(f.client, view, "herdr-app")).resolves.toBeUndefined();
    await expect(topologyTerminalPlan(f.client, view, "orca", "shown-plan")).resolves.toBe("shown-plan");
    expect(f.fetchImpl).not.toHaveBeenCalled();
    const remoteFixture = terminalFixture([[local]], "current-plan", "http://selected.example:7433");
    await expect(topologyTerminalPlan(remoteFixture.client, view, "orca")).resolves.toBeUndefined();
    expect(remoteFixture.fetchImpl).not.toHaveBeenCalled();
  });

  it("refuses a direct Orca open without a confirmed plan", async () => {
    const f = terminalFixture([[local]], null);
    await expect(topologyTerminalPlan(f.client, view, "orca")).rejects.toThrow("did not confirm a terminal preview plan");
  });

  it("previews passively with the existing daemon contract, then opens the same plan in Orca once", async () => {
    const f = terminalFixture([[remote], [local, { ...remote, seat: "other-remote" }]]);
    // Even a wide TUI must not add viewportColumns to Orca's composition request.
    const wide = Object.create(process.stdout, { isTTY: { value: true }, columns: { value: 240 } });
    const stdout = vi.spyOn(process, "stdout", "get").mockReturnValue(wide);
    const read = await readTerminals(f.client, view).finally(() => stdout.mockRestore());
    expect(read.orcaTarget).toBe("workspace");
    expect(read.preview).toMatchObject({ planId: "current-plan", provider: "herdr",
      composed: { opened: [local], pages: [[local]] }, grids: [{ columns: 1, rows: 1, blanks: 0 }] });
    expect(f.fetchImpl).toHaveBeenCalledTimes(2);
    expect(f.preview.composed.pages).toHaveLength(2);
    const lines = terminalLines(terminalState(), { ...demoSnapshot(), terminals: read }, 300);
    const text = lines.map(line => line.text).join("\n");
    expect(text).toContain("Opens in this Orca workspace");
    expect(text).not.toContain("Cmd+W");
    expect(text).toContain("Requests the first new tab only after reconfirming the preview, the calling terminal, and all planned local panes.");
    expect(text).toContain("remote: The experimental Orca provider does not open remote seats.");
    expect(text).not.toContain("Headless or remote");
    expect(text).toContain("If Orca cannot open the view");
    expect(text).toContain("env -u TMUX tmux attach -r");
    const action = lines.find(line => line.action?.type === "act")?.action;
    if (action?.type !== "act" || action.act !== "open-terminal") throw new Error("Orca open action missing");
    const cli = cliFixture({ provider: "orca", ok: true, opened: ["local"], absent: [], degraded: [], pages: 1 });
    await expect(openTerminalInWindow(action.view, endpoint, cli.entry, action.expectedPlan)).resolves.toMatchObject({ provider: "orca", ok: true });
    expect(cli.calls()).toEqual([{ url: endpoint, workspace,
      args: ["terminal", "open", "--provider", "orca", "--orca-reveal", "--json", "--expected-plan", "current-plan", "--", view] }]);
  });

  it("shows how to close the whole tab when the Orca view opens a split", async () => {
    const f = terminalFixture([[local, { ...local, seat: "second" }]]);
    const terminals = await readTerminals(f.client, view);
    const lines = terminalLines(terminalState(), { ...demoSnapshot(), terminals }, 300);
    const open = lines.findIndex(line => line.action?.type === "act");
    expect(open).toBeGreaterThanOrEqual(0);
    expect(lines[open + 1]?.text).toContain("Click the tab's × to close it. Cmd+W closes only the focused pane.");
  });

  it("does not offer Open for an all-remote view or a view with no confirmed plan", async () => {
    const allRemote = await readTerminals(terminalFixture([[remote]]).client, view);
    expect(allRemote.preview?.composed).toMatchObject({ pages: [], opened: [], degraded: [{ seat: "remote" }] });
    const unconfirmed = await readTerminals(terminalFixture([[local]], null).client, view);
    expect(unconfirmed).toMatchObject({ preview: null, error: expect.stringContaining("did not confirm a terminal preview plan") });
    for (const terminals of [allRemote, unconfirmed]) {
      expect(terminalLines(terminalState(), { ...demoSnapshot(), terminals }, 300).some(line => line.action?.type === "act")).toBe(false);
    }
  });

  it("keeps a remote daemon’s full manual preview and does not launch even for a direct Open action", async () => {
    const url = "http://selected.example:7433";
    const f = terminalFixture([[local, remote]], "current-plan", url);
    const read = await readTerminals(f.client, view);
    expect(read.orcaTarget).toBe("manual");
    expect(read.preview).toEqual(f.preview);
    const lines = terminalLines(terminalState(), { ...demoSnapshot(), terminals: read }, 300);
    const text = lines.map(line => line.text).join("\n");
    expect(text).toContain("Orca cannot open views from this remote daemon");
    expect(text).toContain("env -u TMUX tmux attach -r");
    expect(text).toContain("env -u TMUX ssh -t other tmux attach");
    expect(lines.some(line => line.action?.type === "act")).toBe(false);

    const cli = cliFixture({ provider: "orca", ok: true, opened: ["local"], absent: [], degraded: [], pages: 1 });
    const recover = vi.fn();
    await expect(openTerminalInWindow(view, url, cli.entry, undefined, recover)).rejects.toThrow("manual attach commands");
    expect(cli.calls()).toEqual([]);
    expect(recover).toHaveBeenCalledOnce();
  });

  it.each([
    [{ state: "confirmed" }, "confirmed."],
    [{ state: "skipped", reason: "Not all panes could be verified." }, "skipped. Not all panes could be verified."],
    [{ state: "unconfirmed", reason: "Check the Orca tab bar; no switch was retried." }, "unconfirmed. Check the Orca tab bar; no switch was retried."],
  ])("reports successful placement, pane connection, switch and agent attachment separately (%j)", async (orcaFocus, focusText) => {
    const partial = orcaFocus.state === "skipped";
    const cli = cliFixture({ provider: "orca", ok: true, workspaceId: workspace, opened: ["local"], absent: [], pages: 1, orcaFocus,
      degraded: partial ? [{ seat: "second", reason: "Pane connection not confirmed.", code: "pane_unconfirmed" }] : [] });
    const recover = vi.fn();
    const result = await openTerminalInWindow(view, endpoint, cli.entry, "current-plan", recover);
    expect(terminalWindowNotice(view, result).split("\n")).toEqual([
      `Terminal view requested: ${view}`,
      `Orca workspace: "${workspace}" — 1 tab with confirmed panes.`,
      "Orca pane connection: 1 confirmed.",
      `First Orca tab switch: ${focusText}`,
      "Agent attachment: not verified by OpenRig. Check the seat view in Orca.",
      ...(partial ? ["Unconfirmed: second — Pane connection not confirmed."] : []),
    ]);
    expect(cli.calls()).toHaveLength(1);
    expect(recover).not.toHaveBeenCalled();
  });

  it("reports the destination but does not claim placement when no pane could be confirmed", async () => {
    const cli = cliFixture({ provider: "orca", ok: false, workspaceId: workspace, opened: [], absent: [], pages: 0,
      orcaFocus: { state: "skipped" }, code: "orca_outcome_unknown", error: "No connected Orca panes could be confirmed.",
      degraded: [{ seat: "local", reason: "The create may have landed.", code: "pane_unconfirmed" }] }, 1);
    const recover = vi.fn();
    await expect(openTerminalInWindow(view, endpoint, cli.entry, "current-plan", recover)).rejects.toThrow([
      "No connected Orca panes could be confirmed.",
      `Orca workspace: "${workspace}" — no tabs confirmed.`,
      "Orca pane connection: 0 confirmed.",
      "First Orca tab switch: skipped.",
      "Agent attachment: not verified by OpenRig. Check the seat view in Orca.",
      "Unconfirmed: local — The create may have landed.",
    ].join("\n"));
    expect(cli.calls()).toHaveLength(1);
    expect(recover).not.toHaveBeenCalled();
  });

  it("returns to passive guidance when the CLI rejects the identity of a loopback daemon", async () => {
    const cli = cliFixture({ provider: "orca", ok: false, opened: [], absent: [], degraded: [],
      code: "orca_local_daemon_required", error: "The selected daemon is not this local instance." }, 1);
    const recover = vi.fn();
    await expect(openTerminalInWindow(view, endpoint, cli.entry, "current-plan", recover)).rejects.toThrow("not this local instance");
    expect(cli.calls()).toHaveLength(1);
    expect(recover).toHaveBeenCalledOnce();
  });

  it.each(["orca_cli_unavailable", "orca_outcome_unknown"])("reports %s without an unrelated desktop fallback", async code => {
    const cli = cliFixture({ provider: "orca", ok: false, opened: [], absent: [], degraded: [], code, error: "Orca could not open this view." }, 1);
    const recover = vi.fn();
    await expect(openTerminalInWindow(view, endpoint, cli.entry, "current-plan", recover)).rejects.toThrow("Orca could not open this view.");
    expect(cli.calls()).toHaveLength(1);
    expect(recover).not.toHaveBeenCalled();
  });
});
