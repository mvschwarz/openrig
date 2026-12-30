// A mission's or service's "How it runs" documents (Notes, Spec, Policy…) open beside the page in the one drawer, never leaving it;
// the card keeps its Files link, so a new tab or window still opens Files, and the drawer's head says "Open in Files".
import test from "node:test"; import assert from "node:assert/strict";
import { peekDoc } from "../web/places/work/services.mjs";

const click = (o = {}) => { const e = { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, prevented: false, ...o };
  e.preventDefault = () => { e.prevented = true; }; return e; };
const FILE = { root: "work", path: "opal-team/missions/first-win/NOTES.md" };

test("a plain click reads the document in the drawer, on the same page", () => {
  const seen = []; const e = click();
  peekDoc(e, FILE, { peek: (t) => seen.push(t) });
  assert.equal(e.prevented, true); assert.deepEqual(seen, [{ file: FILE }]);
});
test("a new-tab or window click, another button, or no drawer follows the card's Files link", () => {
  for (const o of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
    const seen = []; const e = click(o); peekDoc(e, FILE, { peek: (t) => seen.push(t) });
    assert.equal(e.prevented, false, JSON.stringify(o)); assert.deepEqual(seen, []);
  }
  const e = click(); peekDoc(e, FILE, {}); assert.equal(e.prevented, false, "no ctx.peek: the link");
});
test("the card keeps its Files link and the drawer's head says Open in Files away from Files", async () => {
  const fs = await import("node:fs");
  const svc = fs.readFileSync(new URL("../web/places/work/services.mjs", import.meta.url), "utf8");
  assert.match(svc, /<a class="wdoc" href="\$\{ctx\.href\(\{ file: d\.file \}\)\}" data-doc-peek @click=/);
  const app = fs.readFileSync(new URL("../web/shell/app.mjs", import.meta.url), "utf8");
  assert.match(app, /\[away \? "filesHref" : "fullHref"\]: href\(\{ file: peek\.file \}\)/);
});
