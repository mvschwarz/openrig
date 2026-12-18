// A day with nothing published is a fact, never a silent skip. Between the first and
// the newest day that has anything, a run of empty days is one greyed, unopenable row in the day list ("5–7 Dec · nothing published"), split
// where the groups split, and one step in "Read these days" ("Nothing was published from 5 to 7 Dec."). Never before the first day.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readPress, emptyRuns, runLabel, _resetPressCache } from "../server/places/lib/press-read.mjs";
import { spineTpl, drillTpl, PWORDS, shortDay, fromTo, _resetHome } from "../web/places/home/index.mjs";
import { stepperTpl } from "../web/places/home/find.mjs";
import { toHtml } from "./browser/tpl-string.mjs";

const dirs = [];
test.afterEach(() => { _resetPressCache?.(); _resetHome?.(); for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const ctx = { href: () => "/", lead: "" };
function pressWith(days) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "press-nothing-")); dirs.push(root);
  for (const d of days) {
    const dir = path.join(root, "project", "press", d, "posts"); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "team.md"), `---\nkind: post\ndate: ${d}\nauthor: lead@team\ntitle: The team on ${d}\nat: ${d}T18:00:00Z\n---\nA line.\n`);
  }
  return { roots: { work: root } };
}

test("runs: only between the first and the newest day, consecutive days folded, split where the day list's groups split", () => {
  // Today Mon 7 Dec 2026: this week starts today; last week is 30 Nov to 6 Dec.
  assert.deepEqual(emptyRuns(["2026-12-01", "2026-12-04", "2026-12-05", "2026-12-07"], "2026-12-07").map((x) => [x.from, x.to]), [["2026-12-02", "2026-12-03"], ["2026-12-06", "2026-12-06"]]);
  assert.deepEqual(emptyRuns(["2026-11-27", "2026-12-03"], "2026-12-07").map((x) => [x.from, x.to, x.key]), [["2026-11-28", "2026-11-29", "2026-11"], ["2026-11-30", "2026-12-02", "lastweek"]]);
  assert.deepEqual(emptyRuns(["2026-12-05"], "2026-12-07"), [], "one day: nothing before it, nothing after");
  assert.deepEqual(emptyRuns(["2026-12-04", "2026-12-05"], "2026-12-07"), [], "no gap, no run; days after the newest aren't empty days");
  assert.equal(runLabel("2026-12-05", "2026-12-07", "2026-12-07"), "5–7 Dec");
  assert.equal(runLabel("2026-11-30", "2026-12-02", "2026-12-07"), "30 Nov–2 Dec");
  assert.equal(runLabel("2026-12-05", "2026-12-05", "2026-12-07"), "5 Dec");
});

test("the day list: a run with nothing published is one greyed row, not a link, among the days, newest first", () => {
  const p = { ok: true, ...readPress(pressWith(["2026-12-01", "2026-12-04", "2026-12-07"]), { today: "2026-12-07", want: ["lastweek"] }) };
  const last = p.groups.find((g) => g.key === "lastweek");
  assert.deepEqual(last.days.map((d) => [d.date, d.empty === true]), [["2026-12-05", true], ["2026-12-04", false], ["2026-12-02", true], ["2026-12-01", false]]);
  assert.deepEqual(last.days.filter((d) => d.empty).map((d) => [d.date, d.to, d.label]), [["2026-12-05", "2026-12-06", "5–6 Dec"], ["2026-12-02", "2026-12-03", "2–3 Dec"]]);
  const h = toHtml(spineTpl(p, { date: "2026-12-04" }, ctx, new Map()));
  assert.match(h, /<span class="or-tree-item press-nothing" aria-disabled="true"><span class="or-tree-label">5–6 Dec<span class="or-tree-sub"> · nothing published<\/span>/);
  assert.doesNotMatch(h, /href="\/home\/2026-12-05"/, "an empty day is never a link");
  // On a phone, the day list says the same.
  const phone = toHtml(drillTpl({ ...p, groups: p.groups.map((g) => (g.key === "lastweek" ? g : g)) }, { show: "lastweek" }, new Map()));
  assert.match(phone, /2–3 Dec<span class="or-tree-sub"> · nothing published/);
});

test("Read these days: a run is one step, its words in the main area, and Next goes on to the next day", () => {
  assert.equal(PWORDS.nothingOn("2026-12-05"), `Nothing was published on ${shortDay("2026-12-05")}.`);
  assert.equal(PWORDS.nothingOn("2026-12-05", "2026-12-07"), `Nothing was published from ${fromTo("2026-12-05", "2026-12-07")}.`);
  assert.equal(fromTo("2026-12-05", "2026-12-07").replace(/ \d{4}$/, ""), "5 to 7 Dec");
  assert.equal(fromTo("2026-11-30", "2026-12-02").replace(/ \d{4}$/, ""), "30 Nov to 2 Dec");
  const dates = [{ date: "2026-12-01", label: "Tue 1 Dec" }, { date: "2026-12-02", label: "2–3 Dec" }, { date: "2026-12-04", label: "Fri 4 Dec" }];
  const h = toHtml(stepperTpl({ dates, cur: "2026-12-02", read: "2026-12-01", needs: 2, hrefFor: (r) => `/home/${r.date}?read=${r.read}`, stopHref: "/home" }));
  assert.match(h, /aria-current="step"[^>]*>2–3 Dec/);
  assert.match(h, /press-next" href="\/home\/2026-12-04\?read=2026-12-01"/, "Next goes on to the next published day");
});

test("on a phone the destination sits by Stop and Next, so it's never off screen; on a computer it's the strip's last step (home.css)", () => {
  const dates = [{ date: "2026-12-04", label: "Fri 4 Dec" }, { date: "2026-12-05", label: "Sat 5 Dec" }, { date: "2026-12-06", label: "Sun 6 Dec" }];
  const h = toHtml(stepperTpl({ dates, cur: "2026-12-04", read: "2026-12-04", needs: 3, hrefFor: (r) => `/home/${r.date}`, stopHref: "/home" }));
  assert.match(h, /<span class="press-stepacts">.*<a class="or-act press-now-act" href="\/needs">Now · Needs you, 3 waiting<\/a><\/span>/s);
  assert.match(h, /<li class="press-step press-now"><a href="\/needs">Now · Needs you, 3 waiting<\/a><\/li>/);
  const css = fs.readFileSync(new URL("../web/places/home/home.css", import.meta.url), "utf8");
  assert.match(css, /\.press-now-act\{display:none\}/);
  assert.match(css, /openrig-shell\[narrow\] \.press-now-act\{display:inline-flex/);
  assert.match(css, /openrig-shell\[narrow\] \.press-steps ol \.press-now\{display:none\}/);
});

test("a run whose group has no published day still gets its group: Last week, a whole month", () => {
  const p = readPress(pressWith(["2026-09-30", "2026-11-02", "2026-11-20", "2026-12-07"]), { today: "2026-12-07" });
  const g = (k) => p.groups.find((x) => x.key === k);
  assert.deepEqual(g("lastweek")?.days.map((d) => [d.label, d.empty === true]), [["30 Nov–6 Dec", true]]);
  assert.equal(g("lastweek").label, "Last week");
  assert.deepEqual(g("2026-10")?.days.map((d) => [d.label, d.empty === true]), [["1–31 Oct", true]]);
  assert.deepEqual(p.groups.map((x) => x.key), ["today", "lastweek", "2026-11", "2026-10", "2026-09"], "in the day list's order");
});
