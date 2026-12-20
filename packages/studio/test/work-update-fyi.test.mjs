// An update to a person, like dev-build's "Your winter-hours page is ready" (Core humanIntent "update", pending, to owner@external),
// is something to read, in Work as in Needs you (quietly under FYI, with no count): "For you · FYI", and never waiting on them anywhere.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { toItem } from "../server/places/lib/items.mjs";
import { derive, parseSpec, parseProof } from "../server/places/lib/planproof.mjs";

const row = (o = {}) => ({ qitemId: "qitem-20261208031520-0000000000000015", state: "pending", sourceSession: "dev-build@starter", destinationSession: "owner@external",
  summary: "Your winter-hours page is ready in ~/bakery/index.html", humanIntent: "update", tags: [], tsCreated: "2026-12-08T03:15:20Z", tsUpdated: "2026-12-08T03:15:20Z", ...o });
const who = { person: { entityId: "owner", name: "Owner" }, agents: new Set(["dev-build@starter"]), personAddresses: [], people: [] };

test("an update to you reads 'For you · FYI' and is marked fyi; an ask still reads 'Waiting on you'", () => {
  const u = toItem(row(), { who });
  assert.equal(u.stateWords, "For you · FYI"); assert.equal(u.fyi, true); assert.equal(u.assignee.kind, "you", "Needs you's FYI list still finds it as yours");
  const a = toItem(row({ humanIntent: "decision" }), { who });
  assert.equal(a.stateWords, "Waiting on you"); assert.equal(a.fyi, undefined);
});

test("Work's waiting-on-you checks leave fyi items out (counts, chips, tone, words)", () => {
  const src = (f) => fs.readFileSync(new URL(f, import.meta.url), "utf8");
  assert.ok(src("../server/places/work.mjs").includes('"needs-you": [...items, ...folded].filter((i) => i.assignee.kind === "you" && !i.fyi).length,'));
  assert.ok(src("../server/places/work.mjs").includes('needsYou: open.filter((i) => i.assignee?.kind === "you" && !i.fyi).length,'));
  assert.ok(src("../web/places/work/list.mjs").includes('const you = i?.assignee?.kind === "you" && !i.fyi && !!i.open,'));
  assert.ok(src("../web/places/work/index.mjs").includes('const stateTone = (i) => (i.assignee?.kind === "you" && !i.fyi && i.open ? "warn" :'));
});

test("a slice's Needs you leaves an update out; an area's open table doesn't colour it as waiting on you", () => {
  const items = [{ id: "u", title: "ready", open: true, state: "pending", assignee: { kind: "you" }, fyi: true }, { id: "q", title: "ask", open: true, state: "pending", assignee: { kind: "you" } }];
  assert.deepEqual(derive(parseSpec("# Slice\n\n## Requirements\n\n- R1: a thing\n"), parseProof(""), items).needsYou.map((i) => i.id), ["q"]);
  const src = fs.readFileSync(new URL("../web/places/work/services.mjs", import.meta.url), "utf8");
  assert.ok(src.includes('stateChipOf({ ...i, kind: i.assignee?.kind === "you" && !i.fyi ? "you" : "" })'));
});
