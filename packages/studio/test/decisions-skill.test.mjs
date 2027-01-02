// The decisions skill's script (the packaged openrig-core skill) against a fake `rig` that answers as Core does: stream list as an
// array, queue whoami, and queue list's in-progress rows. Names are invented.
import test from "node:test";
import assert from "node:assert/strict";
import { readAll, myWork, forWork, citesOf, covers, askedOnly, reachWords, showText, appliesTo } from "../../daemon/assets/plugins/openrig-core/skills/decisions/scripts/decisions.mjs";

const rec = (o) => ({ schema: "openrig.decision/v1", title: "T", decision: "D", kind: "standing", decidedBy: { name: "Maya" }, at: "2026-11-23T04:41:00.000Z", scope: {}, ...o });
const item = (r, archivedAt = null) => ({ streamItemId: r.id, streamSortKey: r.id, body: JSON.stringify(r), archivedAt });
function fakeRig({ items, me, shows = {}, list = null, cites = {}, oldCli = false }) {
  return (args) => {
    if (args[0] === "stream" && args[1] === "list") return typeof items === "function" ? items(args) : items;
    if (args[0] === "stream" && args[1] === "show") {
      if (cites[args[2]] === "fail") throw new Error("unreadable");
      // As Core's CLI: readers keep each seat's newest action; citations (a newer CLI) every row from the whole history.
      const rows = cites[args[2]] ?? [], readers = rows.length ? [{ reader: "x@r", action: "act", work: rows.at(-1) }] : [];
      return { streamItemId: args[2], outcome: { readers: oldCli ? rows.map((work) => ({ reader: "x@r", action: "act", work })) : readers,
        ...(oldCli ? {} : { citations: rows.map((work) => ({ reader: "x@r", work })) }) } };
    }
    if (args[0] === "queue" && args[1] === "whoami") return me;
    if (args[0] === "queue" && args[1] === "list") {
      if (list === "old-cli") throw new Error("unknown option");
      return list ?? (me?.asDestination?.recent ?? []).filter((r) => r.state === "in-progress");
    }
    if (args[0] === "queue" && args[1] === "show") { if (shows[args[2]] === "fail") throw new Error("unreadable"); return shows[args[2]] ?? {}; }
    throw new Error("unexpected " + args.join(" "));
  };
}
const SQLITE = rec({ id: "decision-20261123-0441-importer-database", title: "Importer database: SQLite", scope: { project: "importer", rig: "bakery" }, source: { qitemId: "qitem-ask" } });
const NOTES = rec({ id: "decision-20261123-0440-v0-4-release-notes", title: "v0.4 release notes: publish", kind: "one-time", scope: { project: "importer" }, source: { qitemId: "qitem-old" } });
const OLD = rec({ id: "decision-20261122-0100-ci", title: "CI: GitHub", scope: { project: "importer" } });
const NEW = rec({ id: "decision-20261123-0500-ci", title: "CI: Buildkite", scope: { project: "importer" }, replaces: OLD.id });
const GONE = rec({ id: "decision-20261123-0300-lint", title: "Lint: strict", scope: { project: "importer" } });

test("reads every record, skips what isn't one, and derives status", () => {
  const all = readAll(fakeRig({ items: [item(SQLITE), item(OLD, "2026-11-23 05:00:00"), item(NEW), item(GONE, "2026-11-23 05:10:00"),
    { streamItemId: "x", body: "a plain note" }, { streamItemId: "decision-20261123-0000-y", body: JSON.stringify({ schema: "other" }) }] }));
  assert.deepEqual(all.map((d) => [d.id, d.status]), [[SQLITE.id, "active"], [OLD.id, "changed"], [NEW.id, "active"], [GONE.id, "retired"]]);
  assert.equal(all[1].replacedBy, NEW.id);
});

test("for each in-progress row: this work's own decisions (one-time included, through handoffs), then the area's Standing ones", () => {
  const run = fakeRig({
    items: [item(SQLITE), item(NOTES), item(OLD, "x"), item(NEW), item(GONE, "y")],
    me: { session: "dev-build@bakery", asDestination: { recent: [
      { qitemId: "qitem-now", state: "in-progress", tags: ["project:importer"], handedOffFrom: "qitem-old", summary: "Release" },
      { qitemId: "qitem-done", state: "done", tags: ["project:importer"] }] } },
    shows: { "qitem-old": { handedOffFrom: null } },
  });
  const [w] = forWork(readAll(run), myWork(run));
  assert.deepEqual(w.chain, ["qitem-now", "qitem-old"]);
  assert.deepEqual(w.own.map((d) => d.id), [NOTES.id], "the one-time decision made on the row it was handed on from");
  assert.deepEqual(w.area.map((d) => d.id).sort(), [SQLITE.id, NEW.id].sort(), "active Standing ones for project importer; not the changed or retired");
});

// The asking agent's row is blocked on its ask, not handed on from it, so an answer to its own ask must still be listed as
// this work's (one-time included), and nobody else's ask leaks in.
// An answer to this seat's own ask is listed apart, never as some later row's by area alone (a one-time answer would then claim
// unrelated work); cited on the row it was for, it's that work's, and it stays with the work when the row is handed to another seat.
test("an answer to this seat's own ask is listed apart until it's cited; cited, it's the work's own through a handoff to another seat", () => {
  const ASKED = rec({ id: "decision-20261123-0900-test-db-sign-off", title: "Test DB sign-off: approved", kind: "one-time", scope: { project: "importer", slice: "s2" }, askedBy: "dev-build@bakery", source: { qitemId: "qitem-ask-2" } });
  const OTHER = rec({ id: "decision-20261123-0901-other", title: "Other: yes", kind: "one-time", scope: { project: "importer", slice: "s2" }, askedBy: "dev-qa@bakery", source: { qitemId: "qitem-ask-3" } });
  const ELSEWHERE = rec({ id: "decision-20261123-0902-elsewhere", title: "Elsewhere: yes", kind: "one-time", scope: { project: "billing" }, askedBy: "dev-build@bakery", source: { qitemId: "qitem-ask-4" } });
  const run = fakeRig({ items: [item(ASKED), item(OTHER), item(ELSEWHERE)],
    me: { session: "dev-build@bakery", asDestination: { recent: [{ qitemId: "qitem-now", state: "in-progress", tags: ["project:importer", "slice:s2"] }] } } });
  const all = readAll(run), out = forWork(all, myWork(run), citesOf(all, run));
  assert.deepEqual(out[0].own, [], "not claimed for this row by area");
  assert.deepEqual(out[0].area, [], "one-time decisions never reach the area");
  assert.deepEqual(askedOnly(all, out, "dev-build@bakery").map((d) => d.id).sort(), [ASKED.id, ELSEWHERE.id].sort());
  // Cited on the row it was held for (qitem-w), then that row handed on to another seat: the successor's work has it.
  const later = fakeRig({ items: [item(ASKED), item(OTHER)], cites: { [ASKED.id]: ["qitem-w"] }, shows: { "qitem-w": { handedOffFrom: null } },
    me: { session: "dev-qa@bakery", asDestination: { recent: [{ qitemId: "qitem-next", state: "in-progress", handedOffFrom: "qitem-w", tags: ["project:importer"] }] } } });
  const all2 = readAll(later), [w2] = forWork(all2, myWork(later), citesOf(all2, later));
  assert.deepEqual(w2.chain, ["qitem-next", "qitem-w"]);
  assert.deepEqual(w2.own.map((d) => d.id), [ASKED.id]);
});

// Every read that stops short says so: a short list is never shown as the whole one.
test("an incomplete read says so: records past the page limit, a row list at its limit or unread, a cut-short or unread chain, an unread citation", () => {
  const page = Array.from({ length: 200 }, (_, i) => item(rec({ id: `decision-20261123-0000-n${i}`, title: `N${i}: x` })));
  const notes = []; readAll(fakeRig({ items: () => page }), notes);
  assert.match(notes.join("\n"), /Only the first 10000 decision records were read/);
  const quiet = []; readAll(fakeRig({ items: [item(SQLITE)] }), quiet); assert.deepEqual(quiet, []);
  const me = { session: "dev-build@bakery", asDestination: { recent: [{ qitemId: "qitem-r", state: "in-progress" }] } };
  const full = Array.from({ length: 500 }, (_, i) => ({ qitemId: `qitem-${i}`, state: "in-progress" }));
  const n1 = []; myWork(fakeRig({ items: [], me, list: full }), me, n1); assert.match(n1.join("\n"), /500 or more rows in progress/);
  const n2 = []; myWork(fakeRig({ items: [], me, list: "old-cli" }), me, n2); assert.match(n2.join("\n"), /couldn't be listed; only the recent ones/);
  const chain = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`qitem-h${i}`, { handedOffFrom: `qitem-h${i + 1}` }]));
  const n3 = []; const [w] = myWork(fakeRig({ items: [], me, list: [{ qitemId: "qitem-top", state: "in-progress", handedOffFrom: "qitem-h0" }], shows: chain }), me, n3);
  assert.equal(w.chain.length, 9); assert.match(n3.join("\n"), /more than 8 rows; only the newest 8/);
  const n4 = []; myWork(fakeRig({ items: [], me, list: [{ qitemId: "qitem-top", state: "in-progress", handedOffFrom: "qitem-gone" }], shows: { "qitem-gone": "fail" } }), me, n4);
  assert.match(n4.join("\n"), /\(qitem-gone\) couldn't be read/);
  const ONE = rec({ id: "decision-20261123-0001-one", title: "One: yes", kind: "one-time" });
  const n5 = []; citesOf(readAll(fakeRig({ items: [item(ONE)] })), fakeRig({ items: [], cites: { [ONE.id]: "fail" } }), n5);
  assert.match(n5.join("\n"), /Where decision-20261123-0001-one is cited couldn't be read/);
});

// With no row in progress, the seat's own asks' answers still show; a Standing line says where it applies.
test("answers to this seat's own asks show with no row in progress; a Standing line says where it applies", () => {
  const ASKED = rec({ id: "decision-20261123-0910-db", title: "Test DB: SQLite", kind: "standing", scope: { project: "importer", mission: "m1" }, askedBy: "dev-build@bakery" });
  const run = fakeRig({ items: [item(ASKED)], me: { session: "dev-build@bakery", asDestination: { recent: [] } } });
  const all = readAll(run), out = forWork(all, myWork(run));
  assert.deepEqual(out, []);
  assert.deepEqual(askedOnly(all, out, "dev-build@bakery").map((d) => d.id), [ASKED.id]);
  assert.deepEqual(askedOnly(all, out, "someone@else"), []);
  assert.equal(reachWords({ project: "importer", mission: "m1" }), " (all of m1)");
  assert.equal(reachWords({ project: "importer", mission: "m1", slice: "s2" }), " (only s2)");
  assert.equal(reachWords({ project: "importer" }), " (all of importer)");
  assert.equal(reachWords({ rig: "bakery" }), "");
});

test("covers: a node and what's under it; a rig-only decision covers its rig", () => {
  assert.equal(covers({ project: "p", mission: "m" }, { project: "p", mission: "m", slice: "s" }), true);
  assert.equal(covers({ project: "p", mission: "m" }, { project: "p" }), false);
  assert.equal(covers({ rig: "r" }, { rig: "r", project: "x" }), true);
  // A mission with no project (a kernel's) covers that mission in any rig, never a project's mission of the same id.
  assert.equal(covers({ mission: "m", rig: "kernel" }, { mission: "m", slice: "s2", rig: "starter" }), true);
  assert.equal(covers({ mission: "m", rig: "kernel" }, { project: "p", mission: "m", slice: "s2" }), false);
  assert.equal(covers({}, { rig: "r" }), false);
});

// A network's decision reaches the rows that network sent this seat (the connector tags them network:<id>), and no other row.
test("a network's Standing decision is listed for the work that network sent, never for other work", () => {
  const NET = rec({ id: "decision-20261225-1002-refund-window", title: "Refund window", decision: "Keep it at 30 days", reason: null, words: null,
    scope: { network: "net_harbor" }, source: { network: "net_harbor", via: "chat", app: null } });
  assert.equal(covers({ network: "net_harbor" }, { network: "net_harbor", rig: "bakery" }), true);
  assert.equal(covers({ network: "net_harbor" }, { network: "net_other", rig: "bakery" }), false);
  assert.equal(covers({ network: "net_harbor" }, { project: "importer", rig: "bakery" }), false);
  const run = fakeRig({ items: [item(NET)],
    me: { session: "dev-build@bakery", asDestination: { recent: [
      { qitemId: "qitem-net", state: "in-progress", tags: ["network-binding:bind_1", "network:net_harbor"], summary: "Refund question" },
      { qitemId: "qitem-own", state: "in-progress", tags: ["project:importer"], summary: "Own work" }] } } });
  const work = myWork(run);
  assert.deepEqual(work.map((w) => w.scope.network), ["net_harbor", undefined]);
  const out = forWork(readAll(run), work, citesOf(readAll(run), run));
  assert.deepEqual(out.map((w) => w.area.map((d) => d.id)), [[NET.id], []]);
  assert.equal(reachWords(NET.scope), " (this network's work)");
  assert.equal(appliesTo(NET.scope), "the work this network sends");
});

// The script runs as a program however it's reached: through a path with a space (a %20 in its URL) or a symlinked folder (Node
// realpaths the main module, argv[1] isn't). It would print nothing and exit 0 there, which an agent would read as "no decisions".
// A fake `rig` on RIG_BIN answers, so the run shows the script's own output.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

test("the script runs as a program through a path with a space and through a symlink", () => {
  const src = fileURLToPath(new URL("../../daemon/assets/plugins/openrig-core/skills/decisions/scripts/decisions.mjs", import.meta.url));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "decisions skill "));
  try {
    fs.mkdirSync(path.join(tmp, "with space"));
    const spaced = path.join(tmp, "with space", "decisions.mjs");
    fs.copyFileSync(src, spaced);
    fs.symlinkSync(path.join(tmp, "with space"), path.join(tmp, "linked"));
    const fake = path.join(tmp, "rig");
    fs.writeFileSync(fake, `#!/bin/sh\ncase "$1 $2" in\n  "stream list") echo '[]' ;;\n  "queue whoami") echo '{"session":"a@r","asDestination":{"recent":[]}}' ;;\n  "queue list") echo '[]' ;;\nesac\n`, { mode: 0o755 });
    for (const p of [spaced, path.join(tmp, "linked", "decisions.mjs")]) {
      const out = execFileSync(process.execPath, [p], { encoding: "utf8", env: { ...process.env, RIG_BIN: fake } });
      assert.match(out, /No work in progress/, p);
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

// After a change of where it applies, an agent reading `show` must see it: otherwise it keeps citing it on a slice it no longer
// covers. `show` says where a Standing decision applies.
test("show says where a Standing decision applies; a one-time one has no such line", () => {
  const d = { ...rec({ id: "decision-20261123-1434-csv", title: "CSV delimiter: comma", decision: "Comma (,)", scope: { project: "importer", mission: "m1", slice: "s1-tests", rig: "bakery" } }), status: "active" };
  assert.match(showText(d), /\nApplies to: only s1-tests\. Work outside that isn't settled by it\.\n/);
  assert.equal(appliesTo({ project: "importer", mission: "m1" }), "all of m1");
  assert.equal(appliesTo({ rig: "bakery" }), "all of the bakery rig's work");
  assert.doesNotMatch(showText({ ...d, kind: "one-time" }), /Applies to/);
});

// --json is one shape, { work, asked }, never rows with a stray { asked } object after them.
test("--json is one shape: { work: [...], asked: [...], incomplete: [...] }", () => {
  const src = fileURLToPath(new URL("../../daemon/assets/plugins/openrig-core/skills/decisions/scripts/decisions.mjs", import.meta.url));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "decisions-json-"));
  try {
    const rec = JSON.stringify({ schema: "openrig.decision/v1", id: "decision-20261123-0910-db", title: "Test DB: SQLite", decision: "SQLite", kind: "standing", decidedBy: { name: "Maya" }, at: "2026-11-23T09:10:00.000Z", askedBy: "a@r", scope: { project: "p" } });
    const list = JSON.stringify([{ streamItemId: "decision-20261123-0910-db", streamSortKey: "1", archivedAt: null, body: rec }]);
    const fake = path.join(tmp, "rig");
    fs.writeFileSync(fake, `#!/bin/sh\ncase "$1 $2" in\n  "stream list") cat <<'J'\n${list}\nJ\n ;;\n  "queue whoami") echo '{"session":"a@r","asDestination":{"recent":[]}}' ;;\n  "queue list") echo '[]' ;;\nesac\n`, { mode: 0o755 });
    const out = JSON.parse(execFileSync(process.execPath, [src, "--json"], { encoding: "utf8", env: { ...process.env, RIG_BIN: fake } }));
    assert.deepEqual(Object.keys(out).sort(), ["asked", "incomplete", "work"]);
    assert.deepEqual(out.incomplete, []);
    assert.deepEqual(out.work, []); assert.deepEqual(out.asked.map((d) => d.id), ["decision-20261123-0910-db"]);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

// whoami's recent list is short and mixed-state: a seat holding many rows must still see every in-progress one, so the script reads
// the in-progress list itself, and falls back to the recent list only on a CLI without it.
test("every in-progress row is read from the in-progress list, past whoami's short recent list; an older CLI falls back to it", () => {
  const rows = Array.from({ length: 12 }, (_, i) => ({ qitemId: `qitem-${i}`, state: "in-progress", tags: ["project:importer"] }));
  const me = { session: "dev-build@bakery", asDestination: { recent: rows.slice(0, 3) } };
  assert.equal(myWork(fakeRig({ items: [], me, list: rows })).length, 12);
  assert.deepEqual(myWork(fakeRig({ items: [], me, list: "old-cli" })).map((w) => w.row), ["qitem-0", "qitem-1", "qitem-2"]);
  assert.deepEqual(myWork(fakeRig({ items: [], me, list: rows }))[11].scope, { project: "importer", mission: undefined, slice: undefined, rig: "bakery" });
});

// The record Studio writes when a person decides is the one this reads: the same schema, id, scope and status rule.
test("reads the body Studio's own decision record writer makes", async () => {
  const { format } = await import("../server/places/lib/decision-record.mjs");
  const body = format({ id: "decision-20261123-0441-importer-database", title: "Importer database: SQLite", decision: "Use SQLite for the importer.",
    kind: "standing", "decided-by": "Maya", at: "2026-11-23T04:41:00.000Z", project: "importer", rig: "bakery", source: "qitem-ask" });
  const [d] = readAll(fakeRig({ items: [{ streamItemId: "decision-20261123-0441-importer-database", streamSortKey: "1", body, archivedAt: null }] }));
  assert.equal(d.status, "active");
  assert.equal(d.title, "Importer database: SQLite");
  assert.equal(d.decidedBy.name, "Maya");
  assert.equal(covers(d.scope, { project: "importer", mission: "m1", rig: "bakery" }), true);
  assert.equal(d.source.qitemId, "qitem-ask");
});

// In a walk with "Before you ask" alone, a starter builder claimed four rows and never read the decisions; an A/B of
// fresh builder seats on a row that crossed a Standing decision added the script it forbade 2/2, and 2/2 read and followed it once the
// line put the read right after the claim. The starter's culture keeps the read on pickup, before any change, not only before an ask.
test("the starter's culture reads the decisions on pickup, before any change, not only before an ask", async () => {
  const { readFileSync } = await import("node:fs");
  const flat = (p) => readFileSync(new URL(p, import.meta.url), "utf8").replace(/\s+/g, " ");
  const starter = flat("../../daemon/specs/rigs/launch/starter/CULTURE.md");
  assert.match(starter, /Claim an assigned row, then, before you change anything, read what the person already decided for this work with the packaged `decisions` skill/);
  assert.match(flat("../../daemon/specs/rigs/launch/kernel/culture/CULTURE.md"), /Before you act on work or ask the person anything, read what's already decided for it with the packaged `decisions` skill/);
});

// cite prints its own outcome: the stream's "other work is already linked" advice is wrong for a decision many rows cite. Outside a seat,
// a failed whoami is one plain line, never a stack trace.
test("cite prints only its outcome; outside a seat the script says so in one line", () => {
  const src = fileURLToPath(new URL("../../daemon/assets/plugins/openrig-core/skills/decisions/scripts/decisions.mjs", import.meta.url));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "decisions-cite-"));
  try {
    const fake = path.join(tmp, "rig");
    fs.writeFileSync(fake, `#!/bin/sh\ncase "$1 $2" in\n  "stream act") echo 'Other work is already linked to this item. Consider joining it.' ;;\n  "queue whoami") echo 'session required' >&2; exit 2 ;;\nesac\n`, { mode: 0o755 });
    const env = { ...process.env, RIG_BIN: fake };
    // This fake can't list decisions, so the status isn't confirmed: cited anyway, and said so (an unknown never stops the work).
    const out = execFileSync(process.execPath, [src, "cite", "decision-20261123-0910-db", "qitem-w"], { encoding: "utf8", env });
    assert.match(out.trim(), /^Cited decision-20261123-0910-db on qitem-w; its current status couldn't be confirmed \(the decisions couldn't be read: .*\), so check `node decisions\.mjs show decision-20261123-0910-db` later\.$/);
    assert.doesNotMatch(out, /Other work is already linked/);
    let err = "";
    try { execFileSync(process.execPath, [src], { encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] }); } catch (e) { err = String(e.stderr); }
    assert.match(err, /^Your seat couldn't be read \(rig queue whoami\): .*Run this from an agent seat\.\n$/);
    assert.doesNotMatch(err, /at .*decisions\.mjs/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

// A decision changed or retired meanwhile isn't cited: its notice has gone out, so the row would never hear of it.
test("cite refuses a changed or retired decision, naming what replaced it", () => {
  const src = fileURLToPath(new URL("../../daemon/assets/plugins/openrig-core/skills/decisions/scripts/decisions.mjs", import.meta.url));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "decisions-stale-"));
  try {
    const body = (o) => JSON.stringify(JSON.stringify({ schema: "openrig.decision/v1", title: "T: x", decision: "x", kind: "one-time", decidedBy: { name: "Maya" }, at: "2026-11-23T09:10:00.000Z", scope: {}, ...o }));
    const list = `[{"streamItemId":"decision-20261123-0910-a","streamSortKey":"1","archivedAt":null,"body":${body({ id: "decision-20261123-0910-a" })}},`
      + `{"streamItemId":"decision-20261123-0911-b","streamSortKey":"2","archivedAt":null,"body":${body({ id: "decision-20261123-0911-b", replaces: "decision-20261123-0910-a" })}},`
      + `{"streamItemId":"decision-20261123-0912-c","streamSortKey":"3","archivedAt":"2026-11-23 10:00:00","body":${body({ id: "decision-20261123-0912-c" })}}]`;
    const fake = path.join(tmp, "rig");
    fs.writeFileSync(fake, `#!/bin/sh\ncase "$1 $2" in\n  "stream list") cat <<'J'\n${list}\nJ\n ;;\n  "stream act") echo "acted $3" ;;\nesac\n`, { mode: 0o755 });
    const env = { ...process.env, RIG_BIN: fake };
    const run = (id) => { try { return { out: execFileSync(process.execPath, [src, "cite", id, "qitem-w"], { encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] }), code: 0 }; } catch (e) { return { err: String(e.stderr), code: e.status }; } };
    assert.match(run("decision-20261123-0910-a").err, /was changed: read decision-20261123-0911-b .*Nothing was cited\./);
    assert.match(run("decision-20261123-0912-c").err, /was retired: .*Nothing was cited\./);
    assert.equal(run("decision-20261123-0911-b").out.trim(), "Cited decision-20261123-0911-b on qitem-w.");
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

// One seat citing a one-time decision on two rows: both rows count (the stream's readers keep the seat's newest action only). An older
// rig that reports no citations is read through its readers, and the list says an earlier row may be missing.
test("a decision one seat cited on two rows is each row's own; an older rig says an earlier row may be missing", () => {
  const all = readAll(fakeRig({ items: [item(NOTES)] }));
  const both = citesOf(all, fakeRig({ items: [item(NOTES)], cites: { [NOTES.id]: ["qitem-a", "qitem-b"] } }), []);
  assert.deepEqual([...both.get(NOTES.id)], ["qitem-a", "qitem-b"]);
  const inc = [];
  citesOf(all, fakeRig({ items: [item(NOTES)], cites: { [NOTES.id]: ["qitem-a"] }, oldCli: true }), inc);
  assert.equal(inc.length, 1); assert.match(inc[0], /only each seat's newest citation/);
});

// Two Changes at once each write a replacement; Studio's writer keeps the first and archives the later rival. The reader agrees.
test("the first replacement written stands; a later rival is never the successor", () => {
  const RIVAL = rec({ id: "decision-20261123-0501-ci", title: "CI: CircleCI", scope: { project: "importer" }, replaces: OLD.id });
  const all = readAll(fakeRig({ items: [item(OLD, "x"), item(NEW), item(RIVAL, "2026-11-23 05:02:00")] }));
  assert.equal(all.find((d) => d.id === OLD.id).replacedBy, NEW.id);
  assert.equal(all.find((d) => d.id === RIVAL.id).status, "retired");
});

// show after a read that stopped short: the decision prints, under a note that its status may be out of date; --json carries it too.
test("show after an incomplete read says its status may be out of date, in text and in --json", () => {
  const src = fileURLToPath(new URL("../../daemon/assets/plugins/openrig-core/skills/decisions/scripts/decisions.mjs", import.meta.url));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "decisions-show-"));
  try {
    // Every page is full (200 records), so the read stops at its page limit.
    const page = JSON.stringify(Array.from({ length: 200 }, (_, i) => ({ ...item(NOTES), streamSortKey: `k${i}` })));
    fs.writeFileSync(path.join(tmp, "page.json"), page);
    const fake = path.join(tmp, "rig");
    fs.writeFileSync(fake, `#!/bin/sh\ncat "${path.join(tmp, "page.json")}"\n`, { mode: 0o755 });
    const env = { ...process.env, RIG_BIN: fake };
    const out = execFileSync(process.execPath, [src, "show", NOTES.id], { encoding: "utf8", env });
    assert.match(out, /^Incomplete: its status may be out of date\.\n- Only the first 10000 decision records were read/);
    assert.match(out, /v0\.4 release notes: publish/);
    const j = JSON.parse(execFileSync(process.execPath, [src, "show", NOTES.id, "--json"], { encoding: "utf8", env }));
    assert.equal(j.id, NOTES.id); assert.equal(j.incomplete.length, 1);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

// A Standing decision linked to a row (made or cited there) is that work's own only where its area covers the work; a row with no area
// tag keeps it, so an unknown area never hides it.
test("a Standing decision linked to a row outside its area isn't that work's own; a row with no area keeps it", () => {
  const ELSE = rec({ id: "decision-20261123-0600-pages", title: "Pages: one file", scope: { project: "other" }, source: { qitemId: "qitem-here" } });
  const all = readAll(fakeRig({ items: [item(ELSE)] }));
  const w = (scope) => ({ row: "qitem-here", chain: ["qitem-here"], scope: { rig: "bakery", ...scope } });
  const [outside, untagged, inside] = forWork(all, [w({ project: "importer" }), w({}), w({ project: "other" })]);
  assert.deepEqual(outside.own.map((d) => d.id), []);
  assert.deepEqual(outside.area.map((d) => d.id), []);
  assert.deepEqual(untagged.own.map((d) => d.id), [ELSE.id]);
  assert.deepEqual(inside.own.map((d) => d.id), [ELSE.id]);
});

// A one-time network decision cited on a row (rig stream act <id> --work <row>) is that row's own only when the row is the network's:
// cited on another network's row, or one from no network, it isn't listed as decided for that work. The rig check holds here too.
test("a cited one-time network decision is listed only for that network's rows; a network decision naming a rig needs that rig", () => {
  const ONE = rec({ id: "decision-20261225-1003-refund-once", title: "Refund once", decision: "Refund order 1182", kind: "one-time", reason: null, words: null,
    scope: { network: "net_harbor" }, source: { network: "net_harbor", via: "chat", app: null } });
  const work = [
    { row: "qitem-net", chain: ["qitem-net"], scope: { network: "net_harbor", rig: "bakery" } },
    { row: "qitem-other", chain: ["qitem-other"], scope: { network: "net_other", rig: "bakery" } },
    { row: "qitem-own", chain: ["qitem-own"], scope: { project: "importer", rig: "bakery" } }];
  const cites = new Map([[ONE.id, new Set(["qitem-net", "qitem-other", "qitem-own"])]]);
  const out = forWork([{ ...ONE, status: "active" }], work, cites);
  assert.deepEqual(out.map((w) => w.own.map((d) => d.id)), [[ONE.id], [], []]);
  // A local one-time decision cited anywhere is unchanged.
  const LOCAL = rec({ id: "decision-20261225-1004-local", kind: "one-time" });
  assert.deepEqual(forWork([{ ...LOCAL, status: "active" }], work, new Map([[LOCAL.id, new Set(["qitem-own"])]])).map((w) => w.own.length), [0, 0, 1]);
  assert.equal(covers({ network: "net_harbor", project: "importer", rig: "greystone" }, { network: "net_harbor", project: "importer", rig: "bakery" }), false);
  assert.equal(covers({ network: "net_harbor", project: "importer", rig: "greystone" }, { network: "net_harbor", project: "importer", rig: "greystone" }), true);
});
