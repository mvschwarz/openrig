// Reconnect on a network agent held offline, in a real browser, against the roster reads around a press (CodeRabbit's 12-28 20:59Z round on
// #5701). A read already in flight when the press is answered is waited out, and THEN a new read starts (never the old one reused); that old
// read's row, from before the hold lifted, never shows the buttons again. A rename or a new owner while the press is pending is what the
// answer names. A roster that leaves the agent out hides both buttons, and a press then posts nothing. Invented fixtures only.
import { networkAgent, networkList } from "/web/places/agents/index.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const ID = "kQ2m9Zp1Xr7Lb4Hc8Nd0Ts", ADDR = "fern-builder@garden@box2";
const held = (o = {}) => ({ id: ID, address: ADDR, name: "fern-builder", app: "openrig", connection: "disconnected",
  hold: { by: "owner", at: "2026-12-27T22:40:00.000Z" }, actions: ["reconnect"], ...o });
const NETWORK = { id: "net0a1b2c", name: "Fixture" };

// A fake host: the roster answers st.row (none when null); st.hold makes the next roster read wait for the test to answer it; st.postGate
// holds the reconnect POST open; st.postFail makes it answer a failure.
function world(row) {
  const st = { row, rosterCalls: 0, hold: null, postGate: null, postFail: false, posts: [] };
  const answer = () => ({ agents: st.row ? [structuredClone(st.row)] : [], network: NETWORK });
  const api = async (p, o = {}) => {
    if (p.endsWith("/reconnect")) { st.posts.push(p); if (st.postGate) await st.postGate.promise; return st.postFail ? { ok: false, why: "the network couldn't be reached" } : { ok: true }; }
    if (p.endsWith("/requests")) return { requests: [] };
    if (p.endsWith("/messages")) return { available: true, messages: [] };
    st.rosterCalls += 1;
    if (st.hold) { const h = st.hold; st.hold = null; return h.promise; }
    return answer();
  };
  const store = new Map();
  const ctx = { workspace: "Fixture", lead: "team-lead@team", cloud: { site: "https://openrig.example", net: NETWORK.id },
    href: (r) => `/agents/${encodeURIComponent(r.agent ?? "")}${r.tab ? `?tab=${r.tab}` : ""}`,
    store: { get: (k, d) => (store.has(k) ? store.get(k) : d), set: (k, v) => store.set(k, v) }, api };
  return { st, ctx, answer };
}

async function open(row) {
  const w = world(row), root = document.createElement("div"); root.style.width = "900px"; document.body.append(root);
  const ac = new AbortController();
  await networkAgent(root, ADDR, { tab: "conv" }, w.ctx, ac.signal);
  await sleep(30);
  const buttons = () => [...root.querySelectorAll("[data-net-reconnect]")];
  return { ...w, root, buttons, done: () => { ac.abort(); root.remove(); } };
}
// The page re-reads the roster every 2 s, from a cache of up to 15 s: the clock moves on so the next follow really reads.
const realNow = Date.now;
async function untilCalls(st, n, ms = 3000) { const t0 = realNow(); while (st.rosterCalls < n && realNow() - t0 < ms) await sleep(25); return st.rosterCalls >= n; }

// A read in flight when the press is answered: waited out, then a new read; its pre-press row never brings the buttons back.
async function flightChecks() {
  const p = await open(held());
  let skew = 0; Date.now = () => realNow() + skew;
  try {
    const shownAtFirst = p.buttons().length === 2 && p.buttons().every((b) => !b.hidden);
    const h1 = deferred(); p.st.hold = h1; skew = 20_000;
    const base = p.st.rosterCalls, began = await untilCalls(p.st, base + 1);
    p.buttons()[0].click(); await sleep(120);
    const waited = p.st.rosterCalls === base + 1;
    const h2 = deferred(); p.st.hold = h2;
    h1.resolve(p.answer());   // the pre-press row: still held, Reconnect still offered
    await sleep(120);
    const freshRead = p.st.rosterCalls === base + 2, hiddenMeanwhile = p.buttons().every((b) => b.hidden), meanwhile = p.buttons().map((b) => b.hidden).join(",");
    p.st.row = held({ connection: null, hold: null, actions: [] }); h2.resolve(p.answer()); await sleep(120);
    return [
      { name: "a held agent shows Reconnect in the head and under the box", ok: shownAtFirst },
      { name: "a roster read was in flight when Reconnect was pressed", ok: began, detail: `calls ${p.st.rosterCalls}` },
      { name: "the press is answered, and the read in flight is waited out: no new read meanwhile", ok: waited, detail: `calls ${p.st.rosterCalls} (base ${base})` },
      { name: "then a NEW roster read starts (the pre-press read isn't reused)", ok: freshRead, detail: `calls ${p.st.rosterCalls} (base ${base})` },
      { name: "the pre-press read's row never shows Reconnect again after a success", ok: hiddenMeanwhile, detail: `hidden: ${meanwhile}` },
      { name: "one press posted once", ok: p.st.posts.length === 1, detail: String(p.st.posts.length) },
      { name: "the fresh read (connected) keeps both buttons gone", ok: p.buttons().every((b) => b.hidden) },
    ];
  } finally { Date.now = realNow; p.done(); }
}

// Renamed and re-owned while the press is pending: the answer names the agent and its owner as the roster has them once the press is answered.
async function renameChecks() {
  const p = await open(held({ owner: { role: "member", label: "Rowan" } }));
  let skew = 0; Date.now = () => realNow() + skew;
  try {
    const gate = deferred(); p.st.postGate = gate;
    p.buttons()[1].click(); await sleep(50);
    p.st.row = held({ address: "fern-planner@garden@box2", name: "fern-planner", owner: { role: "member", label: "Sam" } });
    skew = 20_000; const base = p.st.rosterCalls; await untilCalls(p.st, base + 1); await sleep(80);
    gate.resolve(); await sleep(150);
    const said = p.root.querySelector("#nb [data-net-reconnect-said]")?.textContent ?? "";
    return [
      { name: "a rename while the press is pending: the paste names the new address", ok: said.includes("rig network connect fern-planner@garden"), detail: said },
      { name: "a new owner while the press is pending: the words name who runs it now", ok: said.includes("Sam pastes this") && !said.includes("Rowan"), detail: said },
    ];
  } finally { Date.now = realNow; p.done(); }
}

// A roster that leaves the agent out: both buttons go, and a press posts nothing.
async function absentChecks() {
  const p = await open(held());
  let skew = 0; Date.now = () => realNow() + skew;
  try {
    p.st.row = null; skew = 20_000; const base = p.st.rosterCalls; await untilCalls(p.st, base + 1); await sleep(80);
    const hidden = p.buttons().every((b) => b.hidden), seen = p.buttons().map((b) => b.hidden).join(",");
    p.buttons()[0].click(); await sleep(80);
    return [
      { name: "a roster without the agent hides both Reconnect buttons", ok: hidden, detail: `hidden: ${seen}` },
      { name: "and a press then posts nothing", ok: p.st.posts.length === 0, detail: String(p.st.posts.length) },
    ];
  } finally { Date.now = realNow; p.done(); }
}

// CodeRabbit 12-29 02:01Z (PRRT_kwDOR2ntB87J1iHO): another reader (the sidebar's networkList) starts a read before the press; the page's own
// 2 s follow joins that read AFTER the press succeeds. Its row, from before the hold lifted, never shows Reconnect again.
async function joinedFlightChecks() {
  const p = await open(held());
  let skew = 0; Date.now = () => realNow() + skew;
  try {
    skew = 20_000; await untilCalls(p.st, p.st.rosterCalls + 1); await sleep(150);   // the page's follow is between reads
    const prePress = p.answer();   // the row before the hold lifts: still held, Reconnect still offered
    const h1 = deferred(); p.st.hold = h1; skew = 40_000;   // past the cache, so the sidebar's read really goes out
    const sidebar = networkList(p.ctx);   // a read begun before the press, by another reader of the same page
    const base = p.st.rosterCalls;
    p.buttons()[0].click(); await sleep(80);
    p.st.row = held({ connection: null, hold: null, actions: [] });   // the host lifted the hold: later reads don't offer Reconnect
    await sleep(2300);   // the page's next follow comes round while that read is still out, and joins it
    const joinedOnly = p.st.rosterCalls === base;
    const h2 = deferred(); p.st.hold = h2;   // the press's own fresh read after it is held, so the window stays open to look at
    h1.resolve(prePress); await sidebar; await sleep(120);
    const hidden = p.buttons().every((b) => b.hidden), seen = p.buttons().map((b) => b.hidden).join(",");
    h2.resolve(p.answer()); await sleep(150);
    return [
      { name: "a follow after the press joined the read begun before it (no new read meanwhile)", ok: joinedOnly, detail: `calls ${p.st.rosterCalls} (base ${base})` },
      { name: "that joined read's pre-press row never shows Reconnect again", ok: hidden, detail: `hidden: ${seen}` },
      { name: "one press posted once", ok: p.st.posts.length === 1, detail: String(p.st.posts.length) },
    ];
  } finally { Date.now = realNow; p.done(); }
}

// CodeRabbit 12-29 02:01Z (PRRT_kwDOR2ntB87J1iHR): the roster stops offering Reconnect while the press is pending, then the press fails.
// The buttons follow the roster: hidden, so no second POST. A failed press while the roster still offers it keeps both, ready to retry.
async function failedPressChecks() {
  const p = await open(held());
  let skew = 0; Date.now = () => realNow() + skew;
  try {
    const gate = deferred(); p.st.postGate = gate; p.st.postFail = true;
    p.buttons()[0].click(); await sleep(50);
    p.st.row = held({ actions: [] }); skew = 20_000; const base = p.st.rosterCalls; await untilCalls(p.st, base + 1); await sleep(80);
    gate.resolve(); await sleep(120);
    const hidden = p.buttons().every((b) => b.hidden), seen = p.buttons().map((b) => b.hidden).join(",");
    const said = p.root.querySelector("[data-net-reconnect-said]")?.textContent ?? "";
    // Offered again, then a failed press: both stay, enabled, for a retry.
    p.st.postGate = null; p.st.row = held(); skew = 40_000; const b2 = p.st.rosterCalls; await untilCalls(p.st, b2 + 1); await sleep(80);
    const back = p.buttons().every((b) => !b.hidden);
    p.buttons()[1].click(); await sleep(150);
    const retry = p.buttons().every((b) => !b.hidden && !b.disabled);
    return [
      { name: "the roster dropped Reconnect while the press was pending; it failed: both buttons hidden", ok: hidden, detail: `hidden: ${seen}` },
      { name: "and the failure is still said", ok: said.length > 0, detail: said },
      { name: "offered again by a later read", ok: back },
      { name: "a failed press while the roster offers it: both buttons stay, enabled, for a retry", ok: retry, detail: p.buttons().map((b) => `${b.hidden}/${b.disabled}`).join(",") },
      { name: "two presses, two posts", ok: p.st.posts.length === 2, detail: String(p.st.posts.length) },
    ];
  } finally { Date.now = realNow; p.done(); }
}

window.harness = { run: async () => [...(await flightChecks()), ...(await renameChecks()), ...(await absentChecks()), ...(await joinedFlightChecks()), ...(await failedPressChecks())] };
window.harnessReady = true;
