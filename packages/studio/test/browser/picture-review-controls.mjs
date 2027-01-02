// Real local composer: actual saved-path length, encoding failure, and retained retry ownership.
import { conversation, networkAgent, _forgetConversations } from "/web/places/agents/index.mjs";
const wait = (ms = 80) => new Promise((r) => setTimeout(r, ms));
const until = async (f) => { for (let i = 0; i < 100 && !f(); i++) await wait(20); return f(); };
const pick = (root, name) => { const dt = new DataTransfer(); dt.items.add(new File([new Uint8Array([137,80,78,71])], name, { type: "image/png" })); const i = root.querySelector("input[type=file]"); i.files = dt.files; i.dispatchEvent(new Event("change")); };
const type = (root, text) => { const el = root.querySelector("textarea"); el.value = text; el.dispatchEvent(new Event("input")); };
const submit = (root) => root.querySelector("form").dispatchEvent(new Event("submit", { cancelable: true }));
let live;
export async function keyboardFixture(network = false) {
  live?.(); _forgetConversations();
  const root = document.createElement("div"), ac = new AbortController(); document.body.append(root);
  const store = new Map(); const ctx = { workspace: "keyboard-picture", href: () => "#", store: { get: (k,d) => store.get(k) ?? d, set: (k,v) => store.set(k,v) }, api: async () => network ? { ok: true, agents: [{ id:"peer1", name:"Reader", app:"gemini" }], network: { id:"net1", name:"Sample" }, requests:[] } : { ok:true, canSend:true, generation:"r1", messages:[] } };
  if (network) await networkAgent(root, "peer1", { tab:"conv" }, ctx, ac.signal);
  else await conversation(root, { id:"builder@sample", name:"Builder", capabilities:{}, conversation:"one" }, {}, ctx, ac.signal);
  live = () => { ac.abort(); root.remove(); };
  const input = root.querySelector("input[type=file]"), control = input?.previousElementSibling ?? input?.parentElement;
  // Driver uses the accessible Picture button; return whether the baseline offers it at all.
  return !![...root.querySelectorAll("button")].find((b) => b.textContent.trim() === "Picture");
}
export async function run() {
  const checks = [], check = (name, ok, detail="") => checks.push({ name, ok:!!ok, detail:String(detail) });
  const original = File.prototype.arrayBuffer;
  File.prototype.arrayBuffer = async function () { if (this.name === "broken.png") throw new Error("controlled encoding rejection"); return original.call(this); };
  let ac, root; let savePath = "/" + "deep/".repeat(50) + ".openrig/uploads/pasted-20260101T120000-abc123.png", sends = [], messages = [], refused = false;
  const store = new Map();
  const open = async () => {
    ac?.abort(); root?.remove(); _forgetConversations(); ac = new AbortController(); root = document.createElement("div"); document.body.append(root);
    const ctx = { workspace:"picture-review", href:()=>"#", store:{ get:(k,d)=>store.get(k)??d, set:(k,v)=>store.set(k,v) }, api: async (url, opts={}) => {
      if (url.endsWith("/picture")) return { ok:true, path:savePath };
      if (url.endsWith("/send")) { sends.push(opts.body.text); return refused ? { ok:false, why:"refused" } : { ok:true, delivered:true }; }
      return { ok:true, canSend:true, generation:"r1", messages:messages.slice() };
    } };
    await conversation(root, { id:"builder@sample", name:"Builder", conversation:"one", capabilities:{} }, {}, ctx, ac.signal);
  };
  try {
    await open(); type(root, "x".repeat(3800)); pick(root, "long.png"); submit(root); await wait(180);
    check("actual saved path over the text limit sends nothing", sends.length === 0, sends.length);
    check("over-limit words and picture stay editable", root.querySelector("textarea").value.length === 3800 && !!root.querySelector("[data-pics] img") && !root.querySelector("button[type=submit]").disabled);
    root.querySelector("[data-pics] button")?.click(); type(root,"Kept after encoding failure"); pick(root,"broken.png"); submit(root); await wait(180);
    check("encoding rejection releases sending hold and retains draft", sends.length === 0 && root.querySelector("textarea").value === "Kept after encoding failure" && !!root.querySelector("[data-pics] img") && !root.querySelector("button[type=submit]").disabled);
    await open(); sends = []; type(root,"Retry caption"); pick(root,"ok.png"); refused = true; submit(root); await until(()=>sends.length > 0); await wait(120);
    messages = [{ id:"other", from:"me", text:"[Image #1] Retry caption", at:new Date().toISOString() }]; await open(); await wait(120);
    check("another origin's equal caption keeps a refused picture retry", [...root.querySelectorAll("button")].some((b)=>b.textContent.trim()==="Retry"));
  } finally { ac?.abort(); root?.remove(); File.prototype.arrayBuffer = original; live?.(); }
  return checks;
}
