// The needs-notes skill's script against a fake `rig` that answers as Core does: the participants view, a person's notes and their
// signals, the watchdog list and register, and config get. Names are invented.
import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
// @ts-expect-error the packaged skill's script is plain JavaScript
import { activeReminders, cardLine, ensureReminder, gather, gatherText, isDue, signalCount } from "../assets/plugins/openrig-core/skills/needs-notes/scripts/needs-notes.mjs";

const NOW = Date.parse("2026-12-26T12:00:00.000Z");
const card = (o: Record<string, unknown> = {}) => ({ qitemId: "q", title: "A card", asker: "dev-build@lab", kind: "decision", tags: {}, createdAt: "2026-12-25T10:00:00.000Z",
  open: false, stale: false, acts: [], signals: [], ...o });
const read = (cards: unknown[], extra: Record<string, unknown> = {}) => ({ ok: true, since: "2026-12-20T00:00:00.000Z", cards, truncated: false,
  counts: { cards: cards.length, answered: 0, open: 0, stale: 0, more: 0, fewer: 0, later: 0, declined: 0, "already-done": 0 }, ...extra });

function fakeRig(o: { people?: unknown[]; notes?: Record<string, unknown>; signals?: Record<string, unknown>; jobs?: unknown; stops?: "fail"; operator?: string | null; registered?: string[][] } = {}) {
  return (args: string[]) => {
    const a = args.join(" ");
    if (a === "gateway participants --json") return { participants: o.people ?? [] };
    if (a.startsWith("gateway human notes show ")) return o.notes?.[args[4]!] ?? { ok: true, text: "", revision: "", bytes: 0, last: null, history: [] };
    if (a.startsWith("gateway human signals ")) return o.signals?.[args[3]!] ?? read([]);
    if (a === "watchdog list --json --full") { if (o.jobs === "fail") throw new Error("daemon down"); return (Array.isArray(o.jobs) ? o.jobs : []).filter((j) => (j as { state?: string }).state === "active"); }
    if (a === "watchdog list --all --json --full") { if (o.jobs === "fail" || o.stops === "fail") throw new Error("daemon down"); return o.jobs ?? []; }
    if (a === "config get agents.operator_session --json") return { value: o.operator ?? null, source: "default" };
    if (args[0] === "watchdog" && args[1] === "register") { o.registered?.push(args); return { jobId: "job-1" }; }
    throw new Error(`unexpected rig ${a}`);
  };
}
const maya = { id: "maya", kind: "person", displayName: "Maya", policy: [{ source: "maya", text: "Refunds come to me." }] };

describe("needs-notes: who's due", () => {
  // One card is one signal, whatever the person did with it: "Already done" (an answer and a signal) or a Decline counts once.
  it("counts each card the person did something with, or left open a week, once", () => {
    expect(signalCount(read([card({ answer: { choices: ["Yes"] }, signals: [{ signal: "fewer" }] }), card({ open: true, stale: true }), card({ open: true })]))).toBe(2);
    expect(signalCount(read([card({ answer: { words: "Already done." }, signals: [{ signal: "already-done" }] })]))).toBe(1);
    expect(signalCount(read([card({ signals: [{ signal: "more" }] })]))).toBe(1);
  });

  // A distill that kept the notes as they were has still looked: the week counts from that look, so stable notes aren't due daily.
  it("counts the week from the last look (observedAt) when it's later than the last change", () => {
    const six = read(Array.from({ length: 6 }, () => card({ answer: { words: "ok" } })));
    expect(isDue(six, { last: { at: "2026-12-10T00:00:00.000Z" }, observedAt: "2026-12-25T00:00:00.000Z" }, NOW)).toMatchObject({ due: false });
    expect(isDue(six, { last: { at: "2026-12-10T00:00:00.000Z" }, observedAt: null }, NOW)).toMatchObject({ due: true });
  });

  it("is due at 10 new signals, or after a week with at least one; never with none", () => {
    const ten = read(Array.from({ length: 10 }, () => card({ answer: { words: "ok" } })));
    expect(isDue(ten, { last: { at: "2026-12-26T00:00:00.000Z" } }, NOW)).toMatchObject({ due: true, signals: 10 });
    expect(isDue(read([card({ answer: { words: "ok" } })]), { last: { at: "2026-12-18T00:00:00.000Z" } }, NOW)).toMatchObject({ due: true, signals: 1 });
    expect(isDue(read([card({ answer: { words: "ok" } })]), { last: { at: "2026-12-24T00:00:00.000Z" } }, NOW)).toMatchObject({ due: false });
    // Before the first distill, the week counts from the oldest card.
    expect(isDue(read([card({ answer: { words: "ok" }, createdAt: "2026-12-10T00:00:00.000Z" })]), { last: null }, NOW)).toMatchObject({ due: true });
    expect(isDue(read([]), { last: { at: "2026-01-01T00:00:00.000Z" } }, NOW)).toMatchObject({ due: false, why: "nothing new" });
  });

  // A read cut at its limit holds the oldest cards: none of them counting says nothing of the cards past the cut, so it isn't "nothing new".
  it("a read cut at its limit with no signal in what it holds is due, to read on past the cut", () => {
    const cut = { ...read(Array.from({ length: 3 }, () => card({}))), truncated: true };
    expect(isDue(cut, { last: { at: "2026-12-26T00:00:00.000Z" } }, NOW)).toMatchObject({ due: true, signals: 0, why: expect.stringMatching(/limit/) });
    expect(isDue({ ...cut, truncated: false }, { last: { at: "2026-12-26T00:00:00.000Z" } }, NOW)).toMatchObject({ due: false, why: "nothing new" });
  });
});

describe("needs-notes: gather", () => {
  it("prints each person due: their notes and revision, their own policy, each card, and the exact save command", () => {
    const signals = { maya: read([
      card({ title: "README edit", answer: { choices: ["Merge it"] }, answeredAfterSeconds: 40, tags: { project: "shop" }, signals: [{ signal: "fewer", words: "README edits never need me" }] }),
      card({ title: "Old ask", kind: "update", open: true, stale: true }),
    ], { counts: { cards: 2, answered: 1, open: 1, stale: 1, more: 0, fewer: 1, later: 0, declined: 0, "already-done": 0 } }) };
    const notes = { maya: { ok: true, text: "## Bring me\n- Refunds over $500.\n", revision: "abc123", bytes: 34, last: { at: "2026-12-10T00:00:00.000Z", by: "maya@external", kind: "person" }, history: [] } };
    const result = gather(fakeRig({ people: [maya, { id: "ops", kind: "shared-channel" }], notes, signals }), { now: NOW });
    expect(result.people.map((p: { person: string }) => p.person)).toEqual(["maya"]);
    const text = gatherText(result);
    expect(text).toContain("# Maya (maya): due, 2 new signals over 16 days");
    expect(text).toContain("Their notes now (revision abc123, 34 bytes; last changed 2026-12-10T00:00:00.000Z by maya@external, person):");
    expect(text).toContain("Lines they wrote themselves (keep each exactly as it is, its evidence too):\n## Bring me\n- Refunds over $500.\n\n");
    expect(text).toContain("- (maya) Refunds come to me.");
    expect(text).toContain(`- "README edit" (decision from dev-build@lab, project:shop): chose "Merge it"; after 40s; fewer like this: "README edits never need me"`);
    expect(text).toContain(`- "Old ask" (update from dev-build@lab): left open over a week`);
    expect(text).toContain(`rig gateway human notes set maya --distill --file <notes> --archive-file <archive> --expect "abc123" --reason "<one sentence>"`);
  });

  // The save carries where the read ended, so the next read starts there and nothing in between is skipped; a read cut at its limit says
  // the rest come next time.
  it("the save command carries the read's through (--observed); a read past its limit says to gather again", () => {
    const many = Array.from({ length: 10 }, (_, n) => card({ title: `Card ${n}`, answer: { choices: ["Yes"] } }));
    const signals = { maya: read(many, { readAt: "2026-12-26T12:00:00.000Z", through: "2026-12-24T09:00:00.000Z", truncated: true }) };
    const notes = { maya: { ok: true, text: "- x\n", revision: "abc123", bytes: 4, last: null, history: [] } };
    const text = gatherText(gather(fakeRig({ people: [maya], notes, signals }), { now: NOW }));
    expect(text).toContain(`--expect "abc123" --observed "2026-12-24T09:00:00.000Z" --reason`);
    expect(text).toContain("these are the oldest, up to 2026-12-24T09:00:00.000Z; the rest come in the next gather");
    expect(text).toContain("Then gather again: this person has more cards to read.");
  });

  it("a read cut inside one moment: the save command carries its last card too (--observed-after)", () => {
    const many = Array.from({ length: 10 }, (_, n) => card({ title: `Card ${n}`, answer: { choices: ["Yes"] } }));
    const signals = { maya: read(many, { readAt: "2026-12-26T12:00:00.000Z", through: "2026-12-24T09:00:00.000Z", throughAfter: "q-0499", truncated: true }) };
    const notes = { maya: { ok: true, text: "- x\n", revision: "abc123", bytes: 4, last: null, history: [] } };
    const text = gatherText(gather(fakeRig({ people: [maya], notes, signals }), { now: NOW }));
    expect(text).toContain(`--observed "2026-12-24T09:00:00.000Z" --observed-after "q-0499" --reason`);
  });

  it("someone else's answer or close on the person's card is said as such, never as what they did", () => {
    expect(cardLine(card({ answeredBySomeoneElse: true, closed: { state: "done", as: null, at: "x", by: "someone else" } }))).toMatch(/: someone else answered it$/);
    expect(cardLine(card({ closed: { state: "done", as: "no-follow-on", at: "x", by: "someone else" } }))).toMatch(/: someone else closed it \(no-follow-on\)$/);
  });

  // A distill saved with no --observed marks everything up to the save as read, so a save command after an unread signals read would skip,
  // for good, cards nobody looked at. Its notes unread, it would expect no revision. Either way: no save command, and gather again.
  it("prints no save command for a person whose signals or notes couldn't be read, even with --all; it says to gather again", () => {
    const fail = (what: "signals" | "notes") => { const base = fakeRig({ people: [maya] });
      return (args: string[]) => { if (args.join(" ").startsWith(what === "signals" ? "gateway human signals " : "gateway human notes show ")) throw new Error("daemon busy"); return base(args); }; };
    for (const what of ["signals", "notes"] as const) {
      const text = gatherText(gather(fail(what), { now: NOW }), { all: true });
      expect(text).toContain(`${what} unreadable: daemon busy`);
      expect(text).not.toContain("rig gateway human notes set");
      expect(text).toContain("couldn't be read, so don't save a distill for them now: gather again");
    }
  });

  // A failed read is unknown, never "not due" or "done": the default output names the person and says to gather again.
  it("without --all, a person whose read failed is named as unread with the retry, never 'Not due', and the run isn't 'done'", () => {
    const base = fakeRig({ people: [maya, { id: "rosa", kind: "person", displayName: "Rosa" }] });
    const run = (args: string[]) => { if (args.join(" ") === "gateway human signals maya --json") throw new Error("daemon busy"); return base(args); };
    const text = gatherText(gather(run, { now: NOW }));
    expect(text).not.toContain("You're done");
    expect(text).not.toMatch(/Not due:[^\n]*maya/);
    expect(text).toContain("Couldn't read: maya (signals unreadable: daemon busy). Don't save a distill for them now: gather again in a few minutes.");
    expect(text).toContain("Not due: rosa (nothing new).");
    expect(text).not.toContain("rig gateway human notes set");
  });

  // A cut read's rest waits for no week: the saved card cursor makes the person due again as soon as one signal is there.
  it("a person whose last read was cut at its limit is due with any signal left, however recent the look", () => {
    const one = read([card({ signals: [{ signal: "more", at: "2026-12-26T11:00:00.000Z" }] })]);
    const looked = { last: { at: "2026-12-26T11:30:00.000Z" }, observedAt: "2026-12-26T11:30:00.000Z" };
    expect(isDue(one, looked, NOW)).toMatchObject({ due: false });
    expect(isDue(one, { ...looked, observedAfter: "q-0499" }, NOW)).toMatchObject({ due: true, why: "1 new signal, the rest of a read cut at its limit" });
    expect(isDue(read([]), { ...looked, observedAfter: "q-0499" }, NOW)).toMatchObject({ due: false, why: "nothing new" });
  });

  it("says nobody is due when nobody is, and names why for each", () => {
    const text = gatherText(gather(fakeRig({ people: [maya] }), { now: NOW }));
    expect(text).toBe("Nobody is due a distill. You're done.\nNot due: maya (nothing new).");
  });

  it("a person named that isn't registered, or an unreadable participants view, is an error", () => {
    expect(gather(fakeRig({ people: [maya] }), { person: "rosa" })).toEqual({ error: "rosa isn't a registered person" });
    expect(gather(() => { throw new Error("daemon down"); })).toMatchObject({ error: expect.stringContaining("daemon down") });
  });

  // Notes emptied by an Undo or a clear have a real revision: gather never tells the distill to expect "" for them.
  it("emptied notes give their revision, never an empty expectation", () => {
    const notes = { maya: { ok: true, text: "", revision: "0123456789abcdef", bytes: 0,
      last: { revision: "0123456789abcdef", at: "2026-12-10T00:00:00.000Z", by: "maya@external", kind: "undo", reason: "" }, history: [] } };
    const signals = { maya: read([card({ answer: { words: "ok" }, createdAt: "2026-12-11T00:00:00.000Z" })]) };
    const text = gatherText(gather(fakeRig({ people: [maya], notes, signals }), { now: NOW }));
    expect(text).toContain("Their notes are empty now (revision 0123456789abcdef; last changed 2026-12-10T00:00:00.000Z by maya@external, undo).");
    expect(text).not.toContain('pass --expect ""');
    expect(text).toContain('--expect "0123456789abcdef"');
  });

  // Exactly her lines: the ones a version she saved added, still in the notes now; never a distill's line she only kept.
  it("names the lines the person wrote, not the distill's lines around them", () => {
    const v = (kind: string, text: string, at: string) => ({ revision: at, at, by: kind === "person" ? "maya@external" : "operator-agent@kernel", kind, reason: "", text });
    const notes = { maya: { ok: true, text: "- A\n- Mine, at once\n- B\n- C\n", revision: "r4", bytes: 40,
      last: { revision: "r4", at: "2026-12-10T00:00:00.000Z", by: "operator-agent@kernel", kind: "distill", reason: "" },
      history: [v("distill", "- A\n", "2026-12-01T00:00:00.000Z"), v("person", "- A\n- Mine, at once\n", "2026-12-02T00:00:00.000Z"), v("distill", "- A\n- Mine, at once\n- B\n", "2026-12-03T00:00:00.000Z")],
      own: { revision: "2026-12-02T00:00:00.000Z", at: "2026-12-02T00:00:00.000Z", text: "- A\n- Mine, at once\n" } } };
    const signals = { maya: read([card({ answer: { words: "ok" }, createdAt: "2026-12-11T00:00:00.000Z" })]) };
    const text = gatherText(gather(fakeRig({ people: [maya], notes, signals }), { now: NOW }));
    expect(text).toContain("Lines they wrote themselves (keep each exactly as it is, its evidence too):\n- Mine, at once\n\n");
    expect(text).not.toMatch(/themselves[^\n]*\n- A\n/);
  });

  // Her own words win past the ten versions kept for Undo: Core keeps her last own edit, and its lines still in the notes count as hers.
  it("past the versions kept, the lines of the person's last own edit still in the notes are hers", () => {
    const notes = { maya: { ok: true, text: "- Never bring me deploys.\n- line\n", revision: "r1", bytes: 30, last: { at: "2026-12-10T00:00:00.000Z", by: "operator-agent@kernel", kind: "distill" },
      history: [], own: { at: "2026-11-01T00:00:00.000Z", text: "- Never bring me deploys.\n" } } };
    const signals = { maya: read([card({ answer: { words: "ok" }, createdAt: "2026-12-11T00:00:00.000Z" })]) };
    const text = gatherText(gather(fakeRig({ people: [maya], notes, signals }), { now: NOW }));
    expect(text).toContain("Lines they wrote themselves (keep each exactly as it is, its evidence too):\n- Never bring me deploys.\n\n");
  });

  // A Decline or Already done is recorded as an answer too: its time to answer isn't how fast they wanted it.
  it("a declined or already-done card says so, never how fast it was answered", () => {
    expect(cardLine(card({ answer: { words: "Declined by Maya: not mine" }, answeredAfterSeconds: 4, signals: [{ signal: "declined", words: "not mine" }] })))
      .toBe(`- "A card" (decision from dev-build@lab): said "Declined by Maya: not mine"; declined: "not mine"`);
  });

  it("a card line says what the person did in their terms", () => {
    expect(cardLine(card({ title: "Rerun", closed: { state: "done", as: "dismissed", at: "x" }, signals: [{ signal: "already-done" }] }))).toBe(`- "Rerun" (decision from dev-build@lab): dismissed it; already done`);
    expect(cardLine(card({ answer: { words: "Later" }, answeredAfterSeconds: 900 }))).toBe(`- "A card" (decision from dev-build@lab): said "Later"; after 15 min`);
  });
});

describe("messaging-the-human names the notes command as the CLI has it", () => {
  it("rig gateway human notes show <entityId> (a bare `notes <entityId>` is an unknown command)", async () => {
    const { readFileSync } = await import("node:fs");
    const text = readFileSync(new URL("../assets/plugins/openrig-core/skills/messaging-the-human/SKILL.md", import.meta.url), "utf8").replace(/\s+/g, " ");
    expect(text).toContain("rig gateway human notes show <entityId>");
    expect(text).not.toMatch(/human notes <entityId>/);
  });
});

describe("needs-notes: the daily reminder", () => {
  it("registers one for the Operator (agents.operator_session, else operator-agent@kernel), and nothing when one is active", () => {
    const registered: string[][] = [], written: Array<[string, string]> = [];
    const write = (f: string, t: string) => { written.push([f, t]); };
    expect(ensureReminder(fakeRig({ registered }), { specDir: "/s", write })).toEqual({ ok: true, existing: false, jobId: "job-1", target: "operator-agent@kernel" });
    expect(registered[0]).toEqual(["watchdog", "register", "--spec", "/s/needs-notes-daily.yaml", "--policy", "periodic-reminder", "--target-session", "operator-agent@kernel",
      "--interval-seconds", "86400", "--registered-by", "operator-agent@kernel", "--json"]);
    expect(written[0]![1]).toMatch(/^policy: periodic-reminder\ntarget:\n  session: operator-agent@kernel\nmessage: ".*needs-notes\.mjs gather.*"\n$/);
    expect(ensureReminder(fakeRig({ operator: "ops-agent@home", registered }), { specDir: "/s", write, by: "openrig-studio" })).toMatchObject({ target: "ops-agent@home" });
    expect(registered[1]).toContain("openrig-studio");

    const jobs = [{ jobId: "job-9", policy: "periodic-reminder", state: "active", targetSession: "operator-agent@kernel", specYaml: written[0]![1] }];
    expect(activeReminders(fakeRig({ jobs }))).toEqual([{ jobId: "job-9", target: "operator-agent@kernel" }]);
    expect(ensureReminder(fakeRig({ jobs, registered }), { specDir: "/s", write })).toEqual({ ok: true, existing: true, jobId: "job-9", target: "operator-agent@kernel" });
    expect(ensureReminder(fakeRig({ jobs: "fail", registered }), { specDir: "/s", write })).toMatchObject({ ok: false });
    expect(registered).toHaveLength(2);
  });

  it("Studio's check (unlessStopped) registers nothing when the stopped reminders can't be read: a person may have stopped it", () => {
    const registered: string[][] = [];
    expect(ensureReminder(fakeRig({ jobs: [], stops: "fail", registered }), { specDir: "/s", write: () => {}, unlessStopped: true }))
      .toMatchObject({ ok: false, why: expect.stringMatching(/stopped reminders couldn't be read/) });
    expect(registered).toHaveLength(0);
  });

  it("Studio's check (unlessStopped) leaves it off when a person stopped the last one; by hand it registers again", () => {
    const write = () => {};
    const spec = 'message: "node /x/needs-notes.mjs gather, then ..."';
    const stopped = (reason: string, at: string) => ({ jobId: `job-${reason}`, policy: "periodic-reminder", state: "stopped", terminalReason: reason, registeredAt: at, specYaml: spec });
    const registered: string[][] = [];
    const byPerson = [stopped("replaced", "2026-12-20T00:00:00.000Z"), stopped("operator_stopped", "2026-12-25T00:00:00.000Z")];
    expect(ensureReminder(fakeRig({ jobs: byPerson, registered }), { specDir: "/s", write, unlessStopped: true }))
      .toEqual({ ok: true, existing: false, optedOut: true, jobId: "job-operator_stopped", target: null });
    expect(registered).toHaveLength(0);
    expect(ensureReminder(fakeRig({ jobs: byPerson, registered }), { specDir: "/s", write })).toMatchObject({ ok: true, existing: false, jobId: "job-1" });
    expect(registered).toHaveLength(1);
    // A newer stop that wasn't a person's (a reason given) doesn't keep it off.
    const notAPerson = [stopped("operator_stopped", "2026-12-20T00:00:00.000Z"), stopped("replaced", "2026-12-25T00:00:00.000Z")];
    expect(ensureReminder(fakeRig({ jobs: notAPerson, registered }), { specDir: "/s", write, unlessStopped: true })).toMatchObject({ existing: false, jobId: "job-1" });
    expect(registered).toHaveLength(2);
  });

  it("runs as a plain command through a fake rig on PATH: gather and setup", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "needs-notes-skill-"));
    try {
      const fake = path.join(dir, "rig");
      fs.writeFileSync(fake, `#!/bin/sh\ncase "$*" in\n  "gateway participants --json") echo '{"participants":[]}';;\n  "watchdog list --json --full") echo '[]';;\n  "config get agents.operator_session --json") echo '{"value":null}';;\n  "watchdog register"*) echo '{"jobId":"job-7"}';;\n  *) echo "unexpected $*" >&2; exit 3;;\nesac\n`, { mode: 0o755 });
      const script = path.resolve(__dirname, "../assets/plugins/openrig-core/skills/needs-notes/scripts/needs-notes.mjs");
      const env = { ...process.env, RIG_BIN: fake, OPENRIG_HOME: dir };
      expect(execFileSync(process.execPath, [script, "gather"], { env, encoding: "utf8" }).trim()).toBe("No people are registered, so there are no notes to keep.");
      expect(execFileSync(process.execPath, [script, "setup", "--register"], { env, encoding: "utf8" }).trim()).toBe("Registered the daily reminder for operator-agent@kernel (job job-7).");
      expect(fs.existsSync(path.join(dir, "needs-notes", "needs-notes-daily.yaml"))).toBe(true);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
