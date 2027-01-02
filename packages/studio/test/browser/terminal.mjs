// One agent's Terminal tab as a person meets it, against a fake ctx and a fake terminal socket. The agent's pane size comes
// from the host's terminal info (or is unknown), the bytes are scripted, and the box size is set per scenario. run() is the gate's check
// list (e2e/specs/harnesses.spec.mjs); open() draws one scenario for the screenshot spec (e2e/specs/terminal.spec.mjs).
import place, { frameFor } from "/web/places/agents/index.mjs";
import { FONT_MIN, FONT_READABLE } from "/web/places/agents/term-fit.mjs";
import "/web/kit/or-icon.mjs"; import "/web/kit/menu.mjs";   // as the app loads them (shell/app.mjs)

const ID = "builder@team";
const H = { geometry: { cols: 132, rows: 40 }, size: null, herdr: null, team: null, stream: [], sent: [], openAll: { ok: true, opened: 2, absent: 0 }, posts: [], bodies: [] };
const store = new Map();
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
      if (path === "/api/studio/agents") return { ok: true, canSend: true, agents: [{ id: ID, name: "builder", rig: "team", app: "claude-code", state: "running", pod: "dev",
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
async function open({ geometry = { cols: 132, rows: 40 }, width = 1100, height = 760, stream = [], herdr = null, team = null } = {}) {
  ctrl?.abort(); main().replaceChildren();
  Object.assign(H, { geometry, size: null, herdr, team, stream, sent: [] });
  main().style.width = `${width}px`; main().style.height = `${height}px`;
  ctrl = new AbortController();
  await place.main(main(), { agent: ID, tab: "term" }, makeCtx(), ctrl.signal);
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
  // 8b. "…" beside Live: unseen until the keyboard reaches it. Its Screen reader mode is off by default, switched on the open terminal, and
  // kept in this browser.
  const more = () => main().querySelector("#tmore"), dots = () => more().querySelector("summary"), srItem = () => more().querySelector("[data-sr-mode]");
  const seen = () => dots().getBoundingClientRect().width > 20 && getComputedStyle(more()).clipPath === "none";
  const srRows = () => [...main().querySelectorAll('.xterm [role="list"] > [role="listitem"]')].map((x) => x.textContent.trimEnd());
  const forget = () => { localStorage.removeItem("studio:harness:agents:screenReader"); store.delete("screenReader"); };
  const choose = async () => { dots().focus(); dots().click(); await until(() => document.activeElement === srItem(), 2000); srItem().click(); await sleep(50); };
  const srStream = { geometry: { cols: 132, rows: 40 }, stream: ["$ npm test\r\n", "x".repeat(132) + "\r\n", "14 passed\r\n"] };
  forget(); await open(srStream);
  check("screen reader mode is off until it's chosen", srItem().textContent.startsWith("Turn on screen reader mode") && srRows().length === 0, `${srRows().length} rows`);
  const unseen = !seen(); dots().focus();
  check("the terminal's options button is unseen until it has the keyboard's focus", unseen && seen() && dots().getAttribute("aria-label") === "Terminal options");
  const socket = FakeSocket.last, tv = main().querySelector("#tv"), wideBefore = tv.scrollWidth;
  await choose(); await until(() => srRows().includes("14 passed"), 2000);
  check("turning it on gives a screen reader the output already on screen", srRows().length === 40 && srRows()[0] === "$ npm test" && srRows()[2] === "14 passed", srRows().slice(0, 3).join(" | ").slice(0, 200));
  check("and says it's on", more().querySelector('[role="status"]').textContent === "Screen reader mode is on.");
  check("the menu closes and focus returns to its button", !more().querySelector("details").open && document.activeElement === dots());
  check("on the same connection, with nothing sent to the agent", FakeSocket.last === socket && socket.readyState === 1 && H.sent.length === 0);
  check("and the terminal doesn't start to scroll sideways", tv.scrollWidth === wideBefore, `${wideBefore} -> ${tv.scrollWidth}`);
  store.clear(); await open(srStream); await until(() => srRows().includes("14 passed"), 2000);   // a new tab: only what the browser kept
  check("the next terminal opens with it on, its button in view", srRows()[2] === "14 passed" && srItem().textContent.startsWith("Turn off screen reader mode") && !more().contains(document.activeElement) && seen());
  // xterm drops what's past 20 lines, and in Watch no key ever let it announce again. So a prompt after a long output, or at its end, went unheard.
  const announced = () => main().querySelector(".xterm .live-region").textContent, agentSays = (d) => FakeSocket.last.onmessage({ data: d });
  agentSays(Array.from({ length: 60 }, (_, i) => `line ${i + 1}\r\n`).join("") + "─────\r\nRun npm publish?\r\n❯ 1. Yes\r\n  2. No\r\n");
  await until(() => announced().includes("npm publish"), 4000);
  check("in Watch, a prompt at the end of a long output is announced with the lines just before it", announced().endsWith("line 60\nRun npm publish?\n❯ 1. Yes\n2. No") && !announced().includes("line 40\n"), announced().slice(-200));
  await until(() => !announced(), 3000); agentSays("Approve? y or n\r\n"); await until(announced, 3000);
  check("and the next prompt is announced on its own", announced().trim() === "Approve? y or n", announced().slice(0, 200));
  // Output with xterm's own words for dropped lines in it was taken for dropped lines, and read again every second.
  await until(() => !announced(), 3000); agentSays("Too much output to announce, navigate to rows manually to read\r\n");
  const quoted = await until(() => announced().includes("Too much output"), 3000) && await until(() => !announced(), 3000);
  check("output that quotes xterm's words for dropped lines is announced once", quoted && !(await until(announced, 2500)), `${quoted ? "again" : "never, or never cleared"}: ${announced().slice(0, 200)}`);
  main().querySelector("#tlive").append(" · ~/code/site/a-long-worktree-name/packages/studio/web/places/agents/and/a/few/more/folders · started 26 Nov, 4:20 PM");
  dots().focus(); dots().click(); await until(() => document.activeElement === srItem(), 2000);
  const panel = more().querySelector(".or-menu-panel").getBoundingClientRect(), termBar = main().querySelector(".v2a-termbar").getBoundingClientRect();
  check("its menu stays inside the bar beside a long LIVE line", panel.left >= termBar.left && panel.right <= termBar.right, `${panel.left}-${panel.right} in ${termBar.left}-${termBar.right}`);
  dots().click();
  await choose(); dots().blur();
  check("turning it off says so", more().querySelector('[role="status"]').textContent === "Screen reader mode is off.");
  check("turning it off takes the rows away, and the button goes unseen again", srRows().length === 0 && !seen());
  store.clear(); await open(srStream);
  check("and the next terminal opens with it off", srRows().length === 0 && !seen());
  forget();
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
  // 10. Type: F6 is the keyboard's way out, and the footer names it. The keys agents use still reach the agent and keep the focus.
  const LEAVE = "F6 leaves the terminal.", footer = () => main().querySelector(".bigterm .in").innerText;
  const press = (key, keyCode, more = {}) => main().querySelector(".xterm-helper-textarea").dispatchEvent(new KeyboardEvent("keydown", { key, keyCode, bubbles: true, cancelable: true, ...more }));
  const inTerminal = () => !!document.activeElement?.closest(".xterm");
  await open(); check("Watch: the footer doesn't offer F6", !footer().includes(LEAVE), footer());
  store.set("termMode", "type"); await open();
  check("Type: the footer says F6 leaves the terminal", footer().includes(LEAVE), footer());
  await until(inTerminal, 2000); H.sent = [];
  press("Tab", 9); press("Tab", 9, { shiftKey: true }); press("Escape", 27); press("]", 221, { ctrlKey: true });
  check("Type: Tab, Shift+Tab, Esc and Ctrl+] go to the agent, and the focus stays", inTerminal() &&
    H.sent.join() === ["\t", "\x1b[Z", "\x1b", "\x1d"].map((d) => JSON.stringify(frameFor(d))).join(), H.sent.join());
  H.sent = []; press("F6", 117);
  check("Type: F6 moves the focus to the Type button, and nothing goes to the agent", document.activeElement === main().querySelector('[data-wm="type"]') && H.sent.length === 0,
    `${document.activeElement?.outerHTML.slice(0, 80)} sent ${H.sent.join()}`);
  // Text that comes without a key press (dictation, an emoji picker): with screen reader mode on, xterm drops it (#5709). Sent once, and what
  // a key or an IME enters isn't sent again.
  const input = () => main().querySelector(".xterm-helper-textarea"), fire = (/** @type {Event} */ e) => input().dispatchEvent(e);
  const inserted = (data) => { input().value += data; fire(new InputEvent("input", { data, inputType: "insertText", bubbles: true, composed: true })); };
  const lift = (key, keyCode) => fire(new KeyboardEvent("keyup", { key, keyCode, bubbles: true }));
  const sentText = async () => { await sleep(30); return H.sent.splice(0).map((f) => { const m = JSON.parse(f); return m.text ?? `<${m.keys}>`; }).join(); };
  for (const on of [false, true]) {
    forget(); if (on) localStorage.setItem("studio:harness:agents:screenReader", "true");
    const mode = `screen reader mode ${on ? "on" : "off"}`;
    await open(); await until(inTerminal, 2000); H.sent = [];
    inserted("👍"); const alone = await sentText();
    check(`Type, ${mode}: text entered without a key press goes to the agent once`, alone === "👍", alone);
    press("y", 89); if (on) inserted("y"); lift("y", 89); inserted("es"); const typed = await sentText();   // with it off, xterm cancels the key, so no input event follows
    check(`Type, ${mode}: a typed key goes once, and so does what's dictated after it`, typed === "y,es", typed);
  }
  press("Control", 17, { ctrlKey: true }); press("Meta", 91, { ctrlKey: true, metaKey: true }); press(" ", 32, { ctrlKey: true, metaKey: true }); inserted("🎉");
  const picked = await sentText(); check("Type, screen reader mode on: a picker opened by a shortcut still held enters its choice", picked === "🎉", picked);
  lift("Meta", 91); fire(new CompositionEvent("compositionstart")); input().value += "に"; fire(new CompositionEvent("compositionend", { data: "に" })); inserted("x");
  const composed = await sentText(); check("Type, screen reader mode on: an IME's text, and what follows it at once, go once", composed === "にx", composed);
  press("F6", 117); input().focus(); inserted("back"); const back = await sentText();
  check("Type, screen reader mode on: text entered after F6 and back goes to the agent", back === "back", back);
  forget(); store.delete("termMode");
  ctrl?.abort(); main().replaceChildren();
  return out;
};
window.harnessReady = true;
