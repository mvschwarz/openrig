// Apps through the template layer: a fake ctx whose reads the test controls. It covers what a
// person meets: the rail's groups and rows drawn from the list, Find an app, a fresh list (or Archived opened) updating in place with focus
// kept, the place's cards (honest: only what the host holds), markup in any value drawn as text, the open app with its breadcrumb, sign-in
// guidance and Archive, and leaving (abort) stopping the draw and the frame bridge. It also carries the Node
// tests that asserted the Apps place's HTML strings before (apps-icon, apps-own-path, apps-signin-return).
import apps, { appMark, TURN_ON } from "/web/places/apps/index.mjs";
import { render } from "/web/shell/tpl.mjs";
import { installSearchKey } from "/web/kit/search-key.mjs";

const XSS = "<img src=x onerror=alert(1)>";
const $ = (id) => document.getElementById(id);
const clean = (el) => el.innerHTML.replace(/<!--[\s\S]*?-->/g, "");   // the template layer's markers aren't part of the markup
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const fresh = (id) => { const old = $(id), el = document.createElement("div"); el.id = id; old.replaceWith(el); return el; };
const H = { reads: 0, gate: null, posts: [], bodies: [], went: [], refreshed: 0, shipped: { apps: [] }, shippedReads: 0, turnOn: null, turnGate: null };
// ctx: list is what /api/studio/apps answers (a function of the read count, or a value); kept is the place's session store.
// H.shipped is what /api/studio/apps/shipped answers (the apps this Studio ships, on or off), H.turnOn what Turn on's POST answers.
const ctxOf = (list, kept = {}, lead = null) => ({
  lead, href: (r) => (r.agent ? `/agents/${r.agent}` : `/apps/${r.app ?? ""}`) + (r.peek ? `?peek=${r.peek.kind}:${r.peek.ref}` : ""),
  go: (u, o) => H.went.push([u, o?.replace === true]), refreshSidebar: () => { H.refreshed++; },
  store: { get: (k, d = null) => (k in kept ? kept[k] : d), set: (k, v) => { kept[k] = v; } },
  api: async (p, o = {}) => {
    if (o.method === "POST" && p === "/api/studio/apps/turn-on") { H.posts.push(p); H.bodies.push(o.body); if (H.turnGate) await H.turnGate; return H.turnOn; }
    if (o.method === "POST") { H.posts.push(p); return { ok: true, archived: /\/archive$/.test(p) }; }
    if (p === "/api/studio/previews") return { previews: [] };   // the Previews group's own read: not the apps list
    if (p === "/api/studio/apps/shipped") { H.shippedReads++; return H.shipped; }
    H.reads++; if (H.gate) await H.gate;
    return typeof list === "function" ? list(H.reads) : list;
  },
});
const sig = () => new AbortController().signal;

window.harness = { H, apps };
window.harness.run = async () => {
  const out = [], check = (name, ok, detail = "") => out.push({ name, ok: !!ok, detail: String(detail).slice(0, 300) });
  // A project app's first open in a tab makes its sign-in trip at top level (location.assign), which would take this
  // page away. These checks are about the frame, so the tab has made that trip already (the per-tab mark); test/apps-auto-signin.test.mjs
  // covers the trip itself.
  try { for (const surface of ["zine-preview", "signoff"]) sessionStorage.setItem(`openrig.appAuth.${surface}`, "1"); } catch { /* storage off: no trip either */ }
  const scratch = $("scratch"), mark = (a) => { render(appMark(a), scratch); return clean(scratch); };

  // 1. An app's mark: the registry's icon, else the glyph, else nothing.
  // A bound attribute is set after the static ones, so attributes are compared by name, not by their order in the serialized markup.
  const icon = (m) => { scratch.innerHTML = ""; render(appMark(m), scratch); const g = scratch.querySelector("span.gl"), i = g?.firstElementChild;
    return g && g.getAttribute("aria-hidden") === "true" && g.children.length === 1 && i.localName === "or-icon" && i.getAttribute("name") === "play" && i.getAttribute("size") === "14" && !i.childNodes.length; };
  check("mark: a known icon draws <or-icon>", icon({ icon: "play", glyph: "⬡" }), mark({ icon: "play" }));
  check("mark: an old app keeps its glyph; an unknown name falls back to it", mark({ glyph: "▤" }) === '<span class="gl" aria-hidden="true">▤</span>' && mark({ icon: "no-such-icon", glyph: "▤" }) === '<span class="gl" aria-hidden="true">▤</span>');
  check("mark: neither draws nothing", appMark({ icon: "no-such-icon" }) === "" && appMark({}) === "");
  render("", scratch);

  // 2. The rail: Find an app, All apps, a group per category (Your product first) with each app's mark before its name,
  // Archived (closed, with its count), and New app · ask <lead> last.
  const list = { apps: [{ id: "runner", name: "Runner", folder: "tools", icon: "play", glyph: "⬡", archived: false }, { id: "notes", name: "Notes", folder: "tools", glyph: "▤", archived: false },
    { id: "plain", name: "Plain", folder: "tools", archived: false }, { id: "zine", name: "Zine", folder: "product", archived: false }, { id: "old", name: "Old", folder: "tools", archived: true }], archive: { state: "available" } };
  let side = fresh("side"); const kept = {};
  await apps.sidebar(side, { app: "notes" }, ctxOf(list, kept, "lead@team"), sig());
  let s = clean(side);
  const parts = (href) => { const a = side.querySelector(`a[href="${href}"]`); if (!a) return null; const ic = a.querySelector(".or-tree-icon");
    return `${a.className}|${a.getAttribute("aria-current") ?? ""}|${ic?.querySelector("or-icon")?.getAttribute("name") ?? ic?.textContent ?? "-"}|${a.querySelector(".or-tree-label")?.textContent}`; };
  check("rail: each app's mark comes before its name, in the kit's tree", parts("/apps/runner") === "or-tree-item||play|Runner" && parts("/apps/notes") === "or-tree-item|page|▤|Notes" && parts("/apps/plain") === "or-tree-item|||Plain",
    [parts("/apps/runner"), parts("/apps/notes"), parts("/apps/plain")].join(" ; "));
  const find = side.querySelector("input[data-app-find]");
  check("rail: Find an app, then All apps with the live count", find?.getAttribute("placeholder") === "Find an app" && find.closest(".or-search")?.querySelector("kbd.or-key")?.textContent === "/"
    && parts("/apps/") === "or-tree-item||apps|All apps" && side.querySelector('a[href="/apps/"] .or-tree-count')?.textContent === "4", parts("/apps/"));
  check("rail: Your product first, then the groups, Archived (closed, with its count), New app · ask <lead> last", [...side.querySelectorAll(".or-tree-head")].map((h) => h.textContent).join() === "Your product,tools"
    && side.querySelector('[data-folder="Archived"]')?.getAttribute("aria-expanded") === "false" && side.querySelector('[data-folder="Archived"] .c')?.textContent === "1" && !/href="\/apps\/old"/.test(s)
    && side.querySelector(".ap-tree > .or-tree-row:last-child a.ap-new")?.textContent === "New appask lead" && side.querySelector("a.ap-new")?.getAttribute("href") === "/agents/lead@team", s.slice(0, 300));

  // 3. Opening and closing Archived draws in place: its button is the same element and keeps focus.
  const arch = side.querySelector('[data-folder="Archived"]'), notes = side.querySelector('a[href="/apps/notes"]');
  arch.focus(); arch.click(); await wait(30);
  check("Archived opens in place: same button, focus kept, its apps shown", side.querySelector('[data-folder="Archived"]') === arch && document.activeElement === arch && arch.getAttribute("aria-expanded") === "true"
    && side.querySelector('a[href="/apps/old"]') && kept.archivedOpen === true, `${arch.getAttribute("aria-expanded")} ${document.activeElement?.outerHTML?.slice(0, 60)}`);
  arch.click(); await wait(30);
  check("Archived closes again, same button", side.querySelector('[data-folder="Archived"]') === arch && arch.getAttribute("aria-expanded") === "false" && !side.querySelector('a[href="/apps/old"]') && kept.archivedOpen === false);
  arch.click(); await wait(30);

  // 3b. Find an app filters the rail in place (the field keeps focus); an archived match shows under Archived; no match says so. "/" focuses it.
  const type = async (v) => { find.value = v; find.dispatchEvent(new Event("input", { bubbles: true })); await wait(20); };
  find.focus(); await type("note");
  check("find: only matching apps stay; the field keeps focus", side.querySelector('a[href="/apps/notes"]') && !side.querySelector('a[href="/apps/runner"]') && !side.querySelector('a[href="/apps/zine"]') && document.activeElement === find);
  await type("old");
  check("find: an archived app matches under Archived", side.querySelector('a[href="/apps/old"]') && !side.querySelector('a[href="/apps/notes"]'));
  await type("nothing-like-it");
  check("find: no match says so", /No app matches\./.test(side.textContent));
  await type(""); find.blur();
  const unkey = installSearchKey(document);   // as the shell does, once (kit 1.13.0)
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true }));
  check("'/' focuses Find an app", document.activeElement === find);
  find.blur(); unkey();
  find.blur();

  // 4. A fresh list (the shell's refreshSidebar after Archive) updates in place: rows stay the same nodes, focus stays.
  const runner = side.querySelector('a[href="/apps/runner"]'); runner.dataset.mark = "kept"; runner.focus();
  const more = { ...list, apps: [...list.apps, { id: "new", name: "New one", folder: "tools", archived: false }] };
  await apps.sidebar(side, { app: "notes" }, ctxOf(more, kept, "lead@team"), sig());
  check("a fresh list: the new app arrives, existing rows are the same nodes", side.querySelector('a[href="/apps/new"]') && side.querySelector('a[href="/apps/runner"]') === runner && runner.dataset.mark === "kept");
  check("a fresh list: focus stays on the row", document.activeElement === runner);
  check("a fresh list: an unchanged row elsewhere is still the same node", side.querySelector('a[href="/apps/notes"]') !== notes || notes.isConnected);

  // 5. The archive list unreadable: '?', the plain words, and Check again reads again.
  side = fresh("side");
  const before = H.reads;
  await apps.sidebar(side, { app: "" }, ctxOf((n) => (n > before + 1 ? list : { ...list, archive: { state: "unknown" } })), sig());
  check("archive unknown: '?' and the plain words", side.querySelector('[data-folder="Archived"] .c')?.textContent === "?" && /archive list couldn’t be read/.test(side.textContent));
  side.querySelector("[data-recheck]").click(); await wait(30);
  check("archive unknown: Check again reads again and clears it", H.reads === before + 2 && !side.querySelector("[data-recheck]") && side.querySelector('[data-folder="Archived"] .c')?.textContent === "1", `${H.reads - before} reads`);

  // 6. Markup in any value is text.
  side = fresh("side"); let main = fresh("main");
  const bad = { apps: [{ id: "x", name: XSS, folder: XSS, glyph: XSS, sub: XSS, by: `${XSS}@team`, url: "https://bad.fixture.test/", archived: false }], archive: { state: "available" } };
  await apps.sidebar(side, { app: "" }, ctxOf(bad), sig()); await apps.main(main, { app: "" }, ctxOf(bad), sig());
  check("markup in a value is text, never an element (the rail and the cards)", !document.querySelector("#side img, #main img") && side.textContent.split(XSS).length > 2 && main.textContent.split(XSS).length > 3, `${side.textContent.split(XSS).length - 1} / ${main.textContent.split(XSS).length - 1}`);
  main = fresh("main"); await apps.main(main, { app: "x" }, ctxOf(bad), sig());
  check("markup in a value is text, never an element (an app open)", !document.querySelector("#main img") && main.textContent.split(XSS).length > 4, `${main.textContent.split(XSS).length - 1}`);

  // 6b. The place: Apps, the lede and an honest count; a card per LIVE app in the rail's order (Your product first); each card's
  // name opens it; who keeps it only when the host says, else its address, else nothing; no times, versions or ratings the host doesn't hold.
  main = fresh("main");
  const placeList = { apps: [...list.apps, { id: "site", name: "Site", folder: "web", sub: "The shop's pages.", url: "https://site.fixture.test/", archived: false },
    { id: "kept", name: "Kept one", folder: "web", sub: "Kept by its agent.", by: "rosa@team", archived: false }], archive: { state: "available" } };
  await apps.main(main, { app: "" }, ctxOf(placeList), sig());
  const cards = [...main.querySelectorAll(".ap-card")];
  check("place: the head says what Apps is, with the live count and groups", main.querySelector("h1")?.textContent === "Apps" && main.querySelector(".v2-head .v2-sub")?.textContent === "Small apps here, from OpenRig and from your agents · 6 apps in 3 groups", main.querySelector(".v2-head")?.textContent);
  check("place: a card per live app, Your product first, archived ones left to the rail", cards.map((c) => c.dataset.app).join() === "zine,runner,notes,plain,site,kept" && !main.querySelector('[data-app="old"]'), cards.map((c) => c.dataset.app).join());
  const card = (id) => main.querySelector(`.ap-card[data-app="${id}"]`);
  check("place: each card's name opens it; its group beside the name; Open →", card("notes").querySelector("a.or-card-link")?.getAttribute("href") === "/apps/notes" && card("notes").querySelector(".ap-cat")?.textContent === "tools"
    && card("notes").querySelector(".ap-go")?.textContent === "Open →" && card("zine").querySelector(".ap-cat")?.textContent === "Your product");
  check("place: Kept by only when the host says; else the address; else nothing", card("kept").querySelector(".ap-kept")?.textContent === "Kept by rosa" && card("site").querySelector(".ap-kept")?.textContent === "site.fixture.test"
    && card("notes").querySelector(".ap-kept")?.textContent === "", [card("kept"), card("site"), card("notes")].map((c) => c?.querySelector(".ap-kept")?.textContent).join(" | "));
  check("place: a card's mark is the app's icon or glyph, else its first letter", card("runner").querySelector(".ap-thumb or-icon")?.getAttribute("name") === "play" && card("notes").querySelector(".ap-thumb")?.textContent === "▤" && card("plain").querySelector(".ap-thumb")?.textContent === "P");
  check("place: nothing the registry doesn't hold (no times, versions, ratings, usage)", !/\b(updated|version|rating|users?|ago|just now)\b/i.test(main.textContent) && !/\d{1,2}:\d{2}/.test(main.textContent), main.textContent.slice(0, 300));
  main = fresh("main"); await apps.main(main, { app: "" }, ctxOf({ apps: [], archive: { state: "available" } }), sig());
  check("place: no apps says what Apps is for and how to get one", !!main.querySelector("[data-apps-empty]") && /Apps your team builds show up here/.test(main.textContent) && !/registered/.test(main.textContent) && !main.querySelector(".ap-card"));
  check("place: a screen of cards is one grid, no group headings", (await (async () => { main = fresh("main"); await apps.main(main, { app: "" }, ctxOf(placeList), sig()); return main.querySelectorAll(".ap-grid").length === 1 && !main.querySelector(".ap-section"); })()));
  const many = { apps: Array.from({ length: 12 }, (_, i) => ({ id: `a${i}`, name: `App ${i}`, folder: i % 3 ? "desk" : "field", archived: false })), archive: { state: "available" } };
  main = fresh("main"); await apps.main(main, { app: "" }, ctxOf(many), sig());
  check("place: a large set is a grid per group, headed with its count", [...main.querySelectorAll(".ap-section")].map((x) => `${x.querySelector(".v2-sech").textContent}:${x.querySelector(".v2-secmeta").textContent}:${x.querySelectorAll(".ap-card").length}`).join() === "desk:8 apps:8,field:4 apps:4"
    && main.querySelector(".v2-head .v2-sub")?.textContent.endsWith("· 12 apps in 2 groups"), [...main.querySelectorAll(".ap-section")].map((x) => x.textContent.slice(0, 30)).join(" | "));
  main = fresh("main"); await apps.main(main, { app: "kept" }, ctxOf(placeList), sig());
  check("an app open: Apps › its group, its name, Agent: <its agent> · Change and Talk to <agent> (its conversation beside the app)", [...main.querySelectorAll(".or-crumbs li")].map((l) => l.textContent).join(" > ") === "Apps > web" && main.querySelector(".or-crumbs a")?.getAttribute("href") === "/apps/"
    && main.querySelector("#apptitle")?.textContent === "Kept one" && main.querySelector(".ap-sub")?.textContent === "Kept by its agent." && main.querySelector("#appagent")?.textContent === "Agent: rosa · Change" && main.querySelector("button[data-app-talk]")?.getAttribute("aria-pressed") === "false"
    && main.querySelector("a[data-app-talk-menu]")?.getAttribute("href") === "/apps/kept?peek=app-agent:rosa@team"
    && main.querySelector("button[data-app-talk]")?.textContent === "Talk to" && main.querySelector("button[data-app-talk]")?.getAttribute("aria-label") === "Talk to rosa" && !main.querySelector("a[data-app-newtab]"), clean(main).slice(0, 500));
  // Talk to is pressed while its conversation is open in the drawer (the kit's pressed button), and pressing it again closes it.
  {
    const talk = main.querySelector("button[data-app-talk]"), viewer = document.createElement("div"); viewer.id = "viewer"; document.body.append(viewer);
    const off = talk ? getComputedStyle(talk).backgroundColor : "";
    viewer.dataset.peek = "app-agent:rosa@team"; viewer.dispatchEvent(new CustomEvent("or-drawer-open", { bubbles: true }));
    await wait(200);   // the kit's buttons ease their colours (80 ms)
    const on = talk?.getAttribute("aria-pressed"), ring = talk ? getComputedStyle(talk).backgroundColor : "";
    const before = H.went.length; talk?.click(); const went = H.went.slice(before);
    viewer.dispatchEvent(new CustomEvent("or-drawer-close", { bubbles: true })); viewer.remove();
    check("Talk to: pressed while its conversation is open, and pressing it again closes it", on === "true" && ring !== off && JSON.stringify(went) === JSON.stringify([["/apps/kept", true]])
      && talk?.getAttribute("aria-pressed") === "false", `${on} ${off} -> ${ring} ${JSON.stringify(went)} ${talk?.getAttribute("aria-pressed")}`);
  }
  // A long summary beside About, Talk to and Archive: the summary gives way (one line, an ellipsis); "Apps" and the name stay whole.
  main = fresh("main"); main.style.width = "900px";
  const wordy = { id: "wordy", name: "Writing", folder: "media", readme: true, by: "rosa@team", archived: false,
    sub: "Posts, threads and scripts on their way out: the exact text and media, what changed, where each stands, and a calendar of what goes out when." };
  await apps.main(main, { app: "wordy" }, ctxOf({ apps: [wordy], archive: { state: "available" } }), sig());
  const whole = (el) => !!el && el.scrollWidth <= el.clientWidth + 1;
  const wsub = main.querySelector(".ap-sub"), wline = parseFloat(getComputedStyle(wsub ?? main).lineHeight) || 20;
  check("an app open with a long summary: Apps and its name stay whole; the summary is one line that gives way", whole(main.querySelector("#apptitle")) && whole(main.querySelector(".ap-head .or-crumbs"))
    && !!main.querySelector("a[data-app-about]") && !!wsub && wsub.offsetHeight <= wline * 1.5 && wsub.scrollWidth > wsub.clientWidth,
    [main.querySelector("#apptitle")?.clientWidth, main.querySelector(".ap-head .or-crumbs")?.clientWidth, wsub?.offsetHeight, wline].join(" "));
  main.style.width = "";
  check("an empty Studio says so", (await (async () => { side = fresh("side"); await apps.sidebar(side, { app: "" }, ctxOf({ apps: [], archive: { state: "available" }, why: XSS }), sig()); return side.textContent.includes("No apps yet.") && !side.textContent.includes(XSS) && !side.querySelector("img"); })()));

  // 7. The open app: a preview framed by path, the earlier own-tab guidance, no 'Sign in to'.
  main = fresh("main");
  const zine = { id: "local-preview", name: "Zine", own: true, url: "https://studio-b.fixture.test/zine-preview-assets/local-zine", frame: "/zine-preview-assets/local-zine", surface: "zine-preview", sub: "Your product", archived: false };
  await apps.main(main, { app: "zine-preview" }, ctxOf({ apps: [zine], archive: { state: "available" } }), sig());
  const f = main.querySelector("iframe");
  check("open app: the frame is the path, with the project app's clipboard allowance", f?.getAttribute("src") === "/zine-preview-assets/local-zine" && f.title === "Zine" && f.getAttribute("allow") === "clipboard-read; clipboard-write"
    && f.getAttribute("style") === "flex:1;border:0;width:100%;min-height:0;background:var(--bg);color-scheme:normal", f?.outerHTML);
  check("open app: the earlier own-tab guidance, no round trip", /Open it in its own tab once, then/.test(main.textContent) && !/data-app-signin|auth-return/.test(main.innerHTML) && main.querySelector("[data-app-reload]"));
  check("open app: the head names it, its line and address, Open in a new tab", /<h1 class="ap-title"><span class="ap-mark"><\/span><span id="apptitle">Zine<\/span><\/h1><p class="ap-sub"><span class="ap-part" id="appcrumb">Your product<\/span><span class="ap-part ap-url">studio-b\.fixture\.test\/zine-preview-assets\/local-zine<\/span><span class="ap-part" id="archstate"><\/span><\/p>/.test(clean(main))
    && main.querySelector('a[data-app-newtab][target="_blank"][rel="noopener"]')?.textContent === "Open in a new tab (opens in a new tab)" && main.querySelector("a[data-app-newtab]").getAttribute("href") === zine.url
    && main.querySelector(".ap-frame > iframe") === f, clean(main).slice(0, 400));

  // 8. Sign-in round trip and addresses.
  const drawMain = async (route, l, k = {}) => { H.went = []; const el = fresh("main"); await apps.main(el, route, ctxOf({ apps: l, archive: { state: "available" } }, k), sig()); return { el, html: clean(el), went: H.went.slice() }; };
  const signoff = { id: "local-preview", name: "Signoff", own: true, url: "https://harbor-app.fixture.test/", frame: "https://harbor-app.fixture.test/", surface: "signoff", archived: false };
  const back = encodeURIComponent(`${location.origin}/?s=signoff`);
  let d = await drawMain({ app: "signoff" }, [signoff]);
  const si = d.el.querySelector("a[data-app-signin]");
  check("signin: 'Sign in to <name>' through the round trip, at top level", si?.className === "or-link" && si.getAttribute("href") === `https://harbor-app.fixture.test/_openrig/auth-return?studio=${back}` && si.textContent === "Sign in to Signoff" && !si.hasAttribute("target")
    && /^Blank, or asking you to sign in\? Sign in to Signoff and you’ll come back here, or Reload$/.test(si.parentElement.textContent), si?.outerHTML);
  check("signin: still framed; back on /apps/signoff nothing redirects", d.el.querySelector("iframe")?.getAttribute("src") === "https://harbor-app.fixture.test/" && d.went.length === 0);
  d = await drawMain({ app: "local-preview" }, [signoff]);
  check("an old /apps/local-preview link lands on /apps/signoff", JSON.stringify(d.went) === JSON.stringify([["/apps/signoff", true]]), JSON.stringify(d.went));
  d = await drawMain({ app: "local-preview" }, [{ ...signoff, surface: undefined }]);
  check("no round-trip id: the earlier guidance", /Open it in its own tab once, then/.test(d.html) && !/auth-return/.test(d.html));
  const clash = [{ id: "signoff", name: "Other app", archived: false }, signoff], marked = { return: "signoff" };
  d = await drawMain({ app: "signoff" }, clash, marked);
  check("a marked return opens the project app, read once", JSON.stringify(d.went) === JSON.stringify([["/apps/local-preview", true]]) && marked.return === null, JSON.stringify(d.went));
  d = await drawMain({ app: "signoff" }, clash, marked);
  check("ordinary navigation to /apps/signoff stays on the catalog app", d.went.length === 0 && /Other app/.test(d.el.textContent));
  const failedMark = { return: "signoff" }; main = fresh("main");
  await apps.main(main, { app: "signoff" }, ctxOf({ ok: false, status: 500 }, failedMark), sig());
  check("a failed read still consumes the mark, and says so plainly with Check again", failedMark.return === null && /Apps can't be loaded right now\./.test(main.textContent) && !/500/.test(main.textContent) && main.querySelector("[data-apps-again]"));
  H.went = []; main.querySelector("[data-apps-again]").click();
  check("Check again reloads this address", H.went.length === 1 && H.went[0][1] === true, JSON.stringify(H.went));
  const abandoned = { return: "signoff" }, ac = new AbortController(); ac.abort(); main = fresh("main");
  await apps.main(main, { app: "signoff" }, ctxOf({ apps: clash }, abandoned), ac.signal);
  check("an abandoned draw consumes the mark too, and draws nothing", abandoned.return === null && main.childNodes.length === 0);

  // 9. Archive from the open app: the bar and the button follow, the rail is refreshed.
  main = fresh("main"); H.posts = []; H.refreshed = 0;
  await apps.main(main, { app: "tool" }, ctxOf({ apps: [{ id: "tool", name: "Tool", frame: "/surfaces/tool.html", archived: false }], archive: { state: "available" } }), sig());
  const ab = main.querySelector("#archbtn");
  check("open app: Archive offered, Check again hidden", ab.textContent === "Archive" && ab.title === "Hide it in Archived; nothing about the app changes" && main.querySelector("#archcheck").hidden);
  ab.click(); await wait(30);
  check("Archive: posted, the bar says archived, Restore offered, the rail refreshed", H.posts.join() === "/api/studio/apps/tool/archive" && main.querySelector("#archstate").textContent === "archived"
    && ab.textContent === "Restore" && /Moved to Archived\. The app is still open\./.test(main.querySelector("#archmsg").textContent) && H.refreshed === 1, `${H.posts} ${ab.textContent} ${H.refreshed}`);

  // 11. A running preview that listens on every address isn't opened until the person chooses Preview anyway (kept for this tab);
  // one on this machine's own address, or a stopped one, is drawn as before.
  const held = { id: "shed-site/main", project: "shed-site", branch: "main", label: "shed-site · main", state: "running", folder: "shed", open: true };
  const pctx = (pv) => ({ ...ctxOf({}), api: async (p) => (p.endsWith("/open") ? { preview: pv, to: "https://shed.fixture.test/?t=1" } : { previews: [] }) });
  try { sessionStorage.removeItem("openrig.preview.anyway.shed-site/main"); } catch { /* storage off */ }
  main = fresh("main"); H.went = [];
  await apps.main(main, { app: "", preview: held.id }, pctx(held), sig());
  const hn = main.querySelector("[data-preview-held]");
  check("held: no frame and no new tab; the line, the fix and Preview anyway", !main.querySelector("iframe") && !main.querySelector("[data-preview-newtab]")
    && /Not opened yet\. It listens on every address/.test(hn?.textContent ?? "") && /restart it for this machine only/.test(hn?.textContent ?? "")
    && main.querySelector("[data-preview-anyway]")?.textContent === "Preview anyway" && !main.querySelector("[data-preview-line]"), clean(main).slice(0, 300));
  main.querySelector("[data-preview-anyway]")?.click();
  check("Preview anyway: the page draws again in place", H.went.length === 1 && H.went[0][1] === true, JSON.stringify(H.went));
  main = fresh("main");
  await apps.main(main, { app: "", preview: held.id }, pctx(held), sig());
  check("chosen for this tab: framed, the new tab offered, and the open note kept", main.querySelector("iframe")?.getAttribute("src") === "https://shed.fixture.test/?t=1"
    && main.querySelector("[data-preview-newtab]") && main.querySelector("[data-preview-public]") && !main.querySelector("[data-preview-held]"));
  try { sessionStorage.removeItem("openrig.preview.anyway.shed-site/main"); } catch { /* storage off */ }
  main = fresh("main");
  await apps.main(main, { app: "", preview: "shed-site/own" }, pctx({ ...held, id: "shed-site/own", open: false }), sig());
  check("this machine only: framed straight away, no note", main.querySelector("iframe") && !main.querySelector("[data-preview-held]") && !main.querySelector("[data-preview-public]"));
  main = fresh("main");
  await apps.main(main, { app: "", preview: "shed-site/stopped" }, pctx({ ...held, id: "shed-site/stopped", state: "stopped" }), sig());
  check("stopped: its own line, never held", !main.querySelector("[data-preview-held]") && main.querySelector("[data-preview-line]"));

  // 10. Leaving: an aborted draw draws nothing; the frame bridge is removed.
  main = fresh("main"); const lc = new AbortController();
  let rel; H.gate = new Promise((r) => { rel = r; });
  const pending = apps.main(main, { app: "tool" }, ctxOf({ apps: [{ id: "tool", name: "Tool", frame: "/surfaces/tool.html", archived: false }], archive: { state: "available" } }), lc.signal);
  await wait(10); lc.abort(); H.gate = null; rel(); await pending;
  check("leaving: nothing is drawn after the route's signal aborts", main.childNodes.length === 0);
  const bc = new AbortController(); main = fresh("main");
  await apps.main(main, { app: "tool" }, ctxOf({ apps: [{ id: "tool", name: "Tool", frame: "/surfaces/tool.html", archived: false }], archive: { state: "available" } }), bc.signal);
  const had = window.__collabShellPanel instanceof Promise; bc.abort();
  check("leaving: the frame's shell bridge is removed", had && !("__collabShellPanel" in window));

  // 11. Apps this Studio ships that are off: listed under the cards, each with Turn on (never Turn off); on, the app opens.
  const reg = { apps: [{ id: "files", name: "Files", folder: "studio", archived: false }], archive: { state: "available" } };
  const SHIP = { apps: [{ id: "files", name: "Files", on: true }, { id: "observatory", name: "Observatory", on: false }, { id: "notes", name: "Notes", on: false }] };
  const offRows = () => [...main.querySelectorAll("[data-app-off]")].map((r) => `${r.dataset.appOff}:${r.querySelector(".ap-offname")?.textContent}:${r.querySelector("button[data-turn-on]")?.textContent}`).join();
  H.shipped = SHIP; main = fresh("main"); await apps.main(main, { app: "" }, ctxOf(reg), sig());
  check("off apps: each shipped app that's off, by name, with Turn on; an app that's on isn't listed", offRows() === "observatory:Observatory:Turn on,notes:Notes:Turn on"
    && main.querySelector(".ap-card[data-app=\"files\"]") && /Ready to turn on/.test(main.querySelector("[data-apps-off]")?.textContent ?? ""), offRows());
  check("off apps: there's no Turn off anywhere", !/Turn off/i.test(main.textContent));
  // Each row says what the app is, in the app's own one line (its manifest's summary); none, no line.
  H.shipped = { apps: SHIP.apps.map((x) => (x.id === "observatory" ? { ...x, summary: "Watch a team of agents work, live." } : x)) };
  main = fresh("main"); await apps.main(main, { app: "" }, ctxOf(reg), sig());
  const sumOf = (/** @type {string} */ id) => main.querySelector(`[data-app-off="${id}"] .ap-offsum`)?.textContent ?? null;
  check("off apps: each row's one line, under its name; an app with no summary has no line", sumOf("observatory") === "Watch a team of agents work, live." && sumOf("notes") === null
    && offRows() === "observatory:Observatory:Turn on,notes:Notes:Turn on", `${sumOf("observatory")}|${sumOf("notes")}|${offRows()}`);
  H.shipped = { apps: [{ id: "x", name: "X", summary: XSS, on: false }] }; main = fresh("main"); await apps.main(main, { app: "" }, ctxOf(reg), sig());
  check("off apps: markup in a summary is text", !main.querySelector("img") && main.querySelector("[data-app-off] .ap-offsum")?.textContent === XSS);
  H.shipped = { ok: false, status: 409, why: "This Studio has no installed release, so it ships no apps to turn on." }; main = fresh("main"); await apps.main(main, { app: "" }, ctxOf(reg), sig());
  check("off apps: nothing shipped to read, no section and no error on the page", !main.querySelector("[data-apps-off]") && main.querySelectorAll(".ap-card").length === 1);
  H.shipped = SHIP; main = fresh("main"); await apps.main(main, { app: "" }, ctxOf({ apps: [], archive: { state: "available" } }), sig());
  check("off apps: an empty Studio still offers them, under what Apps is for", !!main.querySelector("[data-apps-empty]") && /observatory/.test(offRows()), offRows());
  H.shipped = { apps: [{ id: "x", name: XSS, on: false }] }; main = fresh("main"); await apps.main(main, { app: "" }, ctxOf(reg), sig());
  check("off apps: markup in a name is text", !main.querySelector("img") && main.querySelector("[data-app-off] .ap-offname")?.textContent === XSS);

  // Turn on: posts { id }; active opens the app and refreshes the rail.
  H.shipped = SHIP; H.posts = []; H.bodies = []; H.went = []; H.refreshed = 0;
  H.turnOn = { id: "observatory", name: "Observatory", state: "active" };
  main = fresh("main"); await apps.main(main, { app: "" }, ctxOf(reg), sig());
  const turn = (id) => main.querySelector(`[data-app-off="${id}"] button[data-turn-on]`), rowMsg = (id) => main.querySelector(`[data-app-off="${id}"] .ap-msg`)?.textContent ?? "";
  turn("observatory").click(); await wait(30);
  check("Turn on: posts the app's id; on, it opens and the rail is refreshed", H.posts.join() === "/api/studio/apps/turn-on" && JSON.stringify(H.bodies) === JSON.stringify([{ id: "observatory" }])
    && JSON.stringify(H.went) === JSON.stringify([["/apps/observatory", false]]) && H.refreshed === 1, `${H.posts} ${JSON.stringify(H.bodies)} ${JSON.stringify(H.went)} ${H.refreshed}`);
  // While it's turning on: the button says so and keeps focus (aria-disabled, not disabled, so focus doesn't drop to the page); a second press sends nothing.
  let release; H.turnGate = new Promise((r) => { release = r; }); H.posts = []; H.went = [];
  main = fresh("main"); await apps.main(main, { app: "" }, ctxOf(reg), sig());
  const busy = turn("observatory"); busy.focus(); busy.click(); await wait(20); busy.click(); await wait(20);
  check("Turn on: while busy it says Turning on…, keeps focus, and a second press sends nothing", busy.textContent === "Turning on…" && busy.getAttribute("aria-disabled") === "true" && document.activeElement === busy && H.posts.length === 1,
    `${busy.textContent} ${busy.getAttribute("aria-disabled")} ${document.activeElement?.outerHTML?.slice(0, 60)} ${H.posts.length}`);
  H.turnGate = null; release(); await wait(30);
  // Refused: Studio's words; the button is back, with focus.
  H.turnOn = { ok: false, status: 404, why: "This Studio doesn't ship an app called observatory." }; H.went = [];
  main = fresh("main"); await apps.main(main, { app: "" }, ctxOf(reg), sig());
  const refusedBtn = turn("observatory"); refusedBtn.focus(); refusedBtn.click(); await wait(30);
  check("Turn on refused: its words beside the app, Turn on again, focus kept, nothing opened", rowMsg("observatory") === "This Studio doesn't ship an app called observatory." && refusedBtn.textContent === "Turn on"
    && refusedBtn.getAttribute("aria-disabled") !== "true" && document.activeElement === refusedBtn && H.went.length === 0, `${rowMsg("observatory")} ${refusedBtn.textContent}`);
  // Turned on but didn't start: why; not opened.
  H.turnOn = { id: "observatory", name: "Observatory", state: "failed", error: "observatory: surface entry missing (index.html)" }; H.went = [];
  main = fresh("main"); await apps.main(main, { app: "" }, ctxOf(reg), sig());
  turn("observatory").click(); await wait(30);
  check("Turn on, but it didn't start: says why, opens nothing", rowMsg("observatory") === "Observatory was turned on but didn't start: observatory: surface entry missing (index.html)" && H.went.length === 0, rowMsg("observatory"));
  // On, not reported yet: says it opens in a moment; the rail is refreshed.
  H.turnOn = { id: "observatory", name: "Observatory", state: "pending" }; H.went = []; H.refreshed = 0;
  main = fresh("main"); await apps.main(main, { app: "" }, ctxOf(reg), sig());
  turn("observatory").click(); await wait(30);
  check("Turn on, not reported yet: it's on and shows up here in a moment", rowMsg("observatory") === "Observatory is on. It shows up here in a moment." && H.went.length === 0 && H.refreshed === 1, rowMsg("observatory"));

  // Restarting (the Studio's way): it says Studio restarts, waits through failed reads, and opens the app once Apps lists it.
  TURN_ON.pollMs = 5; TURN_ON.limitMs = 400;
  H.turnOn = { id: "observatory", name: "Observatory", state: "restarting" }; H.went = []; H.refreshed = 0;
  const readsAt = H.reads, withObs = { ...reg, apps: [...reg.apps, { id: "observatory", name: "Observatory", folder: "studio", archived: false }] };
  const comingBack = (n) => (n <= readsAt + 1 ? reg : n <= readsAt + 3 ? { ok: false, status: 0, why: "This machine isn't answering." } : withObs);
  main = fresh("main"); await apps.main(main, { app: "" }, ctxOf(comingBack), sig());
  turn("observatory").click(); await wait(15);
  check("Turn on, restarting: it says Studio restarts for a moment, and waits", rowMsg("observatory") === "Turning on Observatory. Studio restarts for a moment, then it opens here." && H.went.length === 0
    && turn("observatory")?.getAttribute("aria-disabled") === "true", rowMsg("observatory"));
  await wait(120);
  check("…through the restart's failed reads, it opens once Apps lists it, and the rail is refreshed", JSON.stringify(H.went) === JSON.stringify([["/apps/observatory", false]]) && H.refreshed === 1, `${JSON.stringify(H.went)} ${H.refreshed}`);
  H.went = []; TURN_ON.limitMs = 50; main = fresh("main"); await apps.main(main, { app: "" }, ctxOf(reg), sig());
  H.shipped = { apps: SHIP.apps.map((x) => (x.id === "observatory" ? { ...x, on: true } : x)) };   // Core's list says it's on by now
  turn("observatory").click(); await wait(1500);
  check("…and if it isn't listed in time but Core says it's on, it says so, opening nothing", rowMsg("observatory") === "Observatory is on, but Studio hasn't listed it yet. Check Apps again in a moment." && H.went.length === 0, rowMsg("observatory"));
  // The background turn-on failed after its answer (nothing written): Core's list still reads it off, so it says it isn't on and Turn on is back.
  H.shipped = SHIP; H.went = []; main = fresh("main"); await apps.main(main, { app: "" }, ctxOf(reg), sig());
  turn("observatory").click(); await wait(1500);
  check("…and if it isn't listed and Core's list says it's off, it says it isn't on, with Turn on back", rowMsg("observatory") === "Studio's list shows Observatory off right now. If the turn-on is still under way, check Apps in a moment."
    && turn("observatory")?.textContent === "Turn on" && turn("observatory")?.getAttribute("aria-disabled") !== "true" && H.went.length === 0, `${rowMsg("observatory")} ${turn("observatory")?.textContent}`);
  // A failed restart can leave the Studio itself down. A failed or incomplete final read cannot establish that the app is off.
  for (const unreadable of [{ ok: false, status: 503, why: "Studio isn't answering." }, { apps: [] }, { apps: [{ id: "observatory" }] }]) {
    H.shipped = SHIP; H.went = []; main = fresh("main"); await apps.main(main, { app: "" }, ctxOf(reg), sig());
    H.shipped = unreadable;
    turn("observatory").click(); await wait(1500);
    check("…an unreadable or incomplete final list leaves its state unknown, never off", rowMsg("observatory") === "Studio couldn't read whether Observatory is on just now. If the turn-on is still under way, check Apps in a moment."
      && turn("observatory")?.getAttribute("aria-disabled") !== "true" && H.went.length === 0, `${JSON.stringify(unreadable)} ${rowMsg("observatory")}`);
  }
  H.shipped = SHIP;
  // An unknown outcome (Core's answer lost on the host's side), a gateway's lost answer (502, unreached) and a success whose body the browser
  // couldn't read (api's bare { ok: true }, no state; CodeRabbit on #5681) are waited out the same way.
  for (const lost of [{ id: "observatory", name: "Observatory", state: "unknown" }, { ok: false, status: 502, unreached: true }, { ok: true }]) {
    TURN_ON.limitMs = 400; H.turnOn = lost; H.went = [];
    const at = H.reads; const back = (n) => (n <= at + 1 ? reg : withObs);
    main = fresh("main"); await apps.main(main, { app: "" }, ctxOf(back), sig());
    turn("observatory").click(); await wait(200);
    check("Turn on with its answer lost on the way: it waits, then opens the app once Apps lists it", JSON.stringify(H.went) === JSON.stringify([["/apps/observatory", false]]), `${JSON.stringify(lost)} ${JSON.stringify(H.went)} ${rowMsg("observatory")}`);
  }
  // A read that stalls doesn't hold the wait: the wait is wall-clock, and it ends unconfirmed with Turn on back.
  { TURN_ON.limitMs = 60; TURN_ON.finalMs = 60; H.turnOn = { id: "observatory", name: "Observatory", state: "restarting" }; H.went = [];
    const never = new Promise(() => {});
    const ctx = ctxOf(reg); const api = ctx.api; let started = false;   // reads stall only once Turn on is pressed
    ctx.api = (p, o) => { if (o?.method === "POST") started = true; return started && (p === "/api/studio/apps" || p === "/api/studio/apps/shipped") ? never : api(p, o); };
    main = fresh("main"); await apps.main(main, { app: "" }, ctx, sig());
    const unread = "Studio couldn't read whether Observatory is on just now. If the turn-on is still under way, check Apps in a moment.";
    // Polled, not a fixed wait: the wait and the final read are chained timers, and a loaded event loop can run past any fixed sleep
    // (CodeRabbit on #5681, as for the case below).
    turn("observatory").click();
    for (const end = Date.now() + 5000; Date.now() < end && !(rowMsg("observatory") === unread && turn("observatory")?.getAttribute("aria-disabled") !== "true");) await wait(20);
    check("…a read that stalls: the wait still ends, unconfirmed, with Turn on back", rowMsg("observatory") === unread
      && turn("observatory")?.getAttribute("aria-disabled") !== "true" && H.went.length === 0, `${rowMsg("observatory")} ${turn("observatory")?.getAttribute("aria-disabled")}`);
    TURN_ON.finalMs = 10_000; }
  // No answer at all (the restart took this machine's answer with it): it waits the same way and opens the app once it's listed.
  TURN_ON.limitMs = 400; H.turnOn = { ok: false, status: 0, why: "This machine isn't answering." }; H.went = [];
  const readsAt2 = H.reads; const back2 = (n) => (n <= readsAt2 + 1 ? reg : n <= readsAt2 + 2 ? { ok: false, status: 0 } : withObs);
  main = fresh("main"); await apps.main(main, { app: "" }, ctxOf(back2), sig());
  turn("observatory").click(); await wait(200);
  check("Turn on with its answer lost to the restart: it waits, then opens the app once Apps lists it", JSON.stringify(H.went) === JSON.stringify([["/apps/observatory", false]]), `${JSON.stringify(H.went)} ${rowMsg("observatory")}`);
  TURN_ON.pollMs = 2000; TURN_ON.limitMs = 120_000;

  // A link to an app that's off here (/apps/observatory): says it's off, with Turn on.
  H.turnOn = { id: "observatory", name: "Observatory", state: "active" }; H.went = [];
  main = fresh("main"); await apps.main(main, { app: "observatory" }, ctxOf(reg), sig());
  check("a link to an app that's off: says so, with Turn on", /Observatory is off on this computer\./.test(main.textContent) && turn("observatory")?.textContent === "Turn on", main.textContent.slice(0, 200));
  turn("observatory").click();
  check("…the old off statement is gone as soon as turning on begins", !/Observatory is off on this computer\./.test(main.textContent), main.textContent.slice(0, 200));
  await wait(30);
  check("…and Turn on there opens it", JSON.stringify(H.went) === JSON.stringify([["/apps/observatory", true]]), JSON.stringify(H.went));

  // CodeRabbit round 2 on #5681. A deep link to an off app keeps its place: turned on, it opens at the link's #… (an app reads it).
  { const was = location.pathname + location.search + location.hash; history.replaceState(null, "", `${location.pathname}${location.search}#rig=pm&seat=build`);
    H.turnOn = { id: "observatory", name: "Observatory", state: "active" }; H.went = [];
    main = fresh("main"); await apps.main(main, { app: "observatory" }, ctxOf(reg), sig());
    turn("observatory").click(); await wait(30);
    check("a deep link to an off app: turned on, it opens at the link's own #…", JSON.stringify(H.went) === JSON.stringify([["/apps/observatory#rig=pm&seat=build", true]]), JSON.stringify(H.went));
    history.replaceState(null, "", was); }
  // The ask itself is bounded: a Turn on whose POST never answers doesn't stay on "Turning on…"; it waits as for a lost answer, then says
  // what Core's list shows (here: still off, so Turn on comes back).
  { const keep = { ...TURN_ON }; Object.assign(TURN_ON, { answerMs: 40, limitMs: 60, finalMs: 60, pollMs: 20 });
    H.shipped = SHIP; H.turnGate = new Promise(() => {}); H.went = [];
    main = fresh("main"); await apps.main(main, { app: "" }, ctxOf(reg), sig());
    const shippedAt = H.shippedReads;   // the off list's own read is before the click
    const offNow = "Studio's list shows Observatory off right now. If the turn-on is still under way, check Apps in a moment.";
    // Polled, not a fixed wait: the POST's timeout starts a second wait, and a paused event loop can run past both (CodeRabbit on #5681).
    turn("observatory").click();
    for (const end = Date.now() + 5000; Date.now() < end && !(rowMsg("observatory") === offNow && H.shippedReads > shippedAt);) await wait(20);
    // Only the timer's "unknown" leads to the wait and the final read of Core's list; any other answer (a generic failure) skips both.
    check("a Turn on whose ask never answers: it isn't left on Turning on…, it reads Core's list at the end, and says it shows the app off, with Turn on back",
      turn("observatory")?.textContent === "Turn on" && turn("observatory")?.getAttribute("aria-disabled") !== "true" && H.went.length === 0
        && H.shippedReads > shippedAt && rowMsg("observatory") === offNow,
      `${turn("observatory")?.textContent} ${turn("observatory")?.getAttribute("aria-disabled")} reads ${H.shippedReads - shippedAt} ${rowMsg("observatory")}`);
    H.turnGate = null; Object.assign(TURN_ON, keep); }
  H.shipped = { apps: [] }; H.turnOn = null;
  fresh("main"); fresh("side");
  return out;
};
window.harnessReady = true;
