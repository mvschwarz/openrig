import { describe, expect, it } from "vitest";
import { filterSshRead } from "../../daemon/src/domain/hosts/ssh-read-fields.js";
import { DaemonClient } from "../src/daemon-client.js";
import { hydrateSnapshot } from "../src/hydrate.js";
import { createViewState, emptySnapshot } from "../src/state.js";
import { renderScreen } from "../src/render.js";
import { parseCommand } from "../src/grammar.js";
import { createStyle } from "../src/theme.js";
import { stylizeLines } from "../src/stylize.js";
import type { FleetSnapshot, RecentTransitionSnap } from "../src/types.js";

// #2049: a registered remote host stays in the topology tree on every tab and through drill-in, with no feed
// subscription, and lists its rigs (names and states) read through this daemon's read-only `?host=` forwarding.
// Its seats aren't read, and none of this host's seats or queue changes appear under its name.

const VPS = { id: "vps", transport: "http", url: "http://vps.example:7433", selected: false, status: "reachable" };
const LOCAL_RIGS = [{ id: "r-kernel", name: "kernel", lifecycleState: "running" }];
const REMOTE_RIGS = [{ id: "r-vps-kernel", name: "kernel", lifecycleState: "running" }, { id: "r-web", name: "web", lifecycleState: "stopped" }];
const LOCAL_CHANGE: RecentTransitionSnap = { transitionId: 41, qitemId: "qitem-local", ts: "2026-10-25T19:00:00.000Z",
  actorSession: "local-seat@kernel", change: "created", rig: "kernel", targetKind: "qitem", target: "qitem-local" };
// The seats a remote rig serves through its own daemon; `rig ps --host vps --nodes --rig web` shape.
const REMOTE_NODES = [
  { nodeId: "n-runner", logicalId: "runner", podNamespace: "ops", nodeKind: "agent", runtime: "claude", lifecycleState: "running",
    sessionStatus: "running", canonicalSessionName: "runner@web",
    contextUsage: { availability: "known", usedPercentage: 42, contextWindowSize: 200_000, totalInputTokens: 1, totalOutputTokens: 2 } },
  { nodeId: "n-reviewer", logicalId: "reviewer", podNamespace: "ops", nodeKind: "agent", runtime: "codex", lifecycleState: "stopped",
    sessionStatus: "stopped", canonicalSessionName: "reviewer@web",
    contextUsage: { availability: "unknown", usedPercentage: null, contextWindowSize: null, totalInputTokens: null, totalOutputTokens: null } },
];

interface Fake { calls: string[]; ownName?: unknown; hosts?: unknown[]; hostsStatus?: number; remoteStatus?: number; aggregateHosts?: unknown[]; laptopEmpty?: boolean;
  /** ui.topology_remote_seats as the daemon's config browser resolves it; absent = no entry. */
  remoteSeatToggle?: boolean; remoteNodesStatus?: number; localNodesStatus?: number; remoteNodes?: unknown }

function daemon(fake: Fake): DaemonClient {
  return new DaemonClient({ baseUrl: "http://fixture", fetchImpl: (async (input) => {
    const u = new URL(String(input)); fake.calls.push(u.pathname + u.search);
    if (u.pathname === "/healthz") return Response.json({ selfHostId: "mac" });
    if (u.pathname === "/api/hosts") return fake.hostsStatus
      ? Response.json({ error: "invalid_registry" }, { status: fake.hostsStatus })
      : Response.json({ ownName: Object.hasOwn(fake, "ownName") ? fake.ownName : "localhost", selected: "local", hosts: fake.hosts ?? [VPS] });
    if (u.pathname === "/api/rigs/summary") {
      const host = u.searchParams.get("host");
      if (!host) return Response.json(LOCAL_RIGS);
      if (fake.remoteStatus) return Response.json({ error: "remote_read_failed" }, { status: fake.remoteStatus });
      return Response.json(host === "vps" || host === "laptop" && !fake.laptopEmpty ? REMOTE_RIGS : []);
    }
    if (u.pathname === "/api/health") {
      return Response.json({ schema: "openrig.health-list/v0alpha1", evaluatedAt: "2026-10-25T19:00:00.000Z", total: 0, limit: 200, truncated: false, records: [] });
    }
    if (u.pathname === "/api/queue/attention-aggregate") {
      return Response.json({ items: [], hosts: [{ hostId: "local", status: "ok" }, ...(fake.aggregateHosts ?? [])] });
    }
    if (u.pathname === "/api/queue/recent-transitions") return Response.json([LOCAL_CHANGE]);
    if (u.pathname === "/api/config") return Response.json({ observedAt: "2026-10-25T19:00:00.000Z", home: null, readOnly: true,
      sources: [{ id: "general", state: "available", path: null, detail: "fixture" }], exclusions: [],
      entries: fake.remoteSeatToggle === undefined ? [] : [{ key: "ui.topology_remote_seats", group: "general", value: fake.remoteSeatToggle,
        defaultValue: false, source: "file", visibility: "shown", reason: null, scope: "Displayed daemon instance",
        application: "Resolved configuration; running application unverified." }] });
    if (u.pathname.startsWith("/api/rigs/") && u.pathname.endsWith("/nodes")) {
      if (u.searchParams.get("host")) {
        if (fake.remoteNodesStatus) return Response.json({ error: "remote_read_failed" }, { status: fake.remoteNodesStatus });
        return Response.json(fake.remoteNodes ?? REMOTE_NODES);
      }
      if (fake.localNodesStatus) return Response.json({ error: "read_failed" }, { status: fake.localNodesStatus });
      return Response.json([]);
    }
    if (u.pathname.endsWith("/nodes") || u.pathname.startsWith("/api/queue/")) return Response.json([]);
    return Response.json({}, { status: 404 });
  }) as typeof fetch });
}

type Step = string | Parameters<ReturnType<typeof createViewState>["dispatch"]>[0];

/** Hydrate the landing, then apply each step and hydrate again for the page it opens, as the live refresh does.
 *  `fake.calls` keeps every read along the way. */
async function page(fake: Fake, ...steps: Step[]) {
  let snap: FleetSnapshot = emptySnapshot();
  const view = createViewState({ instanceId: "remote-hosts", getSnapshot: () => snap });
  const client = daemon(fake);
  const rigName = () => view.get().drill.find((part) => part.kind === "rig")?.name ?? null;
  const refresh = async () => snap = await hydrateSnapshot(client, undefined, null, null, rigName(), view.get());
  await refresh();
  for (const step of steps) {
    view.dispatch(typeof step === "string" ? parseCommand(step) : step);
    await refresh();
  }
  return { snap, view, refresh, text: renderScreen(view.get(), snap, { cols: 160, rows: 50, colorMode: "none" }).lines.join("\n") };
}

describe("the local host's configured display name (#2049)", () => {
  it.each([undefined, null, 7, "  ", "mac", "localhost", " localhost "])("keeps one stable identity when the served name is %s", async (ownName) => {
    const { snap, view, text } = await page({ calls: [], ownName }, "host mac");
    expect(text).toContain("⊕ mac");
    expect(text).toContain("instance mac");
    expect(text).not.toContain("mac (mac)");
    expect(snap.hosts[0]?.name).toBe("mac");
    expect(view.get().drill).toEqual([{ kind: "host", name: "mac" }]);
  });

  it("shows its name on the tree and host pages while commands keep its identity", async () => {
    for (const tab of ["table", "overview", "graph", "health", "recent"]) {
      const fake: Fake = { calls: [], ownName: "Mac mini 2" };
      const { snap, view, text } = await page(fake, "host mac", `tab ${tab}`);
      expect(text).toContain("⊕ mac · Mac mini 2");
      expect(text).toContain("instance Mac mini 2 (mac)");
      expect(view.get().drill).toEqual([{ kind: "host", name: "mac" }]);
      expect(snap.hosts.map((host) => [host.id, host.name])).toEqual([["local", "mac"], ["vps", "vps"]]);
      expect(fake.calls.some((call) => call.includes("host="))).toBe(false);
    }
  });

  it("keeps selection and local reads when a rename matches a registered remote host", async () => {
    const fake: Fake = { calls: [], ownName: "Desk Mac" };
    const { snap, view, refresh } = await page(fake, "host mac", "tab recent");
    const screen = (current: FleetSnapshot) => renderScreen(view.get(), current, { cols: 160, rows: 50, colorMode: "none" });
    const before = screen(snap);
    expect(before.lines.join("\n")).toContain("⊕ mac · Desk Mac");
    const keys = before.explorerRows.map((row) => row.key);
    fake.ownName = "vps";
    fake.calls.length = 0;
    const renamed = screen(await refresh());
    expect(renamed.lines.join("\n")).toContain("⊕ mac · vps");
    expect(renamed.lines.join("\n")).toContain("qitem-local");
    expect(renamed.explorerRows.map((row) => row.key)).toEqual(keys);
    expect(view.get().drill).toEqual([{ kind: "host", name: "mac" }]);
    expect(fake.calls.some((call) => call.startsWith("/api/queue/recent-transitions?scope=instance"))).toBe(true);
    expect(fake.calls.some((call) => call.includes("host=vps"))).toBe(false);
    view.dispatch(parseCommand("host vps"));
    const remote = screen(await refresh());
    expect(fake.calls).toContain("/api/rigs/summary?host=vps");
    expect(remote.lines.join("\n")).not.toContain("qitem-local");
  });

  it.each([80, 160].flatMap(cols => [true, false].map(reachable => ({ cols, reachable }))))(
    "keeps the local identity and reachability visible at $cols columns (reachable=$reachable)", async ({ cols, reachable }) => {
      const otherHost = { ...VPS, id: "fleet-machine-with-a-very-long-identifier" };
      const { snap, view } = await page({ calls: [], ownName: otherHost.id, hosts: [otherHost] });
      snap.hosts[0]!.reachable = reachable;
      const screen = renderScreen(view.get(), snap, { cols, rows: 50, colorMode: "none" });
      const local = screen.explorerRows.find(row => row.key === "host:mac")!;
      const visible = screen.lines[local.y - 1]!.slice(0, screen.explorerWidth);
      expect(visible).toContain("⊕ mac");
      if (!reachable) expect(visible).toContain("(unreachable)");
      view.dispatch(local.action!);
      expect(view.get().drill).toEqual([{ kind: "host", name: "mac" }]);
    },
  );

  it.each([
    { label: "ANSI styling and erase", ownName: "\u001b[31mDesk\u001b[0m\u001b[2J", shown: "Desk (mac)" },
    { label: "OSC window title", ownName: "\u001b]0;Changed title\u0007Desk", shown: "Desk (mac)" },
    { label: "OSC string terminator", ownName: "\u001b]0;Changed title\u001b\\Desk", shown: "Desk (mac)" },
    { label: "C1 OSC", ownName: "\u009d0;Changed title\u009cDesk", shown: "Desk (mac)" },
    { label: "C0 and C1 controls", ownName: "De\u0000s\u007fk\u0085", shown: "Desk (mac)" },
    { label: "bidirectional formatting controls", ownName: "\u061c\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069Desk", shown: "Desk (mac)" },
    { label: "styled default name", ownName: "\u001b[31mlocalhost\u001b[0m", shown: "mac" },
    { label: "default name with OSC, bidi and C0 controls", ownName: "\u001b]0;Changed title\u0007\u202elocal\u0000host", shown: "mac" },
    { label: "only controls", ownName: "\u001b[2J\u0007", shown: "mac" },
    { label: "ordinary Unicode", ownName: "研发 机房 🖥", shown: "研发 机房 🖥 (mac)" },
    { label: "Arabic and Hebrew text", ownName: "مكتب שרת", shown: "مكتب שרת (mac)" },
  ])("renders $label as plain display text", async ({ ownName, shown }) => {
    const { text, view } = await page({ calls: [], ownName }, "host mac");
    expect(text).toContain(`instance ${shown}`);
    expect(text).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f\p{Bidi_Control}]/u);
    expect(view.get().drill).toEqual([{ kind: "host", name: "mac" }]);
  });
});

describe("a registered remote host in the topology tree (#2049)", () => {
  it("is listed on the Table tab with no feed subscription and no attention-aggregate read", async () => {
    const fake: Fake = { calls: [] };
    const { snap, text } = await page(fake);
    expect(snap.hosts.map((host) => [host.name, host.reachable, host.rigs.length])).toEqual([["mac", true, 1], ["vps", true, 0]]);
    expect(fake.calls.some((call) => call.startsWith("/api/queue/attention-aggregate"))).toBe(false);
    expect(fake.calls.some((call) => call.includes("host=vps"))).toBe(false);
    expect(text).toMatch(/⊕ vps/);
  });

  it("keeps its place through drill-in and lists its rigs read through this daemon, never as proven empty", async () => {
    const fake: Fake = { calls: [] };
    const { snap, text } = await page(fake, "host vps");
    expect(fake.calls).toContain("/api/rigs/summary?host=vps");
    expect(snap.hosts.find((host) => host.name === "vps")?.rigs.map((rig) => [rig.name, rig.lifecycleState, rig.remoteHost]))
      .toEqual([["kernel", "running", "vps"], ["web", "stopped", "vps"]]);
    expect(text).toContain("host vps · reachable");
    expect(text).toContain("rig ps --host vps --nodes -A");
    expect(text).toMatch(/web\s+stopped/);
    expect(text).toMatch(/remote instance findings are not served/);
    expect(text).not.toContain("proven empty");
  });

  it("reads none of this host's seats or queue changes for its page, and lists none under its name", async () => {
    const fake: Fake = { calls: [] };
    const { snap, text } = await page(fake, "host vps", "tab recent");
    expect(fake.calls.filter((call) => call.endsWith("/nodes") || call.startsWith("/api/queue/recent-transitions"))).toEqual([]);
    expect(text).toContain("(instance RECENT window not served)");
    expect(text).not.toContain("local-seat@kernel");
    // Before the drilled read lands, the previous snapshot still holds this host's changes: they stay off its page.
    const stale = { ...snap, recentTransitionsScope: { kind: "instance" } as const, recentTransitions: [LOCAL_CHANGE] };
    const view = createViewState({ instanceId: "remote-hosts", getSnapshot: () => stale });
    view.dispatch(parseCommand("host vps"));
    view.dispatch(parseCommand("tab recent"));
    expect(renderScreen(view.get(), stale, { cols: 160, rows: 50, colorMode: "none" }).lines.join("\n")).not.toContain("local-seat@kernel");
  });

  it("opens a remote rig as its name and state with the rig ps --host pointer, even where this host runs a rig of that name", async () => {
    const fake: Fake = { calls: [] };
    const { text } = await page(fake, "host vps", { type: "drill", resource: "rig", name: "kernel", target: { host: "vps" } });
    expect(text).toContain("rig kernel on vps · running");
    expect(text).toContain("rig ps --host vps --nodes --rig kernel");
    expect(fake.calls.filter((call) => call.endsWith("/nodes"))).toEqual([]);
  });

  it("reads and renders a remote rig's seats only with ui.topology_remote_seats on", async () => {
    const fake: Fake = { calls: [], remoteSeatToggle: true };
    const { snap, text } = await page(fake, "host vps", { type: "drill", resource: "rig", name: "web", target: { host: "vps" } });
    expect(fake.calls).toContain("/api/config?view=browser");
    expect(fake.calls).toContain("/api/rigs/r-web/nodes?host=vps");
    expect(snap.topologyRemoteSeats).toBe(true);
    expect(snap.hosts.find((host) => host.name === "vps")?.rigs.find((rig) => rig.name === "web")?.pods.map((pod) => [pod.name, pod.agents.map((agent) => agent.name)]))
      .toEqual([["ops", ["runner", "reviewer"]]]);
    expect(text).toContain("rig web on vps · stopped · seats read through this daemon");
    expect(text).toContain("runner");
    expect(text).toContain("reviewer");
    expect(text).toContain("2 seats");
    expect(text).not.toContain("Its seats aren't read in this view");
  });

  it("draws the same seat table and seat state from only the fields an ssh read keeps", async () => {
    const full = REMOTE_NODES.map((node) => ({ ...node, model: "opus", effort: "high", effortSource: "authored", startupStatus: "ready",
      assignedWorkCount: 2, pendingWorkCount: 1, inProgressWorkCount: 1, blockedWorkCount: 0, hasAssignedWork: true,
      activityState: { activity: "working", display: "working", needsInput: { count: 0, reason: null }, decidedBy: "hook" },
      cwd: "/work/secret", resumeCommand: "codex resume secret", tmuxAttachCommand: "tmux attach -t secret" }));
    const kept = filterSshRead("/api/rigs/r-web/nodes", JSON.stringify(full))!;
    const table = async (remoteNodes: unknown) => (await page({ calls: [], remoteSeatToggle: true, remoteNodes }, "host vps",
      { type: "drill", resource: "rig", name: "web", target: { host: "vps" } })).text;
    const seat = async (remoteNodes: unknown) => (await page({ calls: [], remoteSeatToggle: true, remoteNodes }, "host vps",
      { type: "drill", resource: "rig", name: "web", target: { host: "vps" } },
      { type: "drill", resource: "agent", name: "runner", target: { host: "vps", rig: "web", pod: "ops" } })).text;

    expect(await table(kept)).toBe(await table(full));
    const keptPage = await seat(kept);
    expect(keptPage).toContain("2 assigned · 1 pending · 1 in progress · 0 blocked");
    expect(keptPage).not.toContain("secret");
  });

  it("keeps the rig ps pointer and reads no seats while the toggle is off", async () => {
    const fake: Fake = { calls: [], remoteSeatToggle: false };
    const { text } = await page(fake, "host vps", { type: "drill", resource: "rig", name: "web", target: { host: "vps" } });
    expect(fake.calls.filter((call) => call.includes("/nodes"))).toEqual([]);
    expect(text).toContain("Its seats aren't read in this view: rig ps --host vps --nodes --rig web");
  });

  it("names a failed remote seat read instead of an empty rig", async () => {
    const fake: Fake = { calls: [], remoteSeatToggle: true, remoteNodesStatus: 502 };
    const { snap, text } = await page(fake, "host vps", { type: "drill", resource: "rig", name: "web", target: { host: "vps" } });
    expect(snap.readErrors).toEqual([expect.stringMatching(/^nodes\(web\): .*502/)]);
    expect(text).toContain("Inventory unavailable for web on vps");
    expect(text).not.toContain("no seats reported");
  });


  it("a local rig still shows its own inventory states with the remote-seats setting off", async () => {
    // A failed local nodes read: the local rig's page names it, not an empty rig.
    const failing: Fake = { calls: [], remoteSeatToggle: false, localNodesStatus: 500 };
    const { text } = await page(failing, "rig kernel");
    expect(text).toContain("Inventory unavailable for kernel · refresh to Retry");
    // And a not-yet-loaded inventory renders Reading…, local wording, host-less.
    const snap = emptySnapshot();
    snap.hosts = [{ id: "local", name: "mac", reachable: true, rigs: [{ id: "r-kernel", name: "kernel", pods: [], inventoryNotLoaded: true }] }];
    const view = createViewState({ instanceId: "local-states", getSnapshot: () => snap });
    view.dispatch({ type: "drill", resource: "rig", name: "kernel" });
    const reading = renderScreen(view.get(), snap, { cols: 120, rows: 40, colorMode: "none" }).lines.join("\n");
    expect(reading).toContain("Reading kernel…");
    expect(reading).not.toContain("Reading kernel on");
  });

  it("a remote agent page is a read-only view: no local terminal action, an explicit pointer", async () => {
    const fake: Fake = { calls: [], remoteSeatToggle: true };
    const { text } = await page(fake, "host vps",
      { type: "drill", resource: "rig", name: "web", target: { host: "vps" } },
      { type: "drill", resource: "agent", name: "runner", target: { host: "vps", rig: "web", pod: "ops" } });
    expect(text).toContain("agent runner");
    expect(text).not.toContain("agent \"runner\" not in the current snapshot");
    expect(text).toContain("read-only view");
    expect(text).not.toContain("Open terminal ▸");
    // This host's queue-derived sections never appear on a remote seat's page.
    expect(text).not.toContain("CURRENT WORK");
    expect(text).not.toContain("UP NEXT");
    expect(text).not.toContain("NEEDS YOU");
    expect(text).not.toContain("RECENTLY FINISHED");
    expect(text).not.toContain("effort");
  });

  it("a remote agent's QUEUE shows its own inventory's counts or not served — never this host's items", async () => {
    // This host holds pending and in-progress items for the remote session
    // name; the remote inventory serves no counts (the REMOTE_NODES fixture).
    const snap = emptySnapshot();
    snap.hosts = [
      { id: "local", name: "mac", reachable: true, rigs: [{ id: "r-kernel", name: "kernel", pods: [{ name: "ops", agents: [{ name: "k1", runtime: "claude", session: "k1@kernel", status: "running" }] }] }] },
      { id: "vps", name: "vps", reachable: true, rigs: [{ id: "r-web", name: "web", remoteHost: "vps", pods: [{ name: "ops", agents: [{ name: "runner", runtime: "claude", session: "runner@web", status: "running" }] }] }] },
    ];
    const localItem = { qitemId: "q-local-1", state: "in-progress", destinationSession: "runner@web", blockedOn: null, handedOffTo: null,
      tier: null, tags: null, summary: "host-local work under the remote name", body: "x", claimedAt: null, tsUpdated: "2026-10-25T19:00:00.000Z", sourceSession: "whoever" };
    snap.inProgress = [localItem, { ...localItem, qitemId: "q-k-1", destinationSession: "k1@kernel", summary: "the local seat's own work" }];
    snap.pending = [{ ...localItem, qitemId: "q-local-2", state: "pending" }];
    const view = createViewState({ instanceId: "queue-split", getSnapshot: () => snap });
    const screen = () => renderScreen(view.get(), snap, { cols: 140, rows: 50, colorMode: "none" }).lines.join("\n");
    // The remote agent: not served, no local note, no local basis, no local rows.
    view.dispatch({ type: "drill", resource: "agent", name: "runner", target: { host: "vps", rig: "web", pod: "ops" } });
    const remote = screen();
    expect(remote).toContain("not served by the remote inventory");
    expect(remote).not.toContain("Queue sample");
    expect(remote).not.toContain("rows visible");
    expect(remote).not.toContain("host-local work");
    // A local agent still shows its queue, counted from this host's rows.
    view.dispatch({ type: "drill", resource: "agent", name: "k1", target: { host: "mac", rig: "kernel", pod: "ops" } });
    const localPage = screen();
    expect(localPage).toContain("in progress");
    expect(localPage).toContain("the local seat's own work");
  });

  it("a filter that matches no remote agent reads differently from a rig that has none", async () => {
    const fake: Fake = { calls: [], remoteSeatToggle: true };
    const filtered = await page(fake, "host vps", { type: "drill", resource: "rig", name: "web", target: { host: "vps" } }, "/no-seat-matches");
    expect(filtered.text).toContain("no seats match the filter");
    expect(filtered.text).not.toContain("no seats reported for this rig");
  });

  it("reads a remote rig's nodes and the toggle only while the TABLE tab is open", async () => {
    const fake: Fake = { calls: [], remoteSeatToggle: true };
    const { view, refresh, text } = await page(fake, "host vps",
      { type: "drill", resource: "rig", name: "web", target: { host: "vps" } });
    expect(fake.calls).toContain("/api/rigs/r-web/nodes?host=vps");
    expect(fake.calls).toContain("/api/config?view=browser");
    fake.calls.length = 0;
    for (const tab of ["graph", "health", "recent"]) {
      view.dispatch(parseCommand(`tab ${tab}`));
      await refresh();
    }
    expect(fake.calls.filter((call) => call.includes("/nodes?host=") || call.startsWith("/api/config"))).toEqual([]);
    expect(text).toContain("seats read through this daemon");
  });

  it("keeps the other tabs on the CLI pointer when the toggle is on", async () => {
    const fake: Fake = { calls: [], remoteSeatToggle: true };
    const { text } = await page(fake, "host vps", { type: "drill", resource: "rig", name: "web", target: { host: "vps" } }, "tab graph");
    expect(text).toContain("Seats are read on the TABLE tab");
    expect(text).toContain("rig ps --host vps --nodes --rig web");
  });

  it("reads no seats for the host page even with the toggle on", async () => {
    const fake: Fake = { calls: [], remoteSeatToggle: true };
    const { text } = await page(fake, "host vps");
    expect(fake.calls.filter((call) => call.includes("/nodes"))).toEqual([]);
    expect(text).toContain("Its seats aren't read in this view: rig ps --host vps --nodes -A");
  });

  it("names a failed remote rigs read instead of calling the host empty", async () => {
    const fake: Fake = { calls: [], remoteStatus: 502 };
    const { snap, text } = await page(fake, "host vps");
    expect(snap.readErrors).toEqual([expect.stringMatching(/^rigs-summary\(vps\): .*502/)]);
    expect(text).toContain("✕ rigs read failed — named in the status line");
    expect(text).not.toContain("no rigs served");
  });

  it("says (no rigs served by …) only when the remote read answered with none", async () => {
    const fake: Fake = { calls: [], hosts: [{ ...VPS, id: "mini" }] };
    const { snap, text } = await page(fake, "host mini");
    expect(fake.calls).toContain("/api/rigs/summary?host=mini");
    expect(snap.readErrors).toEqual([]);
    expect(text).toContain("(no rigs served by mini)");
  });

  it("keeps a host the attention aggregate answered for, and lets the aggregate's answer set its reachability", async () => {
    const fake: Fake = { calls: [], hosts: [VPS], aggregateHosts: [{ hostId: "mock-host", status: "ok" }, { hostId: "vps", status: "unreachable" }] };
    const { snap } = await page(fake, "tab pulse");
    expect(snap.hosts.map((host) => [host.name, host.reachable])).toEqual([["mac", true], ["mock-host", true], ["vps", false]]);
  });

  it.each(["unsupported-transport", "auth-failed"] as const)(
    "keeps unknown reachability distinct from unreachable in status, detail, and color for aggregate %s",
    async (aggregateStatus) => {
      const fake: Fake = {
        calls: [],
        remoteStatus: 502, // no read of ssh-unknown succeeds, so nothing shows it answered
        hosts: [
          { id: "ssh-unknown", transport: "ssh", selected: false, status: "unknown" },
          { id: "ssh-down", transport: "ssh", selected: false, status: "unreachable" },
          VPS,
        ],
        aggregateHosts: [
          { hostId: "agg-u", status: aggregateStatus },
          { hostId: "agg-d", status: "unreachable" },
          { hostId: "vps", status: "ok" },
        ],
      };
      const overview = await page(fake, "tab pulse");
      const statuses = Object.fromEntries(overview.snap.hosts.map((host) => [host.name, host.reachable]));
      expect(statuses).toEqual({
        mac: true,
        "ssh-unknown": null,
        "ssh-down": false,
        vps: true,
        "agg-u": null,
        "agg-d": false,
      });
      expect(overview.text).toContain("ssh-unknown (unknown)");
      expect(overview.text).not.toContain("ssh-unknown (unreachable)");
      expect(overview.text).toContain("agg-u (unknown)");
      expect(overview.text).toContain("ssh-down (unreachable)");
      expect(overview.text).toContain("agg-d (unreachable)");

      const style = createStyle("truecolor");
      const overviewScreen = renderScreen(overview.view.get(), overview.snap, { cols: 160, rows: 50, colorMode: "truecolor" });
      const styledOverview = stylizeLines(overviewScreen, style);
      const unknownRow = overviewScreen.explorerRows.find((row) => row.key === "host:agg-u");
      const unreachableRow = overviewScreen.explorerRows.find((row) => row.key === "host:agg-d");
      expect(unknownRow).toBeDefined();
      expect(unreachableRow).toBeDefined();
      expect(overviewScreen.lines[unknownRow!.y - 1]!).not.toMatch(/^[▶◆]/);
      expect(overviewScreen.lines[unreachableRow!.y - 1]!).not.toMatch(/^[▶◆]/);
      expect(styledOverview[unknownRow!.y - 1]!).toContain(style.paint("dim", "(unknown)"));
      expect(styledOverview[unreachableRow!.y - 1]!).toContain(style.paint("error", "(unreachable)"));

      const detail = await page(fake, "host ssh-unknown");
      expect(detail.text).toContain("host ssh-unknown · unknown");
    },
  );

  it("does not list this host twice when the registry names it", async () => {
    const { snap } = await page({ calls: [], hosts: [VPS, { ...VPS, id: "mac", url: "http://mac.example:7433" }] });
    expect(snap.hosts.map((host) => host.name)).toEqual(["mac", "vps"]);
  });

  it("names a failed hosts read where a drilled host would otherwise read as proven empty", async () => {
    const fake: Fake = { calls: [] };
    const { view, snap } = await page(fake, "host vps");
    expect(snap.hosts.map((host) => host.name)).toContain("vps");
    fake.hostsStatus = 500;
    const failed = await hydrateSnapshot(daemon(fake), undefined, null, null, null, view.get());
    expect(failed.readErrors).toEqual([expect.stringMatching(/^hosts: .*500/)]);
    const text = renderScreen(view.get(), failed, { cols: 160, rows: 50, colorMode: "none" }).lines.join("\n");
    expect(text).toContain("✕ host vps not listed: the hosts read failed — named in the status line");
    expect(text).not.toContain("proven empty");
  });
});

describe("an ssh-registered host, which the host list never probes", () => {
  const LAPTOP = { id: "laptop", transport: "ssh", target: "laptop.example", selected: false, status: "unknown" };
  const fake = (extra: Partial<Fake> = {}): Fake => ({ calls: [], hosts: [{ ...LAPTOP }], ...extra });
  const laptop = (snap: FleetSnapshot) => snap.hosts.find((h) => h.id === "laptop");

  it("is unknown until opened, then reachable once its rigs are read from it", async () => {
    expect(laptop((await page(fake())).snap)?.reachable).toBeNull();
    expect(laptop((await page(fake(), "host laptop")).snap)?.reachable).toBe(true);
  });

  it("is reachable when it answers that it has no rigs", async () => {
    expect(laptop((await page(fake({ laptopEmpty: true }), "host laptop")).snap)?.reachable).toBe(true);
  });

  it("stays unknown when that read fails", async () => {
    expect(laptop((await page(fake({ remoteStatus: 502 }), "host laptop")).snap)?.reachable).toBeNull();
  });
});
