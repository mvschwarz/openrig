// A restored picture association is usable only in a positively identified record generation.
import { conversation, _forgetConversations } from "/web/places/agents/index.mjs";
const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const until = async (f) => { for (let i = 0; i < 160 && !f(); i++) await wait(20); return f(); };
const image = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK1sAAAAASUVORK5CYII=";
export async function run() {
  const out = [], check = (name, ok, detail = "") => out.push({ name, ok: !!ok, detail: String(detail) }); let serial = 0;
  const open = async (gen, scope, text = "[Image #1] Look") => {
    const root = document.createElement("div"); document.body.append(root); const ctrl = new AbortController();
    const agent = { id: "generation@sample", name: "Reader", conversation: "conversation-one", capabilities: {} };
    const row = { id: "same-native-id:0", from: "me", text, at: "2027-01-01T10:00:00Z" }, bindings = [{ scope, id: row.id, names: ["pasted-20270101T100000-old.png"], recordPath: true }];
    let generation = gen, reads = 0;
    const ctx = { workspace: "generation-check-" + ++serial, href: () => "#", store: { get: (k, d) => k.endsWith("picture-records:" + agent.id) ? JSON.stringify(bindings) : d, set() {} }, api: async () => ({ ok: false }) };
    const api = { read: async () => { reads++; return { ok: true, canSend: true, generation, messages: [row] }; }, latest: null, plainMs: 20,
      sessions: async () => ({ ok: true, supported: false }), pictureUrl: (name) => image + "#" + name };
    _forgetConversations(); await conversation(root, agent, {}, ctx, ctrl.signal, { api });
    return { root, row, reads: () => reads, gen: (v) => { generation = v; }, urls: () => [...root.querySelectorAll("#cv [data-msg-pics] img")].map((i) => i.getAttribute("src")), close: () => { ctrl.abort(); root.remove(); } };
  };
  const legacy = JSON.stringify(["conversation-one", null]), known = JSON.stringify(["conversation-one", "generation-one"]);
  for (const gen of [undefined, null, ""]) {
    const c = await open(gen, legacy);
    try { check("restored conversation-only cache stays Picture when generation is " + String(gen), c.urls().length === 0 && c.root.querySelector("[data-msg-pic-word]")?.textContent === "Picture", JSON.stringify(c.urls())); }
    finally { c.close(); }
  }
  const c = await open("generation-one", known);
  try {
    check("a known generation may reuse its own path-proven occurrence", c.urls().length === 1 && c.urls()[0].endsWith("-old.png"), JSON.stringify(c.urls()));
    const before = c.reads(); c.gen(undefined); await until(() => c.reads() > before);
    check("losing generation invalidates a prior lookup even for the same row object", c.urls().length === 0 && c.root.querySelector("[data-msg-pic-word]")?.textContent === "Picture", JSON.stringify(c.urls()));
  } finally { c.close(); }
  const d = await open(undefined, legacy, "/work/.openrig/uploads/pasted-20270101T100001-own.png");
  try { check("a direct recorded path still renders its own file without a generation", d.urls().length === 1 && d.urls()[0].endsWith("-own.png"), JSON.stringify(d.urls())); }
  finally { d.close(); }
  return out;
}
