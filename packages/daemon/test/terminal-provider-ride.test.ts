import { existingReadOnlyTileAttachArgv, tileAttachArgv } from "../src/domain/terminal/tile-attach.js";
import { blankShellArgv } from "../src/domain/terminal/login-shell.js";
import { shellQuote } from "../src/adapters/shell-quote.js";
// OPR.0.4.6.02 C2 — the terminal-provider ride core commit.
//
// Covers the plan's C2 test contract:
//  - composer partition vectors: read-only `-r`, ssh wrap, http honest-degrade
//    (exact reason class), unknown-host degrade, absent-named, mixed partition,
//    paging cap 9 (3×3);
//  - derived views computed live are NEVER persisted (A3);
//  - saved-views store round-trip is byte-stable + writes atomically (tmp+rename);
//  - herdr fresh-tab-on-relaunch decision (not-replace) + the FB4 socket shapes
//    (probe=ping; fresh workspace.create → ONE atomic layout.apply per page;
//    the no-CLI-strings regression — the VM-RED `herdr layout apply` class);
//  - herdr equal auto-grid root (2×1 / 3×2 / 3×3 matching UI suggestLayout;
//    first-vs-rest ratios; inert blank padding — the OPR.0.4.7.1 fix for the
//    alternating-0.5 double-width-cell defect);
//  - cmux provider renders ONE gridded workspace per page (never a window per
//    seat) via CmuxLayoutService.buildWorkspacePanes and degrades honestly.

import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

import {
  composeView,
  chunkPanes,
  PANES_PER_PAGE,
  type ViewMemberInput,
  type ComposeContext,
} from "../src/domain/terminal/view-composer.js";
import {
  TerminalViewsStore,
  deriveViewMembers,
  type SavedView,
  type LiveSeatRow,
} from "../src/domain/terminal/terminal-views-store.js";
import {
  planHerdrLayout,
  buildGridRoot,
  extractWorkspaceId,
  HerdrAdapter,
  type HerdrLayoutNode,
  type HerdrPaneNode,
  type HerdrSplitNode,
} from "../src/domain/terminal/herdr-adapter.js";
import {
  createHerdrSocketTransport,
  resolveHerdrSocketPath,
  parseHerdrVersion,
  unwrapHerdrResponse,
  type HerdrResult,
  type HerdrSocketRpc,
  type HerdrTransport,
} from "../src/domain/terminal/herdr-transport.js";
import { CmuxProviderAdapter } from "../src/domain/terminal/cmux-provider-adapter.js";
import type { HostEntry } from "../src/domain/hosts/hosts-registry-reader.js";
import type { ComposedView } from "../src/domain/terminal/terminal-provider.js";

// --- host-registry fixtures ---
const SSH_HOST: HostEntry = { id: "vm1", transport: "ssh", target: "vm1.local", user: "admin" };
const SSH_HOST_NO_USER: HostEntry = { id: "vm2", transport: "ssh", target: "10.0.0.9" };
const HTTP_HOST: HostEntry = { id: "factory", transport: "http", url: "http://x:7433", bearer_env: "T" };

function ctxWith(hosts: HostEntry[]): ComposeContext {
  const byId = new Map(hosts.map((h) => [h.id, h]));
  return { resolveHost: (id) => byId.get(id) ?? null };
}

function member(overrides: Partial<ViewMemberInput> & { seat: string }): ViewMemberInput {
  return {
    label: overrides.seat,
    tmuxSession: overrides.seat,
    host: null,
    readOnly: false,
    alive: true,
    ...overrides,
  };
}

describe("view-composer partition vectors", () => {
  it("local live seat → tmux attach -t (no -r)", () => {
    const v = composeView("v", [member({ seat: "dev-a@rig" })], ctxWith([]));
    expect(v.opened).toHaveLength(1);
    expect(v.opened[0]!.paneCommand).toBe(tileAttachArgv("tmux", [], "dev-a@rig", false).map(shellQuote).join(" "));
    expect(v.opened[0]!.readOnly).toBe(false);
    expect(v.absent).toHaveLength(0);
    expect(v.degraded).toHaveLength(0);
  });

  it("view-only / cross-rig read-only seat → tmux attach -r -t", () => {
    const v = composeView("v", [member({ seat: "dev-a@rig", readOnly: true })], ctxWith([]));
    expect(v.opened[0]!.paneCommand).toBe(tileAttachArgv("tmux", [], "dev-a@rig", true).map(shellQuote).join(" "));
    expect(v.opened[0]!.readOnly).toBe(true);
  });

  it("an isolated view resolves the remote daemon's server with a terminal and preserves read-only", () => {
    const rw = composeView("v", [member({ seat: "s@r", host: "vm1", tmuxSession: "s@r" })], { ...ctxWith([SSH_HOST]), localTmuxServerMode: "isolated" });
    expect(rw.opened[0]!.paneCommand).toBe("ssh -t 'admin@vm1.local' 'env OPENRIG_HOST_SELECTED=local rig terminal attach -- '\"'\"'s@r'\"'\"''");

    const ro = composeView("v", [member({ seat: "s@r", host: "vm1", readOnly: true })], { ...ctxWith([SSH_HOST]), localTmuxServerMode: "isolated" });
    expect(ro.opened[0]!.paneCommand).toBe("ssh -t 'admin@vm1.local' 'env OPENRIG_HOST_SELECTED=local rig terminal attach --read-only -- '\"'\"'s@r'\"'\"''");

    const nouser = composeView("v", [member({ seat: "s@r", host: "vm2" })], { ...ctxWith([SSH_HOST_NO_USER]), localTmuxServerMode: "isolated" });
    expect(nouser.opened[0]!.paneCommand).toBe("ssh -t '10.0.0.9' 'env OPENRIG_HOST_SELECTED=local rig terminal attach -- '\"'\"'s@r'\"'\"''");
  });

  it("inherited SSH hosts quote destinations and require an existing unbound read-only seat", () => {
    const rw = composeView("v", [member({ seat: "s@r", host: "vm1", tmuxSession: "s@r" })], ctxWith([SSH_HOST]));
    expect(rw.opened[0]!.paneCommand).toBe(`ssh -t ${shellQuote('admin@vm1.local')} ${shellQuote(tileAttachArgv("tmux", [], "s@r", false).map(shellQuote).join(" "))}`);

    const ro = composeView("v", [member({ seat: "s@r", host: "vm1", readOnly: true })], ctxWith([SSH_HOST]));
    expect(ro.opened[0]!.paneCommand).toBe(`ssh -t ${shellQuote('admin@vm1.local')} ${shellQuote(existingReadOnlyTileAttachArgv("tmux", [], "s@r").map(shellQuote).join(" "))}`);

    const nouser = composeView("v", [member({ seat: "s@r", host: "vm2" })], ctxWith([SSH_HOST_NO_USER]));
    expect(nouser.opened[0]!.paneCommand).toBe(`ssh -t ${shellQuote('10.0.0.9')} ${shellQuote(tileAttachArgv("tmux", [], "s@r", false).map(shellQuote).join(" "))}`);
  });

  it("registered read-only SSH seats retain their identity-bound wait", () => {
    const ro = composeView("v", [member({ seat: "s@r", host: "vm1", readOnly: true, nodeId: "node-1" })], ctxWith([SSH_HOST]));
    expect(ro.opened[0]!.paneCommand).toBe(`ssh -t ${shellQuote('admin@vm1.local')} ${shellQuote(tileAttachArgv("tmux", [], "s@r", true, undefined, undefined, "node-1").map(shellQuote).join(" "))}`);
    expect(ro.opened[0]!.readOnly).toBe(true);
  });

  // Guard G1 — the ssh destination is STRUCTURED registry data injected into a
  // shell command string; it must stay shell-inert (exactly one argument) and
  // must never be option-shaped.
  it("G1: a shell-sensitive ssh destination stays ONE quoted argument (no extra shell words)", () => {
    const NASTY: HostEntry = { id: "evil", transport: "ssh", target: "a b; rm -rf /", user: "u'x" };
    const v = composeView("v", [member({ seat: "s@r", host: "evil", tmuxSession: "s@r" })], ctxWith([NASTY]));
    expect(v.opened).toHaveLength(1);
    // single-quoted, embedded quote POSIX-escaped ('\'') — metacharacters are literal.
    expect(v.opened[0]!.paneCommand).toBe(`ssh -t ${shellQuote("u'x@a b; rm -rf /")} ${shellQuote(tileAttachArgv("tmux", [], "s@r", false).map(shellQuote).join(" "))}`);
    // the dangerous run never becomes its own shell word:
    expect(v.opened[0]!.paneCommand).not.toContain("; rm -rf / tmux");
  });

  it("G1: an option-shaped ssh destination (leading '-') is degraded, never composed", () => {
    const OPT: HostEntry = { id: "opt", transport: "ssh", target: "-oProxyCommand=touch pwned" };
    const v = composeView("v", [member({ seat: "s@r", host: "opt", tmuxSession: "s@r" })], ctxWith([OPT]));
    expect(v.opened).toHaveLength(0);
    expect(v.degraded).toHaveLength(1);
    expect(v.degraded[0]!.reason).toContain("option-shaped");
  });

  it("http host → NO pane, honest-degrade with the exact reason class", () => {
    const v = composeView("v", [member({ seat: "s@r", host: "factory" })], ctxWith([HTTP_HOST]));
    expect(v.opened).toHaveLength(0);
    expect(v.degraded).toEqual([
      { seat: "s@r", host: "factory", reason: "host factory is http-registered; tiles need ssh" },
    ]);
  });

  it("unknown host id → degraded named, never silently omitted", () => {
    const v = composeView("v", [member({ seat: "s@r", host: "ghost" })], ctxWith([]));
    expect(v.opened).toHaveLength(0);
    expect(v.degraded).toEqual([
      { seat: "s@r", host: "ghost", reason: "host ghost is not in the hosts registry" },
    ]);
  });

  it("dead local seat → absent named; session-less seat → absent named", () => {
    const dead = composeView("v", [member({ seat: "s@r", alive: false })], ctxWith([]));
    expect(dead.opened).toHaveLength(0);
    expect(dead.absent).toEqual([{ seat: "s@r", host: null, reason: "tmux session s@r is not alive" }]);

    const noSess = composeView("v", [member({ seat: "s@r", tmuxSession: null })], ctxWith([]));
    expect(noSess.absent).toEqual([
      { seat: "s@r", host: null, reason: "no tmux session recorded for this seat" },
    ]);

    const sshNoSess = composeView("v", [member({ seat: "s@r", host: "vm1", tmuxSession: null })], ctxWith([SSH_HOST]));
    expect(sshNoSess.absent).toEqual([
      { seat: "s@r", host: "vm1", reason: "no tmux session recorded for this seat" },
    ]);
  });

  it("mixed view partitions each member into the right bucket", () => {
    const v = composeView(
      "mix",
      [
        member({ seat: "live@r" }),
        member({ seat: "ro@r", readOnly: true }),
        member({ seat: "ssh@r", host: "vm1" }),
        member({ seat: "http@r", host: "factory" }),
        member({ seat: "dead@r", alive: false }),
        member({ seat: "ghost@r", host: "nope" }),
      ],
      ctxWith([SSH_HOST, HTTP_HOST]),
    );
    expect(v.opened.map((p) => p.seat)).toEqual(["live@r", "ro@r", "ssh@r"]);
    expect(v.degraded.map((d) => d.seat).sort()).toEqual(["ghost@r", "http@r"]);
    expect(v.absent.map((a) => a.seat)).toEqual(["dead@r"]);
  });

  it("paging caps at 9 (3×3) panes per page with deterministic order", () => {
    expect(PANES_PER_PAGE).toBe(9);
    const members = Array.from({ length: 20 }, (_, i) => member({ seat: `s${i}@r` }));
    const v = composeView("big", members, ctxWith([]));
    expect(v.opened).toHaveLength(20);
    expect(v.pages).toHaveLength(3); // 9 + 9 + 2
    expect(v.pages[0]).toHaveLength(9);
    expect(v.pages[1]).toHaveLength(9);
    expect(v.pages[2]).toHaveLength(2);
    // Order preserved into pages.
    expect(v.pages[0]![0]!.seat).toBe("s0@r");
    expect(v.pages[2]![1]!.seat).toBe("s19@r");
  });

  it("chunkPanes rejects a non-positive page size", () => {
    expect(() => chunkPanes([], 0)).toThrow();
  });

  it("carries known runtimes into Herdr tile hints but leaves terminal and unknown seats unchanged", () => {
    const members = deriveViewMembers([
      { canonicalSessionName: "claude@rig", attachmentType: "tmux", runtime: "claude-code" },
      { canonicalSessionName: "codex@rig", attachmentType: "tmux", runtime: "codex" },
      { canonicalSessionName: "pi@rig", attachmentType: "tmux", runtime: "pi" },
      { canonicalSessionName: "operator@rig", attachmentType: "tmux", runtime: "terminal" },
      { canonicalSessionName: "unknown@rig", attachmentType: "tmux", runtime: "unknown" },
    ]);
    const view = composeView("rig:rig", members, ctxWith([]));
    const grid = buildGridRoot(view.opened).root;
    const panes: HerdrPaneNode[] = [];
    const collect = (node: HerdrLayoutNode) => {
      if (node.type === "pane") panes.push(node);
      else { collect(node.first); collect(node.second); }
    };
    collect(grid);

    expect(panes.filter((pane) => pane.label).map((pane) => pane.command)).toEqual([
      ["sh", "-c", `env HERDR_AGENT=claude ${tileAttachArgv("tmux", [], "claude@rig", false).map(shellQuote).join(" ")}`],
      ["sh", "-c", `env HERDR_AGENT=codex ${tileAttachArgv("tmux", [], "codex@rig", false).map(shellQuote).join(" ")}`],
      ["sh", "-c", `env HERDR_AGENT=pi ${tileAttachArgv("tmux", [], "pi@rig", false).map(shellQuote).join(" ")}`],
      ["sh", "-c", tileAttachArgv("tmux", [], "operator@rig", false).map(shellQuote).join(" ")],
      ["sh", "-c", tileAttachArgv("tmux", [], "unknown@rig", false).map(shellQuote).join(" ")],
    ]);
    expect(panes.at(-1)?.command).toEqual(blankShellArgv());
  });
});

describe("terminal-views store — round-trip byte-stable + atomic write + A3", () => {
  function tmpStore(): { store: TerminalViewsStore; dir: string; file: string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "terminal-views-"));
    const file = path.join(dir, "terminal-views.yaml");
    return { store: new TerminalViewsStore(file), dir, file };
  }

  const view: SavedView = {
    id: "acme-build",
    name: "acme build",
    members: [
      { seat: "orch@acme", label: "orch@acme · s02", host: "vm1", tmuxSession: "orch@acme", readOnly: true },
      { seat: "dev@acme", tmuxSession: "dev@acme" }, // no host/label/readOnly → omitted on write
    ],
  };

  it("absent file reads as the empty set", () => {
    const { store } = tmpStore();
    expect(store.read()).toEqual({ version: 1, views: [] });
    expect(store.list()).toEqual([]);
  });

  it("save→read→save round-trip is byte-identical (omit-when-absent, fixed order)", () => {
    const { store, file } = tmpStore();
    store.save(view);
    const firstBytes = fs.readFileSync(file, "utf-8");

    const readBack = store.read();
    // Optionals that were false/absent are not resurrected as null.
    expect(readBack.views[0]!.members[1]).toEqual({ seat: "dev@acme", tmuxSession: "dev@acme" });

    // Re-saving the same logical content reproduces identical bytes.
    store.save(readBack.views[0]!);
    expect(fs.readFileSync(file, "utf-8")).toBe(firstBytes);
  });

  it("save writes atomically via a tmp file then rename (no lingering tmp)", () => {
    const { store, dir, file } = tmpStore();
    store.save(view);
    expect(fs.existsSync(file)).toBe(true);
    // The tmp sidecar is renamed away, never left behind.
    expect(fs.existsSync(`${file}.tmp`)).toBe(false);
    expect(fs.readdirSync(dir)).toEqual(["terminal-views.yaml"]);
  });

  it("upsert by id and remove are idempotent", () => {
    const { store } = tmpStore();
    store.save(view);
    store.save({ ...view, name: "renamed" });
    expect(store.list()).toHaveLength(1);
    expect(store.get("acme-build")!.name).toBe("renamed");
    store.remove("acme-build");
    expect(store.list()).toEqual([]);
    store.remove("acme-build"); // idempotent
    expect(store.list()).toEqual([]);
  });

  it("derived views are computed live and NEVER written to disk (A3)", () => {
    const { store, file } = tmpStore();
    const rows: LiveSeatRow[] = [
      { canonicalSessionName: "a@r", attachmentType: "tmux", logicalId: "pod.a", rigName: "r" },
      { canonicalSessionName: "b@r", attachmentType: "external_cli", logicalId: "pod.b", rigName: "r" }, // dropped (non-tmux)
      { canonicalSessionName: null, attachmentType: "tmux" }, // dropped (no seat)
    ];
    const derived = deriveViewMembers(rows, { labelSuffix: "s02", readOnly: true, host: "vm1" });
    expect(derived).toEqual([
      // pod: the logical id's first part, so a provider that keeps pods together can page by it.
      { seat: "a@r", label: "pod.a · s02", pod: "pod", tmuxSession: "a@r", host: "vm1", readOnly: true, alive: true },
    ]);
    // No save path was invoked → the store file must not exist.
    expect(fs.existsSync(file)).toBe(false);
    expect(store.read()).toEqual({ version: 1, views: [] });
  });
});

describe("herdr layout plan — fresh-tab-on-relaunch (BR-5) + equal auto-grid root + labels", () => {
  const view: ComposedView = {
    id: "acme-build",
    opened: [
      { seat: "a@r", label: "pod.a · s02", paneCommand: "tmux attach -t 'a@r'", readOnly: false },
      { seat: "b@r", label: "pod.b · s02", paneCommand: "tmux attach -r -t 'b@r'", readOnly: true },
    ],
    absent: [],
    degraded: [],
    pages: [
      [
        { seat: "a@r", label: "pod.a · s02", paneCommand: "tmux attach -t 'a@r'", readOnly: false },
        { seat: "b@r", label: "pod.b · s02", paneCommand: "tmux attach -r -t 'b@r'", readOnly: true },
      ],
    ],
  };

  it("re-launching the same view mints a DIFFERENT tab label (not-replace-idempotent)", () => {
    const first = planHerdrLayout(view, "l1");
    const second = planHerdrLayout(view, "l2");
    expect(first.pages[0]!.tabLabel).toBe("openrig:acme-build#l1");
    expect(second.pages[0]!.tabLabel).toBe("openrig:acme-build#l2");
    expect(first.pages[0]!.tabLabel).not.toBe(second.pages[0]!.tabLabel);
    // Same token → deterministic (same label). OPR.0.6.0.8: the workspace is named for
    // people (the view id here; the rig name for a rig: view); tabs keep the token.
    expect(planHerdrLayout(view, "l1").pages[0]!.tabLabel).toBe(first.pages[0]!.tabLabel);
    expect(first.workspaceLabel).toBe("acme-build");
    expect(second.workspaceLabel).toBe("acme-build");
  });

  it("one grid root per page (N=2 → 2×1) — pane leaves carry <agent> · <slice> AND the composed shell command via sh -c", () => {
    const plan = planHerdrLayout(view, "l1");
    expect(plan.pages).toHaveLength(1);
    expect(plan.pages[0]!.blanks).toBe(0);
    // N=2 is a single equal right strip at ratio 1/2 (argv command shape
    // capture-verified for layout.apply).
    expect(plan.pages[0]!.root).toEqual({
      type: "split",
      direction: "right",
      ratio: 0.5,
      first: { type: "pane", label: "pod.a · s02", command: ["sh", "-c", "tmux attach -t 'a@r'"] },
      second: { type: "pane", label: "pod.b · s02", command: ["sh", "-c", "tmux attach -r -t 'b@r'"] },
    });
  });

  // The VM-reproduced defect: alternating-0.5 BSP rendered N=7 as 4 columns ×
  // 2 rows with one double-width cell. The grid root must match the UI
  // suggestLayout shape (cols=ceil(sqrt(N)), rows=ceil(N/cols)) with EQUAL
  // cells: equal right-strips per row (first-vs-rest ratios 1/N, 1/(N-1), …)
  // combined by equal down-strips, padding the rectangle with inert blanks.
  function walkLeaves(n: HerdrLayoutNode, out: HerdrPaneNode[] = []): HerdrPaneNode[] {
    if (n.type === "pane") out.push(n);
    else {
      walkLeaves(n.first, out);
      walkLeaves(n.second, out);
    }
    return out;
  }

  it.each([
    { n: 2, cols: 2, rows: 1, blanks: 0 },
    { n: 5, cols: 3, rows: 2, blanks: 1 },
    { n: 7, cols: 3, rows: 3, blanks: 2 }, // the founder repro size
  ])("buildGridRoot N=$n → $cols×$rows with $blanks inert blank(s), panes in order", ({ n, cols, rows, blanks }) => {
    const panes = Array.from({ length: n }, (_, i) => ({
      seat: `s${i + 1}`,
      label: `s${i + 1}`,
      paneCommand: `attach s${i + 1}`,
      readOnly: false,
    }));
    const grid = buildGridRoot(panes);
    expect(grid.blanks).toBe(blanks);

    const leaves = walkLeaves(grid.root);
    expect(leaves).toHaveLength(rows * cols); // full rectangle: N real + blanks
    // Real panes first, in page order, running their composed command via sh -c.
    expect(leaves.slice(0, n).map((l) => l.label)).toEqual(panes.map((p) => p.label));
    for (const leaf of leaves.slice(0, n)) expect(leaf.command.slice(0, 2)).toEqual(["sh", "-c"]);
    // Blanks pad the rectangle tail and are inert (no composed attach command).
    for (const leaf of leaves.slice(n)) {
      expect(leaf.label).toBe("");
      expect(leaf.command).toEqual(blankShellArgv());
    }

    // Equal-cells geometry: the root combines `rows` down-strips at ratio
    // 1/rows (then 1/(rows-1), …); each row combines `cols` leaves right at
    // ratio 1/cols (then 1/(cols-1), …) — first-vs-rest, never midpoint 0.5.
    const root = grid.root;
    if (rows > 1) {
      if (root.type !== "split") throw new Error("expected a split root");
      expect(root.direction).toBe("down");
      expect(root.ratio).toBeCloseTo(1 / rows, 10);
      if (rows > 2) {
        const restRows = root.second;
        if (restRows.type !== "split") throw new Error("expected nested down split");
        expect(restRows.direction).toBe("down");
        expect(restRows.ratio).toBeCloseTo(1 / (rows - 1), 10);
      }
    }
    const firstRow: HerdrLayoutNode = rows > 1 ? (root as HerdrSplitNode).first : root;
    if (cols > 1) {
      if (firstRow.type !== "split") throw new Error("expected a row split");
      expect(firstRow.direction).toBe("right");
      expect(firstRow.ratio).toBeCloseTo(1 / cols, 10);
      if (cols > 2) {
        const restCols = firstRow.second;
        if (restCols.type !== "split") throw new Error("expected nested right split");
        expect(restCols.direction).toBe("right");
        expect(restCols.ratio).toBeCloseTo(1 / (cols - 1), 10);
      }
    }
  });

  it("multi-page views get one fresh tab label per page", () => {
    const many: ComposedView = {
      ...view,
      pages: [view.pages[0]!, view.pages[0]!],
    };
    const plan = planHerdrLayout(many, "l9");
    expect(plan.pages.map((p) => p.tabLabel)).toEqual([
      "openrig:acme-build#l9/1",
      "openrig:acme-build#l9/2",
    ]);
  });

  it("kernel geometry uses the composed three columns for the herdr open plan", () => {
    const panes = ["TUI", "advisor", "operator"].map(label => ({ seat: label, label, paneCommand: `attach ${label}`, readOnly: false }));
    const grid = buildGridRoot(panes, 3);
    expect(grid).toMatchObject({ columns: 3, rows: 1, blanks: 0 });
    expect(grid.root).toMatchObject({
      type: "split", direction: "right", ratio: 1 / 3, first: { type: "pane", label: "TUI" },
      second: { type: "split", direction: "right", ratio: 1 / 2,
        first: { type: "pane", label: "advisor" }, second: { type: "pane", label: "operator" } },
    });
    const plan = planHerdrLayout({ id: "kernel", opened: panes, pages: [panes], absent: [], degraded: [], columns: 3 }, "fixed");
    expect(plan.pages[0]!.root).toEqual(grid.root);
    expect(plan.pages[0]!.blanks).toBe(0);
    expect(buildGridRoot(panes)).toMatchObject({ columns: 2, rows: 2, blanks: 1 });
    expect(buildGridRoot(panes.slice(0, 2), 3)).toMatchObject({ columns: 2, rows: 1, blanks: 0 });
  });
});

describe("herdr adapter — socket ping probe + workspace.create → layout.apply (FB4)", () => {
  function fakeSocketTransport(opts?: {
    alive?: boolean;
    respond?: (method: string, params: unknown) => Promise<HerdrResult>;
  }): { transport: HerdrTransport; requests: Array<{ method: string; params: unknown }> } {
    const requests: Array<{ method: string; params: unknown }> = [];
    const transport: HerdrTransport = {
      async probe() {
        return { alive: opts?.alive ?? true, version: "0.7.1", protocol: 14 };
      },
      async request(method, params) {
        requests.push({ method, params });
        if (opts?.respond) return opts.respond(method, params);
        if (method === "workspace.create") return { type: "workspace_created", workspace_id: "wG" };
        if (method === "pane.list") return { type: "pane_list", panes: [{ tab_id: "wG:t2", label: pane.label }] };
        return { type: "layout_apply", layout: { workspace_id: "wG", tab_id: "wG:t2" } };
      },
    };
    return { transport, requests };
  }

  const pane = { seat: "a@r", label: "pod.a · s02", paneCommand: "tmux attach -t 'a@r'", readOnly: false };
  const view: ComposedView = { id: "v", opened: [pane], absent: [], degraded: [], pages: [[pane]] };

  it("liveness = the socket ping (alive when the socket answers; honest detail when not)", async () => {
    const { transport } = fakeSocketTransport();
    const adapter = new HerdrAdapter({ transportFactory: () => transport });
    expect((await adapter.liveness()).alive).toBe(true);
    const dead = new HerdrAdapter({
      transportFactory: () => fakeSocketTransport({ alive: false }).transport,
    });
    const live = await dead.liveness();
    expect(live.alive).toBe(false);
    expect(live.detail).toContain("ping");
  });

  it("status reflects the ping probe (available + version), honestly down when unreachable", async () => {
    const { transport } = fakeSocketTransport();
    const adapter = new HerdrAdapter({ transportFactory: () => transport });
    const status = await adapter.status();
    expect(status.available).toBe(true);
    expect(status.version).toBe("0.7.1");
    const down = new HerdrAdapter({
      transportFactory: () => fakeSocketTransport({ alive: false }).transport,
    });
    expect((await down.status()).available).toBe(false);
  });

  it("openView refuses herdr_unavailable when the socket is dead — and sends NOTHING", async () => {
    const { transport, requests } = fakeSocketTransport({ alive: false });
    const adapter = new HerdrAdapter({ transportFactory: () => transport });
    const res = await adapter.openView(view);
    expect(res.ok).toBe(false);
    expect(res.code).toBe("herdr_unavailable");
    expect(requests).toEqual([]);
  });

  it("openView = fresh workspace.create then ONE atomic layout.apply per page (capture-verified params)", async () => {
    const { transport, requests } = fakeSocketTransport();
    const adapter = new HerdrAdapter({ transportFactory: () => transport, newLaunchToken: () => "tok" });
    const res = await adapter.openView(view);
    expect(res.ok).toBe(true);
    expect(res.opened).toEqual(["a@r"]);
    expect(res.pages).toBe(1);
    // OPR.0.6.0.8: after the page is applied, its tab is focused (no blank-tab close here:
    // this create reply carries no default tab id).
    // The applied page is followed by one pane.list read confirming its labelled seat.
    // #1604: the open workspaces are read first, so a re-open can be numbered.
    expect(requests.map((r) => r.method)).toEqual(["workspace.list", "workspace.create", "layout.apply", "pane.list", "tab.focus"]);
    expect(requests[1]!.params).toEqual({ focus: false, label: "v" });
    expect(requests[3]!.params).toEqual({ workspace_id: "wG" });
    expect(requests[4]!.params).toEqual({ tab_id: "wG:t2" });
    expect(requests[2]!.params).toEqual({
      workspace_id: "wG",
      tab_label: "openrig:v#tok",
      focus: true,
      root: { type: "pane", label: "pod.a · s02", command: ["sh", "-c", "tmux attach -t 'a@r'"] },
    });
  });

  it("REGRESSION (the VM-RED class): only socket methods ever — the absent CLI `herdr layout apply` cannot pass again", async () => {
    const { transport, requests } = fakeSocketTransport();
    const adapter = new HerdrAdapter({ transportFactory: () => transport });
    await adapter.openView(view);
    await adapter.status();
    await adapter.liveness();
    for (const r of requests) {
      // A socket method token, never a shell command line.
      expect(r.method).toMatch(/^[a-z_]+(\.[a-z_]+)*$/);
      expect(r.method.startsWith("herdr")).toBe(false);
      expect(r.method).not.toContain("--help");
      expect(r.method).not.toContain(" ");
    }
    expect(requests.map((r) => r.method)).toEqual(["workspace.list", "workspace.create", "layout.apply", "pane.list", "tab.focus"]);
  });

  it("a labeled workspace.create failure falls back ONCE to a bare create (uncaptured-param defense)", async () => {
    const { transport, requests } = fakeSocketTransport({
      respond: async (method, params) => {
        if (method === "workspace.create") {
          if ((params as Record<string, unknown>)["label"] != null) throw new Error("unknown param: label");
          return { type: "workspace_created", workspace_id: "wH" };
        }
        return { type: "layout_apply" };
      },
    });
    const adapter = new HerdrAdapter({ transportFactory: () => transport, newLaunchToken: () => "t" });
    const res = await adapter.openView(view);
    expect(res.ok).toBe(false);
    expect(res.opened).toEqual([]);
    expect(res.degraded).toEqual([expect.objectContaining({ seat: "a@r", code: "pane_unconfirmed" })]);
    // OPR.0.6.0.8: before the bare fallback it checks for a same-named workspace (none here).
    expect(requests.map((r) => r.method)).toEqual(["workspace.list", "workspace.create", "workspace.list", "workspace.create", "layout.apply"]);
    expect((requests[4]!.params as Record<string, unknown>)["workspace_id"]).toBe("wH");
    expect(res.notes?.join(" ")).toContain('refused the workspace name "v"');
  });

  it("total workspace.create failure degrades EVERY pane honestly (herdr_workspace_failed)", async () => {
    const { transport } = fakeSocketTransport({
      respond: async (method) => {
        if (method === "workspace.create") throw new Error("boom");
        return { type: "layout_apply" };
      },
    });
    const adapter = new HerdrAdapter({ transportFactory: () => transport });
    const res = await adapter.openView(view);
    expect(res.ok).toBe(false);
    expect(res.code).toBe("herdr_workspace_failed");
    expect(res.opened).toEqual([]);
    expect(res.pages).toBe(0);
    expect(res.degraded).toHaveLength(1);
    expect(res.degraded[0]).toMatchObject({ seat: "a@r", host: "herdr" });
    expect(res.degraded[0]!.reason).toContain("workspace.create failed");
  });

  it("a failed page degrades its seats; other pages still open (honest-partial)", async () => {
    const paneB = { seat: "b@r", label: "pod.b · s02", paneCommand: "tmux attach -t 'b@r'", readOnly: false };
    const two: ComposedView = {
      id: "v",
      opened: [pane, paneB],
      absent: [],
      degraded: [],
      pages: [[pane], [paneB]],
    };
    let applies = 0;
    const { transport } = fakeSocketTransport({
      respond: async (method) => {
        if (method === "workspace.create") return { type: "workspace_created", workspace_id: "wG" };
        if (method === "pane.list") return { type: "pane_list", panes: [{ tab_id: "wG:t2", label: pane.label }] };
        if (method !== "layout.apply") return { type: "ok" };
        applies += 1;
        if (applies === 2) throw new Error("herdr error: bad tree");
        return { type: "layout_apply", layout: { tab_id: "wG:t2" } };
      },
    });
    const adapter = new HerdrAdapter({ transportFactory: () => transport });
    const res = await adapter.openView(two);
    expect(res.ok).toBe(true); // page 1 opened → partial success with disclosure
    expect(res.opened).toEqual(["a@r"]);
    expect(res.degraded.map((d) => d.seat)).toEqual(["b@r"]);
    expect(res.degraded[0]!.reason).toContain("layout.apply failed");
  });
});

describe("herdr socket transport — ping probe, envelope unwrap, socket path (FB4)", () => {
  it("createHerdrSocketTransport probes via the socket `ping` method (never a CLI --help)", async () => {
    const sent: Array<{ id: string; method: string; params: unknown }> = [];
    const rpc: HerdrSocketRpc = async (req) => {
      sent.push(req);
      return { type: "pong", version: "0.7.1", protocol: 14 };
    };
    const t = createHerdrSocketTransport(rpc)();
    const probe = await t.probe();
    expect(probe).toEqual({ alive: true, version: "0.7.1", protocol: 14 });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.method).toBe("ping");
    expect(sent[0]!.id).toBeTruthy();
  });

  it("probe is honestly dead when the socket is unreachable or answers garbage", async () => {
    const dead = createHerdrSocketTransport(async () => {
      throw new Error("connect ENOENT herdr.sock");
    })();
    expect((await dead.probe()).alive).toBe(false);
    const weird = createHerdrSocketTransport(async () => ({ type: "nope" }))();
    expect((await weird.probe()).alive).toBe(false);
  });

  it("unwrapHerdrResponse accepts wrapped {id,result:{type}} AND bare {type}; error/shapeless throw", () => {
    expect(unwrapHerdrResponse({ id: "x", result: { type: "layout_apply", layout: {} } })).toEqual({
      type: "layout_apply",
      layout: {},
    });
    expect(unwrapHerdrResponse({ type: "pong", version: "0.7.1" })).toEqual({ type: "pong", version: "0.7.1" });
    expect(() => unwrapHerdrResponse({ id: "x", error: "unknown method" })).toThrow(/herdr error/);
    expect(() => unwrapHerdrResponse({ id: "x" })).toThrow(/unrecognized/);
    expect(() => unwrapHerdrResponse("junk")).toThrow(/unrecognized/);
  });

  it("extractWorkspaceId tries the defensive homes in order (uncaptured workspace.create envelope)", () => {
    expect(extractWorkspaceId({ type: "w", workspace_id: "w1" })).toBe("w1");
    expect(extractWorkspaceId({ type: "w", workspace: { workspace_id: "w2" } })).toBe("w2");
    expect(extractWorkspaceId({ type: "w", workspace: { id: "w3" } })).toBe("w3");
    expect(extractWorkspaceId({ type: "w", layout: { workspace_id: "w4" } })).toBe("w4");
    expect(extractWorkspaceId({ type: "w", id: "w5" })).toBe("w5");
    expect(extractWorkspaceId({ type: "w" })).toBeNull();
  });

  it("resolveHerdrSocketPath: env override → per-session → the default; version parse", () => {
    expect(resolveHerdrSocketPath({ HERDR_SOCKET_PATH: "/x/h.sock" })).toBe("/x/h.sock");
    expect(resolveHerdrSocketPath({ HERDR_SESSION: "s1" })).toContain(path.join("sessions", "s1", "herdr.sock"));
    expect(resolveHerdrSocketPath({})).toContain(path.join(".config", "herdr", "herdr.sock"));
    expect(parseHerdrVersion("herdr 0.7.1")).toBe("0.7.1");
    expect(parseHerdrVersion(undefined)).toBeNull();
  });
});

describe("cmux provider — ONE gridded workspace per page (never a window per seat), degrades honestly", () => {
  function fakeCmuxAdapter(available: boolean) {
    return {
      getStatus: () => ({ available, capabilities: { rpc: true } }),
      isAvailable: () => available,
    } as unknown as import("../src/adapters/cmux.js").CmuxAdapter;
  }

  /** Records buildWorkspacePanes calls; per-name outcome override for failure vectors. */
  function fakeLayoutService(failFor: (name: string) => string | null = () => null) {
    const builds: Array<{ name: string; commands: string[]; cols?: number }> = [];
    const layoutService = {
      buildWorkspacePanes: async (name: string, _cwd: string | undefined, commands: string[], cols?: number) => {
        builds.push({ name, commands, cols });
        const fail = failFor(name);
        if (fail) return { ok: false as const, code: "request_failed", message: fail };
        return {
          ok: true as const,
          data: { workspaceId: `ws:${name}`, workspaceName: name, paneCount: commands.length, blanks: 0 },
        };
      },
    } as unknown as import("../src/domain/cmux-layout-service.js").CmuxLayoutService;
    return { layoutService, builds };
  }

  const pane = { seat: "a@r", label: "pod.a · s02", paneCommand: "tmux attach -t 'a@r'", readOnly: false };
  const paneB = { ...pane, seat: "b@r", paneCommand: "tmux attach -r -t 'b@r'", readOnly: true };
  const view: ComposedView = {
    id: "v",
    opened: [pane, paneB],
    absent: [{ seat: "z@r", host: null, reason: "dead" }],
    degraded: [{ seat: "h@r", host: "factory", reason: "http-registered" }],
    pages: [[pane, paneB]],
  };

  it("renders the page as ONE workspace; paneCommands carried verbatim; absents/degrades carried", async () => {
    const { layoutService, builds } = fakeLayoutService();
    const adapter = new CmuxProviderAdapter({
      cmuxAdapter: fakeCmuxAdapter(true),
      layoutService,
      newLaunchToken: () => "t1",
    });

    const res = await adapter.openView(view);
    expect(res.ok).toBe(true);
    expect(res.opened).toEqual(["a@r", "b@r"]);
    expect(res.pages).toBe(1);
    // THE bug-fix invariant: one grid build for the whole page — never one
    // window per seat — and the composed commands (incl. read-only -r) verbatim.
    expect(builds).toHaveLength(1);
    expect(builds[0]!.commands).toEqual(["tmux attach -t 'a@r'", "tmux attach -r -t 'b@r'"]);
    expect(res.absent).toEqual([{ seat: "z@r", host: null, reason: "dead" }]);
    expect(res.degraded).toEqual([{ seat: "h@r", host: "factory", reason: "http-registered" }]);
  });

  it.each([
    { n: 2, cols: 2 },
    { n: 5, cols: 3 },
    { n: 7, cols: 3 }, // the founder's 7-seat repro: modal promises 3×3 — cmux must apply it
  ])("passes the modal Auto-grid column count for N=$n (cols=$cols) — PM ruling", async ({ n, cols }) => {
    const panes = Array.from({ length: n }, (_, i) => ({
      ...pane,
      seat: `s${i + 1}@r`,
      paneCommand: `tmux attach -t 's${i + 1}@r'`,
    }));
    const { layoutService, builds } = fakeLayoutService();
    const adapter = new CmuxProviderAdapter({
      cmuxAdapter: fakeCmuxAdapter(true),
      layoutService,
      newLaunchToken: () => "t1",
    });

    const res = await adapter.openView({ id: "v", opened: panes, absent: [], degraded: [], pages: [panes] });
    expect(res.opened).toHaveLength(n);
    expect(builds).toHaveLength(1); // ONE new workspace — never appended surfaces
    expect(builds[0]!.cols).toBe(cols);
  });

  it("multi-page view → one workspace per page with /N suffixes; a failed page degrades its seats, others open", async () => {
    const paneC = { ...pane, seat: "c@r", paneCommand: "tmux attach -t 'c@r'" };
    const multiView: ComposedView = {
      id: "v",
      opened: [pane, paneB, paneC],
      absent: [],
      degraded: [],
      pages: [[pane, paneB], [paneC]],
    };
    const { layoutService, builds } = fakeLayoutService((name) =>
      name.endsWith("/2") ? "cmux daemon not ready" : null,
    );
    const adapter = new CmuxProviderAdapter({
      cmuxAdapter: fakeCmuxAdapter(true),
      layoutService,
      newLaunchToken: () => "t1",
    });

    const res = await adapter.openView(multiView);
    expect(builds.map((b) => b.name)).toEqual(["openrig:v#t1/1", "openrig:v#t1/2"]);
    expect(res.ok).toBe(true); // honest-partial: page 1 opened
    expect(res.opened).toEqual(["a@r", "b@r"]);
    expect(res.pages).toBe(1);
    expect(res.degraded).toEqual([
      { seat: "c@r", host: "local", reason: "cmux: cmux daemon not ready" },
    ]);
  });

  it("kernel geometry passes three columns to cmux while ordinary views keep auto-grid", async () => {
    const panes = ["TUI", "advisor", "operator"].map(label => ({ seat: label, label, paneCommand: `attach ${label}`, readOnly: false }));
    const { layoutService, builds } = fakeLayoutService();
    const adapter = new CmuxProviderAdapter({ cmuxAdapter: fakeCmuxAdapter(true), layoutService, newLaunchToken: () => "fixed" });
    const composed: ComposedView = { id: "kernel", opened: panes, pages: [panes], absent: [], degraded: [] };
    expect((await adapter.openView({ ...composed, columns: 3 })).opened).toEqual(["TUI", "advisor", "operator"]);
    expect(builds[0]!.cols).toBe(3);
    expect(builds[0]!.commands).toEqual(["attach TUI", "attach advisor", "attach operator"]);
    await adapter.openView(composed);
    expect(builds[1]!.cols).toBe(2);
  });

  it("cmux not connected → honest refuse cmux_unavailable; nothing is built", async () => {
    const { layoutService, builds } = fakeLayoutService();
    const adapter = new CmuxProviderAdapter({
      cmuxAdapter: fakeCmuxAdapter(false),
      layoutService,
    });
    const res = await adapter.openView(view);
    expect(res.ok).toBe(false);
    expect(res.code).toBe("cmux_unavailable");
    expect(res.opened).toEqual([]);
    expect(builds).toHaveLength(0);
  });

  it("an all-absent/degraded view (no pages) → no workspace side effect", async () => {
    const { layoutService, builds } = fakeLayoutService();
    const adapter = new CmuxProviderAdapter({
      cmuxAdapter: fakeCmuxAdapter(true),
      layoutService,
    });
    const res = await adapter.openView({
      id: "v",
      opened: [],
      absent: [{ seat: "z@r", host: null, reason: "dead" }],
      degraded: [],
      pages: [],
    });
    expect(res.ok).toBe(true);
    expect(res.pages).toBe(0);
    expect(builds).toHaveLength(0);
  });

  it("status/liveness reflect the shipped CmuxAdapter", async () => {
    const { layoutService } = fakeLayoutService();
    const adapter = new CmuxProviderAdapter({
      cmuxAdapter: fakeCmuxAdapter(false),
      layoutService,
    });
    expect((await adapter.status()).available).toBe(false);
    expect((await adapter.liveness()).alive).toBe(false);
  });
});
