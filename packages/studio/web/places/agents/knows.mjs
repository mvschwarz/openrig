// @ts-check
// "What it knows" The seat's own knowledge, kept when the
// agent is replaced: the kit's segmented Learned | Notes | Handovers | Decisions it uses, each with its count and only where it has
// something, search and order, then the kit's list and detail (.or-split): an item's words, the file it's from and "Open in Files". Learned
// is grouped as LEARNED.md groups it. Handovers start with "Where it is now" (RECAP.md, the seat's own latest handover), then its restore
// maps and earlier recaps. Nothing invented: no "used N times" (nothing tracks it), no "N agents have held this seat" (no source yet), no
// "written by" (the file doesn't say).
import { esc } from "../../shell/html.mjs";
import { html, render, nothing, mount, trusted } from "../../shell/tpl.mjs";
import { waiting } from "../../kit/waiting.mjs";   // the kit's one waiting mark
import { markdown } from "../../shell/markdown.mjs";
import { icon } from "../../kit/icons.mjs";
import { dayMonth, sinceWords } from "./locations.mjs";

/** LEARNED.md as entries, in its own groups: [{ section, items: [{ t, text }] }]. An entry is a top-level bullet (with its continuation
 *  lines) or, where a group has no bullets, a paragraph. The title is its bold lead, else its first sentence. */
export function learnedOf(md) {
  const groups = []; let g = null, cur = null;
  const close = () => { if (cur && g) g.items.push(cur); cur = null; };
  for (const raw of String(md ?? "").split("\n")) {
    const line = raw.replace(/\s+$/, "");
    const h = /^#{2,3}\s+(.+)$/.exec(line);
    if (h) { close(); g = { section: h[1].trim(), items: [] }; groups.push(g); continue; }
    if (/^#\s/.test(line)) continue;   // the file's own title
    if (!g) { g = { section: "", items: [] }; groups.push(g); }
    const b = /^[-*]\s+(.+)$/.exec(line);
    if (b) { close(); cur = { lines: [b[1]] }; continue; }
    if (!line.trim()) { if (cur && !cur.bullet) close(); continue; }
    if (cur) cur.lines.push(line.trim()); else cur = { lines: [line.trim()], bullet: false };
  }
  close();
  return groups.filter((x) => x.items.length).map((x) => ({ section: x.section, items: x.items.map((it) => {
    const text = it.lines.join(" ").trim(), bold = /^\*\*(.+?)\*\*[:.]?\s*/.exec(text);
    const t = bold ? bold[1] : (text.split(/(?<=[.!?])\s/)[0] ?? text);
    return { t: t.length > 140 ? `${t.slice(0, 139)}…` : t, text };
  }) }));
}
const kb = (n) => (n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} bytes`);
/** A launch-folder restore map's row: "Restore map · 23 Nov, 4:06 PM", "Restored · 23 Nov, 4:10 PM" (day
 *  first; the time in the viewer's own clock). The time is
 *  the on-disk name's when it has one (RESTORED-20261123-1610.md), else the file's. null for any other file. */
export function launchLabel(f) {
  const m = /^launch\/[^/]+\/(RESTORE-MAP|RESTORED-(\d{8})-(\d{4}))[^/]*\.md$/.exec(String(f?.name ?? "")); if (!m) return null;
  const at = m[2] ? Date.parse(`${m[2].slice(0, 4)}-${m[2].slice(4, 6)}-${m[2].slice(6, 8)}T${m[3].slice(0, 2)}:${m[3].slice(2)}:00Z`) : Date.parse(f?.at ?? "");
  const when = Number.isFinite(at) ? `${dayMonth(new Date(at))}, ${new Date(at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}` : "";
  return `${m[1] === "RESTORE-MAP" ? "Restore map" : "Restored"}${when ? ` · ${when}` : ""}`;
}
const dayOf = (iso) => { const t = Date.parse(iso ?? ""); return Number.isFinite(t) ? dayMonth(new Date(t)) : ""; };

export const KWORDS = Object.freeze({
  lede: "This stays when the agent is replaced, so the next one starts from here.",
  groups: { learned: "Learned", notes: "Notes", handovers: "Handovers", decisions: "Decisions it uses" }, label: "What it knows",
  search: (/** @type {string} */ name) => `Search what ${name} knows`, newest: "Newest first", oldest: "Oldest first", order: "Order",
  now: "Where it is now", written: (/** @type {string} */ t) => `written ${t}`, openInFiles: "Open in Files", openFolder: "Open the folder in Files →", openDecision: "Open in Decisions →", back: "Back to the list",
  reading: (/** @type {string} */ name) => `Reading what ${name} knows…`, nothing: (/** @type {string} */ name) => `${name} hasn't written anything down yet.`,
  none: "Nothing matches.", unreadable: "What this agent knows isn't available right now.", fileUnread: "That file couldn't be read just now.",
  learnedShown: (/** @type {number} */ n, /** @type {number} */ m) => `Showing ${n} of ${m}, grouped as the file groups them`,
  shown: (/** @type {number} */ n, /** @type {number} */ m) => `Showing ${n} of ${m}`,
  decided: (/** @type {string} */ who) => `Decided by ${who}`, cited: (/** @type {number} */ n) => (n === 1 ? "cited once" : n > 1 ? `cited ${n} times` : ""),
  decisionsUnread: "Decisions couldn't be read just now.",
  // Core read the seat's notes from its logical id's folder, because its own folder had neither file (Core's logicalIdFolder).
  foundUnder: (/** @type {string} */ name, /** @type {string} */ folder) => `These are from a folder named ${folder}, not ${name}'s own folder.`,
  // Its own folder has notes, and its logical id's folder has notes too, which Core names but doesn't include (it can't tell which are newer).
  alsoIn: (/** @type {string} */ folder) => `This seat also has notes in seats/${folder}/ (its logical id's folder), which aren't shown here.`,
});
/** @typedef {{ key: string, title: string, meta: string, kicker: string, body?: string, file?: string, fileText?: string, at?: string, decision?: string, section?: string }} KItem */
/** A lesson's words after its bold lead (the title), or "" when the lead is all it says. @param {{ t: string, text: string }} it */
const restOf = (it) => { const m = /^\*\*(.+?)\*\*[:.]?\s*/.exec(it.text); const rest = m ? it.text.slice(m[0].length).trim() : it.text === it.t ? "" : it.text; return rest === it.t ? "" : rest; };

/**
 * The groups, pure: each with its items (newest first unless oldest is asked) and a count, only the groups that have something; Decisions it
 * uses also when its read failed (so the person sees why). recap: RECAP.md's text, the first handover.
 * @param {any} r the host's knows answer @param {any} dec the decisions read (null, 404: no route) @param {{ newest?: boolean }} [o]
 */
export function knowsGroups(r, dec, { newest = true } = {}) {
  const files = Array.isArray(r?.files) ? r.files : [];
  const recap = files.find((/** @type {any} */ f) => f.name === "RECAP.md"), learned = learnedOf(files.find((/** @type {any} */ f) => f.name === "LEARNED.md")?.text ?? "");
  const order = (/** @type {any[]} */ xs) => (newest ? [...xs].reverse() : xs);
  /** @type {KItem[]} */
  const lessons = order(learned.flatMap((g) => g.items.map((it, n) => ({ key: `l:${g.section}:${n}`, title: it.t, meta: g.section, section: g.section, kicker: ["LEARNED.md", g.section].filter(Boolean).join(" · "), body: restOf(it), file: "LEARNED.md" }))));
  const fileItem = (/** @type {any} */ f) => ({ key: `f:${f.name}`, title: launchLabel(f) ?? f.name, meta: [launchLabel(f) ? "" : dayOf(f.at), kb(Number(f.bytes) || 0)].filter(Boolean).join(" · "), kicker: f.name, file: f.name, at: f.at });
  // The server lists notes and handovers newest first.
  const notes = (newest ? r?.notes ?? [] : [...(r?.notes ?? [])].reverse()).map(fileItem);
  const hand = (newest ? r?.handovers ?? [] : [...(r?.handovers ?? [])].reverse()).map(fileItem);
  // "Where it is now · written 40 min ago" (a recap can be old, so it says its age; past an hour, the clock or the date).
  const written = sinceWords(recap?.at);
  if (recap) hand.unshift({ key: "f:RECAP.md", title: KWORDS.now, meta: written ? KWORDS.written(written) : "RECAP.md", kicker: "RECAP.md", file: "RECAP.md", fileText: String(recap.text ?? "") });
  const decOk = dec && dec.status !== 404 && dec.ok !== false && Array.isArray(dec.decisions);
  const decs = decOk ? order(dec.decisions.filter((/** @type {any} */ x) => x && typeof x.id === "string" && x.status !== "retired")).map((/** @type {any} */ x) => ({ key: `d:${x.id}`, title: String(x.title || x.id),
    meta: [KWORDS.decided(x.decidedBy?.name || "someone"), x.at && Number.isFinite(Date.parse(x.at)) ? dayOf(x.at) : "", KWORDS.cited(Number(x.cited) || 0)].filter(Boolean).join(" · "), kicker: "Decision", decision: x.id })) : [];
  /** @type {{ key: "learned" | "notes" | "handovers" | "decisions", items: KItem[], count: number | null, why?: string }[]} */
  const groups = [];
  if (lessons.length) groups.push({ key: "learned", items: lessons, count: lessons.length });
  if (notes.length) groups.push({ key: "notes", items: notes, count: notes.length });
  if (hand.length) groups.push({ key: "handovers", items: hand, count: hand.length });
  if (decs.length) groups.push({ key: "decisions", items: decs, count: decs.length });
  else if (dec && dec.status !== 404 && dec.ok === false) groups.push({ key: "decisions", items: [], count: null, why: String(dec.why ?? KWORDS.decisionsUnread) });
  return groups;
}

/** The tab. An agent on another machine carries its own read (a.knowsApi, the paired page's, which says where its seat's two files
 *  show); its decisions are this Studio's records, so none are read for it. @param {HTMLElement} el @param {any} a @param {any} ctx
 *  @param {AbortSignal} signal */
export async function knowsView(el, a, ctx, signal) {
  const root = mount(el);
  render(html`<div class="v2a-pane">${trusted(waiting(KWORDS.reading(a.name)))}</div>`, root);
  const knowsApi = typeof a.knowsApi === "string" ? a.knowsApi : `/api/studio/agents/${encodeURIComponent(a.id)}/knows`;
  const decRead = a.knowsApi ? Promise.resolve(null) : Promise.resolve(ctx.api(`/api/places/decisions/agent/${encodeURIComponent(a.id)}`, { signal })).catch(() => null);
  const r = await Promise.resolve(ctx.api(knowsApi, { signal })).catch(() => null);
  const dec = await decRead;
  if (signal.aborted) return;
  if (r?.ok !== true || !Array.isArray(r.files)) { render(html`<div class="v2a-pane"><p class="v2a-muted">${r?.why ?? KWORDS.unreadable}</p></div>`, root); return; }
  const st = { tab: String(ctx.store?.get?.("knows-tab", "learned") ?? "learned"), q: "", newest: true, sel: /** @type {Record<string, string>} */ ({}), open: false };
  const fileHtml = new Map();   // name -> rendered text, read when its item is opened
  const match = (/** @type {KItem} */ it) => !st.q || `${it.title} ${it.meta} ${it.body ?? ""}`.toLowerCase().includes(st.q.toLowerCase());
  const filesHref = (/** @type {string} */ name) => (r.filesRef && name && !name.startsWith("launch/") ? ctx.href({ file: { root: r.filesRef.root, path: [r.filesRef.path, name].filter(Boolean).join("/") } }) : "");
  const choose = (/** @type {string} */ k) => { st.tab = k; st.q = ""; st.open = false; ctx.store?.set?.("knows-tab", k); draw(); };
  const pick = (/** @type {KItem} */ it) => { st.sel[st.tab] = it.key; st.open = true; draw(); readFile(it); };
  /** A file's text, read when its item opens (RECAP.md came with the answer). @param {KItem} it */
  async function readFile(it) {
    if (!it.file || it.file === "LEARNED.md" || fileHtml.has(it.file)) return;
    if (it.fileText !== undefined) { fileHtml.set(it.file, await markdown(it.fileText, { ctx, signal }).catch(() => `<pre>${esc(it.fileText)}</pre>`)); if (!signal.aborted) draw(); return; }
    const f = await Promise.resolve(ctx.api(`${knowsApi}?name=${encodeURIComponent(it.file)}`, { signal })).catch(() => null);
    if (signal.aborted) return;
    // The server's why goes into trusted() HTML, so it's escaped (fixed strings today, but never trusted as markup).
    fileHtml.set(it.file, f?.ok ? await markdown(String(f.text ?? ""), { ctx, signal }).catch(() => "") : `<p>${esc(f?.why ?? KWORDS.fileUnread)}</p>`);
    draw();
  }
  const detail = (/** @type {KItem | undefined} */ it) => {
    if (!it) return html`<article class="or-split-detail"><p class="v2a-muted">${KWORDS.none}</p></article>`;
    const href = it.decision ? "" : filesHref(it.file ?? "");
    const words = it.decision ? html`<p class="v2a-muted">${it.meta}</p><p><a class="v2a-go" href=${ctx.href({ work: { decision: it.decision } })}>${KWORDS.openDecision}</a></p>`
      : it.file === "LEARNED.md" ? (it.body ? html`<p class="v2a-kbody">${it.body}</p>` : nothing)
      : fileHtml.has(it.file) ? html`<div class="md v2a-kdoc">${trusted(fileHtml.get(it.file))}</div>` : html`<p class="v2a-muted">Reading…</p>`;
    return html`<article class="or-split-detail" data-knows-detail=${it.key}><button class="or-link v2-phone-only v2a-back" type="button" @click=${() => { st.open = false; draw(); }}>‹ ${KWORDS.back}</button><div class="v2a-khead"><span class="v2a-kicker">${it.kicker}</span>${
      href ? html`<a class="v2a-go" data-open-file href=${href}>${KWORDS.openInFiles}</a>` : nothing}</div><h3 class="v2a-ktitle">${it.title}</h3>${words}</article>`;
  };
  const draw = () => {
    if (signal.aborted) return;
    const groups = knowsGroups(r, dec, { newest: st.newest });
    if (!groups.length) { render(html`<div class="v2a-pane v2a-knows"><p class="v2a-lede">${KWORDS.lede}</p><p class="v2a-muted">${KWORDS.nothing(a.name)}</p></div>`, root); return; }
    const g = groups.find((x) => x.key === st.tab) ?? groups[0];
    const list = g.items.filter(match), cur = list.find((it) => it.key === st.sel[g.key]) ?? list[0];
    if (cur && !st.sel[g.key]) { st.sel[g.key] = cur.key; queueMicrotask(() => readFile(cur)); }
    const seg = html`<div class="or-tabs segmented" role="group" aria-label=${KWORDS.label}>${groups.map((x) => html`<button type="button" data-ktab=${x.key} aria-pressed=${String(x.key === g.key)} @click=${() => choose(x.key)}>${KWORDS.groups[x.key]}${x.count === null ? "" : html` <span class="or-chip-count">${x.count}</span>`}</button>`)}</div>`;
    const tools = html`<div class="or-searchbar"><label class="or-search">${trusted(icon("search", { size: 14 }))}<input type="search" data-kq placeholder=${KWORDS.search(a.name)} aria-label=${KWORDS.search(a.name)} .value=${st.q} @input=${(/** @type {any} */ e) => { st.q = e.target.value; draw(); }}></label><select class="or-select" data-ksort aria-label=${KWORDS.order} @change=${(/** @type {any} */ e) => { st.newest = e.target.value === "new"; draw(); }}><option value="new" ?selected=${st.newest}>${KWORDS.newest}</option><option value="old" ?selected=${!st.newest}>${KWORDS.oldest}</option></select></div>`;
    const body = g.why ? html`<p class="v2a-muted">${g.why}</p>`
      : html`<div class="or-split v2a-ksplit" ?data-open=${st.open}><nav class="or-split-list" aria-label=${KWORDS.groups[g.key]}>${list.length ? list.map((it) => html`<button type="button" data-kitem=${it.key} aria-current=${cur?.key === it.key ? "true" : nothing} @click=${() => pick(it)}><span class="or-split-title">${it.title}</span>${it.meta ? html`<span class="or-split-meta">${it.meta}</span>` : nothing}</button>`) : html`<p class="v2a-none">${KWORDS.none}</p>`}</nav>${detail(cur)}</div><p class="v2a-hint">${g.key === "learned" ? KWORDS.learnedShown(list.length, g.items.length) : KWORDS.shown(list.length, g.items.length)}</p>`;
    const under = typeof r.foundUnder === "string" && r.foundUnder ? html`<p class="v2a-hint" data-knows-found-under>${KWORDS.foundUnder(a.name, r.foundUnder)}</p>`
      : typeof r.alsoIn === "string" && r.alsoIn ? html`<p class="v2a-hint" data-knows-also-in>${KWORDS.alsoIn(r.alsoIn)}</p>` : nothing;
    render(html`<div class="v2a-pane v2a-knows"><p class="v2a-lede">${KWORDS.lede}</p>${under}<div class="v2a-kbar">${seg}${tools}</div>${body}${
      r.filesRef ? html`<p class="v2a-hint"><a class="v2a-go" data-open-folder href=${ctx.href({ file: { root: r.filesRef.root, path: r.filesRef.path ?? "" } })}>${KWORDS.openFolder}</a></p>` : nothing}</div>`, root);
  };
  draw();
}

