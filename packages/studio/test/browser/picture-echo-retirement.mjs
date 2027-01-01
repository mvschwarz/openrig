// A recorded Claude copy retires the real composer's temporary bubble without binding a preview by its caption.
import { conversation, _forgetConversations } from "/web/places/agents/index.mjs";
const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const until = async (f) => { for (let i = 0; i < 100 && !f(); i++) await wait(); return f(); };
const path = "/work/.openrig/uploads/pasted-20270101T130000-own.png";
export async function run() {
  const checks = [], check = (name, ok, detail = "") => checks.push({ name, ok: !!ok, detail: String(detail) });
  for (const phase of ["sent", "unconfirmed", "failed"]) for (const kind of ["caption", "alone", "different-path"]) {
    if (phase === "failed" && kind !== "caption") continue;
    _forgetConversations(); const root = document.createElement("div"), ac = new AbortController(); document.body.append(root);
    let messages = [], reads = 0, sends = 0;
    const text = kind === "alone" ? "" : "Look here";
    const ctx = { workspace: `echo-${phase}-${kind}`, href: () => "#", store: { get: (_k,d) => d, set() {} }, api: async () => ({ok:false}) };
    const api = { latest: null, plainMs: 20, sessions: async () => ({ ok:true, supported:false }),
      read: async () => { reads++; return { ok:true, canSend:true, generation:"one", messages:messages.slice() }; },
      picture: async () => ({ ok:true, path }),
      send: async () => {
        sends++;
        messages = [{ id:"native-one", from:"me", text: kind === "different-path" ? `${text}\n\n${path.replace("-own.png", "-other.png")}` : `[Image #1] ${text}`, at:new Date().toISOString() }];
        return phase === "unconfirmed" ? { ok:false, status:0, unknown:true } : phase === "failed" ? { ok:false, status:409, why:"refused" } : { ok:true, delivered:true };
      },
    };
    try {
      await conversation(root, { id:"reader@sample", name:"Reader", conversation:"one", capabilities:{} }, {}, ctx, ac.signal, { api });
      const input = root.querySelector("input[type=file]"), dt = new DataTransfer(); dt.items.add(new File([new Uint8Array([137,80,78,71])], "one.png", { type:"image/png" })); input.files = dt.files; input.dispatchEvent(new Event("change"));
      const box = root.querySelector("textarea"); box.value = text; box.dispatchEvent(new Event("input"));
      root.querySelector("form").dispatchEvent(new Event("submit", { cancelable:true }));
      await until(() => sends === 1 && reads > 1); await wait(120);
      const pending = root.querySelectorAll("#cv [data-pending]").length;
      check(`${phase}/${kind}: ${phase === "failed" || kind === "different-path" ? "keeps its pending bubble" : "retires its pending bubble"}`, phase === "failed" || kind === "different-path" ? pending === 1 : pending === 0, pending);
      if (kind !== "different-path") check(`${phase}/${kind}: caption matching never supplies a cached picture`, root.querySelectorAll("#cv .msg:not([data-pending]) [data-msg-pics] img").length === 0);
    } finally { ac.abort(); root.remove(); }
  }
  // Retry's confirmation starts now: a pre-existing exact-path record cannot swallow a second refusal.
  {
    const store = new Map(), messages = []; let calls = 0, release, ac, root;
    const hold = new Promise((r) => { release = r; });
    const text = "Retry ownership", record = `${text}\n\n${path}`;
    const ctx = { workspace:"picture-retry-baseline", href:()=>"#", store:{get:(k,d)=>store.get(k)??d,set:(k,v)=>store.set(k,v)}, api:async()=>({ok:false}) };
    const api = { latest:null, plainMs:20, sessions:async()=>({ok:true,supported:false}), picture:async()=>({ok:true,path}),
      read:async()=>({ok:true,canSend:true,generation:"one",messages:messages.slice()}),
      send:async()=>{ calls++; if(calls===1) {messages.push({id:"old-copy",from:"me",text:record,at:new Date().toISOString()});return {ok:false,status:409,why:"refused"};}
        if(calls===2) {await hold;return {ok:false,status:409,why:"refused again"};}
        messages.push({id:"retry-copy",from:"me",text:record,at:new Date().toISOString()});return {ok:true,delivered:true}; },
    };
    const retry = () => [...root.querySelectorAll("button")].find((b)=>b.textContent.trim()==="Retry");
    const open = async()=>{ ac?.abort();root?.remove();_forgetConversations();root=document.createElement("div");document.body.append(root);ac=new AbortController();await conversation(root,{id:"retry@sample",name:"Reader",conversation:"retry-one",capabilities:{}},{},ctx,ac.signal,{api}); };
    try {
      await open();const dt=new DataTransfer();dt.items.add(new File([new Uint8Array([137,80,78,71])],"retry.png",{type:"image/png"}));
      const input=root.querySelector("input[type=file]");input.files=dt.files;input.dispatchEvent(new Event("change"));
      const box=root.querySelector("textarea");box.value=text;box.dispatchEvent(new Event("input"));root.querySelector("form").dispatchEvent(new Event("submit",{cancelable:true}));
      await until(()=>retry());retry()?.click();await until(()=>calls===2);await wait(90);
      check("a held retry keeps its bubble despite an older exact-path record",root.querySelectorAll("#cv [data-pending]").length===1);
      release();await until(()=>retry());await wait(90);
      check("a second refusal keeps Retry and the recoverable picture words",!!retry()&&root.textContent.includes(text));
      await open();await wait(90);check("the second refusal remains retryable after return",!!retry());
      const canRetry=!!retry();retry()?.click();if(canRetry)await until(()=>calls===3&&!root.querySelector("#cv [data-pending]"));
      check("a successful retry with a new matching copy settles normally",calls===3&&root.querySelectorAll("#cv [data-pending]").length===0);
    } finally {release();ac?.abort();root?.remove();}
  }
  return checks;
}
