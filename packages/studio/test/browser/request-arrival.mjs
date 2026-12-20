import { conversation, setConversationDraft, _forgetConversations } from "/web/places/agents/index.mjs";
const wait=ms=>new Promise(r=>setTimeout(r,ms));
window.harness={run:async()=>{
  _forgetConversations();const store=new Map(),sent=[],out=[];const ctrl=new AbortController();
  const ctx={workspace:"Harbor",lead:null,href:()=>"#",store:{get:(k,d)=>store.has(k)?store.get(k):d,set:(k,v)=>store.set(k,v)},api:async()=>({ok:false})};
  const id="m:peer:lead@team",words="Prepare the weekly checklist.";
  setConversationDraft(ctx,id,words,{send:true});
  await conversation(document.querySelector("#host"),{id,name:"lead",capabilities:{}},{},ctx,ctrl.signal,{canSend:false,api:{plainMs:20,latest:null,sessions:async()=>({ok:true,supported:false}),read:async()=>{await wait(75);return{ok:true,canSend:false,messages:[]};}},request:{send:async text=>{sent.push(text);return{ok:true};}}});
  const check=(name,ok,detail)=>out.push({name,ok:!!ok,detail:String(detail??"")});
  check("Home arrival sends exactly one request",sent.length===1&&sent[0]===words,JSON.stringify(sent));
  check("the composer stays locked to requests",document.querySelector("[data-as-request]").checked&&document.querySelector("[data-as-request]").disabled);
  check("the first conversation read keeps the request confirmation",document.querySelector("#sent").textContent==="Added to lead's queue.",document.querySelector("#sent").textContent);
  await wait(200);
  check("later reads keep the request confirmation",document.querySelector("#sent").textContent==="Added to lead's queue.",document.querySelector("#sent").textContent);
  ctrl.abort();return out;
}};
