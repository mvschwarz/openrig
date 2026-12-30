// Files through the template layer, as one browser: a fake ctx whose reads the test controls.
// It covers what a person meets: the sidebar's top-level places (this location's folders, pinned folders), the browser (breadcrumb, a
// folder's rows from the reads, a file opened in the main area or beside it for a quick look), Pin, a fresh read updating in place with
// focus kept, markup in any value drawn as text, the viewer (text, Markdown, PDF, pictures), Files not answering said with Try again, and
// leaving (abort) stopping the draw. It also carries the Node tests that drew Files with stand-in elements before (a files-not-answering
// test and a PDF view test).
import files, { pageTpl } from "/web/places/files/index.mjs";
import { render } from "/web/shell/tpl.mjs";
import { api } from "/web/shell/api.mjs";

const XSS = "<img src=x onerror=alert(1)>";
const NOT = { ok: false, status: 503, why: "Files isn't answering just now. Try again in a moment." };
const $ = (id) => document.getElementById(id);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const fresh = (id) => { const old = $(id), el = document.createElement("div"); el.id = id; old.replaceWith(el); return el; };
const href = ({ file, peek }) => `#/files/${file.root}/${file.path}${peek?.file ? `?peek=${peek.file.root}:${peek.file.path}` : ""}`;
const H = { reads: [] };
const WS = `harness-${Date.now()}`;   // its own pins key, so a run never meets an earlier run's pins
// ctx: answer(url, init) is what every read answers; reads are logged as [url, fresh].
const ctxOf = (answer, extra = {}) => ({ href, workspace: WS, refreshSidebar() {}, api: async (u, init) => { H.reads.push([u, init?.fresh]); return answer(u, init); }, ...extra });
const sig = () => new AbortController().signal;
const ROOTS = { roots: [{ id: "work", name: "work" }, { id: "media" }] };
const tree = (entries) => (u) => (u.startsWith("/api/studio/files/roots") ? ROOTS : { entries });
const crumbs = (el) => [...el.querySelectorAll(".or-crumbs li")].map((li) => li.textContent.trim()).join(" > ");

window.harness = { H, files };
window.harness.run = async () => {
  const out = [], check = (name, ok, detail = "") => out.push({ name, ok: !!ok, detail: String(detail).slice(0, 300) });

  // 1. The sidebar: only the top-level places. This location, its shared folders (the open one current), no folder contents.
  let side = fresh("side");
  await files.sidebar(side, { root: "work", path: "docs" }, ctxOf(tree([{ name: "notes.md", dir: false }])), sig());
  const rows = () => [...side.querySelectorAll(".or-tree-item")].map((a) => `${a.textContent.trim()}${a.getAttribute("aria-current") ? `*${a.getAttribute("aria-current")}` : ""}`).join("|");
  check("sidebar: this location, then its shared folders; the open one marked, nothing inside it", rows() === `${WS}|work*true|media` && !/notes\.md/.test(side.textContent), rows());
  check("sidebar: a shared folder links to its top", side.querySelector('[data-key="root:media"] a')?.getAttribute("href") === "#/files/media/");
  check("sidebar: only the roots (and the paired-machines list) were read", H.reads.every(([u]) => u.startsWith("/api/studio/files/roots") || u === "/api/places/machines/"), JSON.stringify(H.reads));

  // 2. A fresh read updates in place: rows are the same nodes, focus stays.
  const row = side.querySelector('[data-key="root:media"] a'); row.dataset.mark = "kept"; row.focus();
  await files.sidebar(side, { root: "work", path: "docs" }, ctxOf((u) => ({ roots: [...ROOTS.roots, { id: "shots" }] })), sig());
  check("a fresh read: the new folder arrives, existing rows are the same nodes", side.querySelector('[data-key="root:shots"]') && side.querySelector('[data-key="root:media"] a') === row && row.dataset.mark === "kept");
  check("a fresh read: focus stays on the row", document.activeElement === row);

  // 3. The browser: a breadcrumb, the folder's rows, folders opening here and files beside it for a quick look; Pin.
  let main = fresh("main");
  await files.main(main, { root: "work", path: "docs/plans" }, ctxOf(tree([{ name: "old", dir: true }, { name: "plan.md", dir: false, size: 3174, changed: new Date().toISOString() }, { name: "a.png", dir: false, size: 2_400_000 }])), sig());
  check("the breadcrumb: this location, the shared folder, each folder; the last isn't a link", crumbs(main) === `${WS} > work > docs > plans` && !main.querySelector(".or-crumbs li:last-child a")
    && main.querySelector(".or-crumbs li:nth-child(3) a")?.getAttribute("href") === "#/files/work/docs", crumbs(main));
  check("the head: the folder's name and what's in it", main.querySelector(".v2-title")?.textContent === "plans" && main.querySelector(".v2-sub")?.textContent === "1 folder, 2 files");
  const cells = [...main.querySelectorAll(".fl-table tbody tr")].map((tr) => [...tr.querySelectorAll("td")].map((td) => td.textContent.trim()).join(" / ")).join(" | ");
  check("the rows: name, when it changed (day first), size; a folder's own time and size are left empty", /^old \/ {2}\/ {2}\| plan\.md \/ Today, \d{1,2}:\d{2} [AP]M \/ 3\.1 KB \| a\.png \/ {2}\/ 2\.3 MB$/.test(cells), cells);
  check("a folder opens here; a file opens beside it for a quick look", main.querySelector(".fl-table a")?.getAttribute("href") === "#/files/work/docs/plans/old"
    && main.querySelectorAll(".fl-table a")[1]?.getAttribute("href") === "#/files/work/docs/plans?peek=work:docs/plans/plan.md");
  const pin = () => main.querySelector(".fl-pin");
  check("Pin, not yet pinned", pin()?.textContent.trim() === "Pin" && pin().getAttribute("aria-pressed") === "false");
  pin().click(); await wait(20);
  check("Pin pins the folder: Pinned, and kept for this machine", pin()?.textContent.trim() === "Pinned" && pin().getAttribute("aria-pressed") === "true"
    && localStorage.getItem(`studio:${WS}:files:pins`) === JSON.stringify([{ root: "work", path: "docs/plans" }]));
  side = fresh("side");
  await files.sidebar(side, { root: "work", path: "docs/plans" }, ctxOf(tree([])), sig());
  check("the sidebar lists it under Pinned, current, with its shared folder", side.querySelector(".or-tree-head")?.textContent === "Pinned" && side.querySelector('[data-key="pin:work:docs/plans"] a')?.getAttribute("aria-current") === "page"
    && side.querySelector('[data-key="pin:work:docs/plans"]').textContent.trim() === "planswork", side.querySelector('[data-key="pin:work:docs/plans"]')?.textContent);
  pin().click(); await wait(20);
  check("Pinned again unpins it", pin()?.textContent.trim() === "Pin" && localStorage.getItem(`studio:${WS}:files:pins`) === "[]");
  localStorage.removeItem(`studio:${WS}:files:pins`);
  main = fresh("main");
  await files.main(main, { root: "work", path: "empty" }, ctxOf(tree([])), sig());
  check("an empty folder says so", main.querySelector(".v2-sub")?.textContent === "This folder is empty." && !main.querySelector("table"));

  // 4. Files not answering: Reading, then not answering with Try again; Try again reads again.
  side = fresh("side"); let release;
  const gate = new Promise((r) => { release = r; });
  const first = files.sidebar(side, { root: "work", path: "" }, ctxOf(async () => { await gate; return ROOTS; }), sig()); await wait(10);
  check("a blank sidebar says it's reading while the read is pending", /Reading the files…/.test(side.textContent));
  release(); await first;
  main = fresh("main"); let mode = "down", calls = 0;
  await files.main(main, { root: "work", path: "docs" }, ctxOf(async () => { calls++; return mode === "down" ? NOT : { entries: [{ name: "notes.md", dir: false }] }; }), sig());
  check("not answering: said with Try again, never as a missing or empty folder, or taken for a file", /Files isn't answering just now/.test(main.textContent) && main.querySelector("[data-retry]")
    && !/isn't available here|couldn't be read|No folders|empty/.test(main.textContent));
  mode = "up"; main.querySelector("[data-retry]").click(); await wait(30);
  check("Try again reads the folder again", /notes\.md/.test(main.textContent) && calls === 2, calls);

  // 5. A picture that won't load in the quick look: its failed load asks the folder, fresh.
  for (const [answer, says] of [[NOT, true], [{ ok: false, status: 404, why: "That folder couldn't be read." }, false]]) {
    const v = fresh("main"); H.reads = [];
    await files.peek(v, { file: { root: "work", path: "shots/one.png" } }, ctxOf(() => answer), sig());
    const shown = !!v.querySelector("#pv img"), before = H.reads.length;
    for (let i = 0; i < 40 && H.reads.length === 0; i++) await wait(25);   // the browser's own failed load (the test server has no such file)
    await wait(30);
    check(`quick look picture (${says ? "not answering" : "a real miss"}): shown at once, its failed load asks the folder fresh`, shown && before === 0 && JSON.stringify(H.reads) === JSON.stringify([["/api/studio/files/tree?root=work&path=shots", true]]), JSON.stringify(H.reads));
    check(`quick look picture (${says ? "not answering" : "a real miss"}): ${says ? "says so with Try again" : "keeps the browser's own broken view"}`, says ? /Files isn't answering just now/.test(v.textContent) && v.querySelector("#pv [data-retry]") : !!v.querySelector("#pv img"));
  }

  // 6. The viewer: a file opened in the main area. An inline PDF, DOCX keeps Open the file, a miss says so.
  const fileView = async (name, status = 415, peek = false) => { const v = fresh("main"); const c = ctxOf((u) => (u.includes("/tree") ? { ok: false, status: 404 } : { ok: false, status, why: "Unavailable" }));
    if (peek) await files.peek(v, { file: { root: "media", path: name } }, c, sig()); else await files.main(v, { root: "media", path: name }, c, sig()); return v; };
  let v = await fileView("report.pdf"), fr = v.querySelector("#fv iframe");
  check("PDF: inline, with Open the file", fr?.title === "report.pdf" && fr.getAttribute("src") === "/api/studio/files/raw?root=media&path=report.pdf" && /Open the file/.test(v.textContent), fr?.outerHTML);
  for (const song of ["take.mp3", "take.M4A", "take.wav", "take.ogg", "take.flac"]) {
    const a = (await fileView(song)).querySelector("#fv audio");
    check(`sound (${song}): a player of its bytes`, !!a?.hasAttribute("controls") && a.getAttribute("src") === `/api/studio/files/raw?root=media&path=${song}`, a?.outerHTML ?? "no player");
    // These bytes don't exist here: the player's failed load asks the folder fresh, as a picture's does. Let it land in this step.
    await new Promise((r) => { a?.addEventListener("error", r, { once: true }); a?.addEventListener("loadedmetadata", r, { once: true }); setTimeout(r, 1500); }); await wait(50);
  }
  // Another machine's picture whose bytes don't come: the read's own words (too slow, not reached, not available there) with Try again,
  // never a guess that its OpenRig needs an update.
  { const v = fresh("main"), slow = "This file took too long to come from Rosa's laptop.";
    const c = ctxOf((u) => (u.includes("/raw") ? { ok: false, status: 504, why: slow } : u.includes("/tree") && /[?&]path=(&|$)/.test(u) ? { entries: [{ name: "shot.png", dir: false }] } : { ok: false, status: 404 }));
    await files.main(v, { root: "m:laptop:work", path: "shot.png" }, c, sig());
    await new Promise((r) => { const i = v.querySelector("#fv img"); if (!i) r(); i?.addEventListener("error", r, { once: true }); setTimeout(r, 1500); }); await wait(150);
    check("another machine's picture that doesn't come: that read's own words, with Try again", v.textContent.includes(slow) && !!v.querySelector("#fv [data-retry]") && !/may need an update/.test(v.textContent), v.textContent.slice(0, 300)); }
  // A page's own form, in the preview: its scripts run and its submit goes through (its handler runs), still never as this Studio.
  { const box = fresh("main"), page = URL.createObjectURL(new Blob(['<form><button>Go</button></form><script>document.forms[0].addEventListener("submit", (e) => { e.preventDefault(); parent.postMessage("form-submitted", "*"); }); document.forms[0].requestSubmit();<\/script>'], { type: "text/html" }));
    const got = new Promise((r) => { const on = (e) => { if (e.data === "form-submitted") { removeEventListener("message", on); r(true); } }; addEventListener("message", on); setTimeout(() => r(false), 1500); });
    render(pageTpl("form.html", page, ""), box);
    check("a page's own form in the preview: its submit handler runs", await got, box.querySelector("iframe")?.getAttribute("sandbox"));
    URL.revokeObjectURL(page); }
  check("a file in the main area: its name, and Download", v.querySelector(".v2-title")?.textContent === "report.pdf"
    && v.querySelector('.v2-switches a[download="report.pdf"]')?.getAttribute("href") === "/api/studio/files/raw?root=media&path=report.pdf");
  v = await fileView("report.pdf", 415, true);
  // The kicker is the readable place (none for a file at the root), never the path in capitals; the header names the file.
  check("PDF in the quick look", v.querySelector("#pv iframe") && !v.querySelector(".lab"));
  v = await fileView("report.docx");
  check("DOCX: no preview, Open the file", /No preview for this kind of file/.test(v.textContent) && !v.querySelector("iframe") && v.querySelector('.fprev a[target="_blank"]'));
  v = await fileView("missing.pdf", 404);
  check("a missing file says it isn't available", /This file isn't available here\. Unavailable/.test(v.textContent) && !v.querySelector("iframe"));
  check("the breadcrumb names the location, the shared folder and the file", crumbs(v) === `${WS} > media > missing.pdf`, crumbs(v));

  // 7. Text and Markdown: the file's own markup stays text; Markdown renders (escape-first) through the one trusted part.
  const read = (text, over = {}) => ctxOf((u) => (u.includes("/tree") ? { ok: false, status: 404 } : u.includes("/files/read") ? { text, ...over } : { ok: false }));
  main = fresh("main");
  await files.main(main, { root: "work", path: `docs/${XSS}/a.txt` }, read(`line one\n${XSS}`, { truncated: true }), sig());
  check("a text file: its markup is text, the breadcrumb too", !main.querySelector("img") && main.querySelector("pre.term")?.textContent === `line one\n${XSS}` && crumbs(main) === `${WS} > work > docs > ${XSS} > a.txt`, crumbs(main));
  check("a large file says it shows the start", /Showing the start of this file\. Open all of it/.test(main.textContent) && main.querySelector("p.sub a.or-link")?.getAttribute("target") === "_blank");
  main = fresh("main");
  await files.main(main, { root: "work", path: "docs/plan.md" }, read(`# Plan\n\nPick **A4**.\n\n<script>window.PWN=1</script> ${XSS}`), sig());
  check("Markdown renders, raw HTML in it stays text", main.querySelector("article.doc h1")?.textContent === "Plan" && main.querySelector("article.doc strong")?.textContent === "A4"
    && !main.querySelector("article.doc script, article.doc img") && main.querySelector("article.doc").textContent.includes("<script>") && !window.PWN, main.querySelector("article.doc")?.innerHTML.slice(0, 200));
  // This machine's file offers no "Edit in" link and asks nothing of the Apps list, even when an Apps answer names this folder.
  main = fresh("main"); H.reads = [];
  await files.main(main, { root: "work", path: "docs/plan.md" }, ctxOf((u) => (u.startsWith("/api/studio/apps") ? { apps: [{ id: "files", name: "Files", roots: ["work"] }] }
    : u.includes("/tree") ? { ok: false, status: 404 } : u.includes("/files/read") ? { text: "# Plan" } : { ok: false })), sig());
  await wait(50);
  check("this machine's file: no Edit in link, and no Apps lookup", !/Edit in/.test(main.textContent) && !main.querySelector('a[href^="/apps/"]') && !H.reads.some(([u]) => u.startsWith("/api/studio/apps"))
    && !!main.querySelector('.v2-switches a[download="plan.md"]'), `${main.querySelector(".v2-switches")?.textContent} | ${JSON.stringify(H.reads)}`);
  v = fresh("main");
  await files.peek(v, { file: { root: "work", path: "docs/plan.md" } }, read("# Plan"), sig());
  check("Markdown in the quick look is compact", v.querySelector("#pv article.doc")?.getAttribute("style") === "font-size:15px");

  // 8. Markup in names is text; no folders shared says so; with folders shared and none chosen, they're the first page.
  side = fresh("side");
  await files.sidebar(side, { root: "work", path: "" }, ctxOf(() => ({ roots: [{ id: "work", name: XSS }] })), sig());
  check("markup in a folder's name is text, never an element (sidebar)", !side.querySelector("img") && side.textContent.includes(XSS), side.textContent);
  main = fresh("main");
  await files.main(main, { root: "work", path: "" }, ctxOf(tree([{ name: XSS, dir: true }])), sig());
  check("markup in a folder's name is text, never an element (browser)", !main.querySelector("img") && main.querySelector(".fl-table").textContent.includes(XSS));
  main = fresh("main");
  await files.main(main, { root: "", path: "" }, ctxOf(() => ({ ok: false, why: "No folders are shared on this Studio." })), sig());
  check("no folders shared: said plainly, never 'choose a file'", /No folders are shared on this Studio\./.test(main.textContent) && !/Choose a file/.test(main.textContent));
  main = fresh("main");
  await files.main(main, { root: "", path: "" }, ctxOf(tree([])), sig());
  check("folders shared, none chosen: they're the browser's first page", main.querySelector(".v2-sub")?.textContent === "2 folders shared on this machine"
    && [...main.querySelectorAll(".fl-table a")].map((a) => a.getAttribute("href")).join(" ") === "#/files/work/ #/files/media/" && !/Choose a file/.test(main.textContent));

  // 9. Leaving: an aborted draw draws nothing more and reads nothing more.
  side = fresh("side"); const lc = new AbortController(), leavingReads = []; let rel; const g = new Promise((r) => { rel = r; });
  // Other viewers can finish their media-error probes here; count only this aborted sidebar's own reads.
  H.reads = [];
  const pending = files.sidebar(side, { root: "work", path: "docs" }, ctxOf(async (u) => { leavingReads.push(u); await g; return tree([{ name: "x", dir: false }])(u); }), lc.signal);
  await wait(10); lc.abort(); rel(); await pending; const n = leavingReads.length; await wait(200);
  check("leaving: nothing is drawn after the route's signal aborts", /Reading the files…/.test(side.textContent) && !side.querySelector(".or-tree"), side.textContent);
  check("leaving: no reads after the route's signal aborts", leavingReads.length === n && n === 1, `${n} -> ${leavingReads.length}: ${JSON.stringify(leavingReads)}`);
  // 10. Another machine's file, in a folder its Core lists as taking changes: Edit, type, Save goes through this Studio's write with the
  // version it was opened at, and the machine holds one new version. A change made there since: the save is refused (nothing saved) and the
  // person's text stays. A save that may have gone through keeps Save off. A folder that doesn't take changes stays read only.
  const A = { text: "first line\n", mtime: 1000, versions: 1, posts: [] };
  // The host's answers as the wire carries them, read through the page's real api() (web/shell/api.mjs), never a ctx.api stub: a field
  // api() drops (as it once dropped the save's code) is dropped here too.
  const wire = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const host = async (u, init) => {
    if (u === "/api/places/machines/") return wire(200, { machines: [{ id: "lab", name: "Lab box", reach: "ok" }] });
    if (u === "/api/places/machinefiles/lab/roots") return wire(200, { roots: [{ id: "m:lab:notes", name: "notes", ...(A.rootsWrites === undefined ? {} : { writes: A.rootsWrites }) }] });
    if (u.startsWith("/api/places/machinefiles/lab/tree")) return wire(404, { ok: false, why: "Not here." });
    if (u.startsWith("/api/places/machinefiles/lab/read")) {
      // holdNext: the next read waits until the test lets it go, then answers with what's there at that moment.
      if (A.holdNext) { A.holdNext = false; await new Promise((go) => { A.release = go; }); }
      // holdReads: the next n reads each wait, in order, until the test lets them go (A.held[i]()).
      else if (A.holdReads) { A.holdReads--; await new Promise((go) => { (A.held ??= []).push(go); }); }
      return wire(200, { text: A.text, truncated: !!A.cut, mtime: A.mtime });
    }
    if (u === "/api/studio/files/write" && init?.method === "POST") {
      const b = JSON.parse(init.body); A.posts.push(b);
      // holdWrite: this write waits until the test lets it go (a save still on its way when the person presses Cancel).
      if (A.holdWrite) { A.holdWrite = false; await new Promise((go) => { A.releaseWrite = go; }); }
      if (A.mode === "maybe") return wire(503, { ok: false, code: "maybe_saved", why: "It may have been saved. Open the file again to check before saving again." });
      if (b.baseMtime !== A.mtime) return wire(409, { ok: false, conflict: true, why: "It changed since you opened it, so nothing was saved.", text: A.text, mtime: A.mtime });
      A.text = b.content; A.mtime += 1; A.versions += 1; return wire(200, { ok: true, mtime: A.mtime, rev: "a".repeat(40) });
    }
    return wire(404, { ok: false, why: "Not a Studio route." });
  };
  const realFetch = window.fetch;
  const pairedCtx = (rootsWrites) => { A.rootsWrites = rootsWrites; window.fetch = host; return ctxOf((u, init) => api(u, init)); };
  const openPaired = async (writes) => { const v = fresh("main"); await files.main(v, { root: "m:lab:notes", path: "plan.md" }, pairedCtx(writes), sig()); return v; };
  const type = (v, text) => { const box = v.querySelector("textarea[data-file-text]"); box.value = text; box.dispatchEvent(new Event("input", { bubbles: true })); };
  const until = async (fn, ms = 2000) => { const t0 = Date.now(); while (!fn() && Date.now() - t0 < ms) await wait(20); return fn(); };
  let pv = await openPaired(true);
  check("another machine's writable folder: Edit offered, where it is said, no read-only line", pv.querySelector("[data-file-edit]") && /On Lab box\. Saving here changes it there\./.test(pv.textContent) && !/Read only/.test(pv.textContent), pv.textContent);
  pv.querySelector("[data-file-edit]").click(); await until(() => pv.querySelector("textarea[data-file-text]"));
  check("Edit: the whole text in a box, with Save and Cancel", pv.querySelector("textarea[data-file-text]")?.value === "first line\n" && pv.querySelector("[data-file-save]") && pv.querySelector("[data-file-cancel]"));
  type(pv, "first line\nsecond line from the browser\n"); pv.querySelector("[data-file-save]").click();
  await until(() => /Saved on Lab box\./.test(pv.textContent) && /second line from the browser/.test(pv.textContent));   // its new text comes a moment after
  check("Save: one write, this Studio's own route, with the version it was opened at", A.posts.length === 1 && A.posts[0].root === "m:lab:notes" && A.posts[0].path === "plan.md" && A.posts[0].baseMtime === 1000 && A.posts[0].content === "first line\nsecond line from the browser\n", JSON.stringify(A.posts));
  check("Save: the machine holds one new version, and the page says it's saved and shows the new text", A.versions === 2 && /Saved on Lab box\./.test(pv.textContent) && /second line from the browser/.test(pv.textContent) && !pv.querySelector("textarea"), pv.textContent);
  // A stale save: opened at one version, the file changed there before Save.
  pv = await openPaired(true); pv.querySelector("[data-file-edit]").click(); await until(() => pv.querySelector("textarea[data-file-text]"));
  A.text = "changed on the lab box\n"; A.mtime += 5;   // someone changed it there
  type(pv, "my stale edit\n"); pv.querySelector("[data-file-save]").click();
  await until(() => /It changed since you opened it/.test(pv.textContent));
  check("a stale save: refused in the machine's words, nothing saved, the person's text kept and Save still there", /It changed since you opened it, so nothing was saved\./.test(pv.textContent)
    && A.text === "changed on the lab box\n" && A.versions === 2 && pv.querySelector("textarea[data-file-text]")?.value === "my stale edit\n" && !pv.querySelector("[data-file-save]").disabled, `${A.text}|${A.versions}`);
  // The conflict is resolved from the editor: theirs is shown beside the person's words, and Save mine over it saves against the version
  // that's there now; the person's words were never lost.
  await until(() => pv.querySelector("[data-file-theirs]"));
  check("a conflict: theirs shown beside, the person's words kept", pv.querySelector("[data-file-theirs]")?.textContent === "changed on the lab box\n" && !!pv.querySelector("[data-file-over]"), pv.textContent.slice(0, 300));
  const before = A.posts.length; pv.querySelector("[data-file-over]")?.click();
  await until(() => /Saved on Lab box\./.test(pv.textContent));
  check("Save mine over it: saved against the version there now", A.posts.length === before + 1 && A.posts.at(-1).baseMtime === A.mtime - 1 && A.text === "my stale edit\n" && /Saved on Lab box\./.test(pv.textContent), JSON.stringify(A.posts.at(-1)));
  // A file made on Windows (CRLF, with a byte-order mark): a save keeps its line endings and the mark; only what was typed changes.
  A.text = "\ufeffline1\r\nline2\r\n";
  pv = await openPaired(true); pv.querySelector("[data-file-edit]").click(); await until(() => pv.querySelector("textarea[data-file-text]"));
  type(pv, "\ufeffline1\nline2\nx"); pv.querySelector("[data-file-save]").click();
  await until(() => /Saved on Lab box\./.test(pv.textContent));
  check("a CRLF file: saved with its CRLF and its mark kept", A.posts.at(-1)?.content === "\ufeffline1\r\nline2\r\nx", JSON.stringify(A.posts.at(-1)?.content));
  // A file that mixes line endings: not offered for a change here, said why (a box would rewrite them all).
  A.text = "a\r\nb\nc\n";
  pv = await openPaired(true); pv.querySelector("[data-file-edit]").click(); await until(() => /mixes line endings/.test(pv.textContent));
  check("a file with mixed line endings: no box, and why", !pv.querySelector("textarea[data-file-text]") && /mixes line endings/.test(pv.textContent), pv.textContent.slice(0, 200));
  // A file with a lone carriage return (an old Mac file, a log's progress line): not offered either, since a box would turn it into a
  // line break nobody typed.
  A.text = "a\rb\n";
  pv = await openPaired(true); pv.querySelector("[data-file-edit]").click(); await until(() => /can't keep/.test(pv.textContent));
  check("a file with a lone carriage return: no box, and why", !pv.querySelector("textarea[data-file-text]") && /can't keep/.test(pv.textContent), pv.textContent.slice(0, 200));
  A.text = "first line\n";
  // A conflict whose file has grown there past the read limit: what's there now can't all be shown, so it isn't offered to be saved over
  // (that would replace a part the person never saw). Said, the person's words kept.
  pv = await openPaired(true); pv.querySelector("[data-file-edit]").click(); await until(() => pv.querySelector("textarea[data-file-text]"));
  A.text = "grown on the lab box\n"; A.mtime += 5; A.cut = true;
  type(pv, "mine\n"); pv.querySelector("[data-file-save]").click();
  await until(() => /too large to show here whole/.test(pv.textContent), 1500); A.cut = false;
  check("a conflict with the file grown past the read limit: no Save mine over it, said, the person's words kept", !pv.querySelector("[data-file-over]") && !pv.querySelector("[data-file-theirs]")
    && /too large to show here whole/.test(pv.textContent) && pv.querySelector("textarea[data-file-text]")?.value === "mine\n", pv.textContent.slice(0, 300));
  // …and the whole file is a click away there, without leaving the box (the page's own Download is hidden while editing).
  const dl = pv.querySelector("[data-file-conflict] a[download]");
  check("…with a Download of what's there now beside it, the person's words kept", /^\/api\/studio\/files\/raw\?/.test(dl?.getAttribute("href") ?? "") && /plan\.md/.test(dl.getAttribute("href"))
    && dl.getAttribute("download") === "plan.md" && pv.querySelector("textarea[data-file-text]")?.value === "mine\n", pv.querySelector("[data-file-conflict]")?.innerHTML);
  A.text = "first line\n";
  // A save that may have gone through: said, and Save stays off (a second press would read the person's own words as someone else's).
  pv = await openPaired(true); pv.querySelector("[data-file-edit]").click(); await until(() => pv.querySelector("textarea[data-file-text]"));
  A.mode = "maybe"; type(pv, "uncertain\n"); pv.querySelector("[data-file-save]").click();
  await until(() => /It may have been saved/.test(pv.textContent)); A.mode = "";
  check("a save that may have gone through: said, Save off, text kept", /It may have been saved/.test(pv.textContent) && pv.querySelector("[data-file-save]").disabled && pv.querySelector("textarea[data-file-text]")?.value === "uncertain\n");
  // The same from a conflict: Save mine over it may have gone through, so it goes off too, beside Save (a second press would show the
  // person's own words as someone else's change).
  pv = await openPaired(true); pv.querySelector("[data-file-edit]").click(); await until(() => pv.querySelector("textarea[data-file-text]"));
  A.text = "changed on the lab box again\n"; A.mtime += 5;
  type(pv, "mine, uncertain\n"); pv.querySelector("[data-file-save]").click();
  await until(() => pv.querySelector("[data-file-over]"));
  A.mode = "maybe"; const overPosts = A.posts.length; pv.querySelector("[data-file-over]")?.click();
  await until(() => /It may have been saved/.test(pv.textContent)); A.mode = "";
  check("Save mine over it may have gone through: said, both Save and Save mine over it off, text kept", /It may have been saved/.test(pv.textContent) && A.posts.length === overPosts + 1
    && pv.querySelector("[data-file-save]")?.disabled && pv.querySelector("[data-file-over]")?.disabled && pv.querySelector("textarea[data-file-text]")?.value === "mine, uncertain\n",
    `save ${pv.querySelector("[data-file-save]")?.disabled} over ${pv.querySelector("[data-file-over]")?.disabled} posts ${A.posts.length - overPosts}`);
  // A closed editor's late reread never acts in the editor that replaced it: a CRLF file changed there to LF; the person's save is refused,
  // and before its reread of what's there now lands, they Cancel and Edit again (the file's LF now). The old editor's conflict, and its Save
  // mine over it (with the old editor's CRLF and version), never appear in the new one; the new one saves with the file's own LF.
  A.text = "one\r\ntwo\r\n";
  pv = await openPaired(true); pv.querySelector("[data-file-edit]").click(); await until(() => pv.querySelector("textarea[data-file-text]"));
  A.text = "one\ntwo\nthree\n"; A.mtime += 5; A.holdNext = true;
  type(pv, "mine in the first editor\n"); pv.querySelector("[data-file-save]").click();
  await until(() => /It changed since you opened it/.test(pv.textContent) && A.release);
  pv.querySelector("[data-file-cancel]").click(); await until(() => pv.querySelector("[data-file-edit]"));
  pv.querySelector("[data-file-edit]").click(); await until(() => pv.querySelector("textarea[data-file-text]")?.value === "one\ntwo\nthree\n");
  A.release?.(); A.release = null; await wait(150);
  check("a closed editor's late reread: nothing of it in the editor that replaced it (no theirs, no Save mine over it, no old words)", !pv.querySelector("[data-file-theirs]") && !pv.querySelector("[data-file-over]")
    && !/It changed since you opened it/.test(pv.textContent) && pv.querySelector("textarea[data-file-text]")?.value === "one\ntwo\nthree\n", pv.querySelector("[data-file-conflict]")?.innerHTML ?? "no slot");
  const reopened = A.posts.length; type(pv, "one\ntwo\nthree\nfour\n"); pv.querySelector("[data-file-save]").click();
  await until(() => /Saved on Lab box\./.test(pv.textContent));
  check("…and the new editor saves with the file's own line endings, at its version", A.posts.length === reopened + 1 && A.posts.at(-1).content === "one\ntwo\nthree\nfour\n" && A.posts.at(-1).baseMtime === A.mtime - 1, JSON.stringify(A.posts.at(-1)));
  // Save, then Cancel while the save is on its way: the editor is gone, but a save that landed is still said, on the page itself, and the
  // page shows what's there now.
  A.text = "first line\n";
  pv = await openPaired(true); pv.querySelector("[data-file-edit]").click(); await until(() => pv.querySelector("textarea[data-file-text]"));
  A.holdWrite = true; type(pv, "saved after cancel\n"); pv.querySelector("[data-file-save]").click();
  await until(() => A.releaseWrite);
  pv.querySelector("[data-file-cancel]").click(); await until(() => pv.querySelector("[data-file-edit]"));
  A.releaseWrite?.(); A.releaseWrite = null;
  await until(() => /Saved on Lab box\./.test(pv.textContent) && /saved after cancel/.test(pv.textContent));
  check("Save then Cancel: the save that landed is still said, on the page, with the text there now", /Saved on Lab box\./.test(pv.textContent) && /saved after cancel/.test(pv.textContent)
    && !pv.querySelector("textarea[data-file-text]"), pv.textContent.slice(0, 300));
  // …and that refresh never draws over an editor opened while it was reading: Save, Cancel, the save lands and its refresh's read is held,
  // Edit again and type, then the refresh's read lands. The new editor and its words stay.
  A.text = "first line\n";
  pv = await openPaired(true); pv.querySelector("[data-file-edit]").click(); await until(() => pv.querySelector("textarea[data-file-text]"));
  A.holdWrite = true; type(pv, "saved, then reopened\n"); pv.querySelector("[data-file-save]").click();
  await until(() => A.releaseWrite);
  pv.querySelector("[data-file-cancel]").click(); await until(() => pv.querySelector("[data-file-edit]"));
  await wait(100);   // Cancel's own refresh finishes
  A.holdNext = true; A.releaseWrite?.(); A.releaseWrite = null;
  await until(() => A.release);   // the landed save's refresh is reading, held
  pv.querySelector("[data-file-edit]")?.click(); await until(() => pv.querySelector("textarea[data-file-text]"));
  type(pv, "my words in the new editor\n");
  A.release?.(); A.release = null; await wait(150);
  check("a refresh that lands after a new editor opened never draws over it: the editor and its words stay", pv.querySelector("textarea[data-file-text]")?.value === "my words in the new editor\n"
    && !pv.querySelector("[data-file-edit]"), pv.textContent.slice(0, 300));
  // The other order: the landed save's view starts while the new editor's own first read is still out. The editor takes the page when it
  // draws, so that view never replaces it either.
  A.text = "first line\n";
  pv = await openPaired(true); pv.querySelector("[data-file-edit]").click(); await until(() => pv.querySelector("textarea[data-file-text]"));
  A.holdWrite = true; type(pv, "saved, then the other order\n"); pv.querySelector("[data-file-save]").click();
  await until(() => A.releaseWrite);
  pv.querySelector("[data-file-cancel]").click(); await until(() => pv.querySelector("[data-file-edit]"));
  await wait(100);   // Cancel's own view finishes
  A.held = []; A.holdReads = 2;
  pv.querySelector("[data-file-edit]")?.click(); await until(() => A.held.length === 1);   // the new editor's first read, held
  A.releaseWrite?.(); A.releaseWrite = null; await until(() => A.held.length === 2);   // the landed save's view read, held
  A.held[0](); await until(() => pv.querySelector("textarea[data-file-text]"));
  type(pv, "words while a view was still reading\n");
  A.held[1](); await wait(150); A.held = []; A.holdReads = 0;
  check("a view started while a new editor was opening never replaces it: the editor and its words stay", pv.querySelector("textarea[data-file-text]")?.value === "words while a view was still reading\n"
    && !pv.querySelector("[data-file-edit]"), pv.textContent.slice(0, 300));
  A.text = "first line\n";
  // Read-only controls: the folder says writes: false, or says nothing.
  for (const w of [false, undefined]) {
    const ro = await openPaired(w);
    check(`a folder that ${w === false ? "doesn't take changes" : "says nothing about changes"}: read only, no Edit`, !ro.querySelector("[data-file-edit]") && /Read only: change it on Lab box\./.test(ro.textContent), ro.textContent);
  }

  window.fetch = realFetch;
  fresh("main"); fresh("side");
  return out;
};
window.harnessReady = true;
