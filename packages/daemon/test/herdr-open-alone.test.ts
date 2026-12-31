// Studio's Open in Herdr: an agent's own Open focuses its terminal wherever its rig's Herdr spaces already show
// it, else opens just that agent in a space of its own; a rig's Open lays the rig out 3x3 a tab, in the fewest tabs, each pod whole
// where that costs no tab. A real TerminalService and HerdrAdapter over a fake Herdr socket that keeps its workspaces and panes.
import { describe, expect, it } from "vitest";
import { TerminalService, type TerminalServiceDeps } from "../src/domain/terminal/terminal-service.js";
import { HerdrAdapter } from "../src/domain/terminal/herdr-adapter.js";
import type { HerdrTransport } from "../src/domain/terminal/herdr-transport.js";

const RIG = "team";
// Two pods of six: twelve agents need two tabs, so each pod gets a tab of its own.
const rows = ["build", "check"].flatMap((pod) => Array.from({ length: 6 }, (_, i) => {
  const s = `${pod}-a${i + 1}@${RIG}`;
  return { canonicalSessionName: s, attachmentType: "tmux" as const, tmuxSession: s, rigName: RIG, logicalId: `${pod}.a${i + 1}` };
}));
type Req = { method: string; params: Record<string, unknown> };
const leafLabels = (root: unknown): string[] => {
  const out: string[] = [];
  const walk = (n: any) => { if (!n || typeof n !== "object") return; if (n.type === "pane") out.push(String(n.label ?? "")); walk(n.first); walk(n.second); };
  walk(root);
  return out;
};

/** A Herdr that keeps what it was asked to make: workspaces by id and label, and each workspace's panes with their labels. */
function fakeHerdr(start: Array<{ label: string; panes: string[] }> = []) {
  const requests: Req[] = [];
  const workspaces: Array<{ workspace_id: string; label: string }> = [];
  const panes: Array<{ pane_id: string; workspace_id: string; tab_id: string; label: string }> = [];
  for (const w of start) {
    const id = `w${workspaces.length + 1}`; workspaces.push({ workspace_id: id, label: w.label });
    for (const label of w.panes) panes.push({ pane_id: `p${panes.length}`, workspace_id: id, tab_id: `${id}:t1`, label });
  }
  let tabs = 0;
  const transport: HerdrTransport = {
    probe: async () => ({ alive: true, version: "0.9.5", protocol: 14 }),
    request: async (method, raw) => {
      const params = raw as Record<string, unknown>;
      requests.push({ method, params });
      if (method === "workspace.list") return { type: "workspace_list", workspaces };
      if (method === "workspace.create") {
        const id = `w${workspaces.length + 1}`; workspaces.push({ workspace_id: id, label: String(params["label"] ?? "") });
        return { type: "workspace_created", workspace: { workspace_id: id }, tab: { tab_id: `${id}:t0` } };
      }
      if (method === "layout.apply") {
        const ws = String(params["workspace_id"]), tab = `${ws}:t${++tabs}`;
        for (const label of leafLabels(params["root"])) panes.push({ pane_id: `p${panes.length}`, workspace_id: ws, tab_id: tab, label });
        return { type: "layout_apply", layout: { workspace_id: ws, tab_id: tab } };
      }
      if (method === "pane.list") return { type: "pane_list", panes: panes.filter((p) => p.workspace_id === params["workspace_id"]) };
      return { type: "ok" };
    },
  };
  return { transport, requests, workspaces, panes };
}

function service(transport: HerdrTransport): TerminalService {
  const herdr = new HerdrAdapter({ transportFactory: () => transport, newLaunchToken: () => "tok" });
  return new TerminalService({
    resolveProvider: (n) => (n === "herdr" ? herdr : null),
    viewsStore: { get: () => null, list: () => [] },
    listRigSeats: (r) => (r === RIG ? rows : null),
    listPodSeats: () => null,
    listRigNames: () => [RIG],
    resolveHost: () => null,
    hasSession: () => true,
  } as TerminalServiceDeps);
}
const methods = (reqs: Req[]) => reqs.map((r) => r.method);

describe("an agent's own Open in Herdr", () => {
  it("its terminal already open in the rig's space: that pane is focused, and nothing new opens", async () => {
    const h = fakeHerdr([{ label: "other", panes: ["build.a3"] }, { label: RIG, panes: rows.map((r) => r.logicalId) }]);
    const res = await service(h.transport).openView({ provider: "herdr", view: `rig:${RIG}`, focusSeat: "build-a3@team", alone: true });
    expect(res).toMatchObject({ ok: true, focusedSeat: "build-a3@team", opened: ["build-a3@team"] });
    const focus = h.requests.filter((r) => r.method === "pane.focus");
    expect(focus).toHaveLength(1);
    expect(h.panes.find((p) => p.pane_id === focus[0]!.params["pane_id"])).toMatchObject({ workspace_id: "w2", label: "build.a3" });
    expect(methods(h.requests)).not.toContain("workspace.create");
    expect(methods(h.requests)).not.toContain("layout.apply");
    // Another rig's space with a pane of the same name is never searched.
    expect(h.requests.filter((r) => r.method === "pane.list").map((r) => r.params["workspace_id"])).toEqual(["w2"]);
  });

  it("open in a numbered copy of the rig's space, or in its own space: found there too", async () => {
    for (const label of [`${RIG} (2)`, `seat:${RIG}/check.a2`]) {
      const h = fakeHerdr([{ label, panes: ["check.a2"] }]);
      const res = await service(h.transport).openView({ provider: "herdr", view: `rig:${RIG}`, focusSeat: "check-a2@team", alone: true });
      expect(res, label).toMatchObject({ ok: true, focusedSeat: "check-a2@team" });
      expect(methods(h.requests), label).not.toContain("workspace.create");
    }
  });

  it("not open anywhere: just that agent opens, alone in a space of its own, never its pod or rig", async () => {
    const h = fakeHerdr();
    const res = await service(h.transport).openView({ provider: "herdr", view: `rig:${RIG}`, focusSeat: "check-a2@team", alone: true });
    expect(res).toMatchObject({ ok: true, opened: ["check-a2@team"], pages: 1 });
    // Opened now, not found: no focusedSeat, which Studio reads as "was already open".
    expect(res.focusedSeat).toBeUndefined();
    const applies = h.requests.filter((r) => r.method === "layout.apply");
    expect(applies).toHaveLength(1);
    expect(leafLabels(applies[0]!.params["root"])).toEqual(["check.a2"]);
    expect(h.workspaces.map((w) => w.label)).toEqual([`seat:${RIG}/check.a2`]);
    // A second click finds it there and focuses it.
    h.requests.length = 0;
    const again = await service(h.transport).openView({ provider: "herdr", view: `rig:${RIG}`, focusSeat: "check-a2@team", alone: true });
    expect(again).toMatchObject({ ok: true, focusedSeat: "check-a2@team" });
    expect(methods(h.requests)).not.toContain("workspace.create");
  });

  it("a seat that isn't one of the rig's agents opens nothing", async () => {
    const h = fakeHerdr();
    const res = await service(h.transport).openView({ provider: "herdr", view: `rig:${RIG}`, focusSeat: "nobody@team", alone: true });
    expect(res).toMatchObject({ ok: false, code: "seat_not_found" });
    expect(methods(h.requests)).not.toContain("workspace.create");
  });
});

it("its own space is named by the rig's name, not its id", async () => {
  const h = fakeHerdr();
  const named = service(h.transport);
  (named as any).deps.listRigSeats = (r: string) => (r === "01RIGID" || r === RIG ? rows : null);
  (named as any).resolveRigIdentity = async () => ({ id: "01RIGID", name: RIG });
  const res = await named.openView({ provider: "herdr", view: "rig:01RIGID", focusSeat: "check-a2@team", alone: true });
  expect(res).toMatchObject({ ok: true, opened: ["check-a2@team"] });
  expect(h.workspaces.map((w) => w.label)).toEqual([`seat:${RIG}/check.a2`]);
});

describe("a rig's Open in Herdr", () => {
  it("3x3 a tab, the fewest tabs, each pod whole where that costs no tab", async () => {
    const h = fakeHerdr();
    const res = await service(h.transport).openView({ provider: "herdr", view: `rig:${RIG}` });
    expect(res).toMatchObject({ ok: true, pages: 2 });
    const tabs = h.requests.filter((r) => r.method === "layout.apply").map((a) => leafLabels(a.params["root"]).filter(Boolean));
    expect(tabs.map((t) => [...new Set(t.map((l) => l.split(".")[0]))])).toEqual([["build"], ["check"]]);
    expect(tabs.map((t) => t.length)).toEqual([6, 6]);
    expect(h.workspaces.map((w) => w.label)).toEqual([RIG]);
  });
});

describe("an agent's own Open in Herdr: the edges", () => {
  it("a preview's plan that no longer matches is refused before anything is focused or opened", async () => {
    const h = fakeHerdr([{ label: RIG, panes: rows.map((r) => r.logicalId) }]);
    const res = await service(h.transport).openView({ provider: "herdr", view: `rig:${RIG}`, focusSeat: "build-a3@team", alone: true, expectedPlan: "stale" });
    expect(res).toMatchObject({ ok: false, code: "preview_changed" });
    expect(h.requests).toEqual([]);
  });

  it("two rigs with one name: the rig asked for by id is the one opened", async () => {
    const h = fakeHerdr();
    const svc = service(h.transport);
    // An earlier, empty rig shares the name; name lookup would find it first.
    (svc as any).deps.listRigs = async () => [{ id: "01EMPTY", name: RIG }, { id: "01NEW", name: RIG }];
    (svc as any).deps.listRigSeats = (r: string) => (r === "01NEW" ? rows : r === "01EMPTY" ? [] : null);
    const res = await svc.openView({ provider: "herdr", view: "rig:01NEW", focusSeat: "check-a2@team", alone: true });
    expect(res).toMatchObject({ ok: true, opened: ["check-a2@team"] });
    expect(h.workspaces.map((w) => w.label)).toEqual([`seat:${RIG}/check.a2`]);
  });

  it("its own space, beside a teammate whose name starts with its own: still found there", async () => {
    const pair = [
      { canonicalSessionName: "dev-impl@team", attachmentType: "tmux" as const, tmuxSession: "dev-impl@team", rigName: RIG, logicalId: "dev.impl" },
      { canonicalSessionName: "dev-impl2@team", attachmentType: "tmux" as const, tmuxSession: "dev-impl2@team", rigName: RIG, logicalId: "dev.impl2" },
    ];
    const h = fakeHerdr([{ label: `seat:${RIG}/dev.impl`, panes: ["dev.impl"] }]);
    const svc = service(h.transport);
    (svc as any).deps.listRigSeats = (r: string) => (r === RIG ? pair : null);
    const res = await svc.openView({ provider: "herdr", view: `rig:${RIG}`, focusSeat: "dev-impl@team", alone: true });
    expect(res).toMatchObject({ ok: true, focusedSeat: "dev-impl@team" });
    expect(methods(h.requests)).not.toContain("workspace.create");
  });

  it("the kernel's default space (its role names): the Advisor is found there", async () => {
    const kernel = [["operator.agent", "operator-agent@kernel"], ["operator.human", "operator-human@kernel"], ["advisor.lead", "advisor-lead@kernel"]]
      .map(([logicalId, s]) => ({ canonicalSessionName: s!, attachmentType: "tmux" as const, tmuxSession: s!, rigName: "kernel", logicalId: logicalId! }));
    const h = fakeHerdr([{ label: "openrig kernel", panes: ["operator", "dashboard", "advisor"] }]);
    const svc = service(h.transport);
    (svc as any).deps.listRigSeats = (r: string) => (r === "kernel" ? kernel : null);
    (svc as any).deps.listRigNames = () => ["kernel"];
    const res = await svc.openView({ provider: "herdr", view: "rig:kernel", focusSeat: "advisor-lead@kernel", alone: true });
    expect(res).toMatchObject({ ok: true, focusedSeat: "advisor-lead@kernel" });
    const focus = h.requests.filter((r) => r.method === "pane.focus");
    expect(h.panes.find((p) => p.pane_id === focus[0]!.params["pane_id"])).toMatchObject({ label: "advisor" });
    expect(methods(h.requests)).not.toContain("workspace.create");
  });

  it("an open that reuses a space already showing it keeps the focus it found", async () => {
    const h = fakeHerdr();
    const svc = service(h.transport);
    const herdr = (svc as any).deps.resolveProvider("herdr") as HerdrAdapter;
    herdr.openViewTracked = async () => ({ result: { provider: "herdr", ok: true, opened: ["check-a2@team"], absent: [], degraded: [], pages: 1, reusedWorkspace: true, focusedSeat: "check-a2@team" } });
    const res = await svc.openView({ provider: "herdr", view: `rig:${RIG}`, focusSeat: "check-a2@team", alone: true });
    expect(res).toMatchObject({ ok: true, focusedSeat: "check-a2@team" });
  });

  it("an agent whose name starts with another's is never found in that other agent's own space", async () => {
    const pair = [
      { canonicalSessionName: "dev-impl@team", attachmentType: "tmux" as const, tmuxSession: "dev-impl@team", rigName: RIG, logicalId: "dev.impl" },
      { canonicalSessionName: "dev-impl2@team", attachmentType: "tmux" as const, tmuxSession: "dev-impl2@team", rigName: RIG, logicalId: "dev.impl2" },
    ];
    const h = fakeHerdr([{ label: `seat:${RIG}/dev.impl`, panes: ["dev.impl"] }]);
    const svc = service(h.transport);
    (svc as any).deps.listRigSeats = (r: string) => (r === RIG ? pair : null);
    const res = await svc.openView({ provider: "herdr", view: `rig:${RIG}`, focusSeat: "dev-impl2@team", alone: true });
    // Not found there: dev.impl2 opens in a space of its own, and dev.impl's pane is never focused.
    expect(res.focusedSeat).toBeUndefined();
    // The only pane brought forward is dev.impl2's own, in the space just opened for it.
    const focused = h.requests.filter((r) => r.method === "pane.focus").map((r) => h.panes.find((p) => p.pane_id === r.params["pane_id"])?.label);
    expect(focused).not.toContain("dev.impl");
    expect(h.workspaces.map((w) => w.label)).toContain(`seat:${RIG}/dev.impl2`);
  });
});
