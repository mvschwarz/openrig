// OPR.0.6.0.8 — open the whole rig in Herdr. A real TerminalService + real HerdrAdapter over an
// injected socket transport, with a synthetic 17-seat rig. These prove what the adapter SENDS and
// how it reads replies; they do not prove what a real Herdr does with duplicate labels or focus.
import { describe, expect, it } from "vitest";
import { TerminalService, type TerminalServiceDeps } from "../src/domain/terminal/terminal-service.js";
import { HerdrAdapter, HERDR_PANES_PER_PAGE, HERDR_PANES_UNCONFIRMED_NOTE, planHerdrLayout } from "../src/domain/terminal/herdr-adapter.js";
import { PANES_PER_PAGE } from "../src/domain/terminal/view-composer.js";
import { MAX_COLS, MAX_PER_WORKSPACE } from "../src/domain/cmux-layout-service.js";
import type { HerdrResult, HerdrTransport } from "../src/domain/terminal/herdr-transport.js";
import type { ComposedView, OpenViewResult, TerminalProvider } from "../src/domain/terminal/terminal-provider.js";

const RIG = "big";
const INCOMPLETE_OWNERSHIP_NOTE = "Herdr workspace identity could not be confirmed completely and was not recorded for close.";
const TEAM_HANDOFF_NOTE = "The shared dashboard is the overview; the team's lead pane is where you can talk about the work. Check the opened seats and any absent or degraded seats above. Can you see the team? A created workspace or a capture alone does not confirm what is visible on your screen.";
const rows = Array.from({ length: 17 }, (_, i) => {
  const s = `seat-${String(i + 1).padStart(2, "0")}@${RIG}`;
  return { canonicalSessionName: s, attachmentType: "tmux" as const, tmuxSession: s, rigName: RIG, logicalId: `pod.s${i + 1}` };
});

// These legacy replies confirm labels but omit layout pane ids, so no restart command can be recorded.
const noRestartNote = (seats = rows) => `herdr's reply didn't show which pane is which, so these tiles have no restart command: ${seats.map(row => row.canonicalSessionName).join(", ")}; after a Herdr restart, reopen this view.`;

type Req = { method: string; params: Record<string, unknown> };
/** Every pane leaf's label in a layout.apply root (blank filler panes included). */
const leafLabels = (root: unknown): string[] => {
  const out: string[] = [];
  const walk = (n: any) => {
    if (!n || typeof n !== "object") return;
    if (n.type === "pane") out.push(String(n.label ?? ""));
    walk(n.first); walk(n.second);
  };
  walk(root);
  return out;
};
function herdrTransport(respond?: (method: string, params: Record<string, unknown>, n: number) => HerdrResult): { transport: HerdrTransport; requests: Req[] } {
  const requests: Req[] = [];
  let applied = 0;
  // The default fake answers pane.list the way a live herdr would: every applied pane, still alive.
  const panes: Array<{ pane_id: string; tab_id: string; label: string }> = [];
  // ...and workspace.list with every workspace it created; like herdr, it accepts a duplicate label.
  const workspaces: Array<{ workspace_id: string; label: string }> = [];
  return {
    requests,
    transport: {
      probe: async () => ({ alive: true, version: "0.7.1", protocol: 14 }),
      request: async (method, params) => {
        requests.push({ method, params: params as Record<string, unknown> });
        if (respond) return respond(method, params as Record<string, unknown>, applied);
        if (method === "workspace.create") {
          workspaces.push({ workspace_id: "w1", label: String((params as Record<string, unknown>)["label"] ?? "") });
          return { type: "workspace_created", workspace: { workspace_id: "w1" }, tab: { tab_id: "w1:t0" } };
        }
        if (method === "workspace.list") return { type: "workspace_list", workspaces };
        if (method === "layout.apply") {
          applied++;
          for (const label of leafLabels((params as Record<string, unknown>)["root"])) panes.push({ pane_id: `p${panes.length}`, tab_id: `w1:t${applied}`, label });
          return { type: "layout_apply", layout: { workspace_id: "w1", tab_id: `w1:t${applied}` } };
        }
        if (method === "pane.list") return { type: "pane_list", panes };
        return { type: "ok" };
      },
    },
  };
}

class RecordingCmux implements TerminalProvider {
  readonly name = "cmux";
  last: ComposedView | null = null;
  async status() { return { provider: this.name, available: true, capabilities: { layout: true } }; }
  async liveness() { return { alive: true }; }
  async openView(view: ComposedView): Promise<OpenViewResult> {
    this.last = view;
    return { provider: this.name, ok: true, opened: view.opened.map((p) => p.seat), absent: view.absent, degraded: view.degraded, pages: view.pages.length };
  }
}

function service(herdr: TerminalProvider, cmux = new RecordingCmux()): { svc: TerminalService; cmux: RecordingCmux } {
  const deps: TerminalServiceDeps = {
    resolveProvider: (n) => (n === "herdr" ? herdr : n === "cmux" ? cmux : null),
    viewsStore: { get: () => null, list: () => [] },
    listRigSeats: (r) => (r === RIG ? rows : null),
    listPodSeats: () => null,

    listRigNames: () => [RIG],
    resolveHost: () => null,
    hasSession: () => true,
  } as TerminalServiceDeps;
  return { svc: new TerminalService(deps), cmux };
}

const cellSeats = (root: unknown, composed: ComposedView): string[] => {
  const out: string[] = [];
  const walk = (n: any) => {
    if (!n || typeof n !== "object") return;
    if (n.type === "pane" && Array.isArray(n.command)) {
      const pane = composed.opened.find(pane => pane.paneCommand === n.command[2]);
      if (pane) out.push(pane.seat);
    }
    for (const k of ["first", "second", "children", "left", "right", "top", "bottom"]) {
      const v = n[k]; if (Array.isArray(v)) v.forEach(walk); else walk(v);
    }
  };
  walk(root);
  return out;
};

describe("S08 — the rig opens as one Herdr space, 3×3 cells per tab, in the fewest tabs", () => {
  it("17 live seats in one pod → workspace named after the rig, tabs of 9 then 8, each cell on its own seat, in order", async () => {
    const { transport, requests } = herdrTransport();
    const { svc } = service(new HerdrAdapter({ transportFactory: () => transport, newLaunchToken: () => "tok" }));
    const preview = await svc.previewView({ view: `rig:${RIG}` });
    if (!("composed" in preview)) throw new Error("expected preview");
    const res = await svc.openView({ view: `rig:${RIG}`, expectedPlan: preview.planId });
    expect(res).toMatchObject({ provider: "herdr", ok: true, pages: 2, absent: [], degraded: [] });
    expect(res.opened).toEqual(rows.map((r) => r.canonicalSessionName));
    const create = requests.find((r) => r.method === "workspace.create")!;
    expect(create.params).toEqual({ focus: false, label: RIG });
    const applies = requests.filter((r) => r.method === "layout.apply");
    expect(applies.map((a) => a.params["tab_label"])).toEqual([`openrig:rig:${RIG}#${preview.planId.slice(0, 16)}#tok/1`, `openrig:rig:${RIG}#${preview.planId.slice(0, 16)}#tok/2`]);
    expect(applies.map((a) => cellSeats(a.params["root"], preview.composed).length)).toEqual([9, 8]);
    expect([...cellSeats(applies[0]!.params["root"], preview.composed), ...cellSeats(applies[1]!.params["root"], preview.composed)]).toEqual(rows.map((r) => r.canonicalSessionName));
  });

  it("the first tab is a 3×3 equal grid; the preview plan pages the same way", async () => {
    const { transport } = herdrTransport();
    const { svc } = service(new HerdrAdapter({ transportFactory: () => transport }));
    const preview = await svc.previewView({ view: `rig:${RIG}` }) as { grids: Array<{ columns: number; rows: number; blanks: number }>; composed: ComposedView };
    expect(preview.composed.pages.map((p) => p.length)).toEqual([9, 8]);
    expect(preview.grids.map((g) => [g.columns, g.rows, g.blanks])).toEqual([[3, 3, 0], [3, 3, 1]]);
    expect(HERDR_PANES_PER_PAGE).toBe(9);
  });

  it("after layout it focuses the first populated tab, then closes the blank starting tab", async () => {
    const { transport, requests } = herdrTransport();
    const { svc } = service(new HerdrAdapter({ transportFactory: () => transport }));
    const res = await svc.openView({ view: `rig:${RIG}` });
    // #707: each applied page is followed by one pane.list read (this fake lists every pane alive, so nothing changes).
    expect(requests.map((r) => r.method)).toEqual(["workspace.list", "workspace.create", "layout.apply", "pane.list", "layout.apply", "pane.list", "tab.focus", "tab.close"]);
    expect(requests[3]!.params).toEqual({ workspace_id: "w1" });
    expect(requests[6]!.params).toEqual({ tab_id: "w1:t1" });
    expect(requests[7]!.params).toEqual({ tab_id: "w1:t0" });
    expect(res.notes).toEqual([INCOMPLETE_OWNERSHIP_NOTE, TEAM_HANDOFF_NOTE, noRestartNote()]);
  });

  it("never closes a tab that holds a page, even if herdr reuses the starting tab", async () => {
    const { transport, requests } = herdrTransport((m) =>
      m === "workspace.create" ? { type: "c", workspace: { workspace_id: "w1" }, tab: { tab_id: "w1:t0" } }
        : m === "layout.apply" ? { type: "l", layout: { tab_id: "w1:t0" } } : { type: "ok" });
    const { svc } = service(new HerdrAdapter({ transportFactory: () => transport }));
    await svc.openView({ view: `rig:${RIG}` });
    expect(requests.some((r) => r.method === "tab.close")).toBe(false);
  });

  // #1604: herdr accepts a duplicate label, so a re-open is numbered and says the view was already open.
  it("re-opening creates a second, numbered space that says the view was already open, with different tab labels", async () => {
    const { transport, requests } = herdrTransport();
    let n = 0;
    const { svc } = service(new HerdrAdapter({ transportFactory: () => transport, newLaunchToken: () => `l${++n}` }));
    const first = await svc.openView({ view: `rig:${RIG}` });
    const second = await svc.openView({ view: `rig:${RIG}` });
    const third = await svc.openView({ view: `rig:${RIG}` });
    const creates = requests.filter((r) => r.method === "workspace.create");
    expect(creates.map((c) => c.params["label"])).toEqual([RIG, `${RIG} (2)`, `${RIG} (3)`]);
    expect(first.notes).toEqual([INCOMPLETE_OWNERSHIP_NOTE, TEAM_HANDOFF_NOTE, noRestartNote()]);
    expect(second.notes).toEqual([INCOMPLETE_OWNERSHIP_NOTE, TEAM_HANDOFF_NOTE, `A view named "${RIG}" is already open, so this one is "${RIG} (2)".`, noRestartNote()]);
    expect(third.notes).toEqual([INCOMPLETE_OWNERSHIP_NOTE, TEAM_HANDOFF_NOTE, `A view named "${RIG}" is already open, so this one is "${RIG} (3)".`, noRestartNote()]);
    expect([first.ok, second.ok, third.ok]).toEqual([true, true, true]);
    const labels = requests.filter((r) => r.method === "layout.apply").map((a) => a.params["tab_label"]);
    expect(new Set(labels).size).toBe(6);
    expect(labels[0]).not.toBe(labels[2]);
  });

  // The list read before the create can fail; a refused duplicate name is still numbered after it.
  it("if herdr refuses a duplicate name, it retries with a numbered suffix and says so", async () => {
    let lists = 0;
    const panes: Array<{ tab_id: string; label: string }> = [];
    const { transport, requests } = herdrTransport((m, p) => {
      if (m === "workspace.list" && ++lists === 1) throw new Error("list unavailable");
      if (m === "workspace.create") {
        if (p["label"] === RIG) throw new Error("label already in use");
        return { type: "c", workspace: { workspace_id: "w2" }, tab: { tab_id: "w2:t0" } };
      }
      if (m === "workspace.list") return { type: "workspaces", workspaces: [{ label: RIG }, { label: `${RIG} (2)` }] };
      if (m === "layout.apply") {
        panes.push(...leafLabels(p["root"]).map(label => ({ tab_id: "w2:t1", label })));
        return { type: "l", layout: { tab_id: "w2:t1" } };
      }
      if (m === "pane.list") return { type: "pane_list", panes };
      return { type: "ok" };
    });
    const { svc } = service(new HerdrAdapter({ transportFactory: () => transport }));
    const res = await svc.openView({ view: `rig:${RIG}` });
    expect(requests.filter((r) => r.method === "workspace.create").map((c) => c.params["label"])).toEqual([RIG, `${RIG} (3)`]);
    expect(res.ok).toBe(true);
    expect(res.notes).toEqual([INCOMPLETE_OWNERSHIP_NOTE, TEAM_HANDOFF_NOTE, `A workspace named "${RIG}" already exists, so this one is "${RIG} (3)".`, noRestartNote()]);
  });

  it("a refused focus or close is a note; the opened seats are unchanged", async () => {
    let page = 0;
    const panes: Array<{ tab_id: string; label: string }> = [];
    const { transport } = herdrTransport((m, p) => {
      if (m === "workspace.create") return { type: "c", workspace: { workspace_id: "w1" }, tab: { tab_id: "w1:t0" } };
      if (m === "layout.apply") {
        const tab_id = `w1:t${++page}`;
        panes.push(...leafLabels(p["root"]).map(label => ({ tab_id, label })));
        return { type: "l", layout: { tab_id } };
      }
      if (m === "pane.list") return { type: "pane_list", panes };
      throw new Error(`${m} unsupported`);
    });
    const { svc } = service(new HerdrAdapter({ transportFactory: () => transport }));
    const res = await svc.openView({ view: `rig:${RIG}` });
    expect(res.opened).toHaveLength(17);
    expect(res.degraded).toEqual([]);
    expect(res.notes).toEqual([INCOMPLETE_OWNERSHIP_NOTE, TEAM_HANDOFF_NOTE, "herdr did not focus the first tab: tab.focus unsupported", "herdr kept the blank starting tab: tab.close unsupported", noRestartNote()]);
  });

  it("honest partials: a page herdr refuses names its seats as degraded; the tile count never overclaims", async () => {
    let applyCall = 0;
    const panes: Array<{ tab_id: string; label: string }> = [];
    const { transport } = herdrTransport((m, p) => {
      if (m === "workspace.create") return { type: "c", workspace: { workspace_id: "w1" }, tab: { tab_id: "w1:t0" } };
      if (m === "layout.apply") {
        if (++applyCall === 2) throw new Error("page refused");
        panes.push(...leafLabels(p["root"]).map(label => ({ tab_id: "w1:t1", label })));
        return { type: "l", layout: { tab_id: "w1:t1" } };
      }
      if (m === "pane.list") return { type: "pane_list", panes };
      return { type: "ok" };
    });
    const { svc } = service(new HerdrAdapter({ transportFactory: () => transport }));
    const res = await svc.openView({ view: `rig:${RIG}` });
    expect(res.opened).toHaveLength(9);
    expect(res.degraded.map((d) => d.seat)).toEqual(rows.slice(9).map((r) => r.canonicalSessionName));
    expect(res.degraded[0]!.reason).toContain("page refused");
  });
});

describe("S08 correction — the starting tab is kept unless it is known blank", () => {
  const create = { type: "c", workspace: { workspace_id: "w1" }, tab: { tab_id: "t0" } };
  const closes = (reqs: Req[]) => reqs.filter((r) => r.method === "tab.close");
  const KEPT = "The starting tab was kept because it could not be confirmed empty.";

  it("a page applied without a tab id (maybe into the starting tab) keeps the starting tab; the known page is focused", async () => {
    let n = 0;
    let labels: string[] = [];
    const { transport, requests } = herdrTransport((m, p) => {
      if (m === "workspace.create") return create;
      if (m === "layout.apply") { n++; labels = leafLabels(p["root"]); return n === 1 ? { type: "l" } : { type: "l", layout: { tab_id: "t2" } }; }
      if (m === "pane.list") return { type: "pane_list", panes: labels.map(label => ({ tab_id: "t2", label })) };
      return { type: "ok" };
    });
    const { svc } = service(new HerdrAdapter({ transportFactory: () => transport }));
    const res = await svc.openView({ view: `rig:${RIG}` });
    expect(closes(requests)).toEqual([]);
    expect(requests.find((r) => r.method === "tab.focus")!.params).toEqual({ tab_id: "t2" });
    expect(res.opened).toEqual(rows.slice(9).map((r) => r.canonicalSessionName));
    expect(res.degraded.map(d => [d.seat, d.code])).toEqual(rows.slice(0, 9).map(row => [row.canonicalSessionName, "pane_unconfirmed"]));
    expect(res.notes).toEqual([INCOMPLETE_OWNERSHIP_NOTE, TEAM_HANDOFF_NOTE, HERDR_PANES_UNCONFIRMED_NOTE, KEPT, noRestartNote(rows.slice(9))]);
  });

  it("no page reports a tab id: no focus or close, with direct attach recovery", async () => {
    const { transport, requests } = herdrTransport((m) => (m === "workspace.create" ? create : { type: "l" }));
    const { svc } = service(new HerdrAdapter({ transportFactory: () => transport }));
    const res = await svc.openView({ view: `rig:${RIG}` });
    expect(requests.map((r) => r.method)).toEqual(["workspace.list", "workspace.create", "layout.apply", "layout.apply"]);
    expect(res.ok).toBe(false);
    expect(res.opened).toEqual([]);
    expect(res.degraded.map(d => d.seat)).toEqual(rows.map(row => row.canonicalSessionName));
    expect(res.degraded.every(d => d.code === "pane_unconfirmed")).toBe(true);
    // No pane is confirmed, so the service preserves its existing route to the live seat sessions.
    expect(res.notes).toEqual([
      INCOMPLETE_OWNERSHIP_NOTE,
      "In a new terminal on the daemon's host, attach directly using one of these commands:",
      ...rows.map(row => `${row.logicalId}: env -u TMUX tmux attach -t '${row.tmuxSession}'`),
      "Each labelled command above opens a different seat. When sharing how to join this team, include every command in full, unchanged, including env -u TMUX, paths and quoting.",
      TEAM_HANDOFF_NOTE,
      HERDR_PANES_UNCONFIRMED_NOTE,
      "herdr returned no tab id for any page, so no tab was focused explicitly.",
      KEPT,
    ]);
  });

  it("a failed apply (which may still have taken effect) keeps the starting tab; its seats stay degraded, not counted", async () => {
    let n = 0;
    let labels: string[] = [];
    const { transport, requests } = herdrTransport((m, p) => {
      if (m === "workspace.create") return create;
      if (m === "layout.apply") { n++; if (n === 1) throw new Error("reply lost"); labels = leafLabels(p["root"]); return { type: "l", layout: { tab_id: "t2" } }; }
      if (m === "pane.list") return { type: "pane_list", panes: labels.map(label => ({ tab_id: "t2", label })) };
      return { type: "ok" };
    });
    const { svc } = service(new HerdrAdapter({ transportFactory: () => transport }));
    const res = await svc.openView({ view: `rig:${RIG}` });
    expect(closes(requests)).toEqual([]);
    expect(res.opened).toEqual(rows.slice(9).map((r) => r.canonicalSessionName));
    expect(res.degraded).toHaveLength(9);
    expect(res.notes).toEqual([INCOMPLETE_OWNERSHIP_NOTE, TEAM_HANDOFF_NOTE, KEPT, noRestartNote(rows.slice(9))]);
  });

  it("every page fails: nothing is focused or closed", async () => {
    const { transport, requests } = herdrTransport((m) => { if (m === "workspace.create") return create; throw new Error("refused"); });
    const { svc } = service(new HerdrAdapter({ transportFactory: () => transport }));
    const res = await svc.openView({ view: `rig:${RIG}` });
    expect(requests.map((r) => r.method)).toEqual(["workspace.list", "workspace.create", "layout.apply", "layout.apply"]);
    expect(res.opened).toEqual([]);
    expect(res.degraded).toHaveLength(17);
  });

  it("all pages known and none is the starting tab: the close still happens", async () => {
    const { transport, requests } = herdrTransport();
    const { svc } = service(new HerdrAdapter({ transportFactory: () => transport }));
    const res = await svc.openView({ view: `rig:${RIG}` });
    expect(closes(requests).map((r) => r.params)).toEqual([{ tab_id: "w1:t0" }]);
    expect(res.notes).toEqual([INCOMPLETE_OWNERSHIP_NOTE, TEAM_HANDOFF_NOTE, noRestartNote()]);
  });
});

describe("S08 correction — catalog pages match the Herdr open", () => {
  const ten = rows.slice(0, 10);
  const saved = { id: "ten", name: "Ten", members: ten.map((r) => ({ seat: r.canonicalSessionName, tmuxSession: r.tmuxSession })) };
  function catalogService(batch: boolean): TerminalService {
    const { transport } = herdrTransport();
    const herdr = new HerdrAdapter({ transportFactory: () => transport });
    return new TerminalService({
      resolveProvider: (n) => (n === "herdr" ? herdr : null),
      viewsStore: { get: (id) => (id === "ten" ? saved : null), list: () => [saved] },
      listRigSeats: (r) => (r === RIG ? ten : null),
      ...(batch ? { listRigSeatsBatch: (names: string[]) => new Map(names.map((n) => [n, n === RIG ? ten : []])) } : {}),
      listPodSeats: () => null, listRigNames: () => [RIG],
      resolveHost: () => null, hasSession: () => true,
    } as TerminalServiceDeps);
  }

  for (const batch of [false, true]) {
    it(`${batch ? "batch" : "fallback"} inventory: saved and derived entries show 2 pages for 10 seats (3×3 a tab), like preview`, async () => {
      const svc = catalogService(batch);
      const views = await svc.listViews(true);
      const pages = Object.fromEntries((views.catalog ?? []).map((e) => [e.view, e.pages]));
      expect(pages).toEqual({ "saved:ten": 2, [`rig:${RIG}`]: 2 });
      const preview = await svc.previewView({ view: "saved:ten" }) as { composed: ComposedView };
      expect(preview.composed.pages).toHaveLength(2);
    });
  }
});

describe("S08 — cmux is unchanged", () => {
  it("cmux still pages at the default 9 and keeps its 12-per-workspace and 2-column limits", async () => {
    const { transport } = herdrTransport();
    const { svc, cmux } = service(new HerdrAdapter({ transportFactory: () => transport }));
    await svc.openView({ view: `rig:${RIG}`, provider: "cmux" });
    expect(cmux.last!.pages.map((p) => p.length)).toEqual([9, 8]);
    expect(PANES_PER_PAGE).toBe(9);
    expect(MAX_PER_WORKSPACE).toBe(12);
    expect(MAX_COLS).toBe(2);
  });

  it("the workspace name rule is Herdr-only: a mission/slice/saved view keeps its view id", () => {
    const view: ComposedView = { id: "mission:4.6", opened: [], absent: [], degraded: [], pages: [] };
    expect(planHerdrLayout(view, "t").workspaceLabel).toBe("mission:4.6");
  });
});

describe("desktop Herdr endpoint", () => {
  it.each([false, true])("retains the configured launch endpoint when socket alive=%s", async alive => {
    const { transport } = herdrTransport();
    transport.probe = async () => ({ alive });
    const launch = { socketPath: "/fixture/daemon/herdr.sock", session: "fixture-daemon" };
    const adapter = new HerdrAdapter({ transportFactory: () => transport, launch });
    expect(await adapter.status()).toMatchObject({ available: alive, launch });
  });
});
