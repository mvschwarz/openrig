// The kit's one way to say a view is waiting on a read, so nobody takes it for broken and leaves the page:
// a calm mark at once, what it waits on after a few seconds, that it's still waiting
// after longer, a failed read with one Retry. Pure strings; the reveals are CSS delays; reduced motion holds the dots still.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { waiting, waitFailed, WAIT, WAIT_WORDS } from "../web/kit/waiting.mjs";

test("waiting(): the mark at once, what it waits on, then that it's still waiting; a live status, escaped words", () => {
  const h = waiting("Reading your Mac mini…");
  assert.match(h, /^<div class="or-wait" role="status" aria-live="polite"><span class="or-wait-mark" aria-hidden="true"><i><\/i><i><\/i><i><\/i><\/span>/);
  assert.match(h, /<span class="or-wait-what">Reading your Mac mini…<\/span><span class="or-wait-long">Still waiting\. It may be slow, or out of reach right now\.<\/span><\/div>$/);
  assert.match(waiting("<b>x</b>"), /&lt;b&gt;x&lt;\/b&gt;/, "the caller's words are text, never markup");
  assert.match(waiting("Reading…", { long: "Still reading the network." }), /or-wait-long">Still reading the network\.</);
});

test("waitFailed(): why, and one Retry carrying the caller's data attribute (never anything else)", () => {
  assert.equal(waitFailed("Your Mac mini couldn't be reached.", { attr: "data-retry-read", value: "m1" }),
    '<div class="or-wait" data-failed role="alert"><span class="or-wait-why">Your Mac mini couldn&#39;t be reached.</span><button class="or-btn small" type="button" data-retry-read="m1">Retry</button></div>');
  assert.match(waitFailed("x", { attr: "onclick" }), /<button class="or-btn small" type="button" data-retry="">/, "only a data-* attribute");
  assert.equal(WAIT_WORDS.retry, "Retry");
});

test("the CSS reveals at WAIT's delays, holds the dots still for reduced motion, and the kit release carries it", () => {
  const css = fs.readFileSync(new URL("../web/kit/components.css", import.meta.url), "utf8");
  assert.equal(WAIT.slowMs, 2500); assert.equal(WAIT.longMs, 15000);
  assert.match(css, /\.or-wait-what \{ animation-delay: 2\.5s; \}/);
  assert.match(css, /\.or-wait-long \{ flex-basis: 100%; visibility: hidden; animation-delay: 15s; \}/,
    "the long line is out of the accessibility tree until it shows, so a screen reader never hears it early");
  assert.match(css, /@keyframes or-wait-show \{ to \{ opacity: 1; visibility: visible; \} \}/, "the same reveal makes it visible, and heard, at 15 s");
  assert.doesNotMatch(css, /\.or-wait-what \{[^}]*visibility/, "the what-words stay readable from the first moment");
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\n  \.or-wait-mark i \{ animation: none; opacity: \.5; \}/);
  const rel = JSON.parse(fs.readFileSync(new URL("../web/kit/release.json", import.meta.url), "utf8"));
  assert.ok(JSON.stringify(rel).includes("waiting.mjs"), "waiting.mjs is in the release manifest");
});

test("the slow places use it: Work, Agents (the list, a machine's group, a conversation, another machine's), Needs you, Files, Accounts", () => {
  const read = (p) => fs.readFileSync(new URL(`../web/places/${p}`, import.meta.url), "utf8");
  assert.match(read("work/index.mjs"), /waiting\("Reading the work on your machines…"\)/);
  assert.match(read("agents/machines.mjs"), /trusted\(waiting\(MWORDS\.reading\(m\.name \|\| "this machine"\)\)\)/, "a machine's group names the machine");
  assert.match(read("agents/views.mjs"), /trusted\(waiting\(VWORDS\.reading\)\)/);
  assert.match(read("agents/index.mjs"), /trusted\(waiting\(api\.reading \?\? `Reading \$\{a\.name\}'s conversation…`\)\)/);
  assert.match(read("agents/machine-seat.mjs"), /reading: `Reading \$\{who\.agent\}'s conversation on \$\{who\.machineName \?\? who\.machine\}…`/, "another machine's: named");
  for (const p of ["needs/index.mjs", "files/index.mjs", "accounts/index.mjs"]) assert.match(read(p), /trusted\(waiting\(/, p);
});

// The kit's 1.35.3 fix, as the kit's home Studio has it: a busy Add a location card has room for one line, so the waiting mark's 15 s line
// (.or-wait-long) is left out there instead of spilling out of the card; the moving mark still says it's checking.
test("Add a location's busy card leaves the waiting mark's 15 s line out (it can't fit the card's one line)", () => {
  const studio = fs.readFileSync(new URL("../web/shell/studio.css", import.meta.url), "utf8");
  assert.match(studio, /\.ad-act \.or-wait-long\{display:none\}/);
});

// The kit's keyboard state (1.36.0): while an on-screen keyboard is up on a phone the bottom bar isn't drawn, so Studio's frame drops the room
// it keeps for that bar too, and the page (a conversation's box) gets the space back. With the bar showing, the room stays.
// Checked as the cascade has it, not by one selector's spelling: a page rule on ::part(frame) beats the kit's own shadow rule whatever its
// specificity, so with the keyboard up no studio.css rule that matches the frame may set its bottom padding (the kit's gap then stands).
test("on a phone, Studio's frame keeps the bottom bar's room only while the bar is drawn, not while the keyboard is up", () => {
  const studio = fs.readFileSync(new URL("../web/shell/studio.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  // Every studio.css rule that sets the frame's bottom padding, with the attributes its selector needs and refuses.
  const rules = [];
  for (const [, sels, body] of studio.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const decl = [...body.matchAll(/(?:^|;)\s*(padding-bottom|padding|padding-block|padding-block-end)\s*:\s*([^;]+)/g)];
    if (!decl.length) continue;
    for (const sel of sels.split(",").map((x) => x.trim()).filter((x) => x.includes("::part(frame)"))) {
      const m = /^#studio > openrig-shell((?:\[[a-z-]+\]|:not\(\[[a-z-]+\]\))*)::part\(frame\)$/.exec(sel);
      assert.ok(m, `a frame padding rule this test can read: ${sel}`);
      const need = [...m[1].matchAll(/(?<!not\()\[([a-z-]+)\]/g)].map((x) => x[1]), refuse = [...m[1].matchAll(/:not\(\[([a-z-]+)\]\)/g)].map((x) => x[1]);
      rules.push({ sel, need, refuse, value: decl.at(-1)[2].trim(), spec: need.length + refuse.length });
    }
  }
  // The winner for one state of the shell's attributes: the most specific matching rule, then the later one; none means the kit's own rule.
  const effective = (attrs) => rules.filter((r) => r.need.every((a) => attrs.includes(a)) && !r.refuse.some((a) => attrs.includes(a)))
    .reduce((w, r) => (!w || r.spec >= w.spec ? r : w), null)?.value ?? "the kit's own";
  assert.equal(effective(["narrow"]), "calc(72px + env(safe-area-inset-bottom, 0px))", "the bar showing: its room stays");
  assert.equal(effective(["narrow", "keyboard"]), "the kit's own", "the keyboard up: nothing in studio.css sets the frame's bottom padding");
  assert.equal(effective([]), "0", "wide: no bottom padding, as before");
});
