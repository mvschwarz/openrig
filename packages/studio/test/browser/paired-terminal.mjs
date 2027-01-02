// The actual paired agent page through a last-seen roster, refused preflight, manual retry and socket recovery. No real credentials.
import place from "/web/places/agents/index.mjs";
import { forgetMachines } from "/web/places/agents/machines.mjs";
import { relayClose } from "/web/places/agents/machine-term.mjs";
import { api } from "/web/shell/api.mjs";

window.harness = { run: async () => {
  const out = [], check = (name, ok) => out.push({ name, ok: !!ok });
  const root = document.querySelector("#main"), originalSocket = globalThis.WebSocket, originalFetch = globalThis.fetch;
  let ctrl, flight, stale = true, available = false, capability = true, infoReads = 0;
  const sockets = [], went = [], route = { agent: "m:peer:worker@team", tab: "term" };
  const ctx = {
    has: (k) => k === "terminalWs", store: { get: (_k, d) => d },
    href: ({ agent, tab }) => `/agents/${encodeURIComponent(agent)}?tab=${tab}`,
    go: (to) => { went.push(to); flight = draw("term"); },
    api: async (path) => {
      if (path === "/api/places/machines/peer/agents") return {
        machine: { id: "peer", name: "Peer", terminal: capability, terminalReason: capability ? "unavailable" : "refused" },
        agents: [{ id: route.agent, seat: "worker@team", name: "worker", app: "stub", state: "running" }],
        ...(stale ? { readAt: "2026-12-04T12:00:00Z", why: "Last seen" } : {}),
      };
      if (path.endsWith("/terminal")) { infoReads++; return api(path); }
      // This Studio's own Herdr answer, served so the paired page is checked against a real offer, not an absent one (#5292).
      if (path === "/api/studio/terminal/herdr") return { herdr: "desktop" };
      return { ok: true, items: [] };
    },
  };
  class Socket {
    constructor() { this.readyState = 0; sockets.push(this); setTimeout(() => { if (this.readyState !== 3) { this.readyState = 1; this.onopen?.(); } }, 0); }
    send() { throw Error("Watch must not send input"); }
    close() { this.readyState = 3; }
    end(code, reason = "") { this.readyState = 3; this.onclose?.({ code, reason }); }
  }
  const wait = () => new Promise((r) => setTimeout(r, 50));
  async function draw(tab) {
    ctrl?.abort(); ctrl = new AbortController(); forgetMachines();
    await place.main(root, { ...route, tab }, ctx, ctrl.signal);
    await wait();
  }
  const retry = () => root.querySelector("[data-relay-retry]");
  // The strip (#tlive) said LIVE under a down overlay, and the footer (#tl) repeated the overlay's words.
  const live = () => root.querySelector("#tlive")?.textContent ?? "", footer = () => root.querySelector("#tl")?.textContent ?? "";
  const times = (w) => root.textContent.split(w).length - 1;
  let stateEvents = 0; document.addEventListener("agent-state", () => stateEvents++);
  try {
    globalThis.WebSocket = Socket;
    let gate = null;   // a held terminal-info read (to leave the page mid-read)
    globalThis.fetch = (path, init) => path === "/api/studio/machines/peer/agents/worker%40team/terminal"
      ? (gate ?? Promise.resolve()).then(() => new Response(JSON.stringify(available ? { watch: true, type: true, ws: "/fixture-socket", text: "" } : { ok: false, code: 4503 }), { status: available ? 200 : 409 }))
      : originalFetch(path, init);
    const watching = () => root.querySelector('[data-wm="watch"]')?.getAttribute("aria-pressed") === "true";
    const typeBtn = () => /** @type {HTMLButtonElement | null} */ (root.querySelector('[data-wm="type"]'));
    await draw("about");
    check("terminal:true plus unavailable and last-seen retains Terminal", !!root.querySelector('[data-tab="term"]'));
    check("a capable machine has no Terminal reason row on About", ![...root.querySelectorAll("tr")].some((r) => r.firstElementChild?.textContent === "Terminal"));
    await draw("term");
    check("fresh outage says Peer isn't answering and offers Reconnect", root.textContent.includes("Peer isn't answering.") && !!retry());
    check("an unreadable current roster opens no socket", sockets.length === 0 && infoReads === 1);
    retry()?.click(); await flight;
    check("retry reads terminal info again, still no socket and same words", infoReads === 2 && sockets.length === 0 && root.textContent.includes("Peer isn't answering.") && !!retry());
    available = true; stale = false;
    retry()?.click(); await flight;
    check("recovery opens one new socket in Watch", sockets.length === 1 && root.querySelector('[data-wm="watch"]')?.getAttribute("aria-pressed") === "true");
    check("open: the strip says Live", /Live$/.test(live()));
    // A paired machine's terminal never offers the Herdr button, even where this Studio's own read says desktop: the button would
    // act on THIS Studio (opening this computer's rigs), not on Peer (#5292).
    await wait();
    check("a paired machine's terminal shows no Herdr button", !root.querySelector(".v2a-termbar .herdr") && !root.textContent.includes("Open all terminals"));
    sockets.at(-1).end(4503);
    check("a real relay unavailable close keeps words and retry", root.textContent.includes("Peer isn't answering.") && !!retry());
    check("down: the strip drops LIVE, and the words show once (the overlay; the footer is empty)", !/Live/.test(live()) && times("Peer isn't answering.") === 1 && footer() === "");
    available = false; stale = true;
    retry()?.click(); await flight;
    check("retry after relay close rechecks current roster without a new socket", infoReads === 4 && sockets.length === 1 && root.textContent.includes("Peer isn't answering.") && !!retry());
    available = true; stale = false;
    retry()?.click(); await flight;
    check("second recovery makes a fresh socket", sockets.length === 2 && went.length === 4);
    // Core's exact reasons for the target's own closes: only these say "isn't running".
    for (const [code, reason] of [[4403, ""], [4401, ""], [4404, ""], [4409, ""], [4400, ""], [1011, "terminal attach failed"], [1001, "tmux session terminated"], [1008, "session not found: worker@team"]]) {
      await draw("term"); sockets.at(-1).end(code, reason);
      const words = relayClose(code, { machine: "Peer", agent: "worker", reason }).words;
      // A stopped agent offers Reconnect (Studio can't see it start again; a fresh connect is the one action that helps); refusals don't.
      const offers = relayClose(code, { machine: "Peer", agent: "worker", reason }).retry === true;
      check(`close ${code}${reason ? ` '${reason}'` : ""} has its own words and ${offers ? "Reconnect" : "no retry"}`, root.textContent.includes(words) && !!retry() === offers);
      check(`close ${code}${reason ? ` '${reason}'` : ""}: no LIVE, its words once`, !/Live/.test(live()) && times(words) === 1 && footer() === "");
      const gone = relayClose(code, { machine: "Peer", agent: "worker", reason }).stopped === true;
      check(`close ${code}${reason ? ` '${reason}'` : ""}: ${gone ? "the agent reads Stopped, never running" : "the agent's state is left as it was"}`, gone ? /Stopped$/.test(live()) : !/Stopped/.test(live()));
    }
    // A stopped seat while in Type: "worker isn't running." once, with Reconnect, Stopped, and the page hears it.
    await draw("term"); typeBtn()?.click(); await flight;
    const typing = root.querySelector('[data-wm="type"]')?.getAttribute("aria-pressed") === "true", heard = stateEvents;
    sockets.at(-1).end(1001, "tmux session terminated");
    check("Type, then the seat stops: its words once, Reconnect, no LIVE, Stopped, and agent-state is sent", typing && times("worker isn't running.") === 1 && !!retry()
      && footer() === "" && !/Live/.test(live()) && /Stopped$/.test(live()) && stateEvents === heard + 1);
    // The broker race (1011 'terminal broker unavailable'; the seat still runs): one quiet reconnect, no words; a second within 10 s shows
    // "worker's terminal closed. Reconnect to open it again." with Reconnect.
    await draw("term"); const before = sockets.length;
    sockets.at(-1).end(1011, "terminal broker unavailable"); await wait();
    check("the broker race reconnects once, quietly", sockets.length === before + 1 && !root.textContent.includes("terminal closed") && !retry());
    sockets.at(-1).end(1011, "terminal broker unavailable"); await wait();
    check("a second broker close says the terminal closed and offers Reconnect", sockets.length === before + 1 && root.textContent.includes("worker's terminal closed. Reconnect to open it again.") && !!retry());
    // A Type choice never survives into a later visit or a Reconnect (a paired terminal always opens in Watch).
    available = true; stale = false; await draw("term");
    available = false; typeBtn()?.click(); await flight;
    check("Type, then a refused info read: Peer isn't answering", root.textContent.includes("Peer isn't answering.") && !!retry());
    available = true; retry()?.click(); await flight;
    check("Type -> refused -> Reconnect opens in Watch", watching());
    let release = () => {}; await draw("term");
    gate = new Promise((r) => { release = r; }); typeBtn()?.click();   // the Type mount waits on its info read…
    await draw("about");                                             // …and the person leaves before it answers
    gate = null; release(); await wait();
    await draw("term");
    check("Type -> leave during the info read -> revisit opens in Watch", watching());
    capability = false;
    await draw("about");
    check("a refused capability keeps the Terminal tab and explains why on About", !!root.querySelector('[data-tab="term"]') && root.textContent.includes("Not from this Studio: Peer didn't let this Studio in."));
  } finally { ctrl?.abort(); globalThis.WebSocket = originalSocket; globalThis.fetch = originalFetch; }
  return out;
} };
window.harnessReady = true;
