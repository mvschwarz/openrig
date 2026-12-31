// The pre-upgrade browser keys and a fresh page with the hub id: real localStorage and rendered read/send controls.
import { api } from "/web/shell/api.mjs";
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn) => { const end = Date.now() + 3000; while (!fn() && Date.now() < end) await wait(20); return fn(); };
export async function run() {
  const checks = [], check = (name, ok, detail = "") => checks.push({ name, ok: !!ok, detail: String(detail).slice(0, 300) });
  const id = "Ab3xQ9zK2mN7pR4sT8vW1y", old = "old_connection_digest1", prefix = "studio:IdUpgrade:agents:";
  const tab = new Map(), posts = [], pages = [];
  let landed = "";
  const put = (key, value) => localStorage.setItem(prefix + key, JSON.stringify(value));
  const saved = (key) => JSON.parse(localStorage.getItem(prefix + key) ?? "null");
  const reset = () => { tab.clear(); posts.length = 0; landed = ""; for (const key of Object.keys(localStorage)) if (key.startsWith(prefix)) localStorage.removeItem(key); };
  const realFetch = window.fetch;
  const wire = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  window.fetch = async (url, init) => {
    if (String(url).endsWith("/requests") && init?.method === "POST") {
      posts.push({ url: String(url), ...JSON.parse(init.body) });
      return wire({ ok: true, id: "qitem-20260101000000-0123456789abcdef" });
    }
    if (String(url).endsWith("/requests")) return wire({ requests: landed ? [{ id: "qitem-20260101000000-0123456789abcdef", direction: "sent", text: landed, summary: landed, at: new Date().toISOString(), state: "pending" }] : [] });
    if (String(url).endsWith("/messages")) return wire({ messages: [], available: true });
    if (String(url).endsWith("/work")) return wire({ items: [], available: true });
    return wire({ agents: [{ id, legacyId: old, address: "reader@desk@north", name: "Reader", app: "gemini" }], network: { id: "example", name: "Example team" } });
  };
  const ctx = { workspaceKey: "IdUpgrade", workspace: "Display name", lead: "lead@team", href: () => "/fixture",
    store: { get: (key, fallback) => tab.has(key) ? tab.get(key) : fallback, set: (key, value) => tab.set(key, value) }, api };
  let load = 0;
  const open = async (context = ctx, fresh = true) => {
    if (fresh) load++;
    const { networkAgent } = await import(`/web/places/agents/index.mjs?upgrade=${load}`);
    const root = document.createElement("div"), ac = new AbortController(); document.body.append(root);
    await networkAgent(root, "reader@desk@north", { tab: "conv" }, context, ac.signal);
    const page = { root, close: () => { ac.abort(); root.remove(); } }; pages.push(page); return page;
  };
  const unsent = (text, phase = "failed", at = Date.now()) => ({ text, phase, why: phase === "failed" ? "Not accepted." : "", at });
  const type = (page, text) => { const box = page.root.querySelector("textarea"); box.value = text; box.dispatchEvent(new Event("input")); };
  try {
    reset();
    put("network-draft:" + old, "My draft before the update");
    put("network-unsent:" + old, [unsent("An earlier refused message"), unsent("An earlier uncertain message", "unconfirmed")]);
    let page = await open();
    check("old saved draft is recovered into the current message box", page.root.querySelector("textarea")?.value === "My draft before the update");
    check("old failed and unconfirmed messages are both readable", page.root.textContent.includes("An earlier refused message") && page.root.textContent.includes("An earlier uncertain message"));
    check("only the failed message offers Retry", page.root.querySelectorAll("[data-net-retry]").length === 1);
    check("opening after the id switch sends nothing", posts.length === 0);
    page.close(); page = await open();
    check("another fresh page keeps the recovered words without sending", page.root.querySelector("textarea")?.value === "My draft before the update" && page.root.textContent.includes("An earlier uncertain message") && posts.length === 0);
    page.root.querySelector("[data-net-retry]")?.click();
    await until(() => posts.length === 1 && !page.root.querySelector("[data-net-retry]"));
    check("an explicit Retry sends the old failed message using the new agent id", posts.length === 1 && posts[0].text === "An earlier refused message" && posts[0].url.includes(encodeURIComponent(id)));
    page.close(); page = await open();
    check("accepted Retry stays removed; unconfirmed words survive without Retry or resend", !page.root.textContent.includes("An earlier refused message") && page.root.textContent.includes("An earlier uncertain message") && !page.root.querySelector("[data-net-retry]") && posts.length === 1);
    landed = "An earlier uncertain message";
    page.root.querySelector("#ncheck").click();
    await until(() => !saved("network-unsent:" + old));
    check("a confirmed thread read removes the recovered unconfirmed copy without resending", (page.root.textContent.match(/An earlier uncertain message/g) ?? []).length === 1 && !saved("network-unsent:" + old) && posts.length === 1);
    page.root.querySelector("#nreq button[type=submit]").click();
    await until(() => posts.length === 2);
    page.close(); page = await open();
    check("sending the recovered draft clears both copies, so reload does not restore a sent draft", posts[1]?.text === "My draft before the update" && page.root.querySelector("textarea")?.value === "" && !saved("network-draft:" + old) && posts.length === 2);
    page.close();

    reset();
    put("network-draft:" + old, "Earlier draft with different words");
    put("network-draft:" + id, "Newer draft already here");
    put("network-unsent:" + old, [unsent("Old failed words")]);
    put("network-unsent:" + id, [unsent("New uncertain words", "unconfirmed")]);
    page = await open();
    check("an existing new-key draft wins", page.root.querySelector("textarea")?.value === "Newer draft already here");
    const earlier = page.root.querySelector("[data-earlier-network-draft]");
    earlier?.querySelector("summary")?.click();
    check("a conflicting older draft remains reachable and readable on the page", earlier?.open && earlier.textContent.includes("Earlier draft with different words"));
    check("messages saved under both ids remain visible and keep their dispositions", page.root.textContent.includes("Old failed words") && page.root.textContent.includes("New uncertain words") && page.root.querySelectorAll("[data-net-retry]").length === 1);
    type(page, "The latest typing"); page.close(); page = await open();
    check("later typing and the conflicting older draft survive another fresh page", page.root.querySelector("textarea")?.value === "The latest typing" && page.root.querySelector("[data-earlier-network-draft]")?.textContent.includes("Earlier draft with different words"));
    check("recovery never overwrites the older saved draft or sends either draft", saved("network-draft:" + old) === "Earlier draft with different words" && posts.length === 0);
    page.close();

    reset();
    const now = Date.now();
    put("network-unsent:" + old, Array.from({ length: 5 }, (_, i) => unsent("Earlier message " + i, "failed", now - 40_000 + i)));
    put("network-unsent:" + id, Array.from({ length: 5 }, (_, i) => unsent("Current message " + i, "failed", now - 20_000 + i)));
    page = await open();
    check("two full saved sets keep all ten messages rather than trimming away an old copy", page.root.querySelectorAll("[data-net-retry]").length === 10);
    page.root.querySelector("[data-net-retry]")?.click();
    await until(() => posts.length === 1 && page.root.querySelectorAll("[data-net-retry]").length === 9);
    page.close(); page = await open();
    check("resolving one old message preserves all other messages in both saved sets", page.root.querySelectorAll("[data-net-retry]").length === 9 && saved("network-unsent:" + old)?.length === 4 && saved("network-unsent:" + id)?.length === 5 && posts.length === 1);
    page.close();
    const other = new Map(), otherCtx = { ...ctx, workspaceKey: "AnotherWorkspace", store: { get: (k, d) => other.has(k) ? other.get(k) : d, set: (k, v) => other.set(k, v) } };
    page = await open(otherCtx, false);
    check("switching workspace in the same page module does not reuse another workspace's unsent words", !page.root.querySelector("[data-net-retry]") && !page.root.textContent.includes("Earlier message") && !page.root.textContent.includes("Current message"));
    page.close();
  } finally { for (const page of pages) page.close(); window.fetch = realFetch; reset(); }
  return checks;
}
