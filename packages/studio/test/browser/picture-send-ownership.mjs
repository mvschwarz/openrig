// Controlled delays exercise the actual composer, including reloads, not a copy of its send function.
import { conversation, _forgetConversations } from "/web/places/agents/index.mjs";
const wait = (ms = 60) => new Promise((r) => setTimeout(r, ms));
const until = async (f) => { for (let i = 0; i < 150 && !f(); i++) await wait(20); return f(); };
const hold = () => { let release; const promise = new Promise((r) => { release = r; }); return { promise, release }; };
const type = (root, text) => { const t = root.querySelector("textarea"); t.value = text; t.dispatchEvent(new Event("input")); };
const png = (name) => new File([new Uint8Array([137, 80, 78, 71])], name, { type: "image/png" });
const pick = (root, file, network = false) => { const dt = new DataTransfer(); dt.items.add(file); const t = root.querySelector(network ? "[data-npic-input]" : "[data-pic-input]"); t.files = dt.files; t.dispatchEvent(new Event("change")); };
const submit = (root) => root.querySelector("form").dispatchEvent(new Event("submit", { cancelable: true }));
export async function run() {
  const checks = [], check = (name, ok, detail = "") => checks.push({ name, ok: !!ok, detail: String(detail) });
  const root = document.createElement("div"); document.body.append(root);
  const store = new Map(), messages = [], sends = [];
  let ctrl, saveHold, sendHold, refuse = false, generation = "record-one", n = 0;
  const ctx = { workspace: "picture-ownership", href: () => "#", store: { get: (k, d) => store.has(k) ? store.get(k) : d, set: (k, v) => store.set(k, v) }, api: async (url, opts = {}) => {
    if (url.endsWith("/picture")) { if (saveHold) await saveHold.promise; return { ok: true, path: `/work/.openrig/uploads/pasted-20260101T12000${++n}-abc123.png` }; }
    if (url.endsWith("/send")) { sends.push(opts.body.text); if (sendHold) await sendHold.promise; if (refuse) return { ok: false, why: "refused" }; messages.push({ id: "native-" + sends.length, from: "me", text: `[Image #1] ${opts.body.text.split("\n\n")[0].startsWith("/work/") ? "" : opts.body.text.split("\n\n")[0]}`, at: new Date().toISOString() }); return { ok: true, delivered: true }; }
    return { ok: true, canSend: true, generation, messages: messages.slice() };
  } };
  const agent = { id: "builder@sample", name: "Builder", conversation: "session-one", capabilities: {} };
  const open = async () => { ctrl?.abort(); _forgetConversations(); ctrl = new AbortController(); await conversation(root, agent, {}, ctx, ctrl.signal); };
  const images = () => [...root.querySelectorAll("#cv .msg:not([data-pending]) [data-msg-pics] img")].map((i) => i.getAttribute("src"));
  try {
    await open(); saveHold = hold(); sendHold = hold();
    type(root, "First"); pick(root, png("a.png")); submit(root); await until(() => root.querySelector("button[type=submit]").disabled);
    type(root, "First First later"); saveHold.release(); saveHold = null;
    await until(() => sends.length === 1); check("local consumes the original prefix once", root.querySelector("textarea").value === "First later", root.querySelector("textarea").value);
    sendHold.release(); sendHold = null; await wait(150);
    check("local response never consumes the equal prefix a second time", root.querySelector("textarea").value === "First later", root.querySelector("textarea").value);
    // Distinct native occurrences keep their own images even with equal words. Refusals cannot replace either association.
    type(root, "Look"); pick(root, png("b.png")); submit(root); await until(() => sends.length === 2); await wait(150);
    await open();
    type(root, "Look"); pick(root, png("c.png")); submit(root); await until(() => sends.length === 3); await wait(150);
    await open();
    check("token-only equal captions stay Picture across return", images().length === 0 && root.querySelectorAll("[data-msg-pic-word]").length === 3, JSON.stringify(images()));
    refuse = true; type(root, "Look"); pick(root, png("refused.png")); submit(root); await until(() => sends.length === 4); await wait(150);
    await open(); check("a refused equal caption never supplies a token-only record image", images().length === 0 && root.querySelectorAll("[data-msg-pic-word]").length === 3, JSON.stringify(images()));
    refuse = false; type(root, ""); pick(root, png("alone.png")); submit(root); await until(() => sends.length === 5); await wait(150); await open();
    check("an unresolved image-only record stays Picture", images().length === 0 && root.querySelectorAll("[data-msg-pic-word]").length === 4, JSON.stringify(images()));
    sendHold = hold(); type(root, "Repeat"); submit(root); await until(() => sends.length === 6);
    type(root, "Repeat"); sendHold.release(); sendHold = null; await wait(150);
    check("a new draft equal to sent words survives the delayed answer", root.querySelector("textarea").value === "Repeat", root.querySelector("textarea").value);
    generation = "record-two"; messages.length = 0; messages.push({ id: "native-2", from: "me", text: "[Image #1] Look", at: new Date().toISOString() }); await open();
    check("a different conversation record never borrows equal words or ids", images().length === 0, JSON.stringify(images()));
  } finally { ctrl?.abort(); root.remove(); }
  // Independent network view. A fresh module stands for reload, the same store for durable browser state.
  const netStore = new Map(), posts = []; let responseHold, conversionHold, conversions = 0, netAnswer = "refused", serial = 0;
  let page; const original = File.prototype.arrayBuffer;
  File.prototype.arrayBuffer = async function () { if (this.name === "broken.png") throw new Error("controlled conversion refusal"); if (this.name === "slow.png") { conversions++; if (conversionHold) await conversionHold.promise; } return original.call(this); };
  const netCtx = { workspace: "picture-net-ownership", href: () => "#", store: { get: (k, d) => netStore.has(k) ? netStore.get(k) : d, set: (k, v) => netStore.set(k, v) }, api: async (url, opts = {}) => {
    if (url.endsWith("/requests") && opts.method === "POST") { posts.push(opts.body); if (responseHold) await responseHold.promise; return netAnswer === "refused" ? { ok: false, status: 409, why: "refused" } : { ok: true, id: "qitem-sample" }; }
    if (url.endsWith("/requests")) return { ok: true, requests: [] };
    return { ok: true, agents: [{ id: "peer1", name: "Reader", app: "gemini", legacyId: "old_connection_digest1" }], network: { id: "net1", name: "Sample" } };
  } };
  const netOpen = async (fresh = true) => { page?.close(); const mod = await import(`/web/places/agents/index.mjs?picture-owned=${fresh ? ++serial : serial}`); const el = document.createElement("div"); document.body.append(el); const ac = new AbortController(); await mod.networkAgent(el, "peer1", { tab: "conv" }, netCtx, ac.signal); page = { root: el, close: () => { ac.abort(); el.remove(); } }; return el; };
  try {
    let el = await netOpen(); pick(el, png("retry.png"), true); type(el, "With picture"); submit(el); await until(() => el.querySelector("[data-net-retry]"));
    el = await netOpen(false); el.querySelector("[data-net-retry]").click(); await wait();
    check("leave-return retry cannot send words without its picture", posts.length === 1, posts.length);
    el = await netOpen(); const retry = el.querySelector("[data-net-retry]"); retry?.click(); await wait();
    check("reload retains picture requirement and never sends words alone", posts.length === 1 && !!retry, posts.length);
    pick(el, png("reattach.png"), true); type(el, "New draft"); netAnswer = "sent"; el.querySelector("[data-net-retry]")?.click(); await until(() => posts.length > 1); await wait();
    check("picking again makes failed-picture retry actionable", posts.length === 2 && !!posts[1].picture && posts[1].text === "With picture", JSON.stringify(posts));
    check("reattached retry preserves newer words", el.querySelector("textarea").value === "New draft", el.querySelector("textarea").value);
    conversionHold = hold(); responseHold = hold(); conversions = 0;
    pick(el, png("slow.png"), true); type(el, "Original"); submit(el); await until(() => conversions > 0);
    type(el, "Original Second"); submit(el); conversionHold.release(); conversionHold = null;
    await until(() => posts.length === 3); pick(el, png("next.png"), true);
    responseHold.release(); responseHold = null; await wait(200);
    check("network conversion owns one send, not a second submit", posts.length === 3 && conversions === 1, `${posts.length}/${conversions}`);
    check("network conversion consumes its sent prefix and keeps appended words", el.querySelector("textarea").value === "Second", el.querySelector("textarea").value);
    check("network delayed response keeps replacement picture", el.querySelector("[data-pics] img")?.alt === "next.png", el.querySelector("[data-pics] img")?.alt);
    // Retrying an old failure must not clear a separately picked next picture.
    netAnswer = "refused"; type(el, "Old failure"); submit(el); await until(() => el.querySelector("[data-net-retry]"));
    pick(el, png("future.png"), true); type(el, "Future words"); netAnswer = "sent"; el.querySelector("[data-net-retry]")?.click(); await wait(150);
    check("retry owns its old bytes, not next composer's picture", el.querySelector("[data-pics] img")?.alt === "future.png" && el.querySelector("textarea").value === "Future words", el.textContent.slice(-100));
    netAnswer = "refused"; type(el, "Retry this same attachment"); submit(el); await until(() => el.querySelector("[data-net-retry]"));
    netAnswer = "sent"; el.querySelector("[data-net-retry]")?.click(); await until(() => !el.querySelector("[data-net-retry]")); await wait();
    check("an accepted retry clears its own still-selected picture", !el.querySelector("[data-pics] img"));
    const beforeBroken = posts.length; pick(el, png("broken.png"), true); type(el, "Kept after conversion failure"); submit(el); await wait(120);
    check("failed conversion releases hold and keeps words and picture", posts.length === beforeBroken && el.querySelector("textarea").value === "Kept after conversion failure" && el.querySelector("button[type=submit]").disabled === false && el.querySelector("[data-pics] img")?.alt === "broken.png");
    // Legacy storage is imported both at initial load and while the view is already open.
    page.close(); const oldKey = "studio:picture-net-ownership:agents:network-unsent:old_connection_digest1";
    const legacy = (text) => [{ text, phase: "failed", why: "refused", at: Date.now(), hadPic: true }];
    localStorage.setItem(oldKey, JSON.stringify(legacy("Legacy picture"))); el = await netOpen();
    const legacyRetry = () => [...el.querySelectorAll("[data-failed]")].find((x) => x.textContent.includes("Legacy picture"))?.querySelector("[data-net-retry]");
    const beforeLegacy = posts.length; legacyRetry()?.click(); await wait();
    check("initial legacy restore keeps its attachment requirement", !!legacyRetry() && posts.length === beforeLegacy);
    pick(el, png("legacy.png"), true); netAnswer = "sent"; legacyRetry()?.click(); await until(() => posts.length > beforeLegacy); await wait();
    check("legacy picture can be reattached explicitly", posts.length === beforeLegacy + 1 && !!posts.at(-1).picture);
    localStorage.setItem(oldKey, JSON.stringify(legacy("Legacy picture later"))); netAnswer = "refused"; type(el, "Import alongside another refusal"); submit(el); await until(() => el.textContent.includes("Legacy picture later"));
    const afterImport = posts.length; el.querySelector("[data-npic-slot] button")?.click(); legacyRetry()?.click(); await wait();
    check("live legacy import also keeps its attachment requirement", !!legacyRetry() && posts.length === afterImport);
  } finally { conversionHold?.release(); responseHold?.release(); page?.close(); File.prototype.arrayBuffer = original; }
  return checks;
}
