// @ts-check
// A change, opened in Studio (Work › Change, and the one drawer beside any page): the files and lines a code result's commits changed,
// read from a checkout on this machine by /api/places/change (server/places/lib/change.mjs). A change that can't be read here says why
// in words, with its forge link when there is one.
import { html, nothing, render, mount } from "../../shell/tpl.mjs";
import { styles } from "./view.mjs";

export const CHANGE_WORDS = Object.freeze({
  reading: "Reading the change…",
  unreadable: "This change couldn't be read just now.",
  onForge: (href) => (/gitlab\.com/.test(href) ? "On GitLab" : "On GitHub"),
  files: (n) => `${n} ${n === 1 ? "file" : "files"}`,
  more: (n) => `${n} more ${n === 1 ? "file" : "files"} aren't shown here.`,
  cut: "This change is larger than Studio shows; the rest is cut.",
  fileCut: "The rest of this file's change is cut.",
  binary: "A binary file: no lines to show.",
  noLines: "No line changes (a rename or a mode change).",
  notShown: "This file's lines couldn't be shown here.",
  renamed: (from) => `from ${from}`,
  tests: "Tests",
  testsLine: (t) => [`${t.passed} passed`, `${t.failed} failed`, ...(t.skipped ? [`${t.skipped} skipped`] : [])].join(", "),
  testsFailing: "Failing:",
  noTests: "Studio found no tests recorded with this change.",
});

/** The tests recorded with the change (its code result's tests), or a line saying none were. Exported for the tests. */
export function testsView(t) {
  return html`<section class="chg-tests" id="tests"><h3>${CHANGE_WORDS.tests}</h3>${
    t ? html`<p><span class=${t.failed ? "chg-del" : "chg-add"}>${CHANGE_WORDS.testsLine(t)}</span>${t.command ? html` <span class="muted">(<span class="mono">${t.command}</span>)</span>` : nothing}</p>${
      t.failing?.length ? html`<p class="muted">${CHANGE_WORDS.testsFailing}</p><ul class="chg-files">${t.failing.map((n) => html`<li>${n}</li>`)}</ul>` : nothing}`
      : html`<p class="muted">${CHANGE_WORDS.noTests}</p>`}</section>`;
}

const short = (c) => String(c ?? "").slice(0, 8);
const HOST = /^[A-Za-z0-9][\w.-]{0,80}$/;

/**
 * A link of a known shape, as a chip Studio draws for it (the Press, a Work item, an answer on a Needs you card): the change, its tests,
 * or a preview. Anything else is null and stays an ordinary link. An older Studio still opens each one as a plain link.
 *   /work/change/<repo>@<base>..<revision>[?machine=<host id>]   the change          -> { kind: "change", label: "The change" }
 *   the same with #tests                                            its tests           -> { kind: "tests", label: "Tests" }
 *   /apps/<id>                                                      this Studio's app   -> { kind: "preview", label: "Preview" }
 * A change on this machine also carries peek, the drawer target that opens it beside the page. A link read from another machine's text
 * (a remote card's answer) is that machine's: pass { machine } and the chip names it, never opening this Studio's repo or app instead.
 * Either link may also carry ?machine=<host id> itself.
 */
export function chipOf(href, { machine: from = null } = {}) {
  let u; try { u = new URL(String(href ?? ""), "http://studio.invalid"); } catch { return null; }
  if (u.origin !== "http://studio.invalid") return null;
  const m = /^\/work\/change\/(.+)$/.exec(u.pathname);
  if (m) {
    let target; try { target = decodeURIComponent(m[1]); } catch { return null; }
    if (!/^[\w./-]{1,200}@(?:[0-9a-f]{7,64}\.\.)?[0-9a-f]{7,64}$/.test(target)) return null;
    const machine = u.searchParams.get("machine") ?? from;
    if (machine !== null && !HOST.test(machine)) return null;
    const tests = u.hash === "#tests";
    if (machine) u.searchParams.set("machine", machine);
    return { kind: tests ? "tests" : "change", label: tests ? "Tests" : "The change", href: `${u.pathname}${u.search}${u.hash}`, target,
      ...(machine ? { machine } : { peek: { kind: "change", ref: target } }) };
  }
  const a = /^\/apps\/([a-z0-9][a-z0-9-]{0,63})\/?$/.exec(u.pathname);
  if (!a) return null;
  const machine = u.searchParams.get("machine") ?? from;
  if (machine !== null && !HOST.test(machine)) return null;
  // Another machine's app opens in that machine's Studio; this Studio has no way to frame it, so the chip says where it is.
  return machine ? { kind: "preview", label: `Preview on ${machine}`, href: `${u.pathname}?machine=${encodeURIComponent(machine)}`, machine }
    : { kind: "preview", label: "Preview", href: u.pathname };
}
const draw = (el, tpl) => render(tpl, el);

/** One file's diff lines, each marked added, removed, a hunk head or context. Exported for the tests. */
export function diffLines(text) {
  return String(text ?? "").split("\n").filter((l, i, a) => !(i === a.length - 1 && l === "")).map((l) => ({
    kind: l.startsWith("@@") ? "hunk" : l.startsWith("+") ? "add" : l.startsWith("-") ? "del" : l.startsWith("\\") ? "note" : "ctx", text: l,
  }));
}

/** The change as a person reads it: the repo and commits, how much changed, then each file and its lines. Exported for the tests. */
export function changeView(c) {
  return html`<div class="chg">
    <div class="chg-head">
      <p class="chg-repo"><span class="mono">${c.repo}</span> <span class="muted mono">${c.base ? `${short(c.base)}..` : ""}${short(c.revision)}</span></p>
      <p class="chg-sum">${CHANGE_WORDS.files(c.files.length + (c.more ?? 0))} <span class="chg-add">+${c.added}</span> <span class="chg-del">−${c.removed}</span>${
        c.forge ? html` · <a class="lnkin" href=${c.forge} target="_blank" rel="noopener">${CHANGE_WORDS.onForge(c.forge)}</a>` : nothing}</p>
      ${c.cut ? html`<p class="chg-note">${CHANGE_WORDS.cut}</p>` : nothing}
    </div>
    ${testsView(c.tests ?? null)}
    <ul class="chg-files">${c.files.map((f, i) => html`<li><a class="lnkin mono" href=${`#chg-${i}`}>${f.path}</a> <span class="chg-add">+${f.added}</span> <span class="chg-del">−${f.removed}</span></li>`)}</ul>
    ${c.files.map((f, i) => html`<section class="chg-file" id=${`chg-${i}`}>
      <h3 class="chg-name"><span class="mono">${f.path}</span>${f.from ? html` <span class="muted">${CHANGE_WORDS.renamed(f.from)}</span>` : nothing}</h3>
      ${f.binary ? html`<p class="muted">${CHANGE_WORDS.binary}</p>`
        : f.diff ? html`<pre class="chg-diff" tabindex="0" aria-label=${`Changes in ${f.path}`}>${diffLines(f.diff).map((l) => html`<span class=${`l ${l.kind}`}>${l.text}\n</span>`)}</pre>`
        : html`<p class="muted">${f.cut ? CHANGE_WORDS.cut : f.added === 0 && f.removed === 0 ? CHANGE_WORDS.noLines : CHANGE_WORDS.notShown}</p>`}
      ${f.cut && f.diff ? html`<p class="chg-note">${CHANGE_WORDS.fileCut}</p>` : nothing}
    </section>`)}
    ${c.more ? html`<p class="chg-note">${CHANGE_WORDS.more(c.more)}</p>` : nothing}
  </div>`;
}

const unreadable = (a) => html`<div class="chg"><p class="muted">${a?.why ?? CHANGE_WORDS.unreadable}</p>${
  a?.forge ? html`<p><a class="lnkin" href=${a.forge} target="_blank" rel="noopener">${CHANGE_WORDS.onForge(a.forge)}</a></p>` : nothing}</div>`;

export async function changeAnswer(target, ctx, machine) {
  // Another machine's change is read there, never from this Studio's own folders (a same-named repo here would be the wrong one).
  if (machine) return { ok: false, why: `This change is on ${machine}. Open it in that machine's Studio.`, forge: forgeOf(target) };
  // A failed request (or an answer without one) still offers the forge's own page when the target names one.
  const a = await ctx.api(`/api/places/change/?target=${encodeURIComponent(target)}`).catch(() => null);
  return a?.ok ? a : { ...(a ?? {}), ok: false, why: a?.why ?? CHANGE_WORDS.unreadable, forge: a?.forge ?? forgeOf(target) };
}
/** A host/owner/name change's GitHub or GitLab link, for a change this Studio doesn't read (the server's changeOf rule, kept to the two forges). */
export function forgeOf(target) {
  const m = /^(github\.com|gitlab\.com)\/([\w.-]+\/[\w.-]+)@(?:([0-9a-f]{7,64})\.\.)?([0-9a-f]{7,64})$/.exec(String(target ?? ""));
  if (!m) return null;
  const gl = m[1] === "gitlab.com";
  return `https://${m[1]}/${m[2]}${m[3] ? `${gl ? "/-/compare/" : "/compare/"}${m[3]}...${m[4]}` : `${gl ? "/-/commit/" : "/commit/"}${m[4]}`}`;
}

/** Work › Change: the whole page. */
export async function changeMain(el, target, ctx, signal, machine = null) {
  styles("/places/work/change.css");
  // A fresh root: Work's own "Reading the work…" doesn't stay above the change.
  const root = globalThis.document ? mount(el) : el;
  draw(root, html`<div class="chg"><p class="muted">${CHANGE_WORDS.reading}</p></div>`);
  const a = await changeAnswer(target, ctx, machine); if (signal.aborted) return;
  draw(root, a?.ok ? changeView(a.change) : unreadable(a));
}

/** The one drawer: the same change beside the page it was opened from. */
export async function changePeek(el, target, ctx, signal) {
  styles("/places/work/change.css");
  const ref = String(target?.ref ?? ""), full = ctx.href({ work: { change: ref } });
  draw(el, html`<div class="chg" style="padding:16px 20px"><p class="muted">${CHANGE_WORDS.reading}</p></div>`);
  const a = await changeAnswer(ref, ctx); if (signal.aborted) return null;
  draw(el, html`<div style="padding:16px 20px">${a?.ok ? changeView(a.change) : unreadable(a)}</div>`);
  return { kind: "Change", name: a?.ok ? `${a.change.repo} ${short(a.change.revision)}` : ref, fullHref: full };
}
