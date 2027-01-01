// A completed send releases the composer while a read is still on its way; in-flight writes still hold it.
import { networkAgent } from "/web/places/agents/index.mjs";
const wait = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const until = async (f) => { for (let i = 0; i < 100 && !f(); i++) await wait(10); return f(); };
const deferred = () => { let done; const promise = new Promise((r) => { done = r; }); return { promise, resolve: (v) => done(v) }; };
export async function run() {
  const checks = [], check = (name, ok, detail = "") => checks.push({ name, ok: !!ok, detail: String(detail) });
  for (const picture of [false, true]) {
    const label = picture ? "picture" : "words", root = document.createElement("div"), ac = new AbortController(), store = new Map();
    document.body.append(root);
    const first = deferred(), second = deferred(), read = deferred(), posts = [], calls = [];
    let holdRead = false, readsHeld = 0;
    const ctx = { workspace: "send-refresh-" + label, href: () => "#", store: { get: (k, d) => store.has(k) ? store.get(k) : d, set: (k, v) => store.set(k, v) },
      api: async (url, opts = {}) => {
        if (url.endsWith("/requests")) {
          if (opts.method === "POST") { posts.push(opts.body); return posts.length === 1 ? first.promise : second.promise; }
          if (holdRead) { readsHeld++; return read.promise; }
          return { ok: true, requests: [] };
        }
        if (url.endsWith("/messages")) return { available: true, messages: [] };
        return { ok: true, agents: [{ id: "refresh-peer-" + label, name: "Reader", app: "gemini" }], network: { id: "refresh-net-" + label, name: "Example" } };
      } };
    try {
      await networkAgent(root, "refresh-peer-" + label, { tab: "conv" }, ctx, ac.signal); await wait(30);
      const form = root.querySelector("#nreq"), box = form.querySelector("textarea"), button = form.querySelector("button[type=submit]");
      const type = (text) => { box.value = text; box.dispatchEvent(new Event("input")); };
      if (picture) {
        const clipboard = new DataTransfer(); clipboard.items.add(new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], "screen.png", { type: "image/png" }));
        box.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: clipboard }));
      }
      holdRead = true; type("First message"); calls.push(form.onsubmit({ preventDefault() {} })); await until(() => posts.length === 1);
      check(label + ": first POST captures its words and picture", posts.length === 1 && posts[0].text === "First message" && !!posts[0].picture === picture);
      check(label + ": Send stays held while the POST is in flight", button.disabled);
      type("Following message"); calls.push(form.onsubmit({ preventDefault() {} })); await wait();
      check(label + ": a second submit cannot duplicate the in-flight POST", posts.length === 1);
      check(label + ": typing during the POST remains the next draft", box.value === "Following message");
      first.resolve({ ok: true, id: "qitem-first" }); await until(() => readsHeld === 1); await wait();
      check(label + ": post-send refresh is deliberately still pending", readsHeld === 1);
      check(label + ": completed POST releases Send before the GET returns", !button.disabled);
      calls.push(form.onsubmit({ preventDefault() {} })); await wait(40);
      check(label + ": the following message can POST during the pending refresh", posts.length === 2, posts.length);
      check(label + ": following POST owns the new words without the earlier picture", posts[1]?.text === "Following message" && !posts[1]?.picture);
      check(label + ": following POST is held until its own response", posts.length === 2 && button.disabled);
      second.resolve({ ok: true, id: "qitem-second" }); await wait(30);
      check(label + ": following response releases Send while the same GET waits", !button.disabled);
      check(label + ": both sends share the already pending refresh", readsHeld === 1, readsHeld);
    } finally {
      first.resolve({ ok: true, id: "qitem-first" }); second.resolve({ ok: true, id: "qitem-second" });
      holdRead = false; read.resolve({ ok: true, requests: [] }); await Promise.allSettled(calls); ac.abort(); root.remove();
    }
  }
  return checks;
}
