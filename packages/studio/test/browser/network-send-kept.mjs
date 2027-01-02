// A network agent's message that wasn't sent survives a reload. The box clears when a message is sent, so for a refused (or unconfirmed)
// message its bubble is the only copy of its words. That bubble lived in page memory only, so a reload lost them. A fresh module stands in
// for the reload (page memory is gone); the store stands in for this browser's storage, which a reload keeps. The page reads the host
// through the real api() over the wire. Each unresolved message is kept as its own entry, so a later send of another message never drops it.
import { api } from "/web/shell/api.mjs";
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 3000) => { const t0 = Date.now(); while (!fn() && Date.now() - t0 < ms) await wait(20); return fn(); };
export async function run() {
  const out = [], check = (name, ok, detail = "") => out.push({ name, ok: !!ok, detail: String(detail).slice(0, 300) });
  const store = new Map(), posts = [], pics = [];
  let answer = "refused", landed = "";
  const wire = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const realFetch = window.fetch;
  window.fetch = async (u, init) => {
    const p = String(u);
    if (p.endsWith("/requests") && init?.method === "POST") {
      const sent = JSON.parse(init.body); posts.push(sent.text); if (sent.picture) pics.push(sent.picture);
      if (answer === "oldcore") return wire(200, { ok: true, id: "qitem-20260101000000-0123456789abcdef", pictureNotSent: true });
      if (answer === "netrefused") return wire(200, { ok: true, id: "qitem-20260101000000-0123456789abcdee", pictureNotSent: true, pictureWhy: "network" });
      if (answer === "netunknown") return wire(200, { ok: true, id: "qitem-20260101000000-0123456789abcded", pictureUnknown: true });
      if (answer === "refused") return wire(409, { ok: false, why: "This machine's OpenRig didn't send it." });
      if (answer === "unknown") return wire(200, { unknown: true, why: "Delivery isn't confirmed. Check this conversation before sending again." });
      return wire(200, { ok: true, id: "qitem-20260101000000-0123456789abcdef" });
    }
    if (p.endsWith("/requests")) return wire(200, { requests: landed ? [{ id: "qitem-20260101000000-0123456789abcdef", summary: landed, text: landed, state: "pending", direction: "sent", at: new Date().toISOString() }] : [] });
    return wire(200, { agents: [{ id: "peer1", name: "Reader", app: "gemini" }], network: { id: "net1", name: "Example team" } });
  };
  const ctx = { workspace: "Fixture", lead: "lead@team", href: () => "/fixture",
    store: { get: (k, d) => (store.has(k) ? store.get(k) : d), set: (k, v) => store.set(k, v) }, api: (p, init) => api(p, init) };
  const open = async (n) => {
    const { networkAgent } = await import(`/web/places/agents/index.mjs?load=${n}`);   // a new page load: its own memory
    const root = document.createElement("div"); document.body.append(root); const ac = new AbortController();
    await networkAgent(root, "peer1", { tab: "conv" }, ctx, ac.signal);
    return { root, close: () => { ac.abort(); root.remove(); } };
  };
  // A fresh browser for one case: the tab store and this browser's storage (the page keeps its words in both).
  const reset = () => { store.clear(); posts.length = 0; for (const k of Object.keys(localStorage)) if (k.startsWith("studio:Fixture:")) localStorage.removeItem(k); };
  reset();
  const type = (root, text) => { const box = root.querySelector("textarea"); box.value = text; box.dispatchEvent(new Event("input")); };
  try {
    // 0. A picture with a network message: pasted, shown above the box, sent as one picture beside the words; alone, it goes as "A picture.".
    {
      const p0 = await open(0);
      const png = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], "screen.png", { type: "image/png" });
      const dt = new DataTransfer(); dt.items.add(png); p0.root.querySelector("textarea").dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
      await wait(30);
      check("network picture: the pasted picture waits above the box", p0.root.querySelectorAll("#nreq [data-pics] .v2a-pic").length === 1);
      answer = "sent"; p0.root.querySelector("#nreq button[type=submit]").click();
      await until(() => posts.length === 1);
      await wait(50);
      check("network picture: alone, it goes with 'A picture.' as one png picture, and leaves the box", posts[0] === "A picture." && pics.length === 1 && pics[0].mimeType === "image/png" && /^screen\.png$/.test(pics[0].name) && typeof pics[0].data === "string" && pics[0].data.length > 0 && !p0.root.querySelector("#nreq [data-pics]"), JSON.stringify({ posts, n: pics.length, name: pics[0]?.name }));
      const dt2 = new DataTransfer(); dt2.items.add(png); p0.root.querySelector("textarea").dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt2, bubbles: true, cancelable: true }));
      await wait(30); answer = "oldcore"; type(p0.root, "Look at this"); p0.root.querySelector("#nreq button[type=submit]").click();
      await until(() => posts.length === 2); await wait(80);
      check("network picture: an older Core sends the words only, and the line says the picture didn't go", /without the picture/.test(p0.root.textContent), p0.root.querySelector("#nsent")?.textContent);
      // The network refused the picture, or didn't say: each said as it is, never as went.
      for (const [ans, re, what] of [["netrefused", /Sent, without the picture: the network didn't take it\./, "refused"], ["netunknown", /Sent\. Whether the picture went with it isn't known\./, "unknown"]]) {
        const dtn = new DataTransfer(); dtn.items.add(png); p0.root.querySelector("textarea").dispatchEvent(new ClipboardEvent("paste", { clipboardData: dtn, bubbles: true, cancelable: true }));
        await wait(30); answer = ans; const before = posts.length; type(p0.root, `Look again (${what})`); p0.root.querySelector("#nreq button[type=submit]").click();
        await until(() => posts.length === before + 1); await wait(80);
        check(`network picture: the network's ${what} answer reads as ${what}`, re.test(p0.root.textContent), p0.root.querySelector("#nsent")?.textContent);
      }
      // A refused message with a picture: its Retry sends the picture again (kept in memory with its bubble), never the words alone.
      const dt3 = new DataTransfer(); dt3.items.add(png); p0.root.querySelector("textarea").dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt3, bubbles: true, cancelable: true }));
      await wait(30); answer = "refused"; type(p0.root, "With a picture"); p0.root.querySelector("#nreq button[type=submit]").click();
      await until(() => p0.root.querySelector("[data-net-retry]"));
      const picN = pics.length; answer = "sent"; p0.root.querySelector("[data-net-retry]").click();
      await until(() => pics.length > picN);
      check("network picture: a refused message's Retry sends its picture again", pics.length === picN + 1 && posts.at(-1) === "With a picture", `${pics.length - picN} ${posts.at(-1)}`);
      p0.close(); reset(); pics.length = 0; answer = "refused";
    }
    // 1. A refused send, then a reload.
    let pg = await open(1);
    type(pg.root, "Please summarise the plan for Friday."); pg.root.querySelector("#nreq button[type=submit]").click();
    await until(() => /Not sent/.test(pg.root.textContent));
    check("refused: the bubble says Not sent and keeps the words", /Not sent/.test(pg.root.textContent) && pg.root.textContent.includes("Please summarise the plan for Friday."), pg.root.textContent);
    check("refused: the box was cleared when it was sent", pg.root.querySelector("textarea").value === "");
    pg.close();
    pg = await open(2);
    await until(() => pg.root.textContent.includes("Please summarise the plan for Friday."), 1500);
    check("after a reload the refused message is still there, with Retry", pg.root.textContent.includes("Please summarise the plan for Friday.") && !!pg.root.querySelector("[data-net-retry]"), pg.root.textContent);
    check("nothing was sent again by the reload", posts.length === 1, posts.length);
    // 2. Newer typing in the box is never overwritten by the kept message.
    type(pg.root, "A newer thought");
    pg.close(); pg = await open(3);
    await until(() => pg.root.textContent.includes("Please summarise the plan for Friday."), 1500);
    check("the box keeps the newer typing; the kept message stays its own bubble", pg.root.querySelector("textarea").value === "A newer thought" && pg.root.textContent.includes("Please summarise the plan for Friday."), pg.root.querySelector("textarea").value);
    // 3. Retry that is accepted: the kept message is gone, and a reload doesn't bring it back.
    answer = "sent"; const retry = pg.root.querySelector("[data-net-retry]");
    if (!retry) { check("Retry is there to press after the reload", false); return out; }
    retry.click();
    await until(() => posts.length === 2 && !pg.root.querySelector("[data-net-retry]"));
    pg.close(); pg = await open(4); await wait(150);
    check("an accepted Retry: a reload shows no kept message and sends nothing", !pg.root.querySelector("[data-net-retry]") && !/Not sent/.test(pg.root.textContent) && posts.length === 2, `${posts.length} ${pg.root.textContent}`);
    // 4. An unconfirmed send: kept across a reload as unconfirmed, never resent by itself.
    answer = "unknown"; type(pg.root, "Is the invoice paid?"); pg.root.querySelector("#nreq button[type=submit]").click();
    await until(() => posts.length === 3); await wait(100);
    pg.close(); pg = await open(5); await wait(200);
    check("unconfirmed: after a reload its words are still shown, and nothing is sent again", pg.root.textContent.includes("Is the invoice paid?") && posts.length === 3, `${posts.length} ${pg.root.textContent}`);
    check("unconfirmed: no Retry is offered for words that may have landed", !pg.root.querySelector("[data-net-retry]"));
    pg.close();
    // 5. It did land: once the thread has that message, its "not confirmed" bubble and its kept copy go, and a reload doesn't bring them back.
    landed = "Is the invoice paid?";
    pg = await open(6); await wait(250);
    const shown = (pg.root.textContent.match(/Is the invoice paid\?/g) ?? []).length;
    check("landed: the message shows once, as the thread's own row, with no 'not confirmed' copy under it", shown === 1 && !/isn.t confirmed/.test(pg.root.textContent), `${shown} ${pg.root.textContent}`);
    check("landed: its kept copy is gone from this browser", !store.get("network-unsent:peer1"), JSON.stringify(store.get("network-unsent:peer1")));
    pg.close(); pg = await open(7); await wait(200);
    check("landed: a later reload shows it once, and nothing was sent again", (pg.root.textContent.match(/Is the invoice paid\?/g) ?? []).length === 1 && posts.length === 3, `${posts.length}`);
    pg.close();
    // 6. A refused message, then a different one that is accepted, then a reload: the refused one is still kept, with its Retry.
    landed = ""; reset();
    pg = await open(8);
    answer = "refused"; type(pg.root, "Draft the release note."); pg.root.querySelector("#nreq button[type=submit]").click();
    await until(() => /Not sent/.test(pg.root.textContent));
    answer = "sent"; type(pg.root, "Book the review for Monday."); pg.root.querySelector("#nreq button[type=submit]").click();
    await until(() => posts.length === 2); await wait(100);
    check("a later accepted send leaves the earlier refused one in place", pg.root.textContent.includes("Draft the release note.") && pg.root.querySelectorAll("[data-net-retry]").length === 1, pg.root.textContent);
    pg.close(); pg = await open(9); await until(() => pg.root.textContent.includes("Draft the release note."), 1500);
    check("after a reload the earlier refused message is still there, with Retry, and nothing was sent again", pg.root.textContent.includes("Draft the release note.") && pg.root.querySelectorAll("[data-net-retry]").length === 1 && posts.length === 2, `${posts.length} ${pg.root.textContent}`);
    // 7. Two refused messages are both kept; a refused Retry keeps its place; an accepted Retry removes only its own.
    answer = "refused"; type(pg.root, "Check the staging logs."); pg.root.querySelector("#nreq button[type=submit]").click();
    await until(() => pg.root.querySelectorAll("[data-net-retry]").length === 2);
    pg.close(); pg = await open(10); await until(() => pg.root.querySelectorAll("[data-net-retry]").length === 2, 1500);
    const order = () => [...pg.root.querySelectorAll("[data-failed] .bub")].map((b) => b.textContent);
    check("two refused messages: both kept across a reload, oldest first", JSON.stringify(order()) === JSON.stringify(["Draft the release note.", "Check the staging logs."]), JSON.stringify(order()));
    pg.root.querySelector("[data-net-retry]").click();   // refused again
    await until(() => posts.length === 4 && pg.root.querySelectorAll("[data-net-retry]").length === 2);
    check("a refused Retry keeps its message in its own place", JSON.stringify(order()) === JSON.stringify(["Draft the release note.", "Check the staging logs."]), JSON.stringify(order()));
    answer = "sent"; pg.root.querySelector("[data-net-retry]").click();
    await until(() => posts.length === 5 && pg.root.querySelectorAll("[data-net-retry]").length === 1);
    pg.close(); pg = await open(11); await until(() => pg.root.textContent.includes("Check the staging logs."), 1500);
    check("an accepted Retry removes only its own message; the other is still kept after a reload", JSON.stringify(order()) === JSON.stringify(["Check the staging logs."]) && posts[4] === "Draft the release note." && posts.length === 5, `${posts.length} ${JSON.stringify(order())}`);
    pg.close();
    // 8. An unconfirmed message, then a different one that is accepted, then a reload: the unconfirmed one is still kept, with no Retry.
    reset();
    pg = await open(12);
    answer = "unknown"; type(pg.root, "Did the backup finish?"); pg.root.querySelector("#nreq button[type=submit]").click();
    await until(() => posts.length === 1); await wait(100);
    answer = "sent"; type(pg.root, "Send me the weekly numbers."); pg.root.querySelector("#nreq button[type=submit]").click();
    await until(() => posts.length === 2); await wait(100);
    pg.close(); pg = await open(13); await until(() => pg.root.textContent.includes("Did the backup finish?"), 1500);
    check("unconfirmed, then a different accepted send, then a reload: its words are still there, with no Retry, and nothing was sent again", pg.root.textContent.includes("Did the backup finish?") && !pg.root.querySelector("[data-net-retry]") && posts.length === 2, `${posts.length} ${pg.root.textContent}`);
    pg.close();
  } finally { window.fetch = realFetch; reset(); }
  return out;
}
