// Needs you's order has to make sense at a glance, and the list has to say how fresh it is. The list was ordered by how many rows each card holds up, then oldest first, and
// nothing said so; each card showed one bare age; the list's read time was in UTC.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { waitingGroups } from "../web/places/needs/index.mjs";

const src = readFileSync(new URL("../server/places/needs.mjs", import.meta.url), "utf8");
const sortSrc = src.slice(src.indexOf("const sortWaiting"), src.indexOf("\n\n", src.indexOf("const sortWaiting")));
const sortWaiting = new Function(`${sortSrc}; return sortWaiting;`)();

test("the server orders waiting items: what holds up other work first, then the rest, each newest first", () => {
  const at = (h) => new Date(Date.UTC(2026, 10, 23, h)).toISOString();
  const items = [{ id: "old-holds-2", holdsUp: 2, updatedAt: at(1) }, { id: "new-plain", holdsUp: 0, updatedAt: at(20) }, { id: "new-holds-1", holdsUp: 1, updatedAt: at(18) },
    { id: "old-plain", holdsUp: 0, updatedAt: at(2) }, { id: "mid-plain-urgent", holdsUp: 0, urgency: "high", updatedAt: at(10) }];
  assert.deepEqual(items.sort(sortWaiting).map((i) => i.id), ["new-holds-1", "old-holds-2", "mid-plain-urgent", "new-plain", "old-plain"]);
});

// Needs you sorts newest first by default, in the order the person chose; what holds up
// other work is said on the card and in the summary, no longer a group.
test("the page keeps the chosen order in one list, with no headings", () => {
  const h = (id, holdsUp = 0) => ({ id, holdsUp });
  assert.deepEqual(waitingGroups([h("b"), h("a", 2), h("c")]).map(([t, xs]) => [t, xs.map((x) => x.id)]),
    [[null, ["b", "a", "c"]]], "the order as given: a card that holds up work isn't lifted out of it");
  assert.deepEqual(waitingGroups([h("b"), h("d", 3)]).map(([t, xs]) => [t, xs.length]), [[null, 2]], "one group: no heading");
});
