// The pre-upgrade browser keys and a fresh page with the hub id: real localStorage and rendered read/send controls.
import { api } from "/web/shell/api.mjs";
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn) => { const end = Date.now() + 3000; while (!fn() && Date.now() < end) await wait(20); return fn(); };
export async function run() {
  const checks = [], check = (name, ok, detail = "") => checks.push({ name, ok: !!ok, detail: String(detail).slice(0, 300) });
  const id = "Ab3xQ9zK2mN7pR4sT8vW1y", old = "old_connection_digest1", prefix = "studio:IdUpgrade:agents:";
  const tab = new Map(), posts = [], pages = [];
  let landed = "";
  const realSetItem = Storage.prototype.setItem;
  const realGetItem = Storage.prototype.getItem;
  let storageFull = false, storageReadsOff = false;
  Storage.prototype.getItem = function (key) {
    if (storageReadsOff && String(key).startsWith("studio:")) throw new DOMException("Storage is unavailable", "SecurityError");
    return realGetItem.call(this, key);
  };
  Storage.prototype.setItem = function (key, value) {
    if (storageFull && String(key).startsWith("studio:")) throw new DOMException("Storage is full", "QuotaExceededError");
    return realSetItem.call(this, key, value);
  };
  const put = (key, value) => localStorage.setItem(prefix + key, JSON.stringify(value));
  const saved = (key) => JSON.parse(realGetItem.call(localStorage, prefix + key) ?? "null");
  const reset = () => { tab.clear(); posts.length = 0; landed = ""; for (const key of Object.keys(localStorage)) if (key.startsWith(prefix)) localStorage.removeItem(key); };
  const realFetch = window.fetch;
  let refusePosts = false, legacyPostWait = null, releaseLegacyPost = () => {};
  const wire = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  window.fetch = async (url, init) => {
    if (String(url).endsWith("/requests") && init?.method === "POST") {
      posts.push({ url: String(url), ...JSON.parse(init.body) });
      if (legacyPostWait && String(url).includes(encodeURIComponent(old))) {
        const pending = legacyPostWait; legacyPostWait = null; await pending;
        return new Response(JSON.stringify({ why: "Not accepted." }), { status: 403, headers: { "content-type": "application/json" } });
      }
      if (refusePosts) return new Response(JSON.stringify({ why: "Not accepted." }), { status: 403, headers: { "content-type": "application/json" } });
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
    const { kept } = await import("/web/places/agents/index.mjs");
    check("CodeRabbit on #5917: the shared helper reports a successful durable write", kept(ctx).set("persistence-probe", "Saved words") === true && saved("persistence-probe") === "Saved words");
    put("network-draft:" + old, "The only durable draft");
    storageFull = true;
    const failedSave = kept(ctx).set("persistence-probe", "Tab-only words");
    storageReadsOff = true; const fallback = kept(ctx).get("persistence-probe", ""); storageReadsOff = false;
    check("CodeRabbit on #5917: the shared helper reports a failed write and keeps its tab fallback", failedSave === false && fallback === "Tab-only words" && saved("persistence-probe") === "Saved words");
    localStorage.removeItem(prefix + "persistence-probe");
    check("CodeRabbit on #5917: removing an entry still succeeds while nonempty writes fail", saved("persistence-probe") === null);
    page = await open();
    type(page, "An edit that cannot be saved");
    check("CodeRabbit on #5917: a failed edit preserves the recovered draft's old durable copy", saved("network-draft:" + old) === "The only durable draft" && saved("network-draft:" + id) === null);
    page.close(); tab.clear(); page = await open();
    check("CodeRabbit on #5917: a fresh tab can recover the original draft after the failed edit", page.root.querySelector("textarea")?.value === "The only durable draft" && posts.length === 0);
    storageFull = false;
    type(page, "A replacement that is saved");
    check("CodeRabbit on #5917: a successful replacement edit clears the old copy", saved("network-draft:" + id) === "A replacement that is saved" && saved("network-draft:" + old) === null);
    page.close(); tab.clear(); page = await open();
    check("CodeRabbit on #5917: the successful replacement survives a fresh tab", page.root.querySelector("textarea")?.value === "A replacement that is saved" && posts.length === 0);
    page.close();

    reset(); put("network-draft:" + old, "A draft deliberately cleared"); storageFull = true;
    page = await open(); type(page, "");
    check("CodeRabbit on #5917: an explicit empty edit clears both copies even while nonempty writes fail", saved("network-draft:" + old) === null && saved("network-draft:" + id) === null);
    page.close(); tab.clear(); page = await open();
    check("CodeRabbit on #5917: a deliberately cleared draft does not return in a fresh tab", page.root.querySelector("textarea")?.value === "" && posts.length === 0);
    page.close(); storageFull = false;

    reset(); put("network-draft:" + old, "Initially recovered words");
    page = await open();
    put("network-draft:" + old, "New words from an older tab");
    type(page, "Edit this tab's recovered draft");
    check("CodeRabbit on #5917: an edit preserves different legacy words saved by another tab after opening", saved("network-draft:" + id) === "Edit this tab's recovered draft" && saved("network-draft:" + old) === "New words from an older tab");
    type(page, "");
    check("CodeRabbit on #5917: clearing this draft does not erase another tab's unrecovered words", saved("network-draft:" + id) === null && saved("network-draft:" + old) === "New words from an older tab");
    page.close(); tab.clear(); page = await open();
    check("CodeRabbit on #5917: the other tab's newer saved words can still be recovered", page.root.querySelector("textarea")?.value === "New words from an older tab" && posts.length === 0);
    page.close();

    reset(); storageFull = true; storageReadsOff = true;
    kept(ctx).set("network-draft:" + id, "Private words from the first workspace");
    kept(ctx).set("network-unsent:" + id, [unsent("Private refused message from the first workspace")]);
    page = await open();
    check("a workspace can read its own fallback draft and refused message", page.root.querySelector("textarea")?.value === "Private words from the first workspace" && page.root.textContent.includes("Private refused message from the first workspace"));
    page.close();
    const reused = { ...ctx, workspaceKey: "ReusedTabWorkspace", store: ctx.store };
    page = await open(reused, false);
    check("a reused tab store with a colliding agent id does not expose another workspace's draft or Retry", page.root.querySelector("textarea")?.value === "" && !page.root.textContent.includes("Private refused message") && !page.root.querySelector("[data-net-retry]") && posts.length === 0);
    page.close();
    tab.set("network-draft:" + id, "Unscoped historical words");
    check("an unscoped historical fallback is retained without assigning it to a workspace", kept(reused).get("network-draft:" + id, "") === "" && tab.get("network-draft:" + id) === "Unscoped historical words");
    let workspaceNow = "OriginWorkspace";
    const liveCtx = { ...ctx, get workspaceKey() { return workspaceNow; } }, originStore = kept(liveCtx);
    workspaceNow = "NextWorkspace"; originStore.set("network-draft:" + id, "A late write from the originating workspace");
    const nextWorkspaceDraft = kept(liveCtx).get("network-draft:" + id, ""); workspaceNow = "OriginWorkspace";
    check("a late write keeps its originating workspace when the shell's live workspace getter changes", nextWorkspaceDraft === "" && kept(liveCtx).get("network-draft:" + id, "") === "A late write from the originating workspace");
    storageFull = false; storageReadsOff = false;

    for (const action of ["send", "clear"]) {
      reset(); put("network-draft:" + old, "Initially recovered draft A");
      page = await open();
      put("network-draft:" + old, "Updated recovered draft B");
      page.root.querySelector("#ncheck").click();
      await until(() => page.root.querySelector("textarea")?.value === "Updated recovered draft B");
      check(`CodeRabbit on #5917: the composer recovers another tab's updated words before ${action}`, page.root.querySelector("textarea")?.value === "Updated recovered draft B");
      if (action === "send") {
        page.root.querySelector("#nreq button[type=submit]").click();
        await until(() => posts.length === 1);
      } else type(page, "");
      check(`CodeRabbit on #5917: ${action} clears the legacy value actually recovered after opening`, saved("network-draft:" + old) === null && saved("network-draft:" + id) === null);
      page.close(); tab.clear(); page = await open();
      check(`CodeRabbit on #5917: the ${action} of updated recovered words stays cleared after reload`, page.root.querySelector("textarea")?.value === "" && (action === "send" ? posts.length === 1 && posts[0].text === "Updated recovered draft B" : posts.length === 0));
      page.close();
    }

    reset(); put("network-draft:" + old, "Initially recovered draft A");
    page = await open(); put("network-draft:" + old, "Updated recovered draft B");
    page.root.querySelector("#ncheck").click();
    await until(() => page.root.querySelector("textarea")?.value === "Updated recovered draft B");
    put("network-draft:" + old, "Unrecovered newer draft C");
    type(page, "");
    check("CodeRabbit on #5917: clearing recovered B preserves newer legacy C written after recovery", saved("network-draft:" + old) === "Unrecovered newer draft C" && saved("network-draft:" + id) === null);
    page.close(); tab.clear(); page = await open();
    check("CodeRabbit on #5917: preserved unrecovered legacy words remain available after reload", page.root.querySelector("textarea")?.value === "Unrecovered newer draft C" && posts.length === 0);
    page.close();

    reset(); put("network-draft:" + old, "Untouched recovered words");
    page = await open(); localStorage.removeItem(prefix + "network-draft:" + old);
    await page.root.querySelector("#ncheck").onclick();
    check("an old-tab clear removes an untouched recovered draft from the current composer", page.root.querySelector("textarea")?.value === "");
    page.close(); page = await open();
    check("an old-tab clear remains cleared after a fresh page", page.root.querySelector("textarea")?.value === "" && posts.length === 0);
    page.close();
    reset(); put("network-draft:" + old, "Legacy words");
    page = await open(); type(page, "Independent current-id edit"); localStorage.removeItem(prefix + "network-draft:" + old);
    await page.root.querySelector("#ncheck").onclick(); page.close(); page = await open();
    check("an independent current-id edit survives an old-tab clear and reload", page.root.querySelector("textarea")?.value === "Independent current-id edit" && posts.length === 0);
    page.close();

    reset();
    const oldCtx = { ...ctx, api: async (url, opts) => {
      const r = await api(url, opts);
      return Array.isArray(r?.agents) ? { ...r, agents: r.agents.map((a) => ({ ...a, id: old, legacyId: null })) } : r;
    } };
    legacyPostWait = new Promise((resolve) => { releaseLegacyPost = resolve; });
    const older = await open(oldCtx); type(older, "A late refusal from the old-id page"); older.root.querySelector("#nreq button[type=submit]").click();
    await until(() => posts.length === 1); older.close();
    page = await open(); releaseLegacyPost(); await until(() => saved("network-unsent:" + old)?.length === 1);
    refusePosts = true; type(page, "A new-id refusal"); page.root.querySelector("#nreq button[type=submit]").click();
    await until(() => posts.length === 2 && page.root.querySelector("[data-net-retry]"));
    check("a late old-id refusal survives the new page's failed send", page.root.textContent.includes("A late refusal from the old-id page") && page.root.textContent.includes("A new-id refusal") && saved("network-unsent:" + old)?.length === 1 && page.root.querySelectorAll("[data-net-retry]").length === 2);
    refusePosts = false; page.root.querySelector("[data-net-retry]")?.click();
    await until(() => posts.length === 3 && page.root.querySelectorAll("[data-net-retry]").length === 1);
    page.close(); page = await open();
    check("a successful retry of the late old-id refusal is not resurrected by a later write or reload", !page.root.textContent.includes("A late refusal from the old-id page") && page.root.textContent.includes("A new-id refusal") && page.root.querySelectorAll("[data-net-retry]").length === 1 && !saved("network-unsent:" + old));
    page.close();

    reset(); const sameAt = Date.now();
    put("network-unsent:" + old, [unsent("Separate equal words", "failed", sameAt), unsent("Separate equal words", "failed", sameAt)]);
    page = await open();
    put("network-unsent:" + old, [...saved("network-unsent:" + old), unsent("A distinct late refusal", "failed", sameAt + 1)]);
    refusePosts = true; type(page, "Current refusal beside equal words"); page.root.querySelector("#nreq button[type=submit]").click();
    await until(() => posts.length === 1 && page.root.querySelectorAll("[data-net-retry]").length >= 3);
    check("merging a late record preserves two separate identical messages and their stored order", saved("network-unsent:" + old)?.length === 3 && saved("network-unsent:" + old)?.map((u) => u.text).join("|") === "Separate equal words|Separate equal words|A distinct late refusal");
    refusePosts = false; page.root.querySelector("[data-net-retry]")?.click();
    await until(() => posts.length === 2 && page.root.querySelectorAll("[data-net-retry]").length <= 3);
    page.close(); page = await open();
    check("retrying one of two identical messages removes only that occurrence", (page.root.textContent.match(/Separate equal words/g) ?? []).length === 1 && page.root.textContent.includes("A distinct late refusal") && saved("network-unsent:" + old)?.length === 2);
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
  } finally { releaseLegacyPost(); for (const page of pages) page.close(); window.fetch = realFetch; Storage.prototype.setItem = realSetItem; Storage.prototype.getItem = realGetItem; reset(); }
  return checks;
}
