// PR #4488 review (#3766 fleet): with typing protection off, the fleet's idle-only check under a seat's lease is what keeps
// a restart from discarding a draft. The shared pane classifier reads a Claude pane idle from its mode footer even with a
// draft in the box above it; that reading is unchanged here, and the fleet asks the box itself for positive evidence that
// it's empty. A typed, unreadable or unrecognised box is not.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { EventBus } from "../src/domain/event-bus.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { fleetDeps } from "../src/routes/seat.js";

const RULE = "─".repeat(80);
const ACCEPT_EDITS = "  ⏵⏵ accept edits on (shift+tab to cycle)";
const framed = (prompt: string) => ["● Done.", "", RULE, prompt, RULE, ACCEPT_EDITS, ""].join("\n");
const FAINT = "\x1b[2m";
const RESET = "\x1b[0m";

describe("the fleet's composer check under the lease (#3766 fleet)", () => {
  let db: Database.Database;
  let transport: SessionTransport;
  let plain = "";
  let styled: string | null = null;
  /** The pane's capture never answers. */
  let hangs = false;
  let activity: AgentActivityStore;
  /** What the route reads from its context: the real transport and repositories. */
  let context: Record<string, unknown>;

  beforeEach(() => {
    db = createFullTestDb();
    const rigRepo = new RigRepository(db), sessionRegistry = new SessionRegistry(db), eventBus = new EventBus(db);
    const node = rigRepo.addNode(rigRepo.createRig("my-rig").id, "worker", { role: "worker", runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, "worker@my-rig");
    sessionRegistry.updateStatus(session.id, "running");
    sessionRegistry.updateBinding(node.id, { tmuxSession: "worker@my-rig" });
    const tmux = {
      hasSession: async () => true, probeSession: async () => ({ state: "present" as const }), readWindow: async () => null,
      capturePaneContent: async (_target: string, _lines: number, opts?: { escapeSequences?: boolean }) => hangs ? new Promise<string>(() => {}) : opts?.escapeSequences ? styled ?? plain : plain,
      getPaneCommand: async () => null, getPanePid: async () => null,
    } as unknown as TmuxAdapter;
    activity = new AgentActivityStore({ db, eventBus });
    transport = new SessionTransport({ db, rigRepo, sessionRegistry, tmuxAdapter: tmux, eventBus, agentActivityStore: activity });
    context = { rigRepo, sessionRegistry, eventBus, sessionTransport: transport };
    plain = ""; styled = null; hangs = false;
  });
  afterEach(() => db.close());

  it("a draft above the accept-edits footer: the pane reads idle, the box doesn't read empty", async () => {
    plain = framed("❯ unfinished note");
    // The shared reading, unchanged: idle from the footer.
    expect(await transport.waitUntilIdle("worker@my-rig", 2_000, undefined, { singleObservation: true, readinessFromPaneOnly: true }))
      .toMatchObject({ ok: true });
    expect(await transport.claudeComposerEmpty("worker@my-rig")).toMatchObject({ empty: false });
  });

  it("an empty box reads empty, and so does one holding only Claude's faint suggestion", async () => {
    plain = framed("❯ ");
    expect(await transport.claudeComposerEmpty("worker@my-rig")).toEqual({ empty: true, detail: "the input box reads empty" });
    plain = framed("❯ run the tests");
    styled = framed(`❯ ${FAINT}run the tests${RESET}`);
    expect(await transport.claudeComposerEmpty("worker@my-rig")).toMatchObject({ empty: true });
  });

  // PR #4488 review, round 2: the box's input row is its last prompt-glyph row, so a draft with a later row that starts
  // with the glyph read as an empty box. Text above that row, inside the box, is a draft.
  it("a draft whose later row starts with the prompt glyph isn't an empty box; a box with only the prompt row is", async () => {
    plain = ["● Done.", "", RULE, "❯ unfinished note", "  ❯", RULE, ACCEPT_EDITS, ""].join("\n");
    expect(await transport.claudeComposerEmpty("worker@my-rig")).toMatchObject({ empty: false });
    plain = ["● Done.", "", RULE, "❯ unfinished note", "❯ ", RULE, ACCEPT_EDITS, ""].join("\n");
    expect(await transport.claudeComposerEmpty("worker@my-rig")).toMatchObject({ empty: false });
    plain = ["❯ an earlier prompt, in the transcript", "● Done.", "", RULE, "❯ ", RULE, ACCEPT_EDITS, ""].join("\n");
    expect(await transport.claudeComposerEmpty("worker@my-rig")).toEqual({ empty: true, detail: "the input box reads empty" });
  });

  // PR #4488, the maintainer's review: a draft can end with an indented rule and an indented empty prompt glyph. That
  // lower rule was taken as the box's opening frame, and the draft above it was ignored. The box is the outer frame's.
  it("a draft ending in a nested rule and prompt glyph isn't an empty box; nor is a prompt row nested inside the frame", async () => {
    plain = ["● Done.", "", RULE, "❯ unfinished note", `  ${"─".repeat(40)}`, "  ❯", RULE, ACCEPT_EDITS, ""].join("\n");
    expect(await transport.claudeComposerEmpty("worker@my-rig")).toMatchObject({ empty: false });
    plain = ["● Done.", "", RULE, "❯ unfinished note", `  ${"─".repeat(40)}`, "  ❯ ", RULE, ACCEPT_EDITS, ""].join("\n");
    expect(await transport.claudeComposerEmpty("worker@my-rig")).toMatchObject({ empty: false });
    plain = ["● Done.", "", RULE, "  ❯", RULE, ACCEPT_EDITS, ""].join("\n");
    expect(await transport.claudeComposerEmpty("worker@my-rig")).toMatchObject({ empty: false });
    plain = framed("❯ ");
    expect(await transport.claudeComposerEmpty("worker@my-rig")).toEqual({ empty: true, detail: "the input box reads empty" });
  });

  // #5480: a frame that names a Claude version OpenRig hasn't recorded isn't read, so an idle seat still showing its welcome
  // banner isn't seen empty. `empty` and `detail` stay as they were (the continuation after a sign-in uses them too); the
  // version is said beside them.
  it("an empty box under an unrecorded version's banner: not empty, with that version; the detail is unchanged", async () => {
    const banner = (version: string) => ["", ` ▐▛███▛█   Claude Code v${version}`, "▝▜██████▀  Opus 5.5 · Claude Max", " ▝▝   ▝▝   /work", ""].join("\n");
    const unread = { empty: false, detail: "the input box doesn't read empty (unrecognized)" };
    plain = banner("2.1.300") + framed("❯ ");
    expect(await transport.claudeComposerEmpty("worker@my-rig")).toEqual({ ...unread, unrecordedVersion: "2.1.300" });
    // The fleet's readiness under the lease, as the route wires it: the pane itself reads idle.
    expect(await transport.waitUntilIdle("worker@my-rig", 2_000, undefined, { singleObservation: true, readinessFromPaneOnly: true }))
      .toMatchObject({ ok: true });
    expect(await fleetDeps({ get: (key: never) => context[key as string] }).readiness!("worker@my-rig", { paneOnly: true }))
      .toEqual({ state: "draft", detail: unread.detail, unrecordedVersion: "2.1.300" });
    // Two banners, a relaunch over an older one: the lower is the running one.
    plain = banner("2.1.300") + banner("2.1.330") + framed("❯ ");
    expect(await transport.claudeComposerEmpty("worker@my-rig")).toEqual({ ...unread, unrecordedVersion: "2.1.330" });
    // A sentence's full stop isn't part of the version; the recorded one with a full stop is still the recorded one.
    plain = "● You're on Claude Code v2.1.300.\n\n" + framed("❯ ");
    expect(await transport.claudeComposerEmpty("worker@my-rig")).toEqual({ ...unread, unrecordedVersion: "2.1.300" });
    plain = "● You're on Claude Code v2.1.296.\n\n" + framed("❯ ");
    expect(await transport.claudeComposerEmpty("worker@my-rig")).toEqual(unread);
    // The recorded version's banner, and a box that isn't recognized for another reason, name no version.
    plain = banner("2.1.296") + framed("❯ ");
    expect(await transport.claudeComposerEmpty("worker@my-rig")).toEqual({ empty: true, detail: "the input box reads empty" });
    plain = banner("2.1.296") + "● Done.\n\n" + ACCEPT_EDITS + "\n";
    expect(await transport.claudeComposerEmpty("worker@my-rig")).toEqual(unread);
    // Claude relaunched between the plain capture and the styled one: the version is the one in the capture that was read.
    plain = framed("❯ run the tests");
    styled = banner("2.1.300") + framed(`❯ ${FAINT}run the tests${RESET}`);
    expect(await transport.claudeComposerEmpty("worker@my-rig")).toEqual({ ...unread, unrecordedVersion: "2.1.300" });
  });

  // PR #5524 review: a timed-out observation says so, since it's no evidence about the seat; one after the box read empty
  // doesn't, since the box was read.
  it("a pane that doesn't answer in time is a timed-out reading, unless the box read empty before it", async () => {
    plain = framed("❯ ");
    let reads = 0, hangsFrom = 1;
    const impatient = Object.create(transport, { waitUntilIdle: { value: (...args: Parameters<SessionTransport["waitUntilIdle"]>) => {
      hangs = ++reads >= hangsFrom;
      return transport.waitUntilIdle(args[0], 300, args[2], args[3]);
    } } }) as SessionTransport;
    const readiness = fleetDeps({ get: (key: never) => ({ ...context, sessionTransport: impatient })[key as string] }).readiness!;
    for (const paneOnly of [false, true]) {
      reads = 0;
      expect(await readiness("worker@my-rig", { paneOnly })).toMatchObject({ state: "unknown", timedOut: true });
    }
    reads = 0; hangs = false; hangsFrom = 2;
    const after = await readiness("worker@my-rig", { paneOnly: true });
    expect([reads, after.state, after.timedOut]).toEqual([2, "unknown", undefined]);
  });

  // PR #4488 review, round 5 (4816367521): a short reply streaming with Claude's status row hidden, above an empty box. On
  // the pane alone this is the same screen as a finished reply, so it reads idle. What reads it busy is the running hook:
  // the UserPromptSubmit hook is synchronous and is recorded before the prompt reaches the model, so before any reply row.
  // The route's readiness under the lease is run here as it is, with the real classifier: no reading is mocked.
  it("a reply streaming with its status hidden above an empty box: busy with the prompt's running hook; the pane alone reads idle", async () => {
    plain = ["❯ check the build", "", "● The build is", "", RULE, "❯ ", RULE, ACCEPT_EDITS, ""].join("\n");
    const readiness = fleetDeps({ get: (key: never) => context[key as string] }).readiness!;
    // No hook: the pane alone can't tell this reply from a finished one (the limit, pinned).
    expect(await transport.waitUntilIdle("worker@my-rig", 2_000, undefined, { singleObservation: true, readinessFromPaneOnly: true }))
      .toMatchObject({ ok: true });
    expect(await readiness("worker@my-rig", { paneOnly: true })).toEqual({ state: "idle", detail: "idle" });
    // The prompt's UserPromptSubmit hook, recorded as the relay records it before Claude sends the prompt on.
    activity.recordHookEvent({ runtime: "claude-code", sessionName: "worker@my-rig", hookEvent: "UserPromptSubmit",
      occurredAt: new Date().toISOString() });
    expect(await readiness("worker@my-rig", { paneOnly: true })).toMatchObject({ state: "running" });
    expect(await readiness("worker@my-rig", { paneOnly: false })).toMatchObject({ state: "running" });
  });

  it("a box partly typed over a suggestion, no box, or no capture: not empty", async () => {
    plain = framed("❯ run the tests");
    styled = framed(`❯ run ${FAINT}the tests${RESET}`);
    expect(await transport.claudeComposerEmpty("worker@my-rig")).toMatchObject({ empty: false });
    styled = null;
    plain = "● Done.\n\n  ⏵⏵ accept edits on (shift+tab to cycle)\n";
    expect(await transport.claudeComposerEmpty("worker@my-rig")).toMatchObject({ empty: false });
    plain = "";
    expect(await transport.claudeComposerEmpty("worker@my-rig")).toMatchObject({ empty: false });
  });
});
