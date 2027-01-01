import { conversation, setConversationDraft, _forgetConversations } from "/web/places/agents/index.mjs";
const wait=ms=>new Promise(r=>setTimeout(r,ms));
// Waits until fn() is true, or ms pass; true when it came.
const until=async(fn,ms)=>{for(const end=Date.now()+ms;Date.now()<end;){if(fn())return true;await wait(25);}return !!fn();};
window.harness={run:async()=>{
  const out=[];const check=(name,ok,detail)=>out.push({name,ok:!!ok,detail:String(detail??"")});
  const id="m:peer:lead@team",words="Prepare the weekly checklist.";
  // A paired agent this Studio can't type into: the arriving ask goes as one request, once its first read has answered.
  {
    _forgetConversations();const store=new Map(),sent=[];let reads=0;const ctrl=new AbortController();
    const ctx={workspace:"Harbor",lead:null,href:()=>"#",store:{get:(k,d)=>store.has(k)?store.get(k):d,set:(k,v)=>store.set(k,v)},api:async()=>({ok:false})};
    setConversationDraft(ctx,id,words,{send:true});
    await conversation(document.querySelector("#host"),{id,name:"lead",capabilities:{}},{},ctx,ctrl.signal,{canSend:false,api:{plainMs:20,latest:null,sessions:async()=>({ok:true,supported:false}),read:async()=>{await wait(75);reads++;return{ok:true,canSend:false,messages:[]};}},request:{send:async text=>{sent.push(text);return{ok:true};}}});
    check("Home arrival sends exactly one request",sent.length===1&&sent[0]===words,JSON.stringify(sent));
    check("the composer stays locked to requests",document.querySelector("[data-as-request]").checked&&document.querySelector("[data-as-request]").disabled);
    check("the first conversation read keeps the request confirmation",document.querySelector("#sent").textContent==="Added to lead's queue.",document.querySelector("#sent").textContent);
    // A later read, waited for (the poll comes about 2 s after the first), not assumed (CodeRabbit 4992060114).
    const later=await until(()=>reads>=2,4000);
    check("a later read happened",later,reads);
    check("later reads keep the request confirmation",document.querySelector("#sent").textContent==="Added to lead's queue.",document.querySelector("#sent").textContent);
    check("later reads never send it again",sent.length===1,JSON.stringify(sent));
    ctrl.abort();document.querySelector("#host").replaceChildren();
  }
  // A paired agent whose first read says this Studio CAN type into it: the arriving ask waits for that read, then goes into the conversation,
  // never the request route the page's starting canSend (false) would have taken (CodeRabbit 5031633570).
  {
    _forgetConversations();const store=new Map(),sent=[],said=[];const ctrl=new AbortController();
    const ctx={workspace:"Harbor",lead:null,href:()=>"#",store:{get:(k,d)=>store.has(k)?store.get(k):d,set:(k,v)=>store.set(k,v)},api:async()=>({ok:false})};
    setConversationDraft(ctx,id,words,{send:true});
    await conversation(document.querySelector("#host"),{id,name:"lead",capabilities:{}},{},ctx,ctrl.signal,{canSend:false,api:{plainMs:20,latest:null,sessions:async()=>({ok:true,supported:false}),
      read:async()=>{await wait(75);return{ok:true,canSend:true,messages:said.map((t)=>({from:"me",by:"you",text:t,at:new Date().toISOString()}))};},
      send:async({text})=>{said.push(text);return{ok:true,delivered:true};}},request:{send:async text=>{sent.push(text);return{ok:true};}}});
    await until(()=>said.length>0||sent.length>0,1000);
    check("a typeable agent: the arrival waits for the first read and goes into the conversation",said.length===1&&said[0]===words&&sent.length===0,`${JSON.stringify(said)} ${JSON.stringify(sent)}`);
    ctrl.abort();document.querySelector("#host").replaceChildren();
  }
  return out;
}};
