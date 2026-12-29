// What OpenRig wrote into a Codex home, and an explicit removal of only that. The report reads; the removal shows its exact
// change first, keeps a copy of every file it changes, and changes only what's OpenRig's and unchanged since it wrote it,
// and nothing while a seat still uses that home. It never runs by itself. Every home is a temporary folder, the person's
// entries are made up, and Codex's own plugin commands are a recorder.
import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { parse } from "smol-toml";
import { CodexRuntimeAdapter } from "../src/adapters/codex-runtime-adapter.js";
import { runtimeConfigRoutes } from "../src/routes/runtime-config.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";

const SHIPPED = path.resolve(import.meta.dirname, "../assets/plugins/openrig-core");
const RELAY = path.join(SHIPPED, "hooks/scripts/activity-relay.cjs");
const FRAGMENT = path.resolve(import.meta.dirname, "../specs/agents/shared/runtime/codex-config.fragment.toml");
const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

const PERSONAL = `model = "fixture-model"

[mcp_servers.personal]
command = "personal-mcp"

[projects."/home/someone/project"]
trust_level = "trusted"
`;

/** A seat OpenRig records: `home` is where its next launch starts (its saved selection); `running`, when given, is the
 *  Codex home its pane's live Codex process uses now, which a saved change doesn't move ("unreadable": that home can't be
 *  read). Without `running` its tmux session isn't there. */
type WorldSeat = { nodeId: string; tmuxSession: string; home: "here" | "elsewhere"; running?: "here" | "elsewhere" | "unreadable" };

function world(seats: WorldSeat[] = [], listThrows = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-home-additions-")); roots.push(root);
  const home = path.join(root, "home", ".codex"), pluginsDir = path.join(root, "openrig", "plugins"), backups = path.join(root, "openrig", "backups");
  fs.mkdirSync(home, { recursive: true }); fs.mkdirSync(path.join(pluginsDir, "openrig-core"), { recursive: true });
  fs.writeFileSync(path.join(home, "config.toml"), PERSONAL);
  const calls: Array<{ args: string[]; home: string | undefined }> = [];
  const fsOps = { readFile: (p: string) => fs.readFileSync(p, "utf8"), writeFile: (p: string, c: string) => fs.writeFileSync(p, c),
    exists: (p: string) => fs.existsSync(p), mkdirp: (p: string) => { fs.mkdirSync(p, { recursive: true }); }, homedir: path.join(root, "home") };
  // tmux and the process table: a running seat's pane (pid 2000, 2010, ...) is a shell with its Codex below it.
  const paneOf = (session: string) => 2000 + 10 * seats.findIndex((seat) => seat.tmuxSession === session);
  const tmux = {
    probeSession: async (session: string) => ({ state: seats.find((seat) => seat.tmuxSession === session)?.running ? "present" as const : "absent" as const }),
    getPanePid: async (session: string) => paneOf(session),
    isPaneDead: async () => false,
  } as unknown as TmuxAdapter;
  const rows = seats.flatMap((seat, index) => seat.running ? [
    { pid: 2000 + 10 * index, ppid: 1, command: "-bash", executableName: "bash" },
    { pid: 2001 + 10 * index, ppid: 2000 + 10 * index, command: `/usr/local/bin/codex resume conv-${index}`, executableName: "codex" },
  ] : []);
  const adapter = new CodexRuntimeAdapter({ tmux, fsOps, activityRelayPath: RELAY, codexSystemConfigDir: path.join(root, "etc"),
    resolveCorePluginDir: () => path.join(pluginsDir, "openrig-core"),
    seatHome: (nodeId) => { const seat = seats.find((s) => s.nodeId === nodeId); return seat ? (seat.home === "here" ? home : path.join(root, "other")) : undefined; },
    listCodexSeats: () => { if (listThrows) throw new Error("database is closed"); return seats.map(({ nodeId, tmuxSession }) => ({ nodeId, tmuxSession })); },
    listProcesses: () => rows,
    readCodexHomes: (pids) => new Map(pids.flatMap((pid) => {
      const running = seats[Math.floor((pid - 2000) / 10)]?.running;
      return running === "here" ? [[pid, home] as const] : running === "elsewhere" ? [[pid, path.join(root, "other")] as const] : [];
    })),
    // Codex's own removal, as a recorder that takes its table out of the config.
    runCodexCli: async (args, env) => {
      calls.push({ args, home: env.CODEX_HOME });
      const config = path.join(env.CODEX_HOME!, "config.toml");
      const text = fs.readFileSync(config, "utf8");
      const header = args[1] === "marketplace" ? "[marketplaces.openrig]" : '[plugins."openrig-core@openrig"]';
      fs.writeFileSync(config, text.replace(new RegExp(`\\n*${header.replace(/[[\]."@]/g, "\\$&")}\\n[^\\[]*`), "\n"));
      return { status: 0, stdout: "", stderr: "" };
    },
  });
  // What OpenRig itself wrote there: its activity hooks, the stock MCP fragment and its team plugin.
  adapter.ensureCodexActivityHooks(home);
  (adapter as unknown as { applyRuntimeResource: (entry: unknown, home: string) => boolean }).applyRuntimeResource(
    { resourceType: "codex_config_fragment", effectiveId: "shared:codex-default-config", absolutePath: FRAGMENT, category: "runtime_resource" }, home);
  fs.appendFileSync(path.join(home, "config.toml"), `\n[marketplaces.openrig]\nsource = ${JSON.stringify(pluginsDir)}\n\n[plugins."openrig-core@openrig"]\nenabled = true\n`);
  return { root, home, backups, adapter, calls, config: () => fs.readFileSync(path.join(home, "config.toml"), "utf8") };
}

describe("what OpenRig added to a Codex home", () => {
  it("reports its own unchanged additions apart from what it can't attribute, and changes nothing", async () => {
    const w = world();
    const before = w.config();
    const report = await w.adapter.ownAdditions(w.home);
    expect(report.seats).toEqual([]);
    expect(report.removable.map((item) => item.what)).toEqual([
      expect.stringContaining("OpenRig's four activity hooks"),
      expect.stringContaining("the MCP servers exa and context7"),
      expect.stringContaining("openrig-core@openrig"),
    ]);
    expect(report.kept).toEqual(expect.arrayContaining([expect.objectContaining({ what: expect.stringContaining("[features] hooks"), why: expect.any(String) })]));
    expect(report.preview.commands).toEqual(["codex plugin remove openrig-core@openrig", "codex plugin marketplace remove openrig"]);
    const lines = report.preview.files.find((file) => file.file === path.join(w.home, "config.toml"))!.lines;
    expect(lines).toEqual(expect.arrayContaining(["-# BEGIN OPENRIG MANAGED ACTIVITY HOOKS", "-[mcp_servers.exa]"]));
    expect(lines.some((line) => line.includes("personal"))).toBe(false);
    expect(w.config()).toBe(before);
    expect(w.calls).toEqual([]);
  });

  it("removes exactly what it previewed, keeps a copy first, and leaves the person's own entries", async () => {
    const w = world();
    const before = w.config();
    const preview = await w.adapter.ownAdditions(w.home);
    const applied = await w.adapter.ownAdditions(w.home, { apply: preview.preview.id, backupRoot: w.backups });
    expect(applied.previewChanged).toBeUndefined();
    expect(fs.readFileSync(path.join(applied.applied!.backup, "config.toml"), "utf8")).toBe(before);
    const after = parse(w.config()) as Record<string, any>;
    expect(after.model).toBe("fixture-model");
    expect(after.mcp_servers).toEqual({ personal: { command: "personal-mcp" } });
    expect(after.projects).toEqual({ "/home/someone/project": { trust_level: "trusted" } });
    expect(after.hooks?.Stop).toBeUndefined();
    expect(after.plugins?.["openrig-core@openrig"]).toBeUndefined();
    expect(w.config()).not.toContain("OPENRIG MANAGED");
    expect(w.calls).toEqual([
      { args: ["plugin", "remove", "openrig-core@openrig"], home: w.home },
      { args: ["plugin", "marketplace", "remove", "openrig"], home: w.home },
    ]);
  });

  it("changes nothing when the home changed since the preview", async () => {
    const w = world();
    const preview = await w.adapter.ownAdditions(w.home);
    fs.appendFileSync(path.join(w.home, "config.toml"), '\n[mcp_servers.another]\ncommand = "added-meanwhile"\n');
    const changed = w.config();
    const result = await w.adapter.ownAdditions(w.home, { apply: preview.preview.id, backupRoot: w.backups });
    expect(result.previewChanged).toBe(true);
    expect(result.applied).toBeUndefined();
    expect(w.config()).toBe(changed);
    expect(w.calls).toEqual([]);
    expect(result.preview.id).not.toBe(preview.preview.id);
  });

  it("leaves an MCP server the person edited, and says why", async () => {
    const w = world();
    fs.writeFileSync(path.join(w.home, "config.toml"), w.config().replace('url = "https://mcp.exa.ai/mcp"', 'url = "https://exa.example.invalid/mcp"'));
    const report = await w.adapter.ownAdditions(w.home);
    expect(report.removable.map((item) => item.what).join("\n")).not.toContain("exa and context7");
    expect(report.kept).toEqual(expect.arrayContaining([expect.objectContaining({ what: expect.stringContaining("shared:codex-default-config"),
      why: expect.stringContaining("changed since OpenRig wrote") })]));
    const lines = report.preview.files.find((file) => file.file === path.join(w.home, "config.toml"))!.lines;
    expect(lines.some((line) => line.includes("exa"))).toBe(false);
  });

  it("keeps everything while a seat still uses that home, naming the seat", async () => {
    const w = world([{ nodeId: "n1", tmuxSession: "dev-impl@team", home: "here" }, { nodeId: "n2", tmuxSession: "dev-qa@team", home: "elsewhere" }]);
    const before = w.config();
    const report = await w.adapter.ownAdditions(w.home);
    expect(report.seats).toEqual(["dev-impl@team"]);
    expect(report.removable).toEqual([]);
    expect(report.kept.filter((item) => item.why.includes("dev-impl@team still uses this Codex home")).length).toBeGreaterThanOrEqual(3);
    expect(report.preview.commands).toEqual([]);
    const result = await w.adapter.ownAdditions(w.home, { apply: report.preview.id, backupRoot: w.backups });
    expect(result.applied?.written ?? []).toEqual([]);
    expect(w.config()).toBe(before);
    expect(w.calls).toEqual([]);
  });

  it("keeps everything when it can't tell which seats use that home, and says that's unknown", async () => {
    const w = world([], true);
    const report = await w.adapter.ownAdditions(w.home);
    expect(report.seats).toEqual([expect.stringContaining("couldn't be read")]);
    expect(report.removable).toEqual([]);
    expect(report.preview).toMatchObject({ files: [], commands: [] });
    const whys = report.kept.map((item) => item.why);
    expect(whys).toContain("it's unknown whether this Codex home is used by OpenRig's Codex seats (their list couldn't be read), so what OpenRig wrote here stays");
    expect(whys.some((why) => why.includes("still use"))).toBe(false);
  });

  it("names a seat that uses that home apart from one it can't tell about", async () => {
    const w = world([{ nodeId: "n1", tmuxSession: "dev-impl@team", home: "here" },
      { nodeId: "n2", tmuxSession: "dev-qa@team", home: "elsewhere", running: "unreadable" }]);
    const report = await w.adapter.ownAdditions(w.home);
    expect(report.seats).toEqual(["dev-impl@team", expect.stringContaining("dev-qa@team (")]);
    expect(report.removable).toEqual([]);
    expect(report.kept.map((item) => item.why)).toContain(`dev-impl@team still uses this Codex home, and it's unknown whether it's also used by ${report.seats[1]}, so what OpenRig wrote here stays`);
  });

  // A seat's saved home can change for its next launch while its Codex keeps running in the old one (#3385's case).
  it("keeps everything while a seat's running Codex still uses that home, though its next launch moved elsewhere", async () => {
    const w = world([{ nodeId: "n1", tmuxSession: "dev-impl@team", home: "elsewhere", running: "here" }]);
    const before = w.config();
    const report = await w.adapter.ownAdditions(w.home);
    expect(report.seats).toEqual(["dev-impl@team"]);
    expect(report.removable).toEqual([]);
    expect(report.preview).toMatchObject({ files: [], commands: [] });
    const result = await w.adapter.ownAdditions(w.home, { apply: report.preview.id, backupRoot: w.backups });
    expect(result.applied?.written ?? []).toEqual([]);
    expect(w.config()).toBe(before);
    expect(w.calls).toEqual([]);
  });

  it("keeps everything while a running seat's Codex home can't be read, and names that seat", async () => {
    const w = world([{ nodeId: "n1", tmuxSession: "dev-impl@team", home: "elsewhere", running: "unreadable" }]);
    const report = await w.adapter.ownAdditions(w.home);
    expect(report.seats).toEqual([expect.stringContaining("dev-impl@team")]);
    expect(report.removable).toEqual([]);
    expect(report.preview).toMatchObject({ files: [], commands: [] });
    expect(report.kept.map((item) => item.why)).toContain(`it's unknown whether this Codex home is used by ${report.seats[0]}, so what OpenRig wrote here stays`);
  });

  it("a seat whose saved home is this one keeps it whatever its running Codex uses, and one running elsewhere doesn't hold it", async () => {
    const saved = world([{ nodeId: "n1", tmuxSession: "dev-impl@team", home: "here", running: "elsewhere" }]);
    expect((await saved.adapter.ownAdditions(saved.home)).seats).toEqual(["dev-impl@team"]);
    const elsewhere = world([{ nodeId: "n1", tmuxSession: "dev-impl@team", home: "elsewhere", running: "elsewhere" }]);
    const report = await elsewhere.adapter.ownAdditions(elsewhere.home);
    expect(report.seats).toEqual([]);
    expect(report.removable.length).toBeGreaterThan(0);
  });

  // Codex keys a hook's trust and its off switch by the file's own path and the group's position, so removal works on the
  // real home's keys even though it plans on a copy: a person's group that moves up takes its own state with it.
  it("removing OpenRig's hooks from hooks.json moves a later personal group's state with it, and keeps OpenRig's off choice", async () => {
    const w = world();
    fs.writeFileSync(path.join(w.home, "config.toml"), PERSONAL);
    fs.writeFileSync(path.join(w.home, "hooks.json"), JSON.stringify({ hooks: {} }));
    w.adapter.ensureCodexActivityHooks(w.home);
    const hooksPath = path.join(w.home, "hooks.json"), key = fs.realpathSync.native(hooksPath);
    const json = JSON.parse(fs.readFileSync(hooksPath, "utf8")) as { hooks: Record<string, unknown[]> };
    expect(json.hooks.Stop).toHaveLength(1);
    json.hooks.Stop!.push({ hooks: [{ type: "command", command: "personal-stop-hook", timeout: 30 }] });
    fs.writeFileSync(hooksPath, `${JSON.stringify(json, null, 2)}\n`);
    const ours = `[hooks.state.${JSON.stringify(`${key}:stop:0:0`)}]\n`;
    expect(w.config()).toContain(ours);
    fs.writeFileSync(path.join(w.home, "config.toml"), `${w.config().replace(ours, `${ours}enabled = false\n`)}`
      + `\n[hooks.state.${JSON.stringify(`${key}:stop:1:0`)}]\ntrusted_hash = "sha256:personal-fixture"\n`);
    const preview = await w.adapter.ownAdditions(w.home);
    const applied = await w.adapter.ownAdditions(w.home, { apply: preview.preview.id, backupRoot: w.backups });
    expect(applied.previewChanged).toBeUndefined();
    expect((JSON.parse(fs.readFileSync(hooksPath, "utf8")) as { hooks: Record<string, unknown[]> }).hooks)
      .toEqual({ Stop: [{ hooks: [{ type: "command", command: "personal-stop-hook", timeout: 30 }] }] });
    const state = ((parse(w.config()) as Record<string, any>).hooks?.state ?? {}) as Record<string, Record<string, unknown>>;
    expect(state[`${key}:stop:0:0`]).toEqual({ trusted_hash: "sha256:personal-fixture" });
    expect(Object.keys(state).filter((name) => name.startsWith(key))).toEqual([`${key}:stop:0:0`]);
    expect(JSON.parse(fs.readFileSync(path.join(w.home, ".openrig-activity-hook-disables.json"), "utf8")))
      .toEqual({ schema: 1, disabledEvents: ["Stop"] });
  });

  it("the same for OpenRig's groups in config.toml: a later personal group keeps its own state, and OpenRig's off choice is kept", async () => {
    const w = world();
    fs.writeFileSync(path.join(w.home, "config.toml"), PERSONAL);
    w.adapter.ensureCodexActivityHooks(w.home);
    const key = fs.realpathSync.native(path.join(w.home, "config.toml"));
    const ours = `[hooks.state.${JSON.stringify(`${key}:stop:0:0`)}]\n`;
    expect(w.config()).toContain(ours);
    fs.writeFileSync(path.join(w.home, "config.toml"), `${w.config().replace(ours, `${ours}enabled = false\n`)}`
      + `\n[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = "personal-stop-hook"\ntimeout = 30\n`
      + `\n[hooks.state.${JSON.stringify(`${key}:stop:1:0`)}]\ntrusted_hash = "sha256:personal-fixture"\n`);
    expect(((parse(w.config()) as Record<string, any>).hooks.Stop as unknown[])).toHaveLength(2);
    const preview = await w.adapter.ownAdditions(w.home);
    const applied = await w.adapter.ownAdditions(w.home, { apply: preview.preview.id, backupRoot: w.backups });
    expect(applied.previewChanged).toBeUndefined();
    const after = parse(w.config()) as Record<string, any>;
    expect(after.hooks.Stop).toEqual([{ hooks: [{ type: "command", command: "personal-stop-hook", timeout: 30 }] }]);
    const state = (after.hooks.state ?? {}) as Record<string, Record<string, unknown>>;
    expect(state[`${key}:stop:0:0`]).toEqual({ trusted_hash: "sha256:personal-fixture" });
    expect(Object.keys(state).filter((name) => name.startsWith(key))).toEqual([`${key}:stop:0:0`]);
    expect(JSON.parse(fs.readFileSync(path.join(w.home, ".openrig-activity-hook-disables.json"), "utf8")))
      .toEqual({ schema: 1, disabledEvents: ["Stop"] });
  });

  // Only OpenRig's unchanged additions go. An inline group with any field changed is the person's now.
  it("keeps an inline OpenRig hook the person edited (its timeout), says why, and still removes the unchanged ones", async () => {
    const w = world();
    const config = w.config();
    const stop = /\[\[hooks\.Stop\]\]\n\[\[hooks\.Stop\.hooks\]\]\ntype = "command"\ncommand = .*\ntimeout = 5/.exec(config);
    expect(stop).not.toBeNull();
    fs.writeFileSync(path.join(w.home, "config.toml"), config.replace(stop![0], stop![0].replace(/timeout = 5$/, "timeout = 60")));
    const report = await w.adapter.ownAdditions(w.home);
    expect(report.kept).toEqual(expect.arrayContaining([expect.objectContaining({ what: expect.stringContaining("Stop"),
      why: expect.stringContaining("changed since OpenRig wrote it") })]));
    expect(report.removable.map((item) => item.what)).toEqual(expect.arrayContaining([expect.stringMatching(/activity hooks? for SessionStart, UserPromptSubmit and PermissionRequest/)]));
    const lines = report.preview.files.find((file) => file.file === path.join(w.home, "config.toml"))!.lines;
    expect(lines).not.toContain("-timeout = 60");
    await w.adapter.ownAdditions(w.home, { apply: report.preview.id, backupRoot: w.backups });
    const after = parse(w.config()) as Record<string, any>;
    expect(after.hooks.Stop).toHaveLength(1);
    expect(after.hooks.Stop[0].hooks[0].timeout).toBe(60);
    for (const event of ["SessionStart", "UserPromptSubmit", "PermissionRequest"]) expect(after.hooks[event]).toBeUndefined();
    expect(after.mcp_servers).toEqual({ personal: { command: "personal-mcp" } });
  });

  it("keeps an inline OpenRig hook with a matcher or status text added, as the hooks.json form already does", async () => {
    for (const edit of ['matcher = "edited"', 'statusMessage = "edited"']) {
      const w = world();
      const config = w.config();
      const header = "[[hooks.Stop]]\n";
      const at = config.indexOf(header);
      const edited = edit.startsWith("matcher") ? `${config.slice(0, at + header.length)}${edit}\n${config.slice(at + header.length)}`
        : config.replace(/(\[\[hooks\.Stop\.hooks\]\]\ntype = "command"\ncommand = .*\ntimeout = 5)/, `$1\n${edit}`);
      expect(edited).not.toBe(config);
      fs.writeFileSync(path.join(w.home, "config.toml"), edited);
      const report = await w.adapter.ownAdditions(w.home);
      expect(report.kept, edit).toEqual(expect.arrayContaining([expect.objectContaining({ what: expect.stringContaining("Stop"),
        why: expect.stringContaining("changed since OpenRig wrote it") })]));
      await w.adapter.ownAdditions(w.home, { apply: report.preview.id, backupRoot: w.backups });
      expect((parse(w.config()) as Record<string, any>).hooks.Stop, edit).toHaveLength(1);
    }
  });

  it("answers over the daemon's API: a read, and a removal only with the preview's id", async () => {
    const w = world();
    const app = new Hono();
    app.use("*", async (c, next) => { c.set("runtimeAdapters" as never, { codex: w.adapter }); await next(); });
    app.route("/api/runtime-config", runtimeConfigRoutes);
    const read = await app.request(`/api/runtime-config/codex?home=${encodeURIComponent(w.home)}`);
    expect(read.status).toBe(200);
    const body = await read.json() as { preview: { id: string } };
    expect(body.preview.id).toMatch(/^[a-f0-9]{16,}$/);
    const remove = await app.request("/api/runtime-config/codex/remove", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ home: w.home, apply: body.preview.id }) });
    expect(remove.status).toBe(200);
    expect(w.config()).not.toContain("OPENRIG MANAGED");
    const relative = await app.request("/api/runtime-config/codex?home=relative");
    expect(relative.status).toBe(400);
  });
});
