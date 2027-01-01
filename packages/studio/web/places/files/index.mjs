// @ts-check
// Files place: one browser. The sidebar lists only the top-level places: this location's folders and the
// pinned folders. The main area is the browser: a breadcrumb, the folder's rows (name, when it changed, size), and a file opened in the main
// area, or beside it in the shell's side panel for a quick look.
// Access boundaries are the host's (the roots it serves, its refusals); this place only shows what the host answers, and says so when it refuses.
import { qs } from "../../shell/html.mjs";
import { icon } from "../../kit/icons.mjs";
import { dayClock } from "../../shell/times.mjs";
import { hereName } from "../agents/machines.mjs";
import { hereSubOf, LWORDS } from "../agents/locations.mjs";
import { pairedMachines, hasPaired } from "../../shell/paired.mjs";

/** A paired machine's place in Files: m:<machine> (its folders) or m:<machine>:<folder>. @param {unknown} root */
export const machineRoot = (root) => { const m = /^m:([A-Za-z0-9][A-Za-z0-9._-]{0,63})(?::([^:\x00-\x1f\x7f]{1,120}))?$/.exec(String(root ?? "")); return m ? { machine: m[1], folder: m[2] ?? "" } : null; };
/** The Files read for a root: this machine's own file server, or a paired machine's folders through home's Core (places/machinefiles.mjs).
 *  @param {"roots" | "tree" | "read"} kind @param {string} root @param {string} [path] */
export const filesUrl = (kind, root, path = "") => { const m = machineRoot(root);
  return m ? `/api/places/machinefiles/${encodeURIComponent(m.machine)}/${kind}${kind === "roots" ? "" : qs({ root, path })}` : `/api/studio/files/${kind}${kind === "roots" ? "" : qs({ root, path })}`; };
/**
 * A link written on another machine names that machine's own folder (a Press page written on a paired machine and read here):
 * a plain folder name this Studio doesn't share is the folder of that name on the ONE paired machine that shares it, as m:<machine>:<name>.
 * null when this Studio shares it, no paired machine does, more than one does (never a guess), or the lists can't be read.
 * @param {any} ctx @param {string} root @param {AbortSignal} [signal] @returns {Promise<string | null>}
 */
export async function pairedRootOf(ctx, root, signal) {
  if (!root || machineRoot(root)) return null;
  const mine = await Promise.resolve(ctx.api("/api/studio/files/roots", { signal })).catch(() => null);
  if (!mine || (mine.ok === false && mine.none !== true) || (mine.roots ?? []).some((/** @type {any} */ r) => r?.id === root || r?.name === root)) return null;
  const ms = await pairedMachines(ctx);
  if (!hasPaired(ms) || signal?.aborted) return null;
  const hits = (await Promise.all(/** @type {{ id: string }[]} */ (ms).map(async (m) => {
    const r = await Promise.resolve(ctx.api(filesUrl("roots", `m:${m.id}`), { signal })).catch(() => null);
    return Array.isArray(r?.roots) && r.roots.some((/** @type {any} */ x) => x?.name === root) ? `m:${m.id}:${root}` : null;
  }))).filter(Boolean);
  return hits.length === 1 ? /** @type {string} */ (hits[0]) : null;
}
/** A paired machine's name, as Agents shows it (the machines list), else its id. @param {any[] | null} list @param {string} id */
const machineName = (list, id) => (Array.isArray(list) ? list.find((m) => m?.id === id)?.name : null) ?? id;

export const FWORDS = Object.freeze({
  files: "Files", pinned: "Pinned", machines: "Machines", where: "Where",
  name: "Name", changed: "Changed", size: "Size",
  pin: "Pin", pinnedOn: "Pinned", download: "Download",
  empty: "This folder is empty.", noFolders: "No folders are shared on this machine.",
  // No folders shared here while other machines are paired: Files reads only this machine, and the project files are on the others.
  noFoldersFleet: (/** @type {string} */ here) => `${here} shares no folders. Your other machines' shared folders are listed under Machines.`,
  // A paired machine's folders (places/machinefiles.mjs), read only through this Studio's own OpenRig.
  // "read only here" only where none of them takes changes (each folder's own writes, as that machine's Core lists it).
  machineFolders: (/** @type {number} */ n, anyWrites = false) => `${n} folder${n === 1 ? "" : "s"} shared${anyWrites ? "" : " · read only here"}`,
  // A text file in another machine's folder that takes changes: edited here, saved there (places/machinefiles.mjs) as one version by who saved it.
  onMachine: (/** @type {string} */ m) => `On ${m}. Saving here changes it there.`,
  edit: "Edit", save: "Save", cancel: "Cancel", saving: "Saving…",
  saved: (/** @type {string} */ m) => `Saved on ${m}.`,
  // Opening it to edit: only a whole text file with its version known can be saved without overwriting a change made since.
  cantEdit: "This file can't be edited here: open it again, or change it on its own machine.",
  mixedEnds: (/** @type {string} */ m) => `This file mixes line endings, so a change here would rewrite them all. Change it on ${m} itself.`,
  loneCr: (/** @type {string} */ m) => `This file has a line break this page can't keep (a lone carriage return), so a change here would rewrite it. Change it on ${m} itself.`,
  theirsCut: (/** @type {string} */ m) => `It's changed on ${m}, and it's now too large to show here whole, so it can't be saved over from here. Your words are still in the box.`,
  downloadTheirs: "Download what's there now",
  theirs: (/** @type {string} */ m) => `What's on ${m} now. Your words are still in the box.`,
  saveOver: "Save mine over it",
  // A save whose answer didn't come back (no answer, or a gateway's in the Studio's place): it may or may not have been made. The words stay
  // in the box and Save stays: saving again goes by the version it was opened at, so a save that did land comes back as what's there now.
  lost: (/** @type {string} */ m) => `${m}'s answer didn't come back, so this may or may not have saved. Your words are still here: Save again checks the version there first.`,
  noMachineFolders: (/** @type {string} */ m) => `${m} shares no folders.`,
  openThere: (/** @type {string} */ m) => `This didn't come through from ${m}. Open it on ${m} itself, or try again in a moment.`,
  readOnly: (/** @type {string} */ m) => `Read only: change it on ${m}.`,
  // A machine's row in the sidebar when its folders aren't listed: why, in two words.
  metaOlder: "needs a newer OpenRig", metaNone: "no folders shared", metaUnreachable: "not reachable", metaUnread: "not read",
  /** "2 folders, 6 files" (only the parts there are). */
  counts: (/** @type {number} */ d, /** @type {number} */ f) => [d ? `${d} folder${d === 1 ? "" : "s"}` : "", f ? `${f} file${f === 1 ? "" : "s"}` : ""].filter(Boolean).join(", "),
  places: (/** @type {number} */ n) => `${n} folder${n === 1 ? "" : "s"} shared on this machine`,
  quickLook: (/** @type {string} */ name) => `Quick look at ${name}`,
});

/** A file's size in words: "812 B", "3.1 KB", "41.8 MB", "1.2 GB". "" when it isn't known. @param {unknown} n */
export function sizeWords(n) {
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return "";
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"]; let v = n / 1024, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v < 100 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;   // the board: "11.4 KB", "41.8 MB", "92 GB"
}

// Pinned folders, per browser and per machine (as the Agents page keeps its pins): [{ root, path }].
const pinKey = (/** @type {any} */ ctx) => `studio:${(ctx?.workspaceKey ?? ctx?.workspace) || "-"}:files:pins`;
/** @returns {{ root: string, path: string }[]} */
export function pinsOf(/** @type {any} */ ctx) {
  try { const v = JSON.parse(globalThis.localStorage?.getItem(pinKey(ctx)) ?? "null"); if (Array.isArray(v)) return v.filter((p) => p && typeof p.root === "string" && typeof p.path === "string"); } catch { /* storage off */ }
  const v = ctx?.store?.get?.("files:pins", null); return Array.isArray(v) ? v : [];
}
function setPins(/** @type {any} */ ctx, /** @type {{ root: string, path: string }[]} */ pins) {
  try { globalThis.localStorage?.setItem(pinKey(ctx), JSON.stringify(pins)); } catch { /* storage off: the tab store */ }
  ctx?.store?.set?.("files:pins", pins);
}
const samePlace = (/** @type {{ root: string, path: string }} */ a, /** @type {{ root: string, path: string }} */ b) => a.root === b.root && a.path === b.path;
const iconOf = (/** @type {string} */ name) => trusted(`<span class="or-tree-icon" aria-hidden="true">${icon(name, { size: 14 })}</span>`);
/** A row's icon: a folder, a picture, a film, a sound, else the kit's document (1.11.0). */
const rowIcon = (/** @type {boolean} */ dir, /** @type {string} */ name) => {
  const k = dir ? "files" : KIND(name) === "image" ? "image" : KIND(name) === "video" ? "film" : KIND(name) === "audio" ? "music" : "document";
  return trusted(`<span class="fl-ic" aria-hidden="true">${icon(k, { size: 14 })}</span>`);
};
/** This location's line: "<name> · OpenRig hosts" (or "your computer"), as the Agents page names it. @param {any} ctx */
const hereLine = (ctx) => { const sub = hereSubOf(ctx); return { name: hereName(ctx), sub, ic: sub === LWORDS.hosted ? "hosts" : "computer" }; };

/** Where a file is, for people: a slice's file reads "<mission> › <slice, its hyphens as spaces>"
 *  ("local-photo-sheet › 02 print readiness"); a mission's own file "<mission>"; anything else its last two folders, "a › b". The file's
 *  own name is the viewer's header, so it isn't repeated. @param {string} path */
export function placeWords(path) {
  const parts = String(path ?? "").split("/").filter(Boolean).slice(0, -1);
  const m = parts.lastIndexOf("missions");
  if (m >= 0 && parts[m + 1]) {
    const mission = parts[m + 1], s = parts.indexOf("slices", m + 2);
    return s >= 0 && parts[s + 1] ? `${mission} \u203a ${parts[s + 1].replace(/-/g, " ")}` : mission;
  }
  return parts.slice(-2).join(" \u203a ");
}
import { html, render, nothing, repeat, trusted, mount } from "../../shell/tpl.mjs";
import { waiting } from "../../kit/waiting.mjs";   // one way to say a view is waiting on a read
import { markdown, scrollMarkdownAnchor } from "../../shell/markdown.mjs";

const ext = (p) => (p.match(/\.([a-z0-9]+)$/i)?.[1] ?? "").toLowerCase();
export const KIND = (p) => {
  const e = ext(p);
  if (["html", "htm"].includes(e)) return "page";
  if (["png", "jpg", "jpeg", "gif", "webp", "svg"].includes(e)) return "image";
  if (["mp4", "webm", "mov"].includes(e)) return "video";
  if (["mp3", "m4a", "wav", "ogg", "flac"].includes(e)) return "audio";
  if (e === "pdf") return "pdf";
  if (["md", "markdown"].includes(e)) return "markdown";
  if (["txt", "json", "yaml", "yml", "js", "mjs", "ts", "py", "sh", "css", "csv", "log", "toml"].includes(e)) return "text";
  return "other";
};
// Files draws through the template layer: each slot keeps one render root, so drawing the same slot again (Try again, a
// fresh folder read) updates only what changed; the folder's rows are keyed by path and stay in place.
const slots = new WeakMap();
function draw(el, tpl) { if (slots.get(el)?.parentNode !== el) slots.set(el, mount(el)); render(tpl, slots.get(el)); }
const rawUrl = (root, path) => `/api/studio/files/raw${qs({ root, path })}`;
/** A page's own address (host.mjs's files page/<root>/<path>): its relative links (style.css, app.js, a form posting to itself) resolve beside it,
 *  which raw?root=…&path=… can't do (a three-file page used to open unstyled and its form went nowhere). */
export const pageUrl = (/** @type {string} */ root, /** @type {string} */ path) => `/api/studio/files/page/${[root, ...String(path).split("/")].map(encodeURIComponent).join("/")}`;
// Files not answering (the host's 503, or no answer at all) is said as that, with Try again: never as a missing or empty folder.
const unanswered = (r) => r && r.ok === false && (r.status === 503 || r.status === 0);
function tryAgain(el, why, retry, pad = true) {
  draw(el, html`<p class=${pad ? "sub" : "empty"} style=${pad ? "padding:8px" : nothing}>${why || "Files isn't answering just now."} <button class="btn ghost sm" type="button" data-retry @click=${retry}>Try again</button></p>`);
}
/** The browser's rows, as the kit's table: Name, then Changed and Size only when some row has them (a folder's own size and time aren't
 *  read, so they stay empty rather than guessed). @param {{ name: string, dir: boolean, href: string, size?: string, changed?: string, look?: boolean }[]} rows */
export function table(rows) {
  const changed = rows.some((r) => r.changed), size = rows.some((r) => r.size);
  return html`<div class="or-table-wrap"><table class="or-table fl-table"><thead><tr><th scope="col">${FWORDS.name}</th>${changed ? html`<th scope="col" class="fl-changed">${FWORDS.changed}</th>` : nothing}${
    size ? html`<th scope="col" class="num">${FWORDS.size}</th>` : nothing}</tr></thead><tbody>${repeat(rows, (r) => `${r.dir ? "d" : "f"}:${r.name}`, (r) => html`<tr><td><a class="fl-name" href=${r.href} title=${r.look ? FWORDS.quickLook(r.name) : nothing}>${
    rowIcon(r.dir, r.name)}<span>${r.name}</span></a></td>${changed ? html`<td class="muted nowrap fl-changed">${r.changed ?? ""}</td>` : nothing}${size ? html`<td class="num muted nowrap">${r.size ?? ""}</td>` : nothing}</tr>`)}</tbody></table></div>`;
}

/** A web page a team made, shown as the page (a booking page used to open as its source). The frame is fully sandboxed (no
 *  scripts, forms, navigation or this origin), so it shows the page's static view. "Open the page" shows it whole in a new tab, where
 *  the file server's policy applies (the SDK's lets its scripts run, in an opaque origin, never as Studio). The source stays one click
 *  away. The frame's canvas is white, as a page opened in its own tab has it (not a theme colour: a page with no background of its own
 *  would otherwise draw dark text on a dark theme). @param {string} name @param {string} url @param {string} text */
export function pageTpl(name, url, text, truncated = false, { compact = false } = {}) {
  // compact: the shell's side viewer, whose head already offers Open full (one way out, not two); Files' own view keeps Open the page.
  // allow-scripts, never with allow-same-origin: a page styled by its own script (a Tailwind tag, which agents' pages often use) drew bare
  // in a frame with no scripts (a Hosted first run's preview). Its scripts run in an opaque origin, never as Studio: no cookies, no storage,
  // no reach into this page. Its forms and printing too (allow-forms allow-modals), as the page's own answer allows them (formsWithScripts):
  // the frame's sandbox would otherwise block a form before its submit handler runs. The file server's own policy still applies on top.
  return html`<iframe title=${name} src=${url} sandbox="allow-scripts allow-forms allow-modals" referrerpolicy="no-referrer" style="display:block;width:100%;height:70vh;min-height:320px;border:0;background:white"></iframe>${compact ? nothing : html`<p class="sub"><a class="or-link" href=${url} target="_blank" rel="noopener">Open the page<span class="vh"> (opens in a new tab)</span></a></p>`}<details><summary>Show the source</summary><pre class="term" style="white-space:pre-wrap;box-shadow:none">${text}</pre>${truncated ? html`<p class="sub">Showing the start of this file.</p>` : ""}</details>`;
}

async function view(el, root, path, ctx, signal, { compact = false } = {}) {
  const k = KIND(path), name = path.split("/").pop(), mr = machineRoot(root);
  // Another machine's file opens here as one of this machine's does: its bytes come through home's Core (raw, and a page at its own
  // address), and its HTML or SVG is always sandboxed by the host. Only a picture, film or sound whose bytes don't come says where it opens.
  const openThere = async () => { const there = machineName(await pairedMachines(ctx), mr?.machine ?? ""); if (!signal.aborted) draw(el, html`<div class="fprev"><span style="font-size:28px">▣</span><span class="sub">${name} · ${FWORDS.openThere(there)}</span></div>`); };
  const fallback = (why) => html`<div class="fprev"><span style="font-size:28px">▣</span><span class="sub">${name}${why ? ` · ${why}` : ""}</span><a class="btn ghost sm" href=${rawUrl(root, path)} target="_blank" rel="noopener">Open the file<span class="vh"> (opens in a new tab)</span></a></div>`;
  if (k === "image" || k === "video" || k === "audio") {
    draw(el, k === "image" ? html`<div class="fprev"><img alt=${name} src=${rawUrl(root, path)} style="max-width:100%;height:auto"></div>`
      : k === "video" ? html`<div class="fprev"><video controls preload="metadata" src=${rawUrl(root, path)} style="max-width:100%"></video></div>`
      : html`<div class="fprev"><audio controls preload="metadata" src=${rawUrl(root, path)} aria-label=${name} style="width:100%;max-width:480px"></audio></div>`);
    // A picture, film or sound reads its bytes straight from the host, so Files not answering showed a broken image (the peek
    // viewer reads no folder first). If it won't load, the folder is asked fresh: not answering is said with Try again, as for text; a
    // real miss keeps the browser's own broken view.
    el.querySelector("img, video, audio")?.addEventListener?.("error", async () => {
      if (signal.aborted) return;
      const t = await ctx.api(filesUrl("tree", root, path.split("/").slice(0, -1).join("/")), { signal, fresh: true });
      if (signal.aborted) return;
      if (unanswered(t)) tryAgain(el, t.why, () => view(el, root, path, ctx, signal, { compact }), false);
      else if (mr) {
        // Another machine answered for its folder but not these bytes: that read's own words (too slow, not reached, not available there,
        // a sign-in refused), asked once for its first byte; only a read that says nothing falls back to where it opens.
        const b = await ctx.api(rawUrl(root, path), { signal, fresh: true, headers: { range: "bytes=0-0" } }); if (signal.aborted) return;
        if (b?.ok === false && typeof b.why === "string" && b.why) tryAgain(el, b.why, () => view(el, root, path, ctx, signal, { compact }), false);
        else await openThere();
      }
    }, { once: true });
    return;
  }
  const r = await ctx.api(filesUrl("read", root, path), { signal }); if (signal.aborted) return;
  if (unanswered(r)) return tryAgain(el, r.why, () => view(el, root, path, ctx, signal, { compact }), false);
  if (k === "pdf" && (r.ok !== false || r.status === 415)) {
    draw(el, html`<iframe title=${name} src=${rawUrl(root, path)} style="display:block;width:100%;height:70vh;min-height:320px;border:0"></iframe><a class="lnk" href=${rawUrl(root, path)} target="_blank" rel="noopener">Open the file<span class="vh"> (opens in a new tab)</span></a>`);
    return;
  }
  if ((k === "other" || mr) && r.status === 415) { draw(el, fallback("No preview for this kind of file")); return; }
  if (r.ok === false) { draw(el, html`<p class="empty">${r.status === 403 || r.status === 404 ? "This file isn't available here." : "The file couldn't be read."} ${r.why}</p>`); return; }
  if (r.truncated && !compact) { /* the host only sends the start of a large file; say so */ }
  if (k === "page") { draw(el, pageTpl(name, pageUrl(root, path), r.text ?? "", !!r.truncated, { compact })); return; }
  // Another machine's Markdown: its relative links would resolve against this machine's files, so they aren't resolved.
  // Another machine's file: its links name that machine's files, never this Studio's (localFiles false), so they're its words, not "(not
  // available)" and never a file here of the same name.
  const rendered = k === "markdown" ? await markdown(r.text ?? "", { ctx, ...(mr ? { localFiles: false, appLinks: false } : { file: { root, path } }), signal }) : "";
  if (signal.aborted) return;
  // markdown() output is escape-first (raw HTML in the file stays text): the one trusted() part here.
  draw(el, html`${k === "markdown" ? html`<article class="doc" style=${compact ? "font-size:15px" : nothing}>${trusted(rendered)}</article>` : html`<pre class="term" style="white-space:pre-wrap;box-shadow:none">${r.text ?? ""}</pre>`}${r.truncated ? html`<p class="sub">Showing the start of this file. <a class="or-link" href=${rawUrl(root, path)} target="_blank" rel="noopener">Open all of it</a></p>` : ""}`);
  scrollMarkdownAnchor(el);
}

export default /** @satisfies {import("../../types").Place} */ ({
  id: "files", label: "Files", glyph: "files", order: 40, sideButton: "Files",
  /** Files shows unless the host says this Studio has no folders of its own (a network-only Studio, where files stay on their machines). */
  shown: (/** @type {any} */ info) => info?.files !== false,
  parse(segments) { const [root = "", ...rest] = segments; return { root, path: rest.join("/") }; },
  href(r = {}) { const f = r.file ?? r; return f.root ? `/${encodeURIComponent(f.root)}${f.path ? "/" + f.path.split("/").map(encodeURIComponent).join("/") : ""}` : ""; },

  // The sidebar: only the top-level places (one browser for every folder). Pinned folders, then this location with its shared folders.
  // Another location's files are on its own Studio, so they aren't listed here.
  async sidebar(el, route, ctx, signal) {
    if (!el.querySelector(".or-tree")) draw(el, html`<div style="padding:0 8px">${trusted(waiting("Reading the files…"))}</div>`);
    const roots = await ctx.api("/api/studio/files/roots", { signal }); if (signal.aborted) return;
    // The other machines this Studio pairs, each with the folders it shares (read as they answer).
    /** @type {{ id: string, name: string, roots: any }[]} */ let fleet = [];
    const tree = () => sidebarTpl(roots, route, ctx, fleet);
    draw(el, tree());
    const ms = await pairedMachines(ctx); if (signal.aborted) return;
    if (hasPaired(ms)) {
      // In the one tree's order: by name, as Agents and Sign-ins list them.
      fleet = [...(ms ?? [])].sort((a, b) => String(a.name).localeCompare(String(b.name), undefined, { sensitivity: "base", numeric: true }))
        .map((m) => ({ id: m.id, name: m.name, roots: null })); draw(el, tree());
      await Promise.all(fleet.map(async (m, i) => { const r = await Promise.resolve(ctx.api(filesUrl("roots", `m:${m.id}`), { signal })).catch(() => null);
        if (!signal.aborted) { fleet = fleet.map((x, j) => (j === i ? { ...x, roots: r ?? { ok: false } } : x)); draw(el, tree()); } }));
    }
    // The location's own words ("OpenRig hosts", "your computer") come with the network chooser's list, where there is one, which may
    // answer after the first draw.
    globalThis.document?.addEventListener("studio-switcher", () => { if (!signal.aborted) draw(el, tree()); }, { signal });
  },

  async main(el, route, ctx, signal) {
    // Each draw is kept, so the chooser's list answering later redraws the breadcrumb's location words.
    /** @type {(() => unknown) | null} */ let last = null;
    const show = (/** @type {() => unknown} */ t) => { last = t; draw(el, t()); };
    globalThis.document?.addEventListener("studio-switcher", () => { if (!signal.aborted && last) draw(el, last()); }, { signal });
    return mainOf(el, route, ctx, signal, show, () => this.main(el, route, ctx, signal));
  },

  // The shell's right-hand viewer: a quick look at a file or result only (Open full goes to Files). Its kicker is the readable place, in
  // normal case (the path in capitals repeated the header's file name and read as a code).
  async peek(el, peek, ctx, signal) {
    const where = placeWords(peek.file.path);
    // While the file is read (another machine's can take seconds), the drawer says so with the kit's waiting mark, never an empty page.
    draw(el, html`<div style="padding:16px 20px">${where ? html`<div class="sub" style="margin-bottom:12px" title=${peek.file.path}>${where}</div>` : ""}<div id="pv">${trusted(waiting("Reading the file…"))}</div></div>`);
    return view(el.querySelector("#pv"), peek.file.root, peek.file.path, ctx, signal, { compact: true });
  },
});

/** The sidebar: only the top-level places (one browser for every folder). Pinned folders, then this location with its shared folders.
 *  Another location's files are on its own Studio, so they aren't listed here. @param {any} roots @param {any} route @param {any} ctx */
export function sidebarTpl(roots, route, ctx, fleet = /** @type {{ id: string, name: string, roots: any }[]} */ ([])) {
  const here = hereLine(ctx), pins = pinsOf(ctx), at = { root: route.root ?? "", path: route.path ?? "" };
  const row = (/** @type {number} */ level, /** @type {{ href: string, ic: unknown, label: unknown, meta?: string, current?: string, key: string }} */ r) =>
    html`<div class="or-tree-row" data-level=${String(level)} data-key=${r.key}><a class="or-tree-item" href=${r.href} aria-current=${r.current || nothing}>${r.ic}<span class="or-tree-label">${r.label}</span>${
      r.meta ? html`<span class="or-tree-meta">${r.meta}</span>` : nothing}</a></div>`;
  const list = roots?.ok === false ? [] : roots?.roots ?? [];
  return html`<nav class="or-tree fl-tree" aria-label=${FWORDS.files}>${pins.length ? html`<h3 class="or-tree-head">${FWORDS.pinned}</h3>${repeat(pins, (p) => `${p.root}:${p.path}`, (p) => row(0, {
      key: `pin:${p.root}:${p.path}`, href: ctx.href({ file: p }), ic: iconOf("pin"), label: html`<b>${p.path.split("/").pop() || p.root}</b>`,
      meta: p.path ? p.root : "", current: samePlace(p, at) ? "page" : "" }))}` : nothing}
    <h3 class="or-tree-head">${FWORDS.machines}</h3>${row(0, { key: "here", href: "/files", ic: iconOf(here.ic), label: html`<b>${here.name}</b>${here.sub ? html` <span class="or-tree-sub">· ${here.sub}</span>` : nothing}`,
      current: at.root ? "" : "page" })}${roots?.ok === false ? html`<p class="sub" style="padding:4px 5px 8px 22px">${roots.why}</p>`
      : repeat(list, (/** @type {any} */ r) => r.id, (/** @type {any} */ r) => row(1, { key: `root:${r.id}`, href: ctx.href({ file: { root: r.id, path: "" } }), ic: iconOf("files"), label: r.name ?? r.id,
        current: at.root === r.id ? (at.path ? "true" : "page") : "" }))}${
      repeat(fleet, (m) => m.id, (m) => html`${row(0, { key: `m:${m.id}`, href: ctx.href({ file: { root: `m:${m.id}`, path: "" } }), ic: iconOf("computer"), label: html`<b>${m.name}</b>`,
        // Why its folders aren't listed. ctx.api keeps an error's status but not its other fields, so an older OpenRig is the 409 itself
        // (every machine read "not read"); a machine that can't be reached is its 503.
        meta: m.roots && !Array.isArray(m.roots.roots) ? (m.roots.status === 409 || m.roots.older ? FWORDS.metaOlder : m.roots.none ? FWORDS.metaNone
          : m.roots.status === 503 || m.roots.status === 0 ? FWORDS.metaUnreachable : FWORDS.metaUnread) : "",
        current: at.root === `m:${m.id}` ? "page" : "" })}${Array.isArray(m.roots?.roots) ? repeat(m.roots.roots, (/** @type {any} */ r) => r.id, (/** @type {any} */ r) => row(1, { key: `root:${r.id}`,
        href: ctx.href({ file: { root: r.id, path: "" } }), ic: iconOf("files"), label: r.name ?? r.id, current: at.root === r.id ? (at.path ? "true" : "page") : "" })) : nothing}`)}</nav>`;
}

/** The breadcrumb: this location, the shared folder, then each folder down to the one shown (the last isn't a link). */
export function crumbsTpl(/** @type {any} */ ctx, /** @type {string} */ root, /** @type {string[]} */ parts, /** @type {string} */ machine = "") {
  // A paired machine's folder: that machine, then the folder by its own name (never the m:<machine>:<folder> id).
  const here = hereLine(ctx), mr = machineRoot(root), loc = mr ? machine || mr.machine : `${here.name}${here.sub ? ` · ${here.sub}` : ""}`;
  const locHref = mr ? ctx.href({ file: { root: `m:${mr.machine}`, path: "" } }) : "/files", label = mr ? mr.folder : root;
  const atLoc = !root || (mr && !mr.folder);
  return html`<nav class="or-crumbs fl-crumbs" aria-label=${FWORDS.where}><ol><li>${!atLoc ? html`<a href=${locHref}>${loc}</a>` : html`<span aria-current="page">${loc}</span>`}</li>${
    !atLoc ? html`<li>${parts.length ? html`<a href=${ctx.href({ file: { root, path: "" } })}>${label}</a>` : html`<span aria-current="page">${label}</span>`}</li>` : nothing}${
    parts.map((p, i) => html`<li>${i < parts.length - 1 ? html`<a href=${ctx.href({ file: { root, path: parts.slice(0, i + 1).join("/") } })}>${p}</a>` : html`<span aria-current="page">${p}</span>`}</li>`)}</ol></nav>`;
}

/** The main area: this location's shared folders, a folder's rows, or a file. `show` draws (and keeps the draw for a later redraw).
 *  @param {any} el @param {any} route @param {any} ctx @param {AbortSignal} signal @param {(t: () => unknown) => void} show @param {() => unknown} again */
async function mainOf(el, route, ctx, signal, show, again) {
  const root = route.root ?? "", path = route.path ?? "", mr = machineRoot(root);
  const there = mr ? machineName(await pairedMachines(ctx), mr.machine) : ""; if (signal.aborted) return;
  const crumbs = (/** @type {string[]} */ parts) => crumbsTpl(ctx, root, parts, there);
  // A paired machine: the folders it shares, read only, or its own honest line (shares none, an older OpenRig, not reachable).
  if (mr && !mr.folder) {
    const roots = await ctx.api(filesUrl("roots", root), { signal }); if (signal.aborted) return;
    if (unanswered(roots) && !roots.older) return tryAgain(el, roots.why, again, false);
    const list = roots?.ok === false ? [] : roots?.roots ?? [];
    show(() => html`<div class="v2-page fl-page">${crumbs([])}<header class="v2-head"><div class="v2-headtext"><h1 class="v2-title">${there}</h1><p class="v2-sub">${
      list.length ? FWORDS.machineFolders(list.length, list.some((/** @type {any} */ r) => r?.writes === true)) : roots?.why || FWORDS.noMachineFolders(there)}</p></div></header>${
      list.length ? table(list.map((/** @type {any} */ r) => ({ name: r.name ?? r.id, dir: true, href: ctx.href({ file: { root: r.id, path: "" } }) }))) : nothing}</div>`);
    return;
  }
  // No root chosen: this location's shared folders, as the browser's first page. With none, it says so.
  if (!root) {
    const roots = await ctx.api("/api/studio/files/roots", { signal }); if (signal.aborted) return;
    if (unanswered(roots)) return tryAgain(el, roots.why, again, false);
    const list = roots.ok === false ? [] : roots.roots ?? [];
    // None shared: an answered empty list, or a host with no Files at all (its explicit none). With other machines paired, the line says
    // this is only this machine's Files and where the project files are; otherwise it reads as before.
    const none = !list.length && (roots.ok !== false || roots.none === true);
    const fleet = none && hasPaired(await pairedMachines(ctx)); if (signal.aborted) return;
    show(() => html`<div class="v2-page fl-page">${crumbs([])}<header class="v2-head"><div class="v2-headtext"><h1 class="v2-title">${FWORDS.files}</h1><p class="v2-sub">${
      list.length ? FWORDS.places(list.length) : fleet ? FWORDS.noFoldersFleet(hereName(ctx)) : roots.ok === false ? roots.why : FWORDS.noFolders}</p></div></header>${
      list.length ? table(list.map((/** @type {any} */ r) => ({ name: r.name ?? r.id, dir: true, href: ctx.href({ file: { root: r.id, path: "" } }) }))) : nothing}</div>`);
    return;
  }
  const folder = await ctx.api(filesUrl("tree", root, path), { signal }); if (signal.aborted) return;
  // A folder this Studio doesn't share, named in a link written on a paired machine: that machine's folder of that name. The shell goes
  // there in place of this address (replace), so it draws it as its own page, its back link and the page it records both right. Only
  // after this Studio's own answer says it isn't here, so an ordinary Files page asks nothing more.
  if (!mr && folder?.ok === false && folder.status === 404) {
    const alt = await pairedRootOf(ctx, root, signal); if (signal.aborted) return;
    if (alt) { ctx.go(ctx.href({ file: { root: alt, path } }), { replace: true }); return; }
  }
  if (unanswered(folder)) return tryAgain(el, folder.why, again, false);
  const parts = path.split("/").filter(Boolean);
  if (folder && folder.ok !== false) {
    // A folder: its rows. A folder opens here; a file opens beside it for a quick look (the shell's side panel, Open full from there).
    const entries = Array.isArray(folder.entries) ? folder.entries : [];
    const at = (/** @type {string} */ n) => (path ? `${path}/${n}` : n);
    const rows = entries.map((/** @type {any} */ e) => ({ name: e.name, dir: !!e.dir, size: e.dir ? "" : sizeWords(e.size), changed: e.dir ? "" : dayClock(e.changed),
      href: e.dir ? ctx.href({ file: { root, path: at(e.name) } }) : ctx.href({ file: { root, path }, peek: { file: { root, path: at(e.name) } } }), look: !e.dir }));
    const dirs = entries.filter((/** @type {any} */ e) => e.dir).length;
    const me = { root, path }, pinned = () => pinsOf(ctx).some((p) => samePlace(p, me));
    const pinBtn = () => html`<button class="or-btn small fl-pin" type="button" aria-pressed=${String(pinned())} @click=${togglePin}>${trusted(icon("pin", { size: 14 }))}${pinned() ? FWORDS.pinnedOn : FWORDS.pin}</button>`;
    const page = () => html`<div class="v2-page fl-page">${crumbs(parts)}<header class="v2-head"><div class="v2-headtext"><h1 class="v2-title">${parts.at(-1) ?? (mr ? mr.folder || mr.machine : root)}</h1><p class="v2-sub">${
      FWORDS.counts(dirs, entries.length - dirs) || FWORDS.empty}</p></div><div class="v2-switches">${pinBtn()}</div></header>${rows.length ? table(rows) : nothing}</div>`;
    function togglePin() {
      const p = pinsOf(ctx), i = p.findIndex((x) => samePlace(x, me));
      if (i >= 0) p.splice(i, 1); else p.push(me);
      setPins(ctx, p); show(page); ctx.refreshSidebar?.();
    }
    show(page);
    return;
  }
  // A file: opened in the main area, with its place above it and a download (another machine's too: its bytes come through home's Core).
  const name = parts.at(-1) ?? "";
  // Another machine's text file, in a folder its Core lists as taking changes (writes: true): Edit, then Save through this Studio's
  // OpenRig (POST /api/studio/files/write, places/machinefiles.mjs), by the version it was opened at, so a change made there since is a
  // conflict and nothing is overwritten. Any other folder of another machine stays read only, as before.
  const writable = !!mr && (KIND(path) === "text" || KIND(path) === "markdown") && await folderWrites(ctx, mr, root, signal); if (signal.aborted) return;
  /** @type {{ editing: boolean, note: string }} */ const ed = { editing: false, note: "" };
  const sub = () => (!mr ? nothing : html`<p class="v2-sub" data-file-where>${ed.note || (writable ? FWORDS.onMachine(there) : FWORDS.readOnly(there))}</p>`);
  const acts = () => (ed.editing ? nothing : html`<div class="v2-switches">${
    writable ? html`<button class="or-btn small" type="button" data-file-edit @click=${() => edit()}>${FWORDS.edit}</button>` : nothing}<a class="or-btn small" href=${rawUrl(root, path)} download=${name}>${trusted(icon("download", { size: 14 }))}${FWORDS.download}</a></div>`);
  const head = () => html`${crumbs(parts)}<header class="v2-head"><div class="v2-headtext"><h1 class="v2-title">${name}</h1>${sub()}</div>${acts()}</header>`;
  show(() => html`<div class="v2-page fl-page"><div data-file-head>${head()}</div><div id="fv" class="fl-view"></div></div>`);
  const redrawHead = () => { const h = el.querySelector("[data-file-head]"); if (h) draw(h, head()); };
  const fv = () => el.querySelector("#fv");
  // The file's view as it's drawn now: Edit waits for one still being drawn (the one Cancel draws), so it can't land over an editor opened
  // again meanwhile and take the words typed there (CodeRabbit on #5644).
  let drawing = view(fv(), root, path, ctx, signal);
  await drawing;

  // Edit: the file read fresh (its whole text and the version it's at), in a plain text box. Save sends it with that version; the
  // answers are machinefiles' own (saved; changed since, so nothing saved; may have been saved; folder doesn't take changes; gone).
  async function edit() {
    await drawing; if (signal.aborted) return;
    const r = await ctx.api(filesUrl("read", root, path), { signal, fresh: true }); if (signal.aborted) return;
    if (!r || r.ok === false || typeof r.text !== "string" || r.truncated || !Number.isFinite(r.mtime)) { ed.note = (r?.ok === false && r.why) || FWORDS.cantEdit; redrawHead(); return; }
    // The file's own line endings are kept: a text box turns every CRLF into LF, so its text goes back with the file's CRLF. A file that
    // mixes them isn't changed here (any save would rewrite them all), nor one with a lone CR (an old Mac file, a log's progress line), which
    // the box would turn into a line break. A byte-order mark stays as it is.
    const crlf = r.text.includes("\r\n");
    if (/\r(?!\n)/.test(r.text)) { ed.note = FWORDS.loneCr(there); redrawHead(); return; }
    if (crlf && /(^|[^\r])\n/.test(r.text)) { ed.note = FWORDS.mixedEnds(there); redrawHead(); return; }
    const ends = (/** @type {string} */ t) => (crlf ? t.replace(/\r?\n/g, "\r\n") : t);
    ed.editing = true; ed.note = ""; redrawHead();
    // uncertain: a save that may have gone through (maybe_saved). Until the editor is opened again nothing writes from this box: not Save,
    // not Save mine over it, and a conflict read still on its way draws no button that could (CodeRabbit on #5644).
    // closed: this editor was left (Cancel, or a save that closed it). A save's answer belongs to the editor that sent it: one that comes
    // back after that, to an editor opened again since, changes nothing there (CodeRabbit on #5644).
    let base = /** @type {number} */ (r.mtime), busy = false, uncertain = false, closed = false;
    const say = (/** @type {string} */ t) => { const s = fv()?.querySelector("[data-file-state]"); if (s) s.textContent = t; };
    const stop = async (/** @type {string} */ note) => { closed = true; ed.editing = false; ed.note = note; redrawHead(); drawing = view(fv(), root, path, ctx, signal); await drawing; };
    const put = async () => {
      if (busy || uncertain) return;
      const box = /** @type {HTMLTextAreaElement | null} */ (fv()?.querySelector("textarea[data-file-text]")), btn = /** @type {HTMLButtonElement | null} */ (fv()?.querySelector("[data-file-save]"));
      if (!box) return;
      busy = true; if (btn) btn.disabled = true; say(FWORDS.saving);
      const a = await ctx.api("/api/studio/files/write", { method: "POST", body: { root, path, content: ends(box.value), baseMtime: base }, signal }); if (signal.aborted || closed) return;
      busy = false;
      if (a && a.ok !== false) { await stop(FWORDS.saved(there)); return; }
      // Not saved, or not known: the person's text stays in the box, and the server's own words say which. A save that may have gone
      // through keeps Save and Save mine over it off, so a second press can't read the person's own words as someone else's change.
      // No answer at all (the fetch failed: status 0) or a gateway's in its place (unreached): said as what's known, and Save stays. A retry
      // goes by the version the box was opened at (each writer's own check), so one that landed comes back as a conflict showing it.
      const lost = !a || a.status === 0 || a.unreached === true;
      say(lost ? FWORDS.lost(there) : a?.why || "That didn't save. Nothing was changed.");
      if (a?.code === "maybe_saved") uncertain = true;
      for (const b of fv()?.querySelectorAll("[data-file-save],[data-file-over]") ?? []) /** @type {HTMLButtonElement} */ (b).disabled = uncertain;
      // Changed there since it was opened: what's there now is shown beside the person's words, and Save mine over it saves against that
      // version (the person has seen it). Nothing is lost either way; Cancel still leaves the file as it is there.
      if (a?.status === 409 && a.code !== "maybe_saved") {
        // An earlier conflict's Save mine over it goes first, so nothing can write while this read is on its way; a new one comes only
        // with the whole current version.
        const before = fv()?.querySelector("[data-file-conflict]"); if (before) draw(before, nothing);
        const now = await ctx.api(filesUrl("read", root, path), { signal, fresh: true }); if (signal.aborted || closed || uncertain) return;
        const slot = fv()?.querySelector("[data-file-conflict]");
        // What's there now came cut short (it grew past the read limit): never offered to be saved over, since that would replace a part
        // the person never saw. Said; their words stay in the box.
        // The whole file is a click away here: the page's own Download is hidden while the box is open, and Cancel would drop the words.
        if (slot && now && now.ok !== false && now.truncated) { draw(slot, html`<p class="sub" data-file-theirs-cut>${FWORDS.theirsCut(there)} <a class="or-link" href=${rawUrl(root, path)} download=${name}>${FWORDS.downloadTheirs}</a></p>`); return; }
        if (slot && now && now.ok !== false && typeof now.text === "string" && Number.isFinite(now.mtime) && now.mtime !== base) {
          const theirsAt = /** @type {number} */ (now.mtime);
          draw(slot, html`<p class="sub">${FWORDS.theirs(there)}</p><pre class="term" data-file-theirs style="white-space:pre-wrap;box-shadow:none;max-height:40vh;overflow:auto">${now.text}</pre>
            <p class="row" style="gap:8px"><button class="or-btn small" type="button" data-file-over ?disabled=${uncertain} @click=${() => { if (uncertain) return; base = theirsAt; put(); }}>${FWORDS.saveOver}</button></p>`);
        }
      }
    };
    const save = async (/** @type {SubmitEvent} */ e) => { e.preventDefault(); await put(); };
    draw(fv(), html`<form class="fl-edit" data-file-editor @submit=${save}><label class="sr-only" for="fl-edit-text">${name}</label>
      <textarea id="fl-edit-text" data-file-text spellcheck="false" style="display:block;width:100%;min-height:50vh;box-sizing:border-box;font:13px/1.5 var(--mono, ui-monospace, monospace)">${r.text}</textarea>
      <p class="row" style="margin-top:8px;gap:8px"><button class="or-btn small pri" type="submit" data-file-save>${FWORDS.save}</button>
      <button class="or-btn small ghost" type="button" data-file-cancel @click=${() => stop("")}>${FWORDS.cancel}</button><span class="sub" role="status" data-file-state></span></p><div data-file-conflict></div></form>`);
  }
}

/** Does another machine's folder take changes: its Core's own listing says writes: true for it (read through home's Core). Anything else
 *  (false, unsaid, unread) is read only. @param {any} ctx @param {{ machine: string }} mr @param {string} root @param {AbortSignal} signal */
async function folderWrites(ctx, mr, root, signal) {
  const rs = await Promise.resolve(ctx.api(filesUrl("roots", `m:${mr.machine}`), { signal })).catch(() => null);
  return Array.isArray(rs?.roots) && rs.roots.some((/** @type {any} */ x) => x?.id === root && x.writes === true);
}
