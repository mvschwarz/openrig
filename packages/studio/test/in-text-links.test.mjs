// WCAG 1.4.1 (review): a link or text button inside running text has a non-colour cue. Colour alone can't carry it here: Studio's links
// are ink, and ink beside the muted words of a sentence is about 1.6:1 (beside ink words, 1:1). So an in-text link is the kit's
// underlined .or-link (or Studio's underlined .lnkin), or it ends with the "→" arrow. Standalone links and nav don't need one.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const root = new URL("../", import.meta.url).pathname;
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? (e.name === "vendor" ? [] : walk(path.join(d, e.name))) : e.name.endsWith(".mjs") ? [path.join(d, e.name)] : []);
const sources = [...walk(path.join(root, "web/shell")), ...walk(path.join(root, "web/places"))].filter((f) => !f.endsWith("openrig-shell.mjs"));
const css = (p) => fs.readFileSync(path.join(root, p), "utf8");

test("a standalone-style .lnk right after a sentence's punctuation always carries the arrow; otherwise it is .or-link", () => {
  const found = [];
  for (const f of sources) {
    const s = fs.readFileSync(f, "utf8");
    for (const m of s.matchAll(/[.:?·]\s<(a|button) class="(lnk[^"]*)"[^>]*>([\s\S]*?)<\/\1>/g)) {
      if (m[2].split(/\s+/).includes("lnkin")) continue;   // underlined everywhere
      const words = m[3].replace(/<[^>]*>/g, "").trim();
      if (!/→\s*$/.test(words)) found.push(`${path.relative(root, f)}: ${words.slice(0, 60)}`);
    }
  }
  assert.deepEqual(found, [], "an in-text link without a non-colour cue");
});

test("the in-text links and text buttons found by review use the underlined .or-link", () => {
  const src = (p) => fs.readFileSync(path.join(root, p), "utf8");
  const want = [
    ["web/shell/app.mjs", /There's nothing at this address\. <a class="or-link"/],
    ["web/places/files/index.mjs", /Showing the start of this file\.\$\{mr \? "" : html` <a class="or-link"/],   // the link only for this machine's own files
    ["web/places/apps/index.mjs", /Blank, or asking you to sign in\? <a class="or-link"/],
    ["web/places/work/plan.mjs", /Planned from: <a class="or-link"/], ["web/places/work/plan.mjs", /Deferred: \$\{s\.proofFile \? html`<a class="or-link"/],
    ["web/places/work/plan.mjs", /<p>Result: <a class="or-link"/], ["web/places/work/plan.mjs", /fileLink\(ctx, dl\.file, "Open it", "or-link"\)/],
    ["web/places/work/plan.mjs", /\$\{whoHtml\(o\.assignee, named\)\}: <a class="or-link"/],
    ["web/places/work/view.mjs", /<a class="or-link" href="\$\{u\}" target="_blank"/], ["web/places/work/view.mjs", /· <button class="or-link" type="button" data-wk-order>/],
    ["web/places/work/services.mjs", /Part of <b><a class="or-link"/],
    ["web/places/needs/index.mjs", /<button class="or-link" type="button" data-resend=/], ["web/places/needs/index.mjs", /\$\{n\.why\} <button class="or-link" type="button" data-check=/],
    ["web/shell/markdown.mjs", /<a class="lnkin" href="\$\{esc\(resolved\.external\)\}"/],
  ];
  for (const [file, re] of want) assert.match(src(file), re, file);
  assert.equal((src("web/places/work/plan.mjs").match(/Planned from: <a class="or-link"/g) ?? []).length, 3);
  assert.doesNotMatch(src("web/places/work/plan.mjs"), /if \(l\.(url|file|item)\) return `<a class="lnk"/, "a note's links sit inside its words");
});

test("the underlines hold in Studio's CSS: .lnkin everywhere, the reference chip at rest, and nothing overrides the kit's .or-link", () => {
  const studio = css("web/shell/studio.css"), home = css("web/places/home/home.css"), kit = css("web/kit/components.css");
  assert.match(studio, /(^|\n)\.lnkin\{[^}]*text-decoration:underline/);
  // Home's reference links are ink and take the kit's underlined .or-link (orange is only for actions).
  for (const s of [studio, home]) { assert.match(s, /\.refl\{[^}]*color:var\(--ink\)/); assert.doesNotMatch(s, /\.refl\{[^}]*(accent|text-decoration:none)/); }
  assert.match(fs.readFileSync(path.join(root, "web/places/home/older.mjs"), "utf8"), /<a class="refl or-link" href=/);   // an older edition's item mention
  assert.doesNotMatch(studio, /\.or-link/, "Studio leaves the kit's in-text link alone");
  assert.match(kit, /\.or-link, :where\([^)]*\) a:not\(\[class\]\) \{[^}]*text-decoration: underline;[^}]*text-underline-offset: 3px/);
  assert.match(kit, /\.or-link:hover[^{]*\{ color: var\(--or-muted\); \}/, "hover changes colour; the underline stays");
});

test("orange is only for actions: links and markers that aren't actions are ink", () => {
  const studio = css("web/shell/studio.css"), work = css("web/places/work/work.css"), services = css("web/places/work/services.css");
  const rule = (src, sel) => { const i = src.indexOf(sel + "{"); assert.ok(i >= 0, sel); return src.slice(i, src.indexOf("}", i)); };
  for (const sel of [".refl", ".refc", ".about", '.st2[aria-selected="true"]', ".opt .rec", ".v2-state.waiting"])   // .v2-gseat went with the kit's graph (1.9.0)
    assert.doesNotMatch(rule(studio, sel), /accent/, sel);
  assert.doesNotMatch(rule(work, ".loop .you"), /accent/); assert.doesNotMatch(work, /\.loop \.nw\{color:var\(--accent\)/);
  assert.doesNotMatch(rule(services, ".wask"), /accent/);
  const src = (p) => fs.readFileSync(path.join(root, p), "utf8");
  assert.doesNotMatch(src("web/places/work/plan.mjs"), /style="color:\$?\{?[^"]*var\(--accent\)/, "Work's notes and labels");
  // The terminal tab's own code (its typing line) keeps the accent; found by its function, never by line numbers.
  // Exported or not (it may be exported for its own test).
  // v2: the Work tab is its own module (agent-work.mjs), so the terminal's code runs up to the network agents' section.
  const agentsSrc = src("web/places/agents/index.mjs"), termAt = agentsSrc.search(/\n(?:export )?async function terminal\(/), termEnd = agentsSrc.indexOf("\n// ---------- network agents");
  assert.ok(termAt > 0 && termEnd > termAt, "the terminal tab's code is found");
  assert.doesNotMatch(agentsSrc.slice(0, termAt) + agentsSrc.slice(termEnd), /var\(--accent\)/, "the agent page outside the terminal code");
  for (const f of ["agent-page.mjs", "agent-work.mjs", "knows.mjs"]) assert.doesNotMatch(src(`web/places/agents/${f}`), /var\(--accent\)/, f);
  // Actions keep it: the primary button (the Wall's new-item button went with the Wall).
  assert.match(studio, /\.btn\.pri\{background:var\(--accent\)/);
});

test("checked controls are ink and 'waiting on you' is the kit's wait colour; the unused mockup rules are gone", () => {
  const studio = css("web/shell/studio.css"), services = css("web/places/work/services.css");
  const rule = (src, sel) => { const i = src.indexOf(sel + "{"); assert.ok(i >= 0, sel); return src.slice(i, src.indexOf("}", i)); };
  for (const sel of ['.opt[aria-pressed="true"]', '.opt[aria-pressed="true"] .radio::after', ".ck .bx", '.track[aria-checked="true"] .bx'])
    { const r = rule(studio, sel); assert.doesNotMatch(r, /var\(--accent\)/, sel); assert.match(r, /var\(--ink\)/, sel); }
  for (const sel of ["[slot=tools] .badge", ".dot.hot", ".chip.hot", ".tn .c.hot", ".summary .n.hot"])
    { const r = rule(studio, sel); assert.doesNotMatch(r, /var\(--accent\)|--accent-edge/, sel); assert.match(r, /var\(--wait\)/, sel); }
  assert.match(rule(services, ".wsum b.hot"), /var\(--wait\)/);
  // What still uses the accent: actions, the logo, focus rings, and the terminal's typing line beside another author's open change.
  const left = [...studio.matchAll(/([^{}\n]+)\{[^}]*var\(--accent\)/g)].map((m) => m[1].trim());
  assert.deepEqual(left, [".term .in", ".btn.pri", ".md-table:focus-visible"]);
  for (const dead of ["mockbar", "picker", "etab", "phonebar", "ptop", "stp", "stepper", "pal", "ev2"]) assert.doesNotMatch(studio, new RegExp(`\\.${dead}(?![\\w-])`), dead);
  const kit = css("web/kit/components.css");
  assert.match(kit, /input\.or-check, :where\(\.or-form\) input:is\(\[type="checkbox"\], \[type="radio"\]\) \{ accent-color: var\(--or-text\); \}/);
  assert.ok(css("web/kit/reference.html").includes('<input class="or-check" type="checkbox" checked>'));
});
