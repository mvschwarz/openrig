// One agent's Terminal tab as a person meets it, against a fake ctx and a fake terminal socket. The agent's pane size comes
// from the host's terminal info (or is unknown), the bytes are scripted, and the box size is set per scenario. run() is the gate's check
// list (e2e/specs/harnesses.spec.mjs); open() draws one scenario for the screenshot spec (e2e/specs/terminal.spec.mjs).
import place, { frameFor } from "/web/places/agents/index.mjs";
import { FONT_MIN, FONT_READABLE } from "/web/places/agents/term-fit.mjs";
import { isMacLike, LINK_WORDS } from "/web/places/agents/term-links.mjs";
import { FIND_WORDS } from "/web/places/agents/term-find.mjs";

const ID = "builder@team";
const H = { geometry: { cols: 132, rows: 40 }, size: null, herdr: null, team: null, stream: [], sent: [], openAll: { ok: true, opened: 2, absent: 0 }, posts: [], bodies: [] };
const store = new Map();
// These checks read the DOM renderer's rows, so they keep it; check 12 opens the default (WebGL where the browser has it).
store.set("termRenderer", "dom");
// A fresh ctx per scenario: herdrWhere (agent-page.mjs) keeps its Herdr read per ctx for a minute, and each opening must see
// the scenario's own answer, not the opening before it.
const makeCtx = () => {
  const ctx = {
    workspace: "harness", lead: "lead@team", went: [],
    has: (cap) => cap !== "network" && !(cap === "onMachinePage" && !globalThis.harnessOnMachinePage),
    href: (t) => (t.agent ? `/agents/${encodeURIComponent(t.agent)}${t.tab ? `?tab=${t.tab}` : ""}` : "/"),
    go: (to) => ctx.went.push(to), refreshSidebar: async () => {}, live: () => {},
    store: { get: (k, d) => (store.has(k) ? store.get(k) : d), set: (k, v) => store.set(k, v) },
    api: async (path, o = {}) => {
      if (path === "/api/studio/terminal/open-all" && o.method === "POST") { H.posts.push(path); H.bodies.push(o.body); return H.openAll; }
      if (path === "/api/studio/terminal/herdr") return { herdr: H.herdr, ...(H.herdr ? { installed: true, running: true, app: true } : {}) };   // the real Herdr installed and running, its app here   // the button's data source, its own endpoint
      if (path === "/api/studio/agents") return { ok: true, canSend: true, agents: [{ id: ID, name: "builder", rig: "team", app: "claude-code", state: H.agentState ?? "running", pod: "dev",
        capabilities: { conversation: true, terminal: true, work: true } }] };
      if (path === `/api/studio/agents/${encodeURIComponent(ID)}/terminal`) return { watch: true, type: true, ws: "/fake-terminal-ws", session: ID, text: "", geometry: H.geometry };
      if (path === `/api/studio/agents/${encodeURIComponent(ID)}/terminal-size`) return { geometry: H.size ?? H.geometry };
      if (path === "/api/studio/place") return { team: H.team };
      return { ok: true, items: [] };
    },
  };
  return ctx;
};
// The terminal socket: opens at once and delivers the scripted bytes, as Core's broker does (a seed, then output). It fires open as a
// browser's WebSocket does, so the tab reaches its live state (term-socket.mjs sets "open" on it) and says "Watching", not "Connecting".
class FakeSocket {
  constructor(url) { this.url = url; this.readyState = 0; FakeSocket.last = this; setTimeout(() => { this.readyState = 1; this.onopen?.({}); for (const b of H.stream) this.onmessage?.({ data: b }); }, 0); }
  send(d) { H.sent.push(d); }
  close() { this.readyState = 3; }
}
globalThis.WebSocket = FakeSocket;

const main = () => document.getElementById("main");
const rows = () => [...main().querySelectorAll(".xterm-rows > div")];
const rowText = (i) => (rows()[i]?.textContent ?? "").replace(/ /g, " ").replace(/\s+$/, "");
const fontPx = () => parseFloat(getComputedStyle(main().querySelector(".xterm-rows") ?? main()).fontSize) || 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 5000) { const t0 = performance.now(); while (performance.now() - t0 < ms) { if (fn()) return true; await sleep(30); } return false; }

let ctrl = null;
/** Draws the Terminal tab for one scenario: the reported pane size (null = unknown), the box size, the bytes, Herdr's offer. */
/** @type {any} */ let lastCtx = null;   // the ctx of the latest opening: where its page asked to go
async function open({ geometry = { cols: 132, rows: 40 }, width = 1100, height = 760, stream = [], herdr = null, team = null } = {}) {
  ctrl?.abort(); main().replaceChildren();
  Object.assign(H, { geometry, size: null, herdr, team, stream, sent: [] });
  main().style.width = `${width}px`; main().style.height = `${height}px`;
  // A phone's width is the shell's narrow state (its breakpoint, 760 px), as in Studio: the header keeps only the phone's parts.
  document.querySelector("openrig-shell")?.toggleAttribute("narrow", width < 760);
  ctrl = new AbortController();
  lastCtx = makeCtx();
  await place.main(main(), { agent: ID, tab: "term" }, lastCtx, ctrl.signal);
  await until(() => rows().length > 0 && (stream.length === 0 || rows().some((r) => r.textContent.trim())));
  // xterm paints on its next frame, and the font fit settles after the ResizeObserver's first call. A fixed 120 ms wait was too short on a
  // busy machine (the whole-suite gate runs harnesses side by side): wait until the font and the last row's place hold for three samples.
  let last = "", same = 0;
  for (let i = 0; i < 60 && same < 3; i++) {
    await sleep(50);
    const r = rows().at(-1)?.getBoundingClientRect(), now = `${fontPx()}|${rows().length}|${Math.round(r?.top ?? -1)}|${Math.round(r?.bottom ?? -1)}`;
    same = now === last ? same + 1 : 0; last = now;
  }
  return { rows: rows().length, font: fontPx() };
}

// A Claude-Code-like full-screen frame: the alternate screen, a boxed header, colour, a prompt on the last row.
export const TUI = (cols, rows) => {
  const vis = (s) => s.replace(/\x1b\[[0-9;]*m/g, "").length;   // colour codes take no columns
  const box = (s) => `\x1b[38;5;208m│\x1b[0m ${s}${" ".repeat(Math.max(0, cols - 4 - vis(s)))} \x1b[38;5;208m│\x1b[0m`;
  return ["\x1b[?1049h\x1b[H\x1b[2J",
    `\x1b[38;5;208m╭${"─".repeat(cols - 2)}╮\x1b[0m\r\n`, box("\x1b[1m✻ Welcome to the agent\x1b[0m") + "\r\n", box("cwd: /home/workspace/project") + "\r\n",
    `\x1b[38;5;208m╰${"─".repeat(cols - 2)}╯\x1b[0m\r\n\r\n`,
    "\x1b[32m●\x1b[0m Read \x1b[1msrc/app.ts\x1b[0m (128 lines)\r\n", "\x1b[33m●\x1b[0m Edit \x1b[1msrc/app.ts\x1b[0m: \x1b[31m-1\x1b[0m \x1b[32m+3\x1b[0m\r\n",
    "\x1b[34m●\x1b[0m Bash(npm test)\r\n  ⎿  \x1b[32m14 passed\x1b[0m, 0 failed\r\n",
    `\x1b[${rows};1H\x1b[7m > \x1b[0m Type a message${" ".repeat(Math.max(0, cols - 18))}\x1b[${rows};5H`];
};

window.harness = { H, open, rows, rowText, fontPx, TUI };
window.harness.run = async () => {
  const out = [], check = (name, ok, detail = "") => out.push({ name, ok: Boolean(ok), detail });
  // 1. Wide: the agent's 132 columns fill the box by font size.
  let r = await open({ geometry: { cols: 132, rows: 40 }, width: 1100, stream: ["$ npm test\r\n\x1b[32m✓ 14 passed\x1b[0m\r\n"] });
  const screen = main().querySelector(".xterm-screen"), box = main().querySelector("#tv");
  check("the terminal takes the agent's 40 rows", r.rows === 40, `rows ${r.rows}`);
  const fullDone = main().querySelector("[data-full-done]");
  check("Done (out of the full-screen terminal on a phone on its side) is there by its name, and hidden on a computer's screen",
    !!fullDone && fullDone.getAttribute("aria-label") === "Leave the full-screen terminal" && getComputedStyle(fullDone).display === "none", fullDone?.outerHTML ?? "none");
  check("once its socket is open, the tab says it's watching, never still connecting", main().textContent.includes("Watching. Choose Type to take part.") && !main().textContent.includes("Connecting to"),
    main().textContent.match(/(Watching[^.]*\.|Connecting to[^…]*…)/)?.[0] ?? "neither");
  check("the font grows to fill a wide box", r.font > FONT_MIN, `font ${r.font}`);
  const sr = screen?.getBoundingClientRect();
  check("132 columns fill the box's width, or the whole screen fills its height (within 8%)", sr && box && sr.width <= box.clientWidth + 1 &&
    (sr.width >= 0.92 * box.clientWidth || sr.height >= 0.92 * box.clientHeight), `${Math.round(sr?.width)}x${Math.round(sr?.height)} in ${box?.clientWidth}x${box?.clientHeight}`);
  // The output and the cursor's row (row 3, where the next command goes) in view: when the whole 40 rows can't fit, the view keeps to the
  // cursor, not to the empty last rows (a view kept at the bottom showed a blank terminal for Claude Code's inline prompt).
  const firstRow = rows()[0]?.getBoundingClientRect(), cursorRow = rows()[2]?.getBoundingClientRect(), tvb = box?.getBoundingClientRect();
  check("the text is readable (11 px or more), and the output and the cursor's row are in view", r.font >= FONT_READABLE && firstRow && cursorRow && firstRow.top >= tvb.top - 1 && cursorRow.bottom <= tvb.bottom + 1,
    `font ${r.font}, rows 1-3 at ${Math.round(firstRow?.top)}-${Math.round(cursorRow?.bottom)} in ${Math.round(tvb?.top)}-${Math.round(tvb?.bottom)}`);
  // A pane wider than the box at the smallest font scrolls sideways, and says so (~170 columns at a 900 px
  // window looked cut off, a Mac hiding the scrollbar); one that fits says nothing.
  const wrong = [];
  for (const cols of [160, 172, 190]) for (const width of [1000, 1180, 1340]) {
    await open({ geometry: { cols, rows: 30 }, width, height: 1400, stream: ["x".repeat(cols) + "\r\n"] });
    const w = main().querySelector(".xterm-screen")?.getBoundingClientRect().width ?? 0, bw = main().querySelector("#tv")?.clientWidth ?? 0;
    const note = !(main().querySelector("#twide")?.hidden ?? true);
    if ((w > bw + 0.5) !== note) wrong.push(`${cols} cols in ${bw}px: ${Math.round(w)}px, note ${note ? "shown" : "hidden"}`);
  }
  check("a pane wider than the box says to scroll sideways; one that fits says nothing", wrong.length === 0, wrong.join("; "));
  // 2. A long line wraps exactly where an 80-column terminal wraps it.
  await open({ geometry: { cols: 80, rows: 24 }, stream: ["x".repeat(200)] });
  check("a 200-character line wraps at 80 columns: 80, 80, 40", [rowText(0).length, rowText(1).length, rowText(2).length].join() === "80,80,40", [rowText(0).length, rowText(1).length, rowText(2).length].join());
  // 3. A narrower box: the same columns, a smaller font (never fewer columns).
  const before = fontPx(); main().style.width = "640px"; await sleep(250);
  check("narrowing the box shrinks the font and keeps 80 columns", fontPx() < before && rowText(0).length === 80, `${before} -> ${fontPx()}`);
  // 4. The agent's own resize (the host's terminal-size) is followed.
  H.size = { cols: 100, rows: 30 }; await until(() => rows().length === 30, 4500);
  check("the agent's own resize to 100x30 is followed", rows().length === 30, `rows ${rows().length}`);
  // 4b. Once Core's socket tells the size (a geometry frame), the poll no longer sets it: a poll answered after a fit with the size from
  // before it put that old size back on the grid, which nothing repainted. The socket's own next size still lands.
  await open({ geometry: { cols: 132, rows: 40 }, stream: ["$ ls\r\n"] });
  FakeSocket.last?.onmessage?.({ data: new TextEncoder().encode(JSON.stringify({ type: "geometry", cols: 132, rows: 40 })).buffer });
  H.size = { cols: 80, rows: 24 }; await sleep(3600);
  check("after a geometry frame, a stale poll answer (80x24) leaves the grid at the socket's 132x40", rows().length === 40, `rows ${rows().length}`);
  FakeSocket.last?.onmessage?.({ data: new TextEncoder().encode(JSON.stringify({ type: "geometry", cols: 100, rows: 30 })).buffer });
  await until(() => rows().length === 30, 1000);
  check("the socket's next geometry frame (100x30) still sizes the grid", rows().length === 30, `rows ${rows().length}`);
  // 5. Phone width: the font stops at its minimum and the terminal scrolls sideways.
  r = await open({ geometry: { cols: 132, rows: 40 }, width: 390, stream: ["$ ls\r\n"] });
  check("at phone width the font stops at its minimum", r.font === FONT_MIN, `font ${r.font}`);
  // 6. Unknown size: Core's canonical 90 columns, said plainly.
  r = await open({ geometry: null, stream: ["$ ls\r\n"] });
  check("an unknown size is shown 90 columns wide, and says so", main().textContent.includes("terminal size isn't known, so it's shown 90 columns wide") && rows().length === 27, `rows ${rows().length}`);
  // 7. A full-screen TUI paints in place.
  await open({ geometry: { cols: 100, rows: 30 }, stream: TUI(100, 30) });
  check("a full-screen TUI's prompt is on its last row", rowText(29).includes("Type a message"), rowText(29).slice(0, 40));
  const last = rows()[29]?.getBoundingClientRect(), tvr = main().querySelector("#tv").getBoundingClientRect();
  check("its prompt row is inside the visible box (no scrolling to find it)", last && last.bottom <= tvr.bottom + 1, `${Math.round(last?.bottom)} vs ${Math.round(tvr.bottom)}`);
  check("its boxed header spans exactly its 100 columns", rowText(0).length === 100 && rowText(0).startsWith("╭") && rowText(0).endsWith("╮") && rowText(1).length === 100 && rowText(1).endsWith("│"), `${rowText(0).length}`);
  // 7b. On a real box (Claude Code's 80x24 pane): at 1280x720 the prompt row fell out of view (xterm draws whole-pixel rows: 15.25 px
  // drew 18 px rows, 432 px in a 401 px box), and on short windows the box ran past the bottom (#tv's min-height). At every box height,
  // the last row must be inside the terminal box AND the visible area; under the readable floor the view keeps to the bottom.
  const missed = [];
  for (const h of [300, 360, 420, 480, 520, 560, 600, 640, 680, 720, 760]) {
    await open({ geometry: { cols: 80, rows: 24 }, width: 856, height: h, stream: TUI(80, 24) });
    const l = rows()[23]?.getBoundingClientRect(), tb = main().querySelector("#tv").getBoundingClientRect(), mb = main().getBoundingClientRect();
    const seen = Math.min(tb.bottom, mb.bottom);
    if (!(l && l.bottom <= seen + 1 && l.top >= tb.top - 1 && rowText(23).includes("Type a message"))) missed.push(`${h}px: row 24 at ${Math.round(l?.top)}-${Math.round(l?.bottom)}, visible ${Math.round(tb.top)}-${Math.round(seen)}, font ${fontPx()}`);
  }
  check("an 80x24 full-screen app's prompt row is in view at every box height (300-760 px)", missed.length === 0, missed.join("; "));
  // 7c. Claude Code draws INLINE. After a resize (Herdr attaching made it 174x49) its prompt sits near the top
  // and the last rows are empty, so a view kept at the bottom showed no text at all on a phone. The cursor's row must be in view instead.
  const inline = ["\x1b[H\x1b[2J", "  Claude Code v2.1\r\n", "  ~/project\r\n\r\n", "─".repeat(60) + "\r\n", "❯ Try \"fix typecheck errors\"\r\n", "─".repeat(60) + "\r\n",
    "  ⏵⏵ accept edits on\r\n", "\x1b[5;3H"];   // the cursor parked on the prompt (row 5)
  const lost = [];
  for (const [w, h] of [[390, 760], [856, 300], [452, 360], [1100, 420]]) {   // a phone, a short laptop window, a phone sideways, a short wide box
    await open({ geometry: { cols: 174, rows: 49 }, width: w, height: h, stream: inline });
    await sleep(150);
    const pr = rows()[4]?.getBoundingClientRect(), tb = main().querySelector("#tv").getBoundingClientRect(), seen = Math.min(tb.bottom, main().getBoundingClientRect().bottom);
    if (!(pr && rowText(4).startsWith("❯") && pr.top >= tb.top - 1 && pr.bottom <= seen + 1)) lost.push(`${w}x${h}: prompt at ${Math.round(pr?.top)}-${Math.round(pr?.bottom)}, visible ${Math.round(tb.top)}-${Math.round(seen)}`);
  }
  check("an inline app's prompt near the top of a tall pane (Claude Code after a resize) stays in view in a short box", lost.length === 0, lost.join("; "));
  // 8. Open in Herdr: only where the real Herdr runs here, its app is here, and Herdr opens from this browser. Through /team/ the
  // Terminal tab offers nothing: a link can't open this rig on this agent's pane (the machine's Location offers that link).
  await open({ herdr: "forwarded", team: "/team/" }); await sleep(300);
  check("through /team/: the Terminal tab offers no Herdr link (it couldn't land on this agent)", !main().querySelector('.v2a-termbar a[href="/team/"]') && !main().querySelector(".herdr button"));
  // The offer follows /api/studio/terminal/herdr (the Agents page's own read), never the terminal info route (#5241): a later
  // opening whose read says no Herdr offers nothing.
  await open({ herdr: null, team: "/team/" }); await sleep(200);
  check("an opening whose own read says no Herdr offers nothing", !main().querySelector('a[href="/team/"]') && !main().textContent.includes("Side-by-side"));
  await open({ herdr: "forwarded", team: null }); await sleep(200);
  check("no Herdr on the machine: nothing offered", !main().querySelector('a[href="/team/"]') && !main().textContent.includes("Side-by-side"));
  // 9. The owner's own computer: the page's one Open in menu, in its header on every tab (Herdr on <computer> asks Core for this agent
  // alone), and its result lines. The Terminal tab has no second one.
  const herdrButton = () => main().querySelector("[data-open-in] [data-open-herdr]");
  const said = () => main().querySelector('#aact [role="status"]');
  const clickAndRead = async () => { herdrButton().click(); await until(() => said(), 2000); return said()?.textContent ?? ""; };
  const menu = () => main().querySelector("[data-open-in]");
  await open({ herdr: "desktop" }); await until(herdrButton, 2000);
  check("on this computer: one Open in menu on the page, Terminal and Herdr on the machine, each with its hint (no new tab)", !!herdrButton() && !main().querySelector('a[href="/team/"]')
    && !!menu()?.querySelector("summary")?.textContent.startsWith("Open in") && menu()?.querySelector("[data-open-terminal]")?.getAttribute("aria-current") === "page" && main().querySelectorAll("[data-open-in]").length === 1
    && herdrButton().textContent.startsWith("Herdr on harness") && herdrButton().textContent.includes("in its own space"), menu()?.textContent);
  H.posts = []; H.bodies = []; H.openAll = { ok: true, opened: 1, absent: 0 };
  const said1 = await clickAndRead();
  check("it opens this agent alone and says where", /^Opened .+ in Herdr on harness, in its own space\.$/.test(said1) && H.posts.length === 1, said1);
  check("it asks for this agent in its rig, not the whole rig", JSON.stringify(H.bodies[0]) === JSON.stringify({ rig: "team", seat: ID }), JSON.stringify(H.bodies));
  await open({ herdr: "desktop" }); await until(herdrButton, 2000); H.openAll = { ok: true, opened: 1, absent: 0, focused: true };
  const said2 = await clickAndRead();
  check("already open in Herdr: its pane is in front, and said", /^.+ was already open in Herdr on harness\. It's in front now\.$/.test(said2), said2);
  await open({ herdr: "desktop" }); await until(herdrButton, 2000); H.openAll = { ok: true, opened: 0, absent: 1 };
  const said3 = await clickAndRead();
  check("not running: said, with what to do", /^.+ isn't running, so Herdr has nothing to show\. Start it, then open it again\.$/.test(said3), said3);
  await open({ herdr: "desktop" }); await until(herdrButton, 2000); H.openAll = { ok: false, why: "herdr exited with code 1" };
  check("a technical reason becomes the plain line", (await clickAndRead()) === "Herdr didn't open. Try again, or open Herdr yourself.");
  await open({ herdr: "desktop" }); await until(herdrButton, 2000); H.openAll = { ok: false, kind: "herdr_down", why: "Herdr isn't running on this computer." };
  check("Herdr stopped: the refusal names the machine", (await clickAndRead()) === "Herdr didn't open: Herdr isn't running on harness.");
  await open({ herdr: "desktop" }); await until(herdrButton, 2000); H.openAll = { ok: false, why: "Herdr has no window open yet" };
  check("a plain reason is said as it is", (await clickAndRead()) === "Herdr didn't open: Herdr has no window open yet.");
  H.openAll = { ok: true, opened: 2, absent: 0 };
  // 10. Whoever is typing sets the size: in Type, a key sends this screen's fit; a second key while it's held sends none;
  // someone else taking it, then a key here a second later, takes it back; watching never sends one.
  const frames = () => H.sent.map((s) => { try { return JSON.parse(s); } catch { return {}; } });
  const fitsSent = () => frames().filter((f) => f.type === "fit");
  const typeIn = (d) => main().querySelector(".xterm-helper-textarea")?.dispatchEvent(new InputEvent("input", { data: d, inputType: "insertText", bubbles: true }));
  store.set("termMode", "type");
  await open({ width: 900, height: 600 }); await until(() => main().querySelector(".xterm-helper-textarea"), 1000);
  typeIn("a"); await until(() => fitsSent().length, 1000);
  const f1 = fitsSent()[0];
  check("typing takes the size: the key goes, then this screen's fit", frames().some((f) => f.type === "keys" && f.keys?.[0] === "a") && !!f1 && f1.cols >= 20 && f1.rows >= 5 && /a (Mac|computer)/.test(f1.label ?? ""), JSON.stringify(frames()));
  // One key, one fit: Core's answer (this screen holds it) and the grid's new size send no second fit. Each fit costs the agent a redraw;
  // the fitted line under the terminal (it can wrap) and a scrollbar shown while the grid grows used to send one or two more.
  for (const width of [900, 640, 520]) {   // narrower boxes wrap the fitted line onto a second line
    await open({ width, height: 600 }); await until(() => main().querySelector(".xterm-helper-textarea"), 1000);
    typeIn("a"); await until(() => fitsSent().length, 1000);
    const f = fitsSent()[0];
    if (f) {
      FakeSocket.last?.onmessage?.({ data: new TextEncoder().encode(JSON.stringify({ type: "fit", holder: "a Mac", you: true })).buffer });
      FakeSocket.last?.onmessage?.({ data: new TextEncoder().encode(JSON.stringify({ type: "geometry", cols: f.cols, rows: f.rows })).buffer });
      await sleep(1200);
    }
    check(`one key, one fit (a ${width} px box): Core's answer and the grid's new size send no second fit`, fitsSent().length === 1, JSON.stringify(fitsSent()));
  }
  // A pane wider than a narrow box shows "scroll sideways"; once a key takes the size, the hint stays gone (the grid is this screen's own),
  // never back for a moment while the old grid is still drawn: the box it took away read as a smaller screen and sent a second fit.
  await open({ geometry: { cols: 132, rows: 40 }, width: 420, height: 600 }); await until(() => main().querySelector(".xterm-helper-textarea"), 1000);
  const hint = () => main().querySelector("#twide");
  check("a pane wider than a narrow box says to scroll sideways", hint()?.hidden === false, String(hint()?.hidden));
  typeIn("a"); await until(() => fitsSent().length, 1000); await sleep(120);
  check("after a key takes the size, the hint is gone, before Core answers", hint()?.hidden === true, String(hint()?.hidden));
  { const f = fitsSent()[0];
    if (f) { FakeSocket.last?.onmessage?.({ data: new TextEncoder().encode(JSON.stringify({ type: "fit", holder: "a Mac", you: true })).buffer });
      FakeSocket.last?.onmessage?.({ data: new TextEncoder().encode(JSON.stringify({ type: "geometry", cols: f.cols, rows: f.rows })).buffer }); }
    await sleep(1200);
    check("and after Core's answer: still gone, with one fit sent", hint()?.hidden === true && fitsSent().length === 1, `${hint()?.hidden} ${JSON.stringify(fitsSent())}`); }
  // A fit Core never answers (the socket dropped mid-fit): the line drawn ahead of its answer goes back, and Fit to this screen is offered again.
  await open({ width: 900, height: 600 }); await until(() => main().querySelector(".xterm-helper-textarea"), 1000);
  typeIn("a"); await until(() => fitsSent().length, 1000);
  check("a fit drawn ahead of Core's answer says it's fitted at once", /Fitted to this screen/.test(main().querySelector("#tfit")?.textContent ?? ""), main().querySelector("#tfit")?.textContent ?? "");
  await sleep(4400);
  check("no answer from Core: the fitted line goes back and Fit to this screen is offered again", !/Fitted to this screen/.test(main().querySelector("#tfit")?.textContent ?? "") && !!main().querySelector("[data-fit-start]"), main().querySelector("#tfit")?.textContent ?? "");
  await open({ width: 900, height: 600 }); await until(() => main().querySelector(".xterm-helper-textarea"), 1000);
  typeIn("a"); await until(() => fitsSent().length, 1000);
  typeIn("b"); await sleep(150);
  check("a second key while it's held sends no second fit", fitsSent().length === 1, JSON.stringify(fitsSent()));
  FakeSocket.last?.onmessage?.({ data: new TextEncoder().encode(JSON.stringify({ type: "fit", holder: "an iPad", you: false })).buffer });
  await until(() => /Sized for an iPad/.test(main().textContent), 1000); await sleep(1050);
  typeIn("c"); await until(() => fitsSent().length === 2, 1000);
  check("someone else took it: typing here a second later takes it back", fitsSent().length === 2, JSON.stringify(fitsSent()));
  store.set("termMode", "watch");
  await open({ width: 900, height: 600 }); typeIn("d"); await sleep(150);
  check("watching never sizes the pane", fitsSent().length === 0, JSON.stringify(frames()));
  // 11. The composer's words never answer a menu: when Core holds a Send back (a menu was on the screen before the agent's state said
  // so), the words come back to the box and the page says why.
  store.set("termMode", "type");
  await open({ width: 900, height: 600 }); await until(() => main().querySelector("#tcbox"), 1000);
  const cbox = main().querySelector("#tcbox"), cform = main().querySelector("#tcompose");
  if (cbox && cform) {
    cbox.value = "these words should be held back"; cform.requestSubmit();
    await until(() => frames().some((f) => f.type === "text" && f.submit === true), 1000);
    check("Send puts the words and Enter in one frame", frames().some((f) => f.type === "text" && f.text === "these words should be held back" && f.submit === true), JSON.stringify(frames()));
    FakeSocket.last?.onmessage?.({ data: new TextEncoder().encode(JSON.stringify({ type: "input", sent: false, why: "choice_waiting" })).buffer });
    await until(() => cbox.value !== "", 1000);
    check("held back by Core: the words come back to the box, and the page says a choice is waiting",
      cbox.value === "these words should be held back" && /waiting on a choice/.test(main().querySelector("#tcsaid")?.textContent ?? ""),
      JSON.stringify({ box: cbox.value, said: main().querySelector("#tcsaid")?.textContent }));
    // Words joined by other text at the prompt stay there (unsubmitted): they don't come back to the box too.
    cbox.value = "second words"; cform.requestSubmit();
    await until(() => frames().some((f) => f.type === "text" && f.text === "second words"), 1000);
    FakeSocket.last?.onmessage?.({ data: new TextEncoder().encode(JSON.stringify({ type: "input", sent: false, why: "words_changed" })).buffer });
    await until(() => /other text joined them/.test(main().querySelector("#tcsaid")?.textContent ?? ""), 1000);
    check("joined by other text at the prompt: the page says so, and the words don't come back to the box",
      cbox.value === "" && /other text joined them/.test(main().querySelector("#tcsaid")?.textContent ?? ""), JSON.stringify({ box: cbox.value }));
  } else check("the composer is there in Type", false, "no #tcbox or #tcompose");
  // 12. The default renderer: WebGL where the browser has WebGL2 (a canvas in the screen, and the fit still holds the last row), the DOM
  // renderer where it hasn't; no page errors either way.
  store.delete("termRenderer"); store.set("termMode", "watch");
  const hasGl = (() => { try { return !!document.createElement("canvas").getContext("webgl2"); } catch { return false; } })();
  await open({ geometry: { cols: 80, rows: 24 }, width: 900, height: 600, stream: ["hello from the agent\r\n"] });
  await until(() => !hasGl || main().querySelector(".xterm-screen canvas"), 3000);
  const glScreen = main().querySelector(".xterm-screen"), glBox = main().querySelector("#tv");
  check(hasGl ? "with WebGL2: the terminal draws with WebGL" : "without WebGL2: the terminal keeps the DOM renderer",
    hasGl ? !!glScreen?.querySelector("canvas") : !!main().querySelector(".xterm-rows"), JSON.stringify({ hasGl }));
  check("and the drawn screen fits its box", !!glScreen && !!glBox && glScreen.getBoundingClientRect().height <= glBox.getBoundingClientRect().height + 1,
    JSON.stringify({ screen: glScreen?.getBoundingClientRect().height, box: glBox?.getBoundingClientRect().height }));
  if (hasGl) {
    // A lost context (an iPhone back from the background) goes to the DOM renderer at once: never a white box while the addon waits ~3 s.
    const canvas = main().querySelector(".xterm-screen canvas");
    canvas?.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
    await sleep(300);
    check("a lost WebGL context drops to the DOM renderer at once", !main().querySelector(".xterm-screen canvas") && !!main().querySelector(".xterm-rows"), main().querySelector(".xterm-screen")?.innerHTML.slice(0, 200));
  }
  // 12b. Links: hovering one says how to open it, Cmd-click (Ctrl-click off a Mac) opens it in a new tab, and a plain click doesn't.
  store.set("termRenderer", "dom"); store.set("termMode", "watch");
  await open({ geometry: { cols: 80, rows: 24 }, width: 900, height: 700, stream: ["docs at https://example.com/docs/terminal for more\r\n"] });
  await until(() => main().querySelector(".xterm-rows")?.textContent?.includes("https://example.com"), 2000);
  await until(() => globalThis.WebLinksAddon, 2000); await sleep(100);
  {
    const opened = [], realOpen = window.open;
    window.open = (/** @type {any} */ u) => { opened.push(String(u)); return null; };
    try {
      const scr = main().querySelector(".xterm-screen"), xt = main().querySelector(".xterm");
      const r = scr?.getBoundingClientRect(), cw = (r?.width ?? 0) / 80, rh = (r?.height ?? 0) / 24;
      const at = (type, mods = {}) => scr?.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window, button: 0, buttons: type === "mousedown" ? 1 : 0,
        clientX: (r?.left ?? 0) + 12.5 * cw, clientY: (r?.top ?? 0) + 0.5 * rh, ...mods }));
      at("mousemove");
      await until(() => xt?.getAttribute("title"), 1500);
      check("hovering a link says how to open it", xt?.getAttribute("title") === (isMacLike() ? LINK_WORDS.mac : LINK_WORDS.other), JSON.stringify({ title: xt?.getAttribute("title") }));
      const click = async (mods) => { at("mousedown", mods); at("mouseup", mods); at("click", mods); await sleep(150); };
      await click({});
      check("a plain click on a link doesn't open it (it selects or focuses)", opened.length === 0, JSON.stringify(opened));
      await click(isMacLike() ? { metaKey: true } : { ctrlKey: true });
      check(`${isMacLike() ? "Cmd" : "Ctrl"}-click opens the link, once`, opened.length === 1 && opened[0] === "https://example.com/docs/terminal", JSON.stringify(opened));
    } finally { window.open = realOpen; }
  }
  // 12b'. The agent's own links (OSC 8 hyperlinks, which Claude Code writes) follow the same rules: the hint, a plain click opens nothing
  // (never xterm's own "navigate…dangerous" confirm), Cmd-click (Ctrl-click off a Mac) opens it once.
  await open({ geometry: { cols: 80, rows: 24 }, width: 900, height: 700, stream: ["see \x1b]8;;https://example.com/osc-link\x07the guide\x1b]8;;\x07 here\r\n"] });
  await until(() => main().querySelector(".xterm-rows")?.textContent?.includes("the guide"), 2000); await sleep(150);
  {
    const opened = [], asked = [], realOpen = window.open, realConfirm = window.confirm;
    window.open = (/** @type {any} */ u) => { opened.push(String(u)); return null; };
    window.confirm = (/** @type {any} */ m) => { asked.push(String(m)); return true; };
    try {
      const scr = main().querySelector(".xterm-screen"), xt = main().querySelector(".xterm");
      const r = scr?.getBoundingClientRect(), cw = (r?.width ?? 0) / 80, rh = (r?.height ?? 0) / 24;
      const at = (type, mods = {}) => scr?.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window, button: 0, buttons: type === "mousedown" ? 1 : 0,
        clientX: (r?.left ?? 0) + 6.5 * cw, clientY: (r?.top ?? 0) + 0.5 * rh, ...mods }));
      at("mousemove");
      await until(() => xt?.getAttribute("title"), 1500);
      check("the agent's own link (OSC 8): hovering says how to open it", xt?.getAttribute("title") === (isMacLike() ? LINK_WORDS.mac : LINK_WORDS.other), JSON.stringify({ title: xt?.getAttribute("title") }));
      const click = async (mods) => { at("mousedown", mods); at("mouseup", mods); at("click", mods); await sleep(150); };
      await click({});
      check("the agent's own link: a plain click opens nothing and never asks xterm's own confirm", opened.length === 0 && asked.length === 0, JSON.stringify({ opened, asked }));
      await click(isMacLike() ? { metaKey: true } : { ctrlKey: true });
      check(`the agent's own link: ${isMacLike() ? "Cmd" : "Ctrl"}-click opens it, once`, opened.length === 1 && opened[0] === "https://example.com/osc-link" && asked.length === 0, JSON.stringify({ opened, asked }));
    } finally { window.open = realOpen; window.confirm = realConfirm; }
  }
  // 12c. Text size: Aa in the terminal's bar (not inside Watch | Type) opens Smaller text and Larger text. Larger draws bigger in Watch and
  // this browser keeps it; Esc closes it. In Type, while this page holds the agent's size, Larger asks for fewer columns at once, and says so.
  store.delete("termTextSize"); store.set("termRenderer", "dom"); store.set("termMode", "watch");
  await open({ geometry: { cols: 80, rows: 24 }, width: 900, height: 700, stream: ["sized\r\n"] });
  await until(() => main().querySelector(".xterm-rows"), 2000); await sleep(100);
  {
    const fontNow = () => parseFloat(getComputedStyle(/** @type {Element} */ (main().querySelector(".xterm-rows"))).fontSize);
    const aa = /** @type {HTMLButtonElement | null} */ (main().querySelector("[data-tsize]")), pop = /** @type {HTMLElement | null} */ (main().querySelector(".v2a-tsize-pop"));
    check("Aa is in the terminal's bar, named Text size, and starts closed", !!aa && aa.getAttribute("aria-label") === "Text size" && aa.textContent === "Aa"
      && !!aa.closest(".v2a-termbar") && !aa.closest(".v2a-seg") && pop?.hidden === true, aa?.outerHTML);
    aa?.click();
    check("Aa opens Smaller text and Larger text", pop?.hidden === false && aa?.getAttribute("aria-expanded") === "true"
      && !!pop?.querySelector('[aria-label="Smaller text"]') && !!pop?.querySelector('[aria-label="Larger text"]') && !pop?.querySelector("[data-tsize-note]"), pop?.outerHTML);
    const before = fontNow();
    /** @type {HTMLButtonElement | null | undefined} */ (pop?.querySelector('[aria-label="Larger text"]'))?.click(); await sleep(150);
    check("Larger text draws bigger in Watch, and this browser keeps it", fontNow() > before && store.get("termTextSize") === 1, JSON.stringify({ before, after: fontNow(), kept: store.get("termTextSize") }));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    check("Esc closes it", pop?.hidden === true && aa?.getAttribute("aria-expanded") === "false", "");
  }
  store.delete("termTextSize"); store.set("termMode", "type");
  await open({ width: 900, height: 600 }); await until(() => main().querySelector(".xterm-helper-textarea"), 1000);
  typeIn("a"); await until(() => fitsSent().length, 1000);
  {
    const first = fitsSent()[0], pop = main().querySelector(".v2a-tsize-pop");
    /** @type {HTMLButtonElement | null} */ (main().querySelector("[data-tsize]"))?.click();
    check("typing, Aa says larger text gives the agent fewer columns", /fewer columns, so its lines wrap sooner/.test(pop?.querySelector("[data-tsize-note]")?.textContent ?? ""), pop?.outerHTML);
    /** @type {HTMLButtonElement | null | undefined} */ (pop?.querySelector('[aria-label="Larger text"]'))?.click();
    await until(() => fitsSent().length === 2, 1000);
    const second = fitsSent()[1];
    check("holding the size, Larger text asks for fewer columns at once", !!first && !!second && second.cols < first.cols, JSON.stringify(fitsSent()));
  }
  store.delete("termTextSize");
  // 12d. Find in the history: the Find button (or Cmd-F / Ctrl-Shift-F) opens a bar over the box; Enter asks Core for the newest match, again
  // for the next, Shift-Enter for the previous; Core's found frame gives the count and the row, where the match is selected; nothing found
  // says how far Core looked; Esc goes back to live; disconnected, it says it can't search.
  store.set("termRenderer", "dom"); store.set("termMode", "watch");
  await open({ geometry: { cols: 80, rows: 24 }, width: 900, height: 700, stream: ["live line\r\n"] });
  await until(() => main().querySelector(".xterm-rows"), 2000); await sleep(100);
  {
    const fbar = /** @type {HTMLElement | null} */ (main().querySelector("#tfind")), fbox = /** @type {HTMLInputElement | null} */ (main().querySelector("[data-tfind-box]"));
    const finds = () => frames().filter((f) => f.type === "find"), count = () => main().querySelector("[data-tfind-count]")?.textContent ?? "";
    const opener = /** @type {HTMLButtonElement | null} */ (main().querySelector("[data-tfind-open]"));
    check("Find is in the terminal's bar with its tooltip, and the bar starts closed", opener?.textContent === "Find" && opener?.title === FIND_WORDS.tip(isMacLike()) && fbar?.hidden === true, opener?.outerHTML);
    opener?.click();
    check("Find opens the bar with the box focused", fbar?.hidden === false && document.activeElement === fbox && fbox?.placeholder === "Find in the terminal"
      && !!fbar?.querySelector('[aria-label="Previous match"]') && !!fbar?.querySelector('[aria-label="Next match"]') && !!fbar?.querySelector('[aria-label="Close find"]'), fbar?.outerHTML);
    const enter = (shiftKey = false) => fbox?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey, bubbles: true, cancelable: true }));
    if (fbox) fbox.value = "error";
    enter(); await until(() => finds().length, 1000);
    check("Enter asks Core for the newest match", finds().length === 1 && finds()[0].text === "error" && finds()[0].index === 0, JSON.stringify(finds()));
    const sock = FakeSocket.last, binary = (o) => sock?.onmessage?.({ data: new TextEncoder().encode(JSON.stringify(o)).buffer });
    // Core paints this view's window (the match on row 2), says where it landed, then what it found.
    sock?.onmessage?.({ data: "\x1b[0m\x1b[2J\x1b[1;1Hearlier line\x1b[2;1Hstill earlier\x1b[3;1Han error was here" });
    binary({ type: "scroll", offset: 28, top: false });
    binary({ type: "found", total: 3, index: 0, offset: 28, row: 2, searched: 60 });
    await until(() => count() === "1 of 3", 1000); await sleep(150);
    check("Core's answer: the count, and the match selected on its row", count() === "1 of 3" && main().querySelectorAll(".xterm-selection div").length > 0, JSON.stringify({ count: count(), sel: main().querySelector(".xterm-selection")?.innerHTML.slice(0, 120) }));
    check("while Find is open the looking-back bar waits", main().querySelector("#tback")?.hasAttribute("hidden") === true, "");
    enter(); await until(() => finds().length === 2, 1000);
    enter(true); await until(() => finds().length === 3, 1000);
    check("Enter again asks for the next (older) match, Shift-Enter the previous", finds()[1]?.index === 1 && finds()[2]?.index === 0, JSON.stringify(finds()));
    // Answers can come back out of order: one to an earlier Find (it echoes its words and index) never overwrites the latest.
    binary({ type: "found", total: 3, index: 1, offset: 20, row: 2, searched: 60, text: "error", asked: 1 });
    await sleep(100);
    check("an answer to an earlier Find is ignored: the count stays the latest one's", count() === "1 of 3", count());
    binary({ type: "found", total: 3, index: 0, offset: 28, row: 2, searched: 60, text: "error", asked: 0 });
    await sleep(100);
    binary({ type: "found", total: 0, index: 0, offset: 0, row: -1, searched: 10000 });
    await until(() => /No matches/.test(count()), 1000);
    check("nothing found says how far Core looked", count() === "No matches in the last 10,000 lines", count());
    const before = frames().length;
    fbox?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await sleep(150);
    check("Esc closes it and goes back to live", fbar?.hidden === true && frames().slice(before).some((f) => f.type === "scroll" && f.offset === 0), JSON.stringify(frames().slice(before)));
    document.querySelector(".xterm-helper-textarea")?.dispatchEvent(new KeyboardEvent("keydown", isMacLike() ? { key: "f", metaKey: true, bubbles: true, cancelable: true } : { key: "F", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    check(`${isMacLike() ? "Cmd-F" : "Ctrl-Shift-F"} opens it again`, fbar?.hidden === false, "");
    // A machine that has answered a Find can search: a Find that gets no answer (a wheel turn overtook it) never blames its OpenRig.
    if (fbox) fbox.value = "overtaken";
    enter(); await sleep(4400);
    check("a machine that answered before: a missing answer never says it needs a newer OpenRig", !/newer OpenRig/.test(count()), count());
  }
  {
    // An older Core never answers any Find: after the wait the bar names the machine and says when Find will work there.
    await open({ geometry: { cols: 80, rows: 24 }, width: 900, height: 700, stream: ["live line\r\n"] });
    await until(() => main().querySelector("[data-tfind-open]"), 2000);
    const fbox = /** @type {HTMLInputElement | null} */ (main().querySelector("[data-tfind-box]")), count = () => main().querySelector("[data-tfind-count]")?.textContent ?? "";
    const finds = () => frames().filter((f) => f.type === "find");
    const enter = () => fbox?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    /** @type {HTMLButtonElement | null} */ (main().querySelector("[data-tfind-open]"))?.click();
    if (fbox) fbox.value = "older";
    enter(); await until(() => /^Find needs a newer OpenRig on .+\. It works once that machine is updated\.$/.test(count()), 6000);
    check("no answer from an older Core: the bar names the machine and says Find works once it's updated", /^Find needs a newer OpenRig on .+\. It works once that machine is updated\.$/.test(count()), count());
    FakeSocket.last?.onclose?.({ code: 1006, reason: "" }); await sleep(100);
    if (fbox) fbox.value = "warn";
    enter(); await sleep(100);
    check("disconnected, it says it can't search, and asks Core nothing", count() === FIND_WORDS.down && !finds().some((f) => f.text === "warn"), count());
  }
  // 13. Scrolling back through history: the wheel asks Core for this viewer's place in the pane's history (a scroll frame, the latest
  // ask only), a bar says it's looking back with Back to live, Core's answer at the top of the history stops the count, and Back to live
  // or a key goes back to the bottom. xterm keeps no history of its own (no scrollbar beside the screen).
  store.set("termRenderer", "dom"); store.set("termMode", "type");
  await open({ geometry: { cols: 80, rows: 24 }, width: 900, height: 700, stream: ["line one\r\n"] });
  await until(() => main().querySelector(".xterm-helper-textarea"), 1000);
  const tvBox = main().querySelector("#tv"), backBar = () => main().querySelector("#tback");
  const scrollsSent = () => frames().filter((f) => f.type === "scroll");
  const wheel = (deltaY) => tvBox?.dispatchEvent(new WheelEvent("wheel", { deltaY, deltaMode: 1, bubbles: true, cancelable: true }));
  check("no local history: xterm's scrollback is off", !main().querySelector(".xterm-scrollable-element > .scrollbar.visible"), "");
  wheel(-3); wheel(-2); await until(() => scrollsSent().length, 1000); await sleep(150);
  check("the wheel up asks once for this viewer's place: 5 lines above the live bottom", scrollsSent().length === 1 && scrollsSent()[0].offset === 5, JSON.stringify(scrollsSent()));
  check("a bar says it's looking back, with Back to live", !backBar()?.hidden && /looking back/.test(backBar()?.textContent ?? "") && !!backBar()?.querySelector("[data-term-live]"), backBar()?.outerHTML);
  { const b = backBar()?.querySelector("[data-term-live]"); b?.scrollIntoView({ block: "center", inline: "center" });
    const rc = b?.getBoundingClientRect(), hit = rc ? document.elementFromPoint(rc.left + rc.width / 2, rc.top + rc.height / 2) : null;
    check("Back to live is on top where it's drawn, so a click reaches it (no xterm layer over it)", !!b && (hit === b || b.contains(hit)), hit ? `${hit.tagName}.${hit.className}` : "nothing"); }
  { const words = backBar()?.querySelector("span"), rc = words?.getBoundingClientRect(), hit = rc ? document.elementFromPoint(rc.left + rc.width / 2, rc.top + rc.height / 2) : null;
    check("a touch on the bar's words reaches the terminal under it, so a swipe that starts on the bar still scrolls", !!words && !!hit && !!tvBox?.contains(hit), hit ? `${hit.tagName}.${hit.className}` : "nothing"); }
  FakeSocket.last?.onmessage?.({ data: new TextEncoder().encode(JSON.stringify({ type: "scroll", offset: 3, top: true })).buffer });
  await sleep(50); wheel(-4); await sleep(200);
  check("at the top of the history (Core's answer), more wheel up asks nothing", scrollsSent().length === 1, JSON.stringify(scrollsSent()));
  wheel(2); await until(() => scrollsSent().length === 2, 1000);
  check("wheel down moves toward live", scrollsSent().at(-1)?.offset === 1, JSON.stringify(scrollsSent()));
  backBar()?.querySelector("[data-term-live]")?.click(); await sleep(50);
  check("Back to live: offset 0 at once, and the bar goes", scrollsSent().at(-1)?.offset === 0 && !!backBar()?.hidden, JSON.stringify(scrollsSent()));
  wheel(-6); await until(() => scrollsSent().at(-1)?.offset === 6, 1000);
  typeIn("x"); await sleep(50);
  check("a key goes back to live first, as a terminal does", scrollsSent().at(-1)?.offset === 0 && frames().some((f) => f.type === "keys" && f.keys?.[0] === "x"), JSON.stringify(frames().slice(-3)));
  // A paste after the agent turned bracketed paste on (Claude Code does; its ESC[?2004h reaches this view through the output): the words go
  // as one text frame without xterm's own markers (Core brackets the paste once; markers inside it arrived as literal ^[[200~).
  FakeSocket.last?.onmessage?.({ data: "\x1b[?2004h" }); await sleep(50);
  const dt = new DataTransfer(); dt.setData("text/plain", "pasted words 42");
  main().querySelector(".xterm-helper-textarea")?.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
  await until(() => frames().some((f) => f.type === "text" && String(f.text).includes("pasted words 42")), 1000);
  const pasted = frames().filter((f) => f.type === "text" && String(f.text).includes("pasted words 42"));
  check("a paste after the agent asked for bracketed paste: one text frame, no markers of xterm's own", pasted.length === 1 && pasted[0].text === "pasted words 42", JSON.stringify(pasted));
  // A pane too tall to show whole at a readable size (60 rows in a short box): fitted by width, the box scrolls to keep the cursor in
  // view. The wheel up scrolls that box first (xterm cancels the wheel, so it's scrolled here), and only past its top moves through the
  // history; back down, the history goes first.
  await open({ geometry: { cols: 80, rows: 60 }, width: 900, height: 600, stream: ["tall pane\r\n"] });
  await until(() => main().querySelector(".xterm-helper-textarea"), 1000);
  const tallBox = main().querySelector("#tv"), tallWheel = (deltaY) => tallBox?.dispatchEvent(new WheelEvent("wheel", { deltaY, deltaMode: 0, bubbles: true, cancelable: true }));
  tallBox.scrollTop = tallBox.scrollHeight; await sleep(50);
  const startTop = tallBox.scrollTop, framesBefore = scrollsSent().length;
  check("a tall pane: the box can scroll (it's taller than its box)", startTop > 50, JSON.stringify({ top: startTop, sh: tallBox.scrollHeight, ch: tallBox.clientHeight }));
  tallWheel(-40); await sleep(150);
  check("a tall pane: the wheel up scrolls the box first, and asks Core nothing", tallBox.scrollTop < startTop && scrollsSent().length === framesBefore, JSON.stringify({ was: startTop, now: tallBox.scrollTop, sent: scrollsSent().slice(framesBefore) }));
  for (let i = 0; i < 60 && tallBox.scrollTop > 0; i++) tallWheel(-40);
  tallWheel(-200); await until(() => scrollsSent().length > framesBefore, 1000);
  check("a tall pane: past the box's top, the wheel moves through the history", tallBox.scrollTop === 0 && (scrollsSent().at(-1)?.offset ?? 0) > 0, JSON.stringify({ top: tallBox.scrollTop, sent: scrollsSent().slice(framesBefore) }));
  // The agent's prompt is low in the pane (row 55 of 60); the box stays where the person scrolled it while they look back.
  FakeSocket.last?.onmessage?.({ data: "\x1b[55;1H> ready" }); await sleep(100);
  const whileBack = tallBox.scrollTop;
  backBar()?.querySelector("[data-term-live]")?.click(); await sleep(200);
  check("a tall pane: Back to live puts the prompt in view, even with nothing new written (an idle agent)",
    whileBack === 0 && tallBox.scrollTop > 100, JSON.stringify({ whileBack, now: tallBox.scrollTop, sh: tallBox.scrollHeight, ch: tallBox.clientHeight }));
  // A new socket (an iPhone back from the background) is a new viewer, live at Core: the page's look back resets with it, so the next
  // wheel down doesn't move the person into history.
  wheel(-4); await until(() => scrollsSent().at(-1)?.offset === 4, 1000);
  FakeSocket.last?.onclose?.({ code: 1006, reason: "" }); await sleep(50);
  [...main().querySelectorAll("#tdown button")].find((x) => /Reconnect/.test(x.textContent ?? ""))?.click();
  await sleep(100);
  const sentBefore = scrollsSent().length;
  check("after a reconnect: live again, the bar gone", !!backBar()?.hidden, backBar()?.outerHTML);
  wheel(2); await sleep(200);
  check("after a reconnect: a wheel down asks nothing (it's already live)", scrollsSent().length === sentBefore, JSON.stringify(scrollsSent().slice(sentBefore)));
  check("a dropped socket while the agent still runs: the tab stays, with Reconnect (the page isn't drawn again)", lastCtx.went.length === 0, JSON.stringify(lastCtx.went));
  // The agent stops while its tab is open (its session left): the page is drawn again as a fresh load shows it, not "Couldn't connect".
  { await open({ geometry: { cols: 80, rows: 24 }, stream: ["$ codex\r\n"] });   // drawn while it runs
    const before = lastCtx.went.length; H.agentState = "exited";                       // then it stops
    FakeSocket.last?.onclose?.({ code: 1006, reason: "" }); await until(() => lastCtx.went.length > 0, 1000);
    check("the agent stopped while its tab was open: the page is drawn again (Not running, Restart), not a connection error", lastCtx.went.at(-1) === `/agents/${encodeURIComponent(ID)}`, JSON.stringify(lastCtx.went));
    // Drawn already stopped (a Terminal tab on an offline agent): a failing socket never sends the page round again (no loop).
    await open({ geometry: { cols: 80, rows: 24 }, stream: ["$ codex\r\n"] }); const drawnOff = lastCtx.went.length;
    FakeSocket.last?.onclose?.({ code: 1006, reason: "" }); await sleep(300);
    check("an agent already stopped when its tab was drawn: a failing socket doesn't redraw the page (no loop)", lastCtx.went.length === drawnOff, JSON.stringify(lastCtx.went.slice(drawnOff)));
    H.agentState = undefined; }
  store.set("termMode", "watch");
  store.set("termRenderer", "dom");
  // 11. Type: F6 is the keyboard's way out, and the footer names it. The keys agents use still reach the agent and keep the focus.
  const LEAVE = "F6 leaves the terminal.", footer = () => main().querySelector(".bigterm .in").innerText;
  const press = (key, keyCode, more = {}) => main().querySelector(".xterm-helper-textarea").dispatchEvent(new KeyboardEvent("keydown", { key, keyCode, bubbles: true, cancelable: true, ...more }));
  const inTerminal = () => !!document.activeElement?.closest(".xterm");
  // What reaches the agent: its keys, never the screen's fit (a key in Type also asks for one fit, which is the size, not input).
  const keysSent = () => H.sent.filter((x) => { try { return JSON.parse(x).type !== "fit"; } catch { return true; } });
  await open(); check("Watch: the footer doesn't offer F6", !footer().includes(LEAVE), footer());
  store.set("termMode", "type"); await open();
  check("Type: the footer says F6 leaves the terminal", footer().includes(LEAVE), footer());
  await until(inTerminal, 2000); H.sent = [];
  press("Tab", 9); press("Tab", 9, { shiftKey: true }); press("Escape", 27); press("]", 221, { ctrlKey: true });
  check("Type: Tab, Shift+Tab, Esc and Ctrl+] go to the agent, and the focus stays", inTerminal() &&
    keysSent().join() === ["\t", "\x1b[Z", "\x1b", "\x1d"].map((d) => JSON.stringify(frameFor(d))).join(), H.sent.join());
  H.sent = []; press("F6", 117);
  check("Type: F6 moves the focus to the Type button, and nothing goes to the agent", document.activeElement === main().querySelector('[data-wm="type"]') && keysSent().length === 0,
    `${document.activeElement?.outerHTML.slice(0, 80)} sent ${H.sent.join()}`);
  store.delete("termMode");
  ctrl?.abort(); main().replaceChildren();
  return out;
};
window.harnessReady = true;
