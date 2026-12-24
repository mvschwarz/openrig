// One app, three ways in: an app that follows the Studio SDK's app contract (drive, focus, annotations) must behave the same whether
// its calls go straight to the SDK runtime, through Core's Studio as its page does, or through Core's agent path for an agent seat.
// Core's Studio doesn't implement the contract: it runs the SDK's runtime as a loopback process and forwards to it, and adds the agent
// path (POST|GET /api/studio/agent-write/<app>/<drive|focus|annotations>), which records the seat as `by`, sends a drive with no
// surface to the app's own surface, puts the seat on an agent's new marks, and lets a seat's write replace only that seat's own marks.
//
// Each cell is written ONCE, as data: the requests and the contract's answers. Every cell runs on every path against the same real
// runtime; on the agent path the expectation is the contract's plus exactly Core's documented additions (coreAdds in the harness), and
// nothing else. A cell whose paths really differ, beyond those additions, is kept as a todo naming the difference.
//
//   node --test packages/studio/test/app-contract-compat.test.mjs
//
// It needs the SDK runtime Core's CLI installs (@openrig/studio, after npm ci), or OPENRIG_STUDIO_SDK_DIR naming a folder that holds
// app/serve-studio.mjs. Without either it skips, saying why.
//
// The contract, in the SDK: contract/drive.md, contract/focus.md, contract/annotations.md.
import { describe, it, before, after } from "node:test";
import { performance } from "node:perf_hooks";
import {
  APPS, PATHS, RIG, SEAT, pageOf, findRuntime, startRuntime, startHost, sender, runCell,
  ANY, STR, BOOL, INT, POSINT, ISO, the, above, below, differs, all, like, contains, ref,
} from "./app-contract-compat-harness.mjs";

const started = performance.now();

// ------------------------------------------------------------------------------------------------------------- the contract's answers

/** drive.md: POST answers { ok, recorded, surface, marker, op, gen, appliedGen, listening }; the op is the intent without `surface`, plus
 *  the runtime's `gen` and `at`. `g` names this op's gen for later steps. */
const drivePosted = (surface, intent, g) => ({
  status: 200,
  body: { ok: true, recorded: true, surface, marker: the(`marker:${g}`), op: { ...intent, gen: the(g, POSINT), at: the(`at:${g}`, ISO) }, gen: the(g), appliedGen: below(g), listening: BOOL },
});
/** drive.md: GET ?surface= answers { ok, surface, changed, marker, op, appliedGen }: the latest op for that surface. */
const driveRead = (surface, intent, g, { changed = true, appliedGen = below(g) } = {}) => ({
  status: 200,
  body: { ok: true, surface, changed, marker: the(`marker:${g}`), op: { ...intent, gen: the(g), at: the(`at:${g}`) }, appliedGen },
});
const refused = { status: 400, body: { ok: false, error: STR } };
/** One op posted and read back on its surface: the op the surface polls is the one the agent sent, unchanged. */
const roundTrip = (surface, intents) => intents.flatMap((intent, i) => {
  const g = `gen${i + 1}`;
  const post = drivePosted(surface, intent, g);
  if (i > 0) post.body.op.gen = the(g, all(POSINT, above(`gen${i}`)));
  return [
    { verb: "drive", body: { surface, ...intent }, expect: post },
    { verb: "drive", query: { surface }, expect: driveRead(surface, intent, g) },
  ];
});

/** focus.md: the record is { surface, selection, view, note, at, by }; `at` is the runtime's, `by` the caller's (Core's agent path: the seat). */
const focusRecord = (fields, by) => ({ surface: null, selection: null, view: null, note: null, ...fields, at: ISO, by });
/** Every focus cell starts from the same record, written straight to the runtime: the record is one per runtime, so a cell that didn't
 *  would read what the cell before it left. */
const focusReset = { verb: "focus", via: "runtime", body: { surface: null, selection: null, view: null, note: null } };
const focusWritten = (fields, by, m) => ({ status: 200, body: { ok: true, marker: the(m, STR), focus: focusRecord(fields, by) } });
const focusRead = (fields, by, m, { changed = true } = {}) => ({ status: 200, body: { ok: true, changed, marker: the(m), focus: focusRecord(fields, by) } });

/** annotations.md: a mark, and a board per scope. A scope with a sub-context is the surface id, a NUL, then the context id. */
const mark = (id, fields = {}) => ({
  id, surfaceId: "quickstart", selector: "#publish", shape: "rect", note: "say Publish, not Submit", source: "human",
  anchor: { x: 0.4, y: 0.3, width: 0.2, height: 0.1 }, text: "Submit", status: "anchored", createdAt: "2026-01-02T03:04:05.000Z", ...fields,
});
const board = (scope, records) => ({ status: 200, body: { ok: true, scope, records } });
const scopeOf = (surface, context) => (context ? `${surface}\u0000${context}` : surface);
/** On the agent path, the board after the seat writes m3 over a person's m1 and m2: theirs stay, in place, and m3 is added. */
const KEPT_WITH_M3 = [mark("m1"), mark("m2", { shape: "circle", selector: null, status: "spatial" }), mark("m3", { shape: "arrow" })];

// ------------------------------------------------------------------------------------------------------------- three apps' own bodies

// Rig Architect: ops in an `op` field, a whole team with each show-team (its agent instructions).
const TEAM = {
  name: "cafe-review", summary: "Reviews pull requests and writes the release notes.",
  pods: [
    { id: "orch", label: "Lead", members: [{ id: "lead", agent: "orchestrator", runtime: "claude-code", from: "code-review" }] },
    { id: "review", label: "Review", members: [{ id: "r1", agent: "independent-reviewer", runtime: "codex", from: "code-review" }] },
  ],
  edges: [{ from: "orch.lead", to: "review.r1", kind: "delegates_to" }],
};
const RIG_ARCHITECT_OPS = [
  { op: "show-team", team: TEAM, note: "Added a second reviewer." },
  { op: "use-rig", rig: "code-review" },
  { op: "select", seat: "review.r1" },
  { op: "check" },
];
// Observatory: an identity patch to open, an optional refresh and a line to say. Its focus record: a selection typed by the app (kind
// team|seat), the numbers in view, and `by` naming the page.
const OBSERVATORY_OPS = [
  { open: { lens: "fleet", team: RIG, seat: "dev.impl" }, refresh: true, say: "Here is who's working in cafe." },
  { open: { lens: "views", v: "report-1" }, say: "Here is the comparison, with its coverage limits." },
];
const OBSERVATORY_FOCUS = [
  {
    surface: "observatory",
    selection: [{ kind: "team", id: RIG }, { kind: "seat", id: "dev.impl" }],
    view: { panel: "method", team: RIG, seat: "dev.impl", overhead: 0.827, calls: 25, working: "1 of 2 working", finished: 3 },
  },
  { surface: "observatory", selection: [{ kind: "team", id: RIG }], view: { panel: null, team: RIG, seat: null, overhead: null, calls: null, working: null, finished: null } },
];
// Context Architect: one camelCase field per op, with an optional `say`. Its focus record: selection strings typed by the app, and the
// page it shows in view. Its marks sit on the app's own selectors, on a board per agent page (annotation-context "seat:<session>").
const CONTEXT_ARCHITECT_OPS = [
  { showTeam: RIG, say: "Here's the team." },
  { showSeat: SEAT },
  { openPiece: { seat: SEAT, order: 7 }, say: "This block is where it learned to hand work on." },
  { runCheck: { seat: SEAT } },
  { runCheck: { rig: RIG } },
  { openFinding: { seat: SEAT, finding: "f-1" } },
];
const CONTEXT_ARCHITECT_FOCUS = [
  { surface: "context-architect", selection: [`seat:${SEAT}`, "piece:7"], view: { page: "seat", rig: RIG, seat: SEAT } },
  { selection: [`rig:${RIG}`], view: { page: "team", rig: RIG } },
];

// ------------------------------------------------------------------------------------------------------------- the cells

/** @type {Array<{ name: string, app: string, steps: any[], paths?: string[], todo?: Record<string, string> }>} */
const CELLS = [
  // ---- drive
  {
    name: "drive: an op posted to a surface is recorded and read back; gen rises; a read with since reports only something newer",
    app: "quickstart",
    steps: [
      { verb: "drive", body: { surface: "quickstart", show: "take-3", say: "showing the third take" }, expect: drivePosted("quickstart", { show: "take-3", say: "showing the third take" }, "g1") },
      { verb: "drive", query: { surface: "quickstart" }, expect: driveRead("quickstart", { show: "take-3", say: "showing the third take" }, "g1") },
      { verb: "drive", query: { surface: "quickstart", since: ref("marker:g1") }, expect: driveRead("quickstart", { show: "take-3", say: "showing the third take" }, "g1", { changed: false }) },
      {
        verb: "drive", body: { surface: "quickstart", show: "take-4" },
        expect: { status: 200, body: { ok: true, recorded: true, surface: "quickstart", marker: the("marker:g2", differs("marker:g1")), op: { show: "take-4", gen: the("g2", above("g1")), at: the("at:g2", ISO) }, gen: the("g2"), appliedGen: below("g2"), listening: BOOL } },
      },
      // Latest intent wins: the read answers the newest op, never a queue of what was missed.
      { verb: "drive", query: { surface: "quickstart", since: ref("marker:g1") }, expect: driveRead("quickstart", { show: "take-4" }, "g2") },
      { verb: "drive", query: { surface: "quickstart", since: ref("marker:g2") }, expect: driveRead("quickstart", { show: "take-4" }, "g2", { changed: false }) },
    ],
  },
  {
    name: "drive: an op with no surface is refused (400); on the agent path Core sends it to the app's own surface",
    app: "quickstart",
    steps: [
      { verb: "drive", via: "runtime", query: { surface: "quickstart" }, expect: { status: 200, body: { ok: true, surface: "quickstart", changed: true, marker: the("before"), op: ANY, appliedGen: INT } } },
      { verb: "drive", body: { show: "take-5" }, expect: refused, onAgentPath: drivePosted("quickstart", { show: "take-5" }, "g1") },
      {
        verb: "drive", via: "runtime", query: { surface: "quickstart" },
        expect: { status: 200, body: { ok: true, surface: "quickstart", changed: true, marker: the("before"), op: ANY, appliedGen: INT } },
        onAgentPath: driveRead("quickstart", { show: "take-5" }, "g1"),
      },
    ],
  },
  {
    name: "drive: a read with no surface is refused (400); on the agent path Core reads the app's own surface",
    app: "rig-architect",
    steps: [
      { verb: "drive", body: { surface: "rig-architect", op: "check" }, expect: drivePosted("rig-architect", { op: "check" }, "g1") },
      { verb: "drive", expect: refused, onAgentPath: driveRead("rig-architect", { op: "check" }, "g1") },
    ],
  },
  {
    name: "drive: an empty surface is refused on every path (Core fills only a missing one)",
    app: "quickstart",
    steps: [{ verb: "drive", body: { surface: "", show: "take-6" }, expect: refused }],
  },
  {
    name: "drive: a body that isn't a JSON object is refused by name with the contract's { ok: false, error }",
    app: "quickstart",
    steps: [
      { verb: "drive", body: ["not", "an", "object"], expect: refused },
      { verb: "drive", body: "not json", expect: refused },
    ],
  },
  {
    name: "drive: an op addressed to another surface lands only in that surface's slot",
    app: "quickstart",
    steps: [
      { verb: "drive", via: "runtime", query: { surface: "quickstart" }, expect: { status: 200, body: { ok: true, surface: "quickstart", changed: true, marker: the("quickstart before"), op: ANY, appliedGen: INT } } },
      { verb: "drive", body: { surface: "observatory", refresh: true }, expect: drivePosted("observatory", { refresh: true }, "g1") },
      { verb: "drive", query: { surface: "observatory" }, expect: driveRead("observatory", { refresh: true }, "g1") },
      { verb: "drive", via: "runtime", query: { surface: "quickstart" }, expect: { status: 200, body: { ok: true, surface: "quickstart", changed: true, marker: the("quickstart before"), op: ANY, appliedGen: INT } } },
    ],
  },
  {
    // What the app's page does when an op has been applied: it polls with ?applied=<gen>, and appliedGen catches up to gen.
    name: "drive: the settle-ack: appliedGen stays below gen until the surface reports it applied, then equals it",
    app: "quickstart",
    steps: [
      { verb: "drive", body: { surface: "quickstart", show: "take-7" }, expect: drivePosted("quickstart", { show: "take-7" }, "g1") },
      { verb: "drive", query: { surface: "quickstart" }, expect: driveRead("quickstart", { show: "take-7" }, "g1") },
      { verb: "drive", query: { surface: "quickstart", applied: ref("g1") }, expect: driveRead("quickstart", { show: "take-7" }, "g1", { appliedGen: the("g1") }) },
      { verb: "drive", query: { surface: "quickstart" }, expect: driveRead("quickstart", { show: "take-7" }, "g1", { appliedGen: the("g1") }) },
    ],
  },
  {
    name: "drive: Rig Architect's ops (show-team, use-rig, select, check) reach its surface unchanged",
    app: "rig-architect",
    steps: roundTrip("rig-architect", RIG_ARCHITECT_OPS),
  },
  {
    name: "drive: Context Architect's ops (camelCase fields, optional say) reach its surface unchanged",
    app: "context-architect",
    steps: roundTrip("context-architect", CONTEXT_ARCHITECT_OPS),
  },
  {
    name: "drive: Observatory's ops reach its surface unchanged",
    app: "observatory",
    steps: roundTrip("observatory", OBSERVATORY_OPS),
  },
  {
    // Observatory refuses an op naming a seat its team doesn't have: its apply() throws, so its page never acks that gen, and it says
    // why where it talks. That is page behaviour, and appliedGen is the app's to advance, so over HTTP all a suite can check is that the
    // op is recorded with a gen and that nothing on any path acks it on the page's behalf.
    name: "drive: an op Observatory will refuse is still recorded with a gen, and appliedGen stays below it",
    app: "observatory",
    steps: [
      { verb: "drive", body: { surface: "observatory", open: { team: RIG, seat: "no-such-seat" }, say: "Opening a seat." }, expect: drivePosted("observatory", { open: { team: RIG, seat: "no-such-seat" }, say: "Opening a seat." }, "g1") },
      { verb: "drive", query: { surface: "observatory" }, expect: driveRead("observatory", { open: { team: RIG, seat: "no-such-seat" }, say: "Opening a seat." }, "g1") },
    ],
  },

  // ---- focus
  {
    name: "focus: a write answers the record and its marker, a read gives the same back; writes are field-scoped; by is the caller's",
    app: "quickstart",
    steps: [
      focusReset,
      {
        verb: "focus", body: { surface: "quickstart", selection: ["row-3"], view: { page: 2 }, note: "looking at row 3", by: "quickstart-page" },
        expect: focusWritten({ surface: "quickstart", selection: ["row-3"], view: { page: 2 }, note: "looking at row 3" }, "quickstart-page", "m1"),
      },
      { verb: "focus", expect: focusRead({ surface: "quickstart", selection: ["row-3"], view: { page: 2 }, note: "looking at row 3" }, "quickstart-page", "m1") },
      // Naming only view leaves the rest; a write that names no `by` records none (caller-declared).
      { verb: "focus", body: { view: { page: 3 } }, expect: focusWritten({ surface: "quickstart", selection: ["row-3"], view: { page: 3 }, note: "looking at row 3" }, null, "m2") },
      // An explicit null clears a field.
      { verb: "focus", body: { note: null, by: "quickstart-page" }, expect: focusWritten({ surface: "quickstart", selection: ["row-3"], view: { page: 3 } }, "quickstart-page", "m3") },
      { verb: "focus", via: "runtime", expect: focusRead({ surface: "quickstart", selection: ["row-3"], view: { page: 3 } }, "quickstart-page", "m3") },
    ],
  },
  {
    name: "focus: since: no change answers changed false; a view change alone moves the marker",
    app: "quickstart",
    steps: [
      focusReset,
      { verb: "focus", body: { surface: "quickstart", selection: ["row-1"], view: { page: 1 }, by: "quickstart-page" }, expect: focusWritten({ surface: "quickstart", selection: ["row-1"], view: { page: 1 } }, "quickstart-page", "m1") },
      { verb: "focus", query: { since: ref("m1") }, expect: focusRead({ surface: "quickstart", selection: ["row-1"], view: { page: 1 } }, "quickstart-page", "m1", { changed: false }) },
      { verb: "focus", body: { view: { page: 2 }, by: "quickstart-page" }, expect: focusWritten({ surface: "quickstart", selection: ["row-1"], view: { page: 2 } }, "quickstart-page", "m2") },
      { verb: "focus", query: { since: ref("m1") }, expect: { status: 200, body: { ok: true, changed: true, marker: all(the("m2"), differs("m1")), focus: focusRecord({ surface: "quickstart", selection: ["row-1"], view: { page: 2 } }, "quickstart-page") } } },
      { verb: "focus", query: { since: ref("m2") }, expect: focusRead({ surface: "quickstart", selection: ["row-1"], view: { page: 2 } }, "quickstart-page", "m2", { changed: false }) },
    ],
  },
  {
    name: "focus: a write naming no known field is refused (400)",
    app: "quickstart",
    steps: [{ verb: "focus", body: { by: "quickstart-page", colour: "red" }, expect: refused }],
  },
  {
    name: "focus: Observatory's record round-trips (typed selection, numbers and nulls in view)",
    app: "observatory",
    steps: [
      focusReset,
      ...OBSERVATORY_FOCUS.flatMap((rec, i) => [
        { verb: "focus", body: { ...rec, by: "observatory" }, expect: focusWritten(rec, "observatory", `m${i + 1}`) },
        { verb: "focus", expect: focusRead(rec, "observatory", `m${i + 1}`) },
      ]),
    ],
  },
  {
    name: "focus: Context Architect's record round-trips (a seat's piece, then the team page)",
    app: "context-architect",
    steps: [
      focusReset,
      { verb: "focus", body: CONTEXT_ARCHITECT_FOCUS[0], expect: focusWritten(CONTEXT_ARCHITECT_FOCUS[0], null, "m1") },
      { verb: "focus", expect: focusRead(CONTEXT_ARCHITECT_FOCUS[0], null, "m1") },
      { verb: "focus", body: CONTEXT_ARCHITECT_FOCUS[1], expect: focusWritten({ ...CONTEXT_ARCHITECT_FOCUS[0], ...CONTEXT_ARCHITECT_FOCUS[1] }, null, "m2") },
      { verb: "focus", expect: focusRead({ ...CONTEXT_ARCHITECT_FOCUS[0], ...CONTEXT_ARCHITECT_FOCUS[1] }, null, "m2") },
    ],
  },

  // ---- annotations
  {
    name: "annotations: a board is written and read back per scope; a write replaces the whole board; scopes stay apart",
    app: "quickstart",
    // On the agent path a seat's write replaces only that seat's own marks (Core reads the board first). m1 and m2 are a person's marks,
    // so they aren't the seat's (a person's mark gets no `by`): a later agent write adds m3 beside them, and an empty one leaves them.
    steps: [
      { verb: "annotations", body: { scope: "quickstart", records: [mark("m1"), mark("m2", { shape: "circle", selector: null, status: "spatial" })] }, expect: board("quickstart", [mark("m1"), mark("m2", { shape: "circle", selector: null, status: "spatial" })]) },
      { verb: "annotations", query: { scope: "quickstart" }, expect: board("quickstart", [mark("m1"), mark("m2", { shape: "circle", selector: null, status: "spatial" })]) },
      { verb: "annotations", body: { scope: "quickstart", records: [mark("m3", { shape: "arrow" })] }, expect: board("quickstart", [mark("m3", { shape: "arrow" })]), onAgentPath: board("quickstart", KEPT_WITH_M3) },
      { verb: "annotations", body: { scope: scopeOf("quickstart", "page-2"), records: [mark("m4", { shape: "text" })] }, expect: board(scopeOf("quickstart", "page-2"), [mark("m4", { shape: "text" })]) },
      { verb: "annotations", query: { scope: "quickstart" }, expect: board("quickstart", [mark("m3", { shape: "arrow" })]) },
      { verb: "annotations", query: { scope: scopeOf("quickstart", "page-2") }, expect: board(scopeOf("quickstart", "page-2"), [mark("m4", { shape: "text" })]) },
      { verb: "annotations", via: "runtime", query: { scope: "quickstart" }, expect: board("quickstart", [mark("m3", { shape: "arrow" })]), onAgentPath: board("quickstart", KEPT_WITH_M3) },
      { verb: "annotations", via: "runtime", query: { scope: scopeOf("quickstart", "page-2") }, expect: board(scopeOf("quickstart", "page-2"), [mark("m4", { shape: "text" })]) },
      { verb: "annotations", body: { scope: "quickstart", records: [] }, expect: board("quickstart", []), onAgentPath: board("quickstart", KEPT_WITH_M3) },
      { verb: "annotations", via: "runtime", query: { scope: "quickstart" }, expect: board("quickstart", []), onAgentPath: board("quickstart", KEPT_WITH_M3) },
    ],
  },
  {
    name: "annotations: marks are stored as sent (on the agent path, a new agent mark gets the seat, whatever by it carried)",
    app: "quickstart",
    steps: [
      {
        verb: "annotations",
        body: { scope: "quickstart", records: [mark("a1", { source: "agent" }), mark("a2", { source: "agent", by: "reviewer@team" }), mark("h1")] },
        expect: board("quickstart", [mark("a1", { source: "agent" }), mark("a2", { source: "agent", by: "reviewer@team" }), mark("h1")]),
      },
      { verb: "annotations", via: "runtime", query: { scope: "quickstart" }, expect: board("quickstart", [mark("a1", { source: "agent" }), mark("a2", { source: "agent", by: "reviewer@team" }), mark("h1")]) },
    ],
  },
  {
    name: "annotations: a read with no scope answers an empty board, never every scope",
    app: "quickstart",
    steps: [
      { verb: "annotations", body: { scope: "quickstart", records: [mark("m5")] }, expect: board("quickstart", [mark("m5")]) },
      { verb: "annotations", expect: { status: 200, body: { ok: true, scope: null, records: [] } } },
    ],
  },
  {
    name: "annotations: a write with no scope, or no records list, is refused (400)",
    app: "quickstart",
    steps: [
      { verb: "annotations", body: { records: [] }, expect: refused },
      { verb: "annotations", body: { scope: "quickstart" }, expect: refused },
      { verb: "annotations", body: { scope: "quickstart", records: "none" }, expect: refused },
    ],
  },
  {
    name: "annotations: Context Architect's marks on its own selectors, on an agent page's board, round-trip",
    app: "context-architect",
    steps: (() => {
      const scope = scopeOf("context-architect", `seat:${SEAT}`);
      const records = [
        mark("c1", { surfaceId: "context-architect", selector: `[data-piece="7"]`, text: "Hand work on with rig queue handoff", note: "this is the line it follows" }),
        mark("c2", { surfaceId: "context-architect", selector: `[data-finding="f-1"]`, text: "f-1", source: "agent", note: "the gap behind this finding" }),
      ];
      return [
        { verb: "annotations", body: { scope, records }, expect: board(scope, records) },
        { verb: "annotations", query: { scope }, expect: board(scope, records) },
        { verb: "annotations", via: "runtime", query: { scope }, expect: board(scope, records) },
      ];
    })(),
  },

  // ---- what an app loads before it calls anything (the agent path carries the three verbs only)
  {
    name: "an app's page is served byte for byte",
    app: "rig-architect",
    paths: ["straight", "page"],
    steps: APPS.map((id) => ({ raw: `/surfaces/${id}.html`, expect: { status: 200, body: pageOf(id) } })),
  },
  {
    name: "feature detection: /api/contract advertises drive, focus and annotations, with caller-declared focus attribution",
    app: "quickstart",
    paths: ["straight", "page"],
    steps: [{
      raw: "/api/contract",
      expect: {
        status: 200,
        body: like({
          contractVersion: "1.0",
          capabilities: contains(["drive.read", "drive.write", "focus.read", "focus.write", "annotations.read", "annotations.write"]),
          focus: { attribution: "caller-declared", identityHeader: null },
        }),
      },
    }],
  },
];

// ------------------------------------------------------------------------------------------------------------- the run

const RUNTIME = findRuntime();
const skip = RUNTIME.missing ? `the Studio SDK runtime isn't here: ${RUNTIME.missing}` : false;

describe("the app contract behaves the same straight, through Core's page path and through its agent path", { skip, concurrency: 1 }, () => {
  /** @type {any} */ let runtime;
  /** @type {any} */ let host;
  /** @type {any} */ let send;
  let up = 0, ran = 0;

  before(async () => {
    const t0 = performance.now();
    runtime = await startRuntime(RUNTIME);
    host = await startHost(runtime.base);
    send = sender({ runtime, host });
    up = performance.now() - t0;
  });

  after(async () => {
    await host?.stop();
    await runtime?.stop();
    const total = (performance.now() - started) / 1000;
    console.log(`app-contract-compat: ${CELLS.length} cells, ${ran} cell runs on ${Object.keys(PATHS).length} paths, against @openrig/studio ${RUNTIME.version ?? "(version unknown)"} at ${RUNTIME.dir}; runtime and host up in ${Math.round(up)} ms; ${total.toFixed(2)} s in all`);
  });

  for (const cell of CELLS) {
    for (const [pathName, label] of Object.entries(PATHS)) {
      if (cell.paths && !cell.paths.includes(pathName)) continue;
      it(`${cell.name} [${label}]`, { todo: cell.todo?.[pathName] ?? false, timeout: 30_000 }, async () => {
        ran += 1;
        await runCell(cell, pathName, send);
      });
    }
  }
});
