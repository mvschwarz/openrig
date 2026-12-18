import { afterEach, describe, expect, it, vi } from "vitest";
import type { DaemonClient } from "../src/client.js";
import { terminalCommand, type TerminalDeps } from "../src/commands/terminal.js";
import { openOrcaView, orcaHostSupported, type OrcaDeps } from "../src/terminal-orca.js";

vi.mock("../src/daemon-lifecycle.js", async importOriginal => ({
  ...await importOriginal<typeof import("../src/daemon-lifecycle.js")>(),
  getDaemonStatus: async () => ({ state: "running", healthy: true, pid: 1234, port: 7433 }),
  getDaemonUrl: () => "http://localhost:7433",
}));

const pane = (name: string, host?: string) => ({ seat: `${name}@demo`, paneCommand: `tmux -S '/tmp/rig socket' attach -r -t '=${name}@demo'`, host });
const command = (name: string) => `exec /usr/bin/env -u TMUX -u TMUX_PANE ${pane(name).paneCommand}`;
const workspaceId = "repo::/work/project";
const originHandle = "term_caller";
const localView = [[pane("a"), pane("b"), pane("c"), pane("d")]];

interface Options {
  pages?: typeof localView; planId?: string | null; laterPlanId?: string | null;
  host?: string; baseUrl?: string; local?: boolean; env?: NodeJS.ProcessEnv;
  id?: string; cwdWorkspaceId?: string; noWorkspace?: boolean; noIdentity?: boolean; noDesktop?: boolean;
  createTimeout?: boolean; splitTimeout?: boolean; switchRuntime?: boolean;
  disconnected?: boolean; remount?: boolean; platform?: OrcaDeps["platform"];
  /** What Orca reports as the created terminal host platform: omitted follows `platform`, null leaves the field out. */
  hostPlatform?: string | null;
  noRuntimeIdentity?: boolean; missingCommand?: "create" | "show" | "split" | "switch";
  origin?: "other-workspace" | "replaced" | "runtime-changed";
  reuseOriginTab?: boolean; reuseNewTab?: boolean; disconnectedHandle?: string;
  recheckedPane?: { handle: string; change: "disconnected" | "replaced" };
  navigation?: "not-navigated" | "wrong-tab" | "runtime-changed" | "timeout";
  localSelector?: "missing-from-help" | "status-rejects" | "workspace-rejects";
}

function fixture({ pages = localView, planId = "fresh", laterPlanId, host = "local", baseUrl = "http://localhost:7433", local = true,
  env = { ORCA_WORKTREE_ID: workspaceId, ORCA_TERMINAL_HANDLE: originHandle, TERM_PROGRAM: "Orca",
    ORCA_CLI_COMMAND: "/Applications/Orca Dev.app/bin/orca", ORCA_USER_DATA_PATH: "/profiles/dev" },
  id = workspaceId, cwdWorkspaceId = id, noWorkspace = false, noIdentity = false, noDesktop = false,
  createTimeout = false, splitTimeout = false, switchRuntime = false,
  disconnected = false, remount = false, platform = "darwin", hostPlatform, noRuntimeIdentity = false, missingCommand, localSelector,
  origin, reuseOriginTab = false, reuseNewTab = false, disconnectedHandle, recheckedPane, navigation,
}: Options = {}) {
  const absent = [{ seat: "stopped@demo", host: null, reason: "stopped" }];
  let previewReads = 0;
  const get = vi.fn(async (_path: string, _options?: unknown) => {
    const currentPlan = ++previewReads > 1 && laterPlanId !== undefined ? laterPlanId : planId;
    return { status: 200, data: {
      ...(currentPlan === null ? {} : { planId: currentPlan }),
      composed: { pages, absent, degraded: [{ seat: "http@demo", host: "http", reason: "requires SSH" }] },
    } };
  });
  const isLocalInstance = vi.fn(async () => local);
  const client = { baseUrl, get, isLocalInstance } as unknown as DaemonClient;
  let tab = 0;
  let count = 0;
  const paneReads = new Map<string, number>();
  let originReads = 0;
  const handles = new Map<string, string>();
  const exec = vi.fn(async (_file: string, args: string[]) => {
    function reply(result: unknown, runtimeId = "orca-dev-runtime") { return JSON.stringify({ ok: true, result, _meta: { runtimeId } }); }
    const [group, verb] = args;
    if (group === "status") {
      if (verb === "--help") return localSelector === "missing-from-help"
        ? "Usage: orca status [--json]"
        : "Usage: orca status [--json]\n  --environment <selector> Local or paired Orca runtime\n";
      if (localSelector === "status-rejects") {
        throw Object.assign(new Error("status rejected"), { stdout: JSON.stringify({ ok: false, error: { code: "invalid_argument" } }) });
      }
      const result = { app: { running: true, desktopWindowStatus: noDesktop ? "openable" : "available" }, runtime: { reachable: true } };
      return noRuntimeIdentity ? JSON.stringify({ ok: true, result }) : reply(result);
    }
    if (group === "terminal" && args[2] === "--help") {
      const usage = {
        create: "--worktree <selector> --title <name> --command <text>",
        split: "--terminal <handle> --direction <direction> --command <text>",
        show: "--terminal <handle>",
        switch: "--terminal <handle>",
      }[verb as "create" | "split" | "show" | "switch"];
      if (!usage) throw new Error(`unexpected help command: ${verb}`);
      return verb === missingCommand ? "Usage: orca terminal --help" : `Usage: orca terminal ${verb} ${usage} --json\n  --environment <selector> Local or paired Orca runtime\n`;
    }
    if (group === "worktree") {
      if (localSelector === "workspace-rejects") {
        throw Object.assign(new Error("workspace lookup rejected"), { stderr: "Unknown flag --environment for command: worktree show" });
      }
      if (noWorkspace) throw new Error("target not found");
      const targetId = args[3] === "current" || args[3] === "active" ? cwdWorkspaceId : id;
      return reply({ worktree: { id: targetId, hostId: host,
        ...(noIdentity || targetId.startsWith("folder:") ? {} : { identity: { key: "identity-key", executionHostId: host } }) } });
    }
    if (verb === "create" || verb === "split") {
      if (verb === "create") tab++;
      if ((verb === "create" && createTimeout) || (verb === "split" && splitTimeout)) throw new Error("timed out after submission");
      const handle = `term_${++count}`;
      const tabId = reuseOriginTab ? "tab-caller" : `tab-${reuseNewTab ? 1 : tab}`;
      handles.set(handle, tabId);
      return reply(verb === "create" ? { terminal: { handle, tabId, worktreeId: id, executionHostId: host,
        ...(hostPlatform === null ? {} : { hostPlatform: hostPlatform ?? platform }) } } : { split: { handle, tabId } },
        verb === "split" && switchRuntime ? "other-runtime" : undefined);
    }
    if (verb === "show") {
      const handle = args[3]!;
      if (handle === originHandle) {
        originReads++;
        return reply({ terminal: { handle, tabId: "tab-caller", worktreeId: origin === "other-workspace" ? "folder:unrelated" : id,
          connected: true, orphaned: false, executionHostId: host, incarnationId: origin === "replaced" && originReads > 1 ? "replaced" : "caller" } },
        origin === "runtime-changed" ? "other-runtime" : undefined);
      }
      const reads = paneReads.get(handle) ?? 0;
      paneReads.set(handle, reads + 1);
      const change = reads > 0 && handle === recheckedPane?.handle ? recheckedPane.change : undefined;
      const lost = disconnected || handle === disconnectedHandle || change === "disconnected";
      const orphaned = lost || (remount && handle === "term_1" && reads === 0);
      return reply({ terminal: { handle, tabId: handles.get(handle), worktreeId: id,
        connected: !lost, orphaned, executionHostId: host, incarnationId: `${change === "replaced" ? "new" : "original"}-${handle}`,
        preview: "never print terminal output" } });
    }
    if (verb === "switch") {
      if (navigation === "timeout") throw new Error("timed out after submission");
      const handle = args[3]!;
      return reply({ focus: { handle, tabId: navigation === "wrong-tab" ? "tab-unrelated" : handles.get(handle), worktreeId: id,
        navigated: navigation !== "not-navigated" } }, navigation === "runtime-changed" ? "other-runtime" : undefined);
    }
    throw new Error(`unexpected Orca method: ${group} ${verb}`);
  });
  const deps: OrcaDeps = { env, platform, exec };
  const commands = () => exec.mock.calls.map(([, argv]) => argv);
  const workspaceLookup = () => commands().find(([group, verb]) => group === "worktree" && verb === "show");
  const mutations = () => commands().filter(([, command, option]) => option !== "--help" && (command === "create" || command === "split"));
  const switches = () => commands().filter(([, verb, flag]) => verb === "switch" && flag === "--terminal");
  return { client, get, isLocalInstance, deps, exec, commands, workspaceLookup, mutations, switches, absent };
}

const originalExitCode = process.exitCode;
afterEach(() => { vi.restoreAllMocks(); process.exitCode = originalExitCode; });

describe("openOrcaView", () => {
  it("uses the caller's Orca runtime, splitting a new tab by row then column without changing the composed commands", async () => {
    const f = fixture();
    const result = await openOrcaView(f.client, "rig:demo", undefined, f.deps);
    expect(result).toMatchObject({ ok: true, provider: "orca", workspaceId, opened: ["a@demo", "b@demo", "c@demo", "d@demo"], pages: 1, absent: f.absent });
    expect(JSON.stringify(result)).not.toContain("never print terminal output");
    expect(f.get).toHaveBeenCalledWith("/api/terminal/preview?view=rig%3Ademo&provider=herdr", expect.objectContaining({ headers: expect.any(Object) }));
    expect(f.exec.mock.calls.every(([file]) => file === f.deps.env.ORCA_CLI_COMMAND)).toBe(true);
    expect(f.commands().filter(argv => !argv.includes("--help")).every(argv => argv.slice(-3).join(" ") === "--environment local --json")).toBe(true);
    expect(f.workspaceLookup()?.slice(0, 4)).toEqual(["worktree", "show", "--worktree", `id:${workspaceId}`]);
    expect(f.commands().some(([, verb]) => verb === "switch")).toBe(false);
    expect(f.get).toHaveBeenCalledOnce();
    // Reproduce the preview's A/B over C/D: C below A, B to the right of A, D to the right of C.
    expect(f.mutations().map(argv => argv.slice(0, -3))).toEqual([
      ["terminal", "create", "--worktree", "identity:identity-key", "--title", "OpenRig: rig:demo", "--command", command("a")],
      ["terminal", "split", "--terminal", "term_1", "--direction", "horizontal", "--command", command("c")],
      ["terminal", "split", "--terminal", "term_1", "--direction", "vertical", "--command", command("b")],
      ["terminal", "split", "--terminal", "term_2", "--direction", "vertical", "--command", command("d")],
    ]);
  });

  it("uses explicit folder workspace and preserves page and remote-seat boundaries", async () => {
    const f = fixture({ id: "folder:demo", env: {}, pages: [[pane("first"), pane("distant", "ssh-host")], [pane("second")]] });
    const result = await openOrcaView(f.client, "demo", "path:/work/folder", f.deps);
    expect(f.workspaceLookup()?.[3]).toBe("path:/work/folder");
    expect(f.mutations().map(args => args.slice(1, 6))).toEqual([
      ["create", "--worktree", "folder:demo", "--title", "OpenRig: demo (1/2)"],
      ["create", "--worktree", "folder:demo", "--title", "OpenRig: demo (2/2)"],
    ]);
    expect(result).toMatchObject({ ok: true, pages: 2, opened: ["first@demo", "second@demo"], degraded: [
      { seat: "http@demo", host: "http" }, { seat: "distant@demo", host: "ssh-host" },
    ] });
  });

  it.each([
    { id: workspaceId, env: { ORCA_WORKTREE_ID: workspaceId }, lookup: `id:${workspaceId}`, write: "identity:identity-key" },
    { id: "folder:caller", env: { ORCA_WORKSPACE_ID: "folder:caller", ORCA_WORKTREE_ID: workspaceId }, lookup: "folder:caller", write: "folder:caller" },
  ])("opens the caller's $lookup workspace even when the shell is in another workspace", async ({ id, env, lookup, write }) => {
    const f = fixture({ id, env, cwdWorkspaceId: "folder:elsewhere", pages: [[pane("only")]] });
    await expect(openOrcaView(f.client, "demo", undefined, f.deps)).resolves.toMatchObject({ ok: true, workspaceId: id });
    expect(f.workspaceLookup()?.[3]).toBe(lookup);
    expect(f.mutations()).toHaveLength(1);
    expect(f.mutations()[0]?.[3]).toBe(write);
  });

  it("honors an explicit workspace even when it is not the calling terminal's workspace", async () => {
    const f = fixture({ id: "folder:elsewhere", pages: [[pane("only")]] });
    await expect(openOrcaView(f.client, "demo", "path:/work/elsewhere", f.deps)).resolves.toMatchObject({ ok: true, workspaceId: "folder:elsewhere" });
    expect(f.workspaceLookup()?.[3]).toBe("path:/work/elsewhere");
  });

  it("pins a local non-Git project to its canonical id even without a Git identity", async () => {
    const f = fixture({ noIdentity: true, pages: [[pane("only")]] });
    await expect(openOrcaView(f.client, "demo", "path:/work/project", f.deps)).resolves.toMatchObject({ ok: true, opened: ["only@demo"] });
    expect(f.mutations()[0]?.[3]).toBe(`id:${workspaceId}`);
  });

  it.each([
    [{ env: {} }, "orca_workspace_required"],
    [{ baseUrl: "https://example.org:7433" }, "orca_local_daemon_required"],
    [{ local: false }, "orca_local_daemon_required"],
    [{ host: "ssh:other" }, "orca_workspace_not_local"],
    [{ id: "folder:remote", host: "ssh:other" }, "orca_workspace_not_local"],
    [{ noWorkspace: true }, "orca_workspace_unavailable"],
    [{ noDesktop: true }, "orca_unavailable"],
    [{ pages: [[pane("remote", "other")]] }, "orca_no_local_tiles"],
  ] as const)("opens nothing when the preflight refuses (%j)", async (options, code) => {
    const f = fixture({ ...options, ...("pages" in options ? { pages: options.pages.map(page => [...page]) } : {}) });
    await expect(openOrcaView(f.client, "demo", undefined, f.deps)).resolves.toMatchObject({ ok: false, code });
    expect(f.mutations()).toEqual([]);
  });

  it.each([{ splitTimeout: true }, { switchRuntime: true }])("does not retry or continue after an unconfirmed split (%j)", async options => {
    const f = fixture({ ...options, pages: [[pane("first"), pane("second")], [pane("third")]] });
    await expect(openOrcaView(f.client, "demo", undefined, f.deps)).resolves.toMatchObject({
      ok: true, opened: ["first@demo"], pages: 1, degraded: [
        { seat: "http@demo" }, { seat: "second@demo", code: "pane_unconfirmed" }, { seat: "third@demo", reason: expect.stringContaining("Not attempted") },
      ],
    });
    expect(f.mutations().map(([, op]) => op)).toEqual(["create", "split"]);
  });

  it("rechecks a pane remounted by splitting without creating another pane", async () => {
    const f = fixture({ remount: true, pages: [[pane("first"), pane("second")]] });
    await expect(openOrcaView(f.client, "demo", undefined, f.deps)).resolves.toMatchObject({ ok: true, opened: ["first@demo", "second@demo"] });
    expect(f.mutations()).toHaveLength(2);
    expect(f.commands().filter(([, op, , handle]) => op === "show" && handle === "term_1")).toHaveLength(2);
  });

  it("does not count an accepted but unconnected terminal as an opened tile", async () => {
    const f = fixture({ disconnected: true, pages: [[pane("only")]] });
    await expect(openOrcaView(f.client, "demo", undefined, f.deps)).resolves.toMatchObject({
      ok: false, opened: [], pages: 0, code: "orca_panes_unconfirmed",
      degraded: [{ seat: "http@demo" }, { seat: "only@demo", code: "pane_unconfirmed" }],
    });
  });
});

describe("Orca tab reveal", () => {
  const reveal = (f: ReturnType<typeof fixture>) => openOrcaView(f.client, "demo", undefined, f.deps, "fresh", true);

  it("reconfirms the plan, caller and every local pane before switching once to the first new tab", async () => {
    const writable = { ...pane("b"), paneCommand: pane("b").paneCommand.replace("attach -r", "attach") };
    const f = fixture({ pages: [[pane("remote-only", "other")], [pane("a"), writable], [pane("c")]] });
    await expect(reveal(f)).resolves.toMatchObject({ ok: true, opened: ["a@demo", "b@demo", "c@demo"], pages: 2,
      workspaceId, orcaFocus: { state: "confirmed" } });
    expect(f.get).toHaveBeenCalledTimes(2);
    expect(f.get.mock.calls[0]).toEqual(f.get.mock.calls[1]);
    expect(f.mutations()[0]).toContain(command("a"));
    expect(f.mutations()[1]).toContain(`exec /usr/bin/env -u TMUX -u TMUX_PANE ${writable.paneCommand}`);
    expect(f.commands().filter(([group, , flag]) => group === "terminal" && flag !== "--help")
      .map(([, verb, , target]) => [verb, target])).toEqual([
      ["show", originHandle], ["create", "identity:identity-key"], ["split", "term_1"], ["show", "term_1"], ["show", "term_2"],
      ["create", "identity:identity-key"], ["show", "term_3"], ["show", "term_2"], ["show", "term_3"], ["show", "term_1"],
      ["show", originHandle], ["switch", "term_1"],
    ]);
    expect(f.switches()).toEqual([["terminal", "switch", "--terminal", "term_1", "--environment", "local", "--json"]]);
  });

  it.each([
    [{ missingCommand: "switch" }, "did not confirm local terminal switch support"],
    [{ origin: "other-workspace" }, "calling Orca terminal could not be confirmed"],
    [{ origin: "replaced" }, "calling Orca terminal was no longer confirmed"],
    [{ disconnectedHandle: "term_2" }, "Not all planned local panes could be confirmed"],
    [{ splitTimeout: true }, "Not all planned local panes could be confirmed"],
  ] as const)("preserves placement without switching when verification is not sufficient (%j)", async (options, reason) => {
    const f = fixture({ ...options, pages: [[pane("first"), pane("second")]] });
    await expect(reveal(f)).resolves.toMatchObject({ ok: true, opened: expect.arrayContaining(["first@demo"]),
      orcaFocus: { state: "skipped", reason: expect.stringContaining(reason) } });
    expect(f.mutations()).toHaveLength(2);
    expect(f.switches()).toEqual([]);
  });

  it("does not create more pages after a pane remains unconfirmed, but accounts for already created panes", async () => {
    const f = fixture({ pages: [[pane("a"), pane("b")], [pane("c")]], disconnectedHandle: "term_1" });
    await expect(reveal(f)).resolves.toMatchObject({ ok: true, opened: ["b@demo"], pages: 1,
      degraded: [expect.objectContaining({ seat: "http@demo" }), expect.objectContaining({ seat: "a@demo", code: "pane_unconfirmed" }),
        expect.objectContaining({ seat: "c@demo", reason: expect.stringContaining("Not attempted") })],
      orcaFocus: { state: "skipped" } });
    expect(f.mutations().map(([, verb]) => verb)).toEqual(["create", "split"]);
    expect(f.switches()).toEqual([]);
  });

  it("keeps ordinary CLI behavior after a pane connection cannot be confirmed", async () => {
    const f = fixture({ pages: [[pane("a")], [pane("b")]], disconnectedHandle: "term_1" });
    const result = await openOrcaView(f.client, "demo", undefined, f.deps);
    expect(result).toMatchObject({ ok: true, opened: ["b@demo"], pages: 1 });
    expect(result).not.toHaveProperty("orcaFocus");
    expect(f.mutations().map(([, verb]) => verb)).toEqual(["create", "create"]);
  });

  it.each([
    { handle: "term_1", change: "disconnected", seat: "a@demo", opened: ["b@demo", "c@demo"], pages: 2 },
    { handle: "term_2", change: "replaced", seat: "b@demo", opened: ["a@demo", "c@demo"], pages: 2 },
    { handle: "term_3", change: "disconnected", seat: "c@demo", opened: ["a@demo", "b@demo"], pages: 1 },
  ] as const)("does not focus if a previously confirmed pane is $change: $handle", async ({ handle, change, seat, opened, pages }) => {
    const f = fixture({ pages: [[pane("a"), pane("b")], [pane("c")]], recheckedPane: { handle, change } });
    const result = await reveal(f);
    expect(result).toMatchObject({ ok: true, opened, pages, workspaceId,
      orcaFocus: { state: "skipped", reason: expect.stringContaining("could be reconfirmed") } });
    expect(result.degraded).toContainEqual(expect.objectContaining({ seat, code: "pane_unconfirmed" }));
    expect(f.mutations().map(([, verb]) => verb)).toEqual(["create", "split", "create"]);
    expect(f.switches()).toEqual([]);
  });

  it.each(["changed", null])("keeps tabs without switching if the plan changes or is missing after opening (%s)", async laterPlanId => {
    const f = fixture({ pages: [[pane("only")]], laterPlanId });
    await expect(reveal(f)).resolves.toMatchObject({ ok: true, opened: ["only@demo"], pages: 1,
      orcaFocus: { state: "skipped", reason: expect.stringContaining("preview plan changed or could not be reconfirmed") } });
    expect(f.mutations()).toHaveLength(1);
    expect(f.switches()).toEqual([]);
  });

  it("does not retry an ambiguous create or create the next tab", async () => {
    const f = fixture({ pages: [[pane("a"), pane("b")], [pane("c")]], createTimeout: true });
    await expect(reveal(f)).resolves.toMatchObject({ ok: false, code: "orca_outcome_unknown", opened: [], pages: 0, workspaceId,
      orcaFocus: { state: "skipped" }, notes: [expect.stringContaining("No command was retried")] });
    expect(f.mutations().map(([, verb]) => verb)).toEqual(["create"]);
    expect(f.switches()).toEqual([]);
  });

  it("does not treat a reused tab as a new page or switch tabs", async () => {
    const f = fixture({ pages: [[pane("a")], [pane("b")], [pane("c")]], reuseNewTab: true });
    await expect(reveal(f)).resolves.toMatchObject({ ok: true, opened: ["a@demo"], pages: 1, orcaFocus: { state: "skipped" } });
    expect(f.mutations().map(([, verb]) => verb)).toEqual(["create", "create"]);
    expect(f.switches()).toEqual([]);
  });

  it("stops before creating when the origin lookup changes runtimes", async () => {
    const f = fixture({ origin: "runtime-changed" });
    await expect(reveal(f)).resolves.toMatchObject({ ok: false, code: "orca_workspace_unavailable" });
    expect(f.mutations()).toEqual([]);
    expect(f.switches()).toEqual([]);
  });

  it("never splits or switches if the create receipt names the calling tab", async () => {
    const f = fixture({ reuseOriginTab: true });
    await expect(reveal(f)).resolves.toMatchObject({ ok: false, opened: [] });
    expect(f.mutations().map(([, op]) => op)).toEqual(["create"]);
    expect(f.switches()).toEqual([]);
  });

  it.each(["not-navigated", "wrong-tab", "runtime-changed", "timeout"] as const)("reports %s without retrying a switch or dropping the open result", async navigation => {
    const f = fixture({ navigation, pages: [[pane("only")]] });
    await expect(reveal(f)).resolves.toMatchObject({ ok: true, opened: ["only@demo"],
      orcaFocus: { state: "unconfirmed", reason: expect.stringContaining("no switch was retried") } });
    expect(f.switches()).toHaveLength(1);
    expect(f.mutations()).toHaveLength(1);
  });

  it.each([{}, { TMUX: "/tmp/socket,1,0" }, { TMUX_PANE: "%1" }])("refuses navigation without direct Orca terminal markers (%j)", async extra => {
    const f = fixture({ env: { ORCA_WORKTREE_ID: workspaceId, ...(Object.keys(extra).length ? { ORCA_TERMINAL_HANDLE: originHandle, TERM_PROGRAM: "Orca", ...extra } : {}) } });
    await expect(reveal(f)).resolves.toMatchObject({ ok: false, code: "invalid_arguments" });
    expect(f.get).not.toHaveBeenCalled();
    expect(f.exec).not.toHaveBeenCalled();
  });
});

describe("Orca provider preflight", () => {
  it.each([{ WSL_DISTRO_NAME: "Ubuntu" }, { WSL_INTEROP: "/run/WSL/1_interop" }])("treats WSL as unsupported on linux (%j)", async wsl => {
    const f = fixture({ platform: "linux", env: { ORCA_WORKTREE_ID: workspaceId, ORCA_TERMINAL_HANDLE: originHandle, TERM_PROGRAM: "Orca", ...wsl } });
    await expect(openOrcaView(f.client, "demo", undefined, f.deps)).resolves.toMatchObject({ ok: false, code: "orca_unsupported_platform" });
    expect(f.exec).not.toHaveBeenCalled();
  });

  it("recognizes a WSL kernel even without WSL variables", () => {
    expect(orcaHostSupported("linux", {}, "5.15.167.4-microsoft-standard-WSL2")).toBe(false);
    expect(orcaHostSupported("linux", {}, "6.8.0-generic")).toBe(true);
    expect(orcaHostSupported("darwin", {}, "24.1.0")).toBe(true);
  });

  it.each(["win32", "freebsd"] as const)("does not run Orca or contact the daemon on %s", async platform => {
    const f = fixture({ platform });
    await expect(openOrcaView(f.client, "demo", undefined, f.deps)).resolves.toMatchObject({ ok: false, code: "orca_unsupported_platform" });
    expect(f.get).not.toHaveBeenCalled();
    expect(f.exec).not.toHaveBeenCalled();
  });

  it.each(["darwin", "linux"] as const)("opens on %s, whether Orca reports the host platform or leaves it out", async platform => {
    for (const hostPlatform of [undefined, null]) {
      const f = fixture({ platform, hostPlatform, pages: [[pane("first"), pane("second")]] });
      await expect(openOrcaView(f.client, "demo", undefined, f.deps)).resolves.toMatchObject({ ok: true, opened: ["first@demo", "second@demo"] });
      expect(f.mutations()).toHaveLength(2);
    }
  });

  it.each([
    ["linux", "darwin"], ["win32", "linux"], ["freebsd", "linux"], ["darwin", "linux"],
  ] as const)("does not count a terminal that reports host platform %s on a %s CLI host as opened", async (hostPlatform, platform) => {
    const f = fixture({ platform, hostPlatform, pages: [[pane("only")]] });
    await expect(openOrcaView(f.client, "demo", undefined, f.deps)).resolves.toMatchObject({ ok: false, opened: [], code: "orca_outcome_unknown" });
    expect(f.mutations()).toHaveLength(1);
  });

  it("distinguishes a missing CLI from a closed Orca desktop", async () => {
    const f = fixture();
    f.exec.mockRejectedValueOnce(Object.assign(new Error("launcher not found"), { code: "ENOENT" }));
    await expect(openOrcaView(f.client, "demo", undefined, f.deps)).resolves.toMatchObject({ ok: false, code: "orca_cli_unavailable" });
    expect(f.mutations()).toEqual([]);
  });

  it.each(["missing-from-help", "status-rejects", "workspace-rejects"] as const)("diagnoses an unsupported local selector without trying the ambient runtime (%s)", async localSelector => {
    const f = fixture({ localSelector });
    const result = await openOrcaView(f.client, "demo", undefined, f.deps);
    expect(result).toMatchObject({ ok: false, code: "orca_capability_unavailable", error: expect.stringContaining("--environment local") });
    expect(result.error).not.toContain("Open Orca before retrying");
    expect(f.mutations()).toEqual([]);
    expect(f.commands().filter(args => !args.includes("--help")).every(args => args.slice(-3).join(" ") === "--environment local --json")).toBe(true);
    if (localSelector === "missing-from-help") expect(f.commands()).toEqual([["status", "--help"]]);
  });

  it("refuses to open without Orca runtime identity metadata", async () => {
    const f = fixture({ noRuntimeIdentity: true });
    await expect(openOrcaView(f.client, "demo", undefined, f.deps)).resolves.toMatchObject({ ok: false, code: "orca_capability_unavailable" });
    expect(f.mutations()).toEqual([]);
  });

  it.each(["create", "show", "split"] as const)("reports unavailable terminal %s support before creating any panes", async missingCommand => {
    const f = fixture({ missingCommand });
    await expect(openOrcaView(f.client, "demo", undefined, f.deps)).resolves.toMatchObject({
      ok: false, code: "orca_capability_unavailable", error: expect.stringContaining(`terminal ${missingCommand}`),
    });
    expect(f.mutations()).toEqual([]);
  });

  it("does not require split for a single-seat page", async () => {
    const f = fixture({ pages: [[pane("only")]], missingCommand: "split" });
    await expect(openOrcaView(f.client, "demo", undefined, f.deps)).resolves.toMatchObject({ ok: true, opened: ["only@demo"] });
    expect(f.commands()).not.toContainEqual(["terminal", "split", "--help"]);
  });
});

describe("rig terminal open --provider orca", () => {
  function cli(f: ReturnType<typeof fixture>) {
    const output = vi.spyOn(console, "log").mockImplementation(() => {});
    const deps = { clientFactory: () => f.client, lifecycleDeps: {}, windowDeps: f.deps } as TerminalDeps;
    const run = async (...args: string[]) => {
      await terminalCommand(deps).parseAsync(["open", ...args, "--json"], { from: "user" });
      return JSON.parse(String(output.mock.calls.at(-1)?.[0]));
    };
    return run;
  }

  it("routes the explicit provider to Orca using the workspace supplied by the user", async () => {
    const f = fixture({ env: {} });
    await expect(cli(f)("demo", "--provider", "orca", "--orca-workspace", "path:/work/project")).resolves.toMatchObject({ provider: "orca", ok: true });
    expect(f.workspaceLookup()?.[3]).toBe("path:/work/project");
  });

  it("opens when the expected plan matches the current daemon preview", async () => {
    const f = fixture();
    await expect(cli(f)("demo", "--provider", "orca", "--expected-plan", "fresh")).resolves.toMatchObject({ provider: "orca", ok: true });
    expect(f.mutations()).toHaveLength(4);
  });

  it("requests navigation only with the explicit TUI flag", async () => {
    const f = fixture({ pages: [[pane("only")]] });
    await expect(cli(f)("demo", "--provider", "orca", "--orca-reveal", "--expected-plan", "fresh")).resolves.toMatchObject({
      ok: true, orcaFocus: { state: "confirmed" },
    });
    expect(f.switches()).toHaveLength(1);
  });

  it.each([
    ["--provider", "orca"],
    ["--provider", "herdr", "--expected-plan", "fresh"],
    ["--provider", "orca", "--expected-plan", "fresh", "--orca-workspace", "path:/work/project"],
  ])("refuses reveal with incompatible or incomplete options (%s)", async (...args) => {
    const f = fixture();
    await expect(cli(f)("demo", ...args, "--orca-reveal")).resolves.toMatchObject({ ok: false, code: "invalid_arguments" });
    expect(f.get).not.toHaveBeenCalled();
    expect(f.exec).not.toHaveBeenCalled();
  });

  it.each(["changed", null])("rejects stale or unconfirmed preview plans before calling Orca (daemon plan: %s)", async planId => {
    const f = fixture({ planId });
    await expect(cli(f)("demo", "--provider", "orca", "--orca-reveal", "--expected-plan", "fresh")).resolves.toMatchObject({ provider: "orca", ok: false, code: "preview_changed", opened: [] });
    expect(f.get).toHaveBeenCalledOnce();
    expect(f.exec).not.toHaveBeenCalled();
  });

  it.each([["demo", "--window"], ["demo", "--follow"], ["--all"]])("rejects unsupported combinations before reading or changing Orca (%s)", async (...args) => {
    const f = fixture();
    await expect(cli(f)(...args, "--provider", "orca")).resolves.toMatchObject({ provider: "orca", ok: false });
    expect(f.get).not.toHaveBeenCalled();
    expect(f.exec).not.toHaveBeenCalled();
  });
});
