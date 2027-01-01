// Two rigs on one machine may each have a pod of the same name. Each team's posts, daily window, versions and reminder are its own: every
// team's id names its rig and pod (and its machine when it's on another), in an encoding no two teams share, and a post from before
// (under the pod alone) still counts as the team's only when its writer is in that rig. Names are invented.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadPress, fileNext, renderPost, recordDaily, unpostedSince } from "../../daemon/assets/plugins/openrig-core/skills/digests/scripts/press-pieces.mjs";
import { teamIdOf, legacyIdsOf, legacyOf, isTeams, reminder, WHOLE_RIG } from "../../daemon/assets/plugins/openrig-core/skills/digests/scripts/digests.mjs";

const STUDIO_DIR = process.env.OPENRIG_STUDIO_UI_DIR || fileURLToPath(new URL("..", import.meta.url));
const press = await loadPress(STUDIO_DIR);
const skip = press ? false : "needs OPENRIG_STUDIO_UI_DIR with server/places/lib/press.mjs";
const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;
const H = 3600000, iso = (ms) => new Date(ms).toISOString();
const tmp = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "team-ids-")); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

test("a team's id names its rig and pod; teams a dash-joined id confused stay apart; every id is a post id", () => {
  assert.equal(teamIdOf({ pod: "dev", rig: "orchard" }), "orchard--dev");
  assert.equal(teamIdOf({ pod: "dev", rig: "orchard", host: "vm1" }), "vm1--orchard--dev");
  assert.equal(teamIdOf({ pod: WHOLE_RIG, rig: "orchard" }), "orchard---rig");
  assert.equal(teamIdOf({ pod: "dev" }), "dev", "a team whose rig isn't known keeps its pod alone");
  const teams = [
    { pod: "dev", rig: "orchard" }, { pod: "dev", rig: "mill" },                       // the same pod in two rigs
    { pod: "c", rig: "a-b" }, { pod: "b-c", rig: "a" },                                // a-b-c, either way, before
    { pod: "crew", rig: "far", host: "vm1" }, { pod: "far-crew", rig: "vm1" },          // vm1-far-crew, either way, before
    { pod: WHOLE_RIG, rig: "mill" }, { pod: "mill", rig: "rig" }, { pod: "rig", rig: "mill" },
    { pod: "Dev", rig: "orchard" }, { pod: "dev.2", rig: "orchard" }, { pod: "dev_2", rig: "orchard" },   // not in a post id's letters
    { pod: "p".repeat(40), rig: "r".repeat(40) }, { pod: "p".repeat(40), rig: "r".repeat(41) },             // over 64
  ];
  const ids = teams.map(teamIdOf);
  assert.equal(new Set(ids).size, ids.length, JSON.stringify(ids));
  for (const id of ids) assert.match(id, SLUG);
  assert.match(teamIdOf({ pod: "Dev", rig: "orchard" }), /^orchard-dev----[0-9a-f]{8}$/, "readable, then a hash of the whole name");
});

test("the ids a team had before: its pod alone for the writer's own rig, the dash-joined one for another's", () => {
  assert.deepEqual(legacyIdsOf({ pod: "dev", rig: "orchard" }, { own: true }), ["dev"]);
  assert.deepEqual(legacyIdsOf({ pod: "dev", rig: "orchard", host: "vm1" }), ["vm1-orchard-dev"]);
  assert.deepEqual(legacyIdsOf({ pod: WHOLE_RIG, rig: "mill" }), ["rig-mill"]);
  assert.deepEqual(legacyIdsOf({ pod: "dev" }, { own: true }), [], "no rig: the id is the old one");
  assert.deepEqual(legacyOf({ pod: "dev", rig: "orchard" }, true), [{ id: "dev", rig: "orchard" }]);
  const legacy = legacyOf({ pod: "dev", rig: "orchard" }, true);
  assert.equal(isTeams({ slug: "dev", author: "lead@orchard" }, "orchard--dev", legacy), true);
  assert.equal(isTeams({ slug: "dev", author: "lead@mill" }, "orchard--dev", legacy), false, "the mill's dev team's old post isn't the orchard's");
  assert.equal(isTeams({ slug: "orchard--dev", author: "anyone@x" }, "orchard--dev", legacy), true);
});

function post(dir, { slug, at, author, records, daily }) {
  const date = iso(at).slice(0, 10);
  const got = fileNext(dir, { kind: "post", date, slug }, renderPost({ kind: "post", id: slug, date, team: slug, author, title: `${slug} at ${iso(at)}`, summary: "Done.",
    lines: [{ who: author, what: "Did it.", links: [] }] }, { press, at: new Date(at) }), press);
  assert.ok(got.file, JSON.stringify(got));
  if (daily) assert.ok(recordDaily(records, got.rel, { team: slug, since: iso(daily.since), until: iso(daily.until) }));
  return got;
}

test("a team's window carries on from its post under the pod alone, only where that post's writer is in the team's rig", { skip }, (t) => {
  const dir = tmp(t), pressDir = path.join(dir, "press"), records = path.join(dir, "records");
  const now = Date.parse("2026-12-08T05:00:00Z"), evening = Date.parse("2026-12-07T22:00:00Z"), later = Date.parse("2026-12-07T23:00:00Z");
  // Before: the orchard's dev lead posted as "dev" at 22:00; the mill's dev lead posted as "dev" too (the same id), at 23:00.
  post(pressDir, { slug: "dev", at: evening, author: "dev-lead@orchard", records, daily: { since: evening - 24 * H, until: evening } });
  post(pressDir, { slug: "dev", at: later, author: "dev-lead@mill", records, daily: { since: later - 24 * H, until: later } });
  const of = (rig) => unpostedSince(pressDir, { team: teamIdOf({ pod: "dev", rig }), now, timeZone: "UTC", records, legacy: legacyOf({ pod: "dev", rig }, true) }, press);
  assert.equal(iso(of("orchard").since), iso(evening), "the orchard's own post, though the mill's came later under the same id");
  assert.equal(iso(of("mill").since), iso(later));
  assert.equal(iso(of("quarry").since), iso(now - 24 * H), "a rig that never posted starts at the last 24 hours");
  // After: the orchard writes under its new id; its window follows that, and the old files are all still there.
  post(pressDir, { slug: "orchard--dev", at: now, author: "dev-lead@orchard", records, daily: { since: evening, until: now } });
  assert.equal(iso(unpostedSince(pressDir, { team: "orchard--dev", now: now + H, timeZone: "UTC", records, legacy: legacyOf({ pod: "dev", rig: "orchard" }, true) }, press).since), iso(now));
  assert.deepEqual(fs.readdirSync(path.join(pressDir, "2026-12-07", "posts")).sort(), ["dev.md", "dev.r2.md"], "the posts from before are kept, versions and all");
});

test("each rig's post reminder has its own spec file, named by its lead's rig and its pod; another rig's team keeps its whole name", () => {
  const a = reminder({ kind: "post", name: "dev", lead: "dev-lead@orchard", me: "dev-lead@orchard", specDir: "/specs" });
  const b = reminder({ kind: "post", name: "dev", lead: "dev-lead@mill", me: "dev-lead@mill", specDir: "/specs" });
  assert.equal(a.spec, "/specs/post-orchard--dev.yaml"); assert.equal(b.spec, "/specs/post-mill--dev.yaml");
  assert.match(a.yaml, /draft post --pod dev, write each line/, "the command still names the pod alone: its lead's rig is its own, and existing reminders still match");
  const far = reminder({ kind: "post", name: "dev", team: { pod: "dev", rig: "far", host: "vm1" }, lead: "writer@orchard", me: "writer@orchard", specDir: "/specs" });
  assert.equal(far.spec, "/specs/post-vm1--far--dev.yaml");
});
