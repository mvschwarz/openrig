// A mixed clipboard keeps its words at the selection, alongside its picture, in both real composers.
import { conversation, _forgetConversations, networkAgent } from "/web/places/agents/index.mjs";
const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const until = async (f) => { for (let i = 0; i < 150 && !f(); i++) await wait(20); return f(); };
const file = () => new File([new Uint8Array([137, 80, 78, 71])], "mixed.png", { type: "image/png" });
export async function run() {
  const checks = [], check = (name, ok, detail = "") => checks.push({ name, ok: !!ok, detail: String(detail) });
  for (const network of [false, true]) {
    const root = document.createElement("div"); document.body.append(root); const ac = new AbortController(), store = new Map(), sends = [];
    const label = network ? "network" : "local";
    const ctx = { workspace: "mixed-clipboard-" + label, href: () => "#", store: { get: (k, d) => store.has(k) ? store.get(k) : d, set: (k, v) => store.set(k, v) }, api: async (url, opts = {}) => {
      if (url.endsWith("/picture")) return { ok: true, path: "/work/.openrig/uploads/pasted-20270101T100000-mixed.png" };
      if (opts.method === "POST" && (url.endsWith("/send") || url.endsWith("/requests"))) { sends.push(opts.body); return network ? { ok: true, id: "qitem-mixed" } : { ok: true, delivered: true }; }
      if (url.endsWith("/requests")) return { ok: true, requests: [] };
      return network ? { ok: true, agents: [{ id: "mixed-peer", name: "Reader", app: "gemini" }], network: { id: "mixed-net", name: "Example" } } : { ok: true, canSend: true, generation: "mixed-record", messages: [] };
    } };
    try {
      if (network) await networkAgent(root, "mixed-peer", { tab: "conv" }, ctx, ac.signal);
      else { _forgetConversations(); await conversation(root, { id: "mixed@sample", name: "Reader", conversation: "mixed-session", capabilities: {} }, {}, ctx, ac.signal); }
      const box = root.querySelector("textarea"); box.focus(); document.execCommand("insertText", false, "Before OLD after"); box.setSelectionRange(7, 10);
      const clipboard = new DataTransfer(); clipboard.items.add(file()); clipboard.setData("text/plain", "Kept\nwords");
      const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: clipboard }); box.dispatchEvent(event);
      const expected = "Before Kept\nwords after";
      check(label + " mixed paste keeps text at the selection", box.value === expected, box.value);
      check(label + " mixed paste also queues one picture", event.defaultPrevented && root.querySelectorAll("[data-pics] img").length === 1);
      check(label + " mixed paste updates the durable draft and caret", [...store.values()].includes(expected) && box.selectionStart === 17 && box.selectionEnd === 17, box.selectionStart);
      document.execCommand("undo");
      check(label + " Undo restores the typed draft and its saved copy", box.value === "Before OLD after" && [...store.values()].includes("Before OLD after"), box.value);
      document.execCommand("redo");
      check(label + " Redo restores the mixed paste and its saved copy", box.value === expected && [...store.values()].includes(expected), box.value);
      root.querySelector("form").dispatchEvent(new Event("submit", { cancelable: true })); await until(() => sends.length === 1);
      check(label + " sends the kept words with the picture", sends.length === 1 && (network ? sends[0].text === expected && !!sends[0].picture : sends[0].text.startsWith(expected + "\n\n/work/.openrig/uploads/")), sends[0]?.text);
      // An image-only paste keeps words already there and leaves a selected word intact.
      box.value = "Keep selected words"; box.dispatchEvent(new Event("input")); box.setSelectionRange(5, 13);
      const onlyImage = new DataTransfer(); onlyImage.items.add(file()); box.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: onlyImage }));
      check(label + " image-only paste preserves existing selected text", box.value === "Keep selected words", box.value);
    } finally { ac.abort(); root.remove(); }
  }
  return checks;
}
