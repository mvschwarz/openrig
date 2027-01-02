// Work › Decisions as a person meets it. The kit's list (newest first, "Decided by
// <name> · <day>", day first), the selected decision (chips, its id, why, where it came from, and Cited in), the filter, Change and
// Retire, and what must never show (markup as markup). Through the Work place itself, so its routes and the Views entry are tested too.
import work from "/web/places/work/index.mjs";
import { WORDS } from "/web/places/work/decisions.mjs";

const XSS = "<img src=x onerror=alert(1)>";
const $ = (sel, root = document) => root.querySelector(sel), $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const wait = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const main = () => $("#main"), side = () => $("#side");
const text = (el) => (el?.textContent ?? "").replace(/\s+/g, " ").trim();
const clone = (v) => JSON.parse(JSON.stringify(v));
const href = (t) => (t.work ? work.href(t.work) : t.agent ? `/agents/${t.agent}` : "/");

function makeCtx(answer) {
  const ctx = { reads: [], posts: [], went: [], href, go: (to) => ctx.went.push(to), lead: null, has: () => false, refreshSidebar: () => {} };
  ctx.api = (path, init) => {
    if (init?.method === "POST") { ctx.posts.push({ path, body: init.body }); return Promise.resolve(answer(path, init.body)); }
    ctx.reads.push(path); return Promise.resolve(answer(path));
  };
  return ctx;
}

window.harness = {};
window.harness.run = async () => {
  const out = [], check = (name, ok, detail = "") => out.push({ name, ok: !!ok, detail: String(detail) });
  const F = await (await fetch("/test/fixtures/decisions-api.json")).json();
  const ctrl = new AbortController();
  const fixtures = (over = {}) => (path, body) => {
    if (over[path] !== undefined) return typeof over[path] === "function" ? over[path](body) : over[path];
    if (path === "/api/places/decisions/") return { ...clone(F.list), viewKey: "maya" };
    // Work's count reads the light form (no actions reads): the number of active decisions only.
    if (path === "/api/places/decisions/?light=1") return { ok: true, active: F.list.decisions.filter((d) => d.status === "active").length };
    if (path.startsWith("/api/places/decisions/decision-")) {
      const id = decodeURIComponent(path.split("/")[4]);
      const d = F.list.decisions.find((x) => x.id === id);
      if (id === F.detail.decision.id) return clone(F.detail);
      return d ? { ok: true, decision: { ...clone(d), history: [d], citedIn: [] } } : { ok: false, why: "That decision isn't here." };
    }
    if (path.startsWith("/api/places/work/")) return { ok: true, tree: { views: {}, workstreams: [], projects: [], agents: [] }, projects: [] };
    return { ok: false, status: 404 };
  };

  // 1. Work's Views list Decisions, after In flight (and Needs you, when it holds something) and before Done, with the count of active ones.
  let ctx = makeCtx(fixtures());
  await work.sidebar(side(), { view: "decisions" }, ctx, ctrl.signal); await wait(30);
  const views = $$("#side .or-tree a.or-tree-item").map((a) => text(a));   // the kit's tree rows
  const iF = views.findIndex((v) => v.startsWith("In flight")), iD = views.findIndex((v) => v.startsWith("Decisions")), iDone = views.findIndex((v) => v.startsWith("Done"));
  check("Views list Decisions between In flight and Done", iF >= 0 && iF < iD && iD < iDone, views.join(" | "));
  check("an empty Needs you isn't listed", !views.some((v) => v.startsWith("Needs you")), views.join(" | "));
  check("its count is the active decisions", views[iD] === "Decisions2", views[iD]);
  check("the count uses the light read (no per-decision actions reads)", ctx.reads.includes("/api/places/decisions/?light=1") && !ctx.reads.includes("/api/places/decisions/"), ctx.reads.join(", "));
  check("the route for one decision is /decision/<id>", work.href({ decision: "decision-20261123-0441-importer-database" }) === "/decision/decision-20261123-0441-importer-database"
    && work.parse(["decision", "decision-20261123-0441-importer-database"])?.decision === "decision-20261123-0441-importer-database");

  // 2. The view: header words, the list newest first with its meta, the newest selected.
  ctx = makeCtx(fixtures());
  await work.main(main(), { view: "decisions" }, ctx, ctrl.signal); await wait();
  check("the header says what this is", text(main()).includes(WORDS.sub));
  // The kit's list (.or-split-list), each row its title and "Decided by <name> · <day>", day first; no cite counts.
  const rows = $$("#main .or-split-list > a");
  const rowText = (r) => text($(".or-split-title", r)), rowMeta = (r) => text($(".or-split-meta", r));
  check("a row per decision, newest first", rows.map(rowText).join("|") === "Importer database: SQLite|v0.4 release notes: publish|Laptop review notes: ship", rows.map(rowText).join("|"));
  check("meta: who decided and the day, day first, no cite count", /^Decided by Maya · (Today|Yesterday|\d{1,2} [A-Z][a-z]+( \d{4})?)$/.test(rowMeta(rows[0])), rowMeta(rows[0]));
  check("a retired one says so in words, never by fading", /^RETIRED · Decided by Maya · [^·]+$/.test(rowMeta(rows[2])) && getComputedStyle(rows[2]).opacity === "1", rowMeta(rows[2]));
  check("the newest is selected", rows[0].getAttribute("aria-current") === "page");
  check("each row links to its own page", rows[0].getAttribute("href") === "/decision/decision-20261123-0441-importer-database");

  // 3. The detail: chip, title, the decision, the origin line, why (the decider's reason), and Cited in.
  const det = $("#main .dec-detail");
  check("a standing decision's chip is just DECIDED", $$(".dec-top .or-chip", det).map(text).join("|") === "DECIDED", $$(".dec-top .or-chip", det).map(text).join("|"));
  // Never the raw decision id on the page.
  check("never its raw id", !$(".dec-top .or-ref", det) && !det.textContent.includes("decision-20261123-0441-importer-database"), det.textContent.slice(0, 200));
  // Each on its own line: a person's Change is often one word ("Postgres"), which ran into the reason ("Postgres Tests must…").
  check("the decision, and its reason under Why", text($(".dec-body", det)) === "SQLite for the importer." && text($(".dec-why p", det)) === "Maya: “People trying it locally need no setup. Production keeps Postgres.”", text($(".dec-why", det)));
  check("where it came from, day first", /^Asked by dev-review · came up through dev-review → dev-build · decided by Maya · .+, \d{1,2}:\d{2} [AP]M$/.test(text($(".dec-origin", det))), text($(".dec-origin", det)));
  // Cited in: newest first, each the agent's sentence, then who and when, and a link to the work's own page.
  const cites = $$(".dec-cited .dec-cite", det);
  check("Cited in: each citation, newest first, its sentence then who", cites.map((c) => text($(".dec-cite-said", c))).join("|") === "README now says no database setup is needed, per Importer database: SQLite.|Switched the importer tests to SQLite, per Importer database: SQLite."
    && /^dev-review · .+ · Open the work$/.test(text($(".dec-origin", cites[0]))), cites.map(text).join(" | "));
  check("Cited in: each links to the work it was cited on", $("a", cites[0])?.getAttribute("href") === work.href({ item: "qitem-20261123045500-cccccccc" }), $("a", cites[0])?.getAttribute("href"));
  check("Change and Retire are offered on an active one", $$(".dec-actions button", det).map(text).join("|") === "Change this decision|Retire it");

  // 4. A one-time decision's chip; a retired one offers nothing and says who retired it.
  ctx = makeCtx(fixtures({ "/api/places/decisions/decision-20261123-0439-laptop-review-notes": { ok: true, decision: { ...clone(F.list.decisions[2]), history: [], citedIn: [], retiredBy: "Ada", retiredAt: "2026-11-23T05:10:00Z" } } }));
  await work.main(main(), { decision: "decision-20261123-0440-v0-4-release-notes" }, ctx, ctrl.signal); await wait();
  check("a one-time decision's chips read DECIDED and ONE-TIME", $$("#main .dec-top .or-chip").map(text).join("|") === "DECIDED|ONE-TIME", $$("#main .dec-top .or-chip").map(text).join("|"));
  await work.main(main(), { decision: "decision-20261123-0439-laptop-review-notes" }, ctx, ctrl.signal); await wait();
  check("a retired one says who retired it", text($("#main .dec-detail")).includes("Retired by Ada ·") && text($("#main .dec-detail")).includes("Agents no longer follow it."));
  check("a retired one offers no Change or Retire", !$("#main .dec-actions"));

  // 5. The filter: Standing / One-time / All.
  ctx = makeCtx(fixtures());
  await work.main(main(), { view: "decisions" }, ctx, ctrl.signal); await wait();
  const filt = () => $$("#main .dec-filter button");
  check("the filter reads Standing / One-time / All", filt().map(text).join("|") === "Standing|One-time|All");
  filt()[0].click(); await wait();
  check("Standing shows the standing ones only", $$("#main .or-split-list > a").map(rowText).join("|") === "Importer database: SQLite");
  filt()[1].click(); await wait();
  check("One-time shows the one-time ones", $$("#main .or-split-list > a").length === 2);
  filt()[2].click(); await wait();

  // 6. Change: Save sends the person's words with the view key, then opens the new decision.
  ctx = makeCtx(fixtures({ "/api/places/decisions/decision-20261123-0441-importer-database/change": (b) => ({ ok: true, outcome: "changed", decision: { id: "decision-20261123-0600-importer-database", title: b.title } }) }));
  await work.main(main(), { view: "decisions" }, ctx, ctrl.signal); await wait();
  $$("#main .dec-actions button")[0].click(); await wait();
  const form = $("#main form.dec-change");
  check("Change opens the form with its words", !!form && text(form).includes('Change "Importer database: SQLite"') && text(form).includes("New decision") && text(form).includes("Decision title")
    && text(form).includes("Why (optional)") && text(form).includes("Agents keep following this") && text(form).includes("Off: just this once."), text(form).slice(0, 200));
  // The title is topic + decision. Starting from the old title kept the OLD answer in it, so it starts as the topic and
  // follows what the person types, until they edit it themselves.
  const dec = form.elements.namedItem("decision"), ttl = form.elements.namedItem("title");
  check("the title starts as the topic, not the old answer; Standing starts as it is", ttl.value === "Importer database: " && form.elements.namedItem("standing").checked === true, ttl.value);
  dec.value = "Postgres"; dec.dispatchEvent(new Event("input", { bubbles: true }));
  check("the title follows the new decision as it's typed", ttl.value === "Importer database: Postgres", ttl.value);
  ttl.value = "Importer database: Postgres"; ttl.dispatchEvent(new Event("input", { bubbles: true }));
  dec.value = "Postgres everywhere."; dec.dispatchEvent(new Event("input", { bubbles: true }));
  check("once the person edits the title, it stays theirs", ttl.value === "Importer database: Postgres", ttl.value);
  form.elements.namedItem("reason").value = "Parity with production.";
  form.elements.namedItem("standing").checked = false;
  form.requestSubmit(); await wait(40);
  const post = ctx.posts[0];
  check("Save change sends the person's words, the kind and the view key", post?.path === "/api/places/decisions/decision-20261123-0441-importer-database/change"
    && JSON.stringify(post.body) === JSON.stringify({ viewKey: "maya", title: "Importer database: Postgres", decision: "Postgres everywhere.", reason: "Parity with production.", kind: "one-time" }), JSON.stringify(post?.body));
  check("then it opens the new decision", ctx.went.at(-1) === "/decision/decision-20261123-0600-importer-database", ctx.went.join(","));

  // 6b. Where a Standing decision applies, by the real names, and changing only that.
  const REACH_PATH = "/api/places/decisions/decision-20261123-0441-importer-database";
  const reachDetail = () => { const x = clone(F.detail); Object.assign(x.decision, { reach: "mission", reaches: ["slice", "mission", "project"], names: { project: "Importer", mission: "Command line", slice: "Import from a file" } }); return x; };
  ctx = makeCtx(fixtures({ [REACH_PATH]: reachDetail(), [`${REACH_PATH}/change`]: (b) => ({ ok: true, outcome: "changed", decision: { id: "decision-20261123-0700-importer-database", title: "Importer database: SQLite", reach: b.reach } }) }));
  await work.main(main(), { view: "decisions" }, ctx, ctrl.signal); await wait();
  const reachP = $("#main .dec-reach");
  check("a Standing decision says where it applies: 'Applies to: <mission name> · Change where it applies'", text(reachP) === "Applies to: Command line · Change where it applies", text(reachP));
  $("button", reachP).click(); await wait();
  const rf = $("#main form.dec-reach-form");
  const radios = rf ? $$("input[name=reach]", rf) : [];
  check("the choice names the real slice, mission and project, the current one picked", !!rf && $$("label", rf).map(text).join("|") === "Only Import from a file|All of Command line|All of Importer"
    && radios.find((r) => r.checked)?.value === "mission", rf ? $$("label", rf).map(text).join("|") : "no form");
  check("Done and Cancel", !!rf && $$("button", rf).map(text).join("|") === "Done|Cancel");
  rf.requestSubmit(); await wait(40);
  check("Done with the same choice saves nothing", ctx.posts.length === 0 && !$("#main form.dec-reach-form"), JSON.stringify(ctx.posts));
  $("#main .dec-reach button").click(); await wait();
  $$("#main form.dec-reach-form input[name=reach]")[2].checked = true;
  $("#main form.dec-reach-form").requestSubmit(); await wait(40);
  check("Done with a new choice sends only the reach and the view key, then opens the new version", JSON.stringify(ctx.posts[0]?.body) === JSON.stringify({ viewKey: "maya", reach: "project" })
    && ctx.posts[0]?.path === `${REACH_PATH}/change` && ctx.went.at(-1) === "/decision/decision-20261123-0700-importer-database", JSON.stringify(ctx.posts));
  ctx = makeCtx(fixtures());
  await work.main(main(), { view: "decisions" }, ctx, ctrl.signal); await wait();
  check("with no reach from the server (one-time, or no project) there's no 'Applies to' line", !$("#main .dec-reach"));

  // 6c. A decision with no project reaches its whole rig when Standing. The Change form says so only while
  // Standing is ticked, and sends reach 'rig'.
  const RIGD = "/api/places/decisions/decision-20261123-0441-importer-database";
  const rigOnly = () => { const x = clone(F.detail); Object.assign(x.decision, { kind: "one-time", scope: { rig: "greystone" } }); return x; };
  ctx = makeCtx(fixtures({ [RIGD]: rigOnly(), [`${RIGD}/change`]: (b) => ({ ok: true, outcome: "changed", decision: { id: "decision-20261123-0800-importer-database", title: b.title } }) }));
  await work.main(main(), { view: "decisions" }, ctx, ctrl.signal); await wait();
  $$("#main .dec-actions button")[0].click(); await wait();
  const rf2 = $("#main form.dec-change"), line = $("#main .dec-rigreach");
  check("a no-project decision's Change form names the rig-wide reach", text(line) === "Applies to: all of the greystone rig's work", text(line));
  check("it's hidden while Standing is off", getComputedStyle(line).display === "none");
  rf2.elements.namedItem("standing").checked = true; rf2.elements.namedItem("standing").dispatchEvent(new Event("change", { bubbles: true })); await wait();
  check("and shown while Standing is on", getComputedStyle(line).display !== "none");
  const dec2 = rf2.elements.namedItem("decision"); dec2.value = "SQLite everywhere."; dec2.dispatchEvent(new Event("input", { bubbles: true }));
  rf2.requestSubmit(); await wait(40);
  check("saving it Standing sends reach 'rig'", ctx.posts[0]?.body?.reach === "rig" && ctx.posts[0]?.body?.kind === "standing", JSON.stringify(ctx.posts[0]?.body));

  // 6d. One drawer: a decision opens beside any page (peekKinds ['decision']), read-only, with its head for the shell.
  check("the Work place declares the decision drawer", Array.isArray(work.peekKinds) && work.peekKinds.includes("decision"));
  ctx = makeCtx(fixtures());
  const drawer = document.body.appendChild(document.createElement("div"));
  const head = await work.peek(drawer, { kind: "decision", ref: "decision-20261123-0441-importer-database" }, ctx, ctrl.signal); await wait();
  check("the drawer draws the decision and its words", text($(".dec-title", drawer)) === "Importer database: SQLite" && text($(".dec-body", drawer)) === "SQLite for the importer.", text(drawer).slice(0, 120));
  check("read-only: no Change, Retire or change-where button in the drawer", !$(".dec-actions", drawer) && !$(".dec-reach button", drawer));
  check("its head: 'Decision · <title>' and Open full to Work > Decisions", head?.kind === "Decision" && head?.name === "Importer database: SQLite"
    && head?.fullHref === "/decision/decision-20261123-0441-importer-database", JSON.stringify(head));

  // 7. Retire: refused by OpenRig, the page says why and stays.
  ctx = makeCtx(fixtures({ "/api/places/decisions/decision-20261123-0441-importer-database/retire": { ok: false, why: "OpenRig didn't confirm the retirement. Check the decision before trying again." } }));
  await work.main(main(), { view: "decisions" }, ctx, ctrl.signal); await wait();
  $$("#main .dec-actions button")[1].click(); await wait(40);
  check("Retire posts once with the view key", ctx.posts.length === 1 && ctx.posts[0].body.viewKey === "maya");
  check("a refusal is said, and nothing navigates", text($("#main [role=alert]")).startsWith("OpenRig didn't confirm") && ctx.went.length === 0);

  // 7b. The newest 50 load first; 'Show more decisions' appends the next page, only when there's more.
  const many = (from, n) => Array.from({ length: n }, (_, k) => ({ ...clone(F.list.decisions[0]), id: `decision-20261123-0441-topic-${from + k}`, title: `Topic ${from + k}: yes`, cited: 0 }));
  ctx = makeCtx(fixtures({ "/api/places/decisions/": { ok: true, decisions: many(0, 50), from: 0, total: 70, more: true, viewKey: "maya" },
    "/api/places/decisions/?from=50": { ok: true, decisions: many(50, 20), from: 50, total: 70, more: false } }));
  await work.main(main(), { view: "decisions" }, ctx, ctrl.signal); await wait();
  check("the first page shows 50 rows and the quiet 'Show more decisions'", $$("#main .or-split-list > a").length === 50 && text($("#main .dec-more")) === "Show more decisions");
  $("#main .dec-more").click(); await wait(40);
  check("Show more appends the next page and goes away when there's no more", $$("#main .or-split-list > a").length === 70 && !$("#main .dec-more") && ctx.reads.includes("/api/places/decisions/?from=50"), `${$$("#main .or-split-list > a").length} ${ctx.reads.join(",")}`);
  ctx = makeCtx(fixtures());
  await work.main(main(), { view: "decisions" }, ctx, ctrl.signal); await wait();
  check("no 'Show more' when everything is loaded", !$("#main .dec-more"));

  // 8. Empty, unreadable, and markup drawn as text.
  ctx = makeCtx(fixtures({ "/api/places/decisions/": { ok: true, decisions: [], viewKey: "maya" } }));
  await work.main(main(), { view: "decisions" }, ctx, ctrl.signal); await wait();
  check("empty: its words", text(main()).includes(WORDS.empty));
  ctx = makeCtx(fixtures({ "/api/places/decisions/": { ok: false, decisions: [], why: "x" } }));
  await work.main(main(), { view: "decisions" }, ctx, ctrl.signal); await wait();
  check("unreadable: says so", text(main()).includes(WORDS.unreadable));
  const evil = clone(F.list); evil.decisions[0].title = XSS; evil.decisions[0].decidedBy.name = XSS;
  const evilD = clone(F.detail); evilD.decision.title = XSS; evilD.decision.decision = XSS; evilD.decision.citedIn[0].sentence = `per ${XSS}.`;
  ctx = makeCtx(fixtures({ "/api/places/decisions/": { ...evil, viewKey: "maya" }, "/api/places/decisions/decision-20261123-0441-importer-database": evilD }));
  await work.main(main(), { view: "decisions" }, ctx, ctrl.signal); await wait();
  check("markup in a record is drawn as text", !$("#main img") && text($("#main .dec-title")) === XSS && text(main()).includes(XSS));
  ctrl.abort();
  return out;
};
window.harnessReady = true;
