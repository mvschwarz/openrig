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
    check("the composer stays locked to requests",document.querySelector("[data-as-request]").checked&&document.querySelector("[data-as-request]").getAttribute("aria-disabled")==="true");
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
  // A paired agent this Studio doesn't type into: the locked box says why in its tooltip only, on hover and
  // keyboard focus, as its accessible description; it stays ticked and can't be unticked; the page's own line is unchanged.
  for (const [typing, says] of [["off", "Build VM doesn't let Studio type to its agents, so this goes as a queue request. lead picks it up the next time it checks its work."]]) {
    _forgetConversations();const store=new Map();const ctrl=new AbortController();
    const ctx={workspace:"Harbor",lead:null,href:()=>"#",store:{get:(k,d)=>store.has(k)?store.get(k):d,set:(k,v)=>store.set(k,v)},api:async()=>({ok:false})};
    await conversation(document.querySelector("#host"),{id,name:"lead",capabilities:{}},{},ctx,ctrl.signal,{canSend:false,api:{plainMs:20,latest:null,sessions:async()=>({ok:true,supported:false}),
      read:async()=>({ok:true,canSend:false,typing,machine:"Build VM",messages:[]})},request:{send:async()=>({ok:true})}});
    await until(()=>document.querySelector(".v2a-asreq-tip")?.textContent,1000);
    const box=document.querySelector("[data-as-request]"),tip=document.querySelector(".v2a-asreq-tip");
    check(`typing ${typing}: the tooltip says why, in its words`,tip?.textContent===says,tip?.textContent);
    check(`typing ${typing}: it's the box's accessible description, and the box can take focus`,box?.getAttribute("aria-describedby")===tip?.id&&!box.disabled,box?.outerHTML);
    box?.blur();
    check(`typing ${typing}: hidden until hover or focus`,!!tip&&getComputedStyle(tip).display==="none");
    box?.focus();
    check(`typing ${typing}: shown on keyboard focus`,!!tip&&getComputedStyle(tip).display!=="none");
    box?.click();
    check(`typing ${typing}: a click leaves it ticked`,box?.checked===true);
    check(`typing ${typing}: the page's own line is unchanged`,document.querySelector(".v2a-chint")?.textContent==="Answers show in Work",document.querySelector(".v2a-chint")?.textContent);
    ctrl.abort();document.querySelector("#host").replaceChildren();
  }
  // A paired agent whose typing check can't tell (unknown): its read makes no Send decision (machine-seat.mjs: only on or off decides), so
  // the box fails open: not locked, no reason, Send on.
  {
    _forgetConversations();const store=new Map();const ctrl=new AbortController();
    const ctx={workspace:"Harbor",lead:null,href:()=>"#",store:{get:(k,d)=>store.has(k)?store.get(k):d,set:(k,v)=>store.set(k,v)},api:async()=>({ok:false})};
    let reads=0;
    await conversation(document.querySelector("#host"),{id,name:"lead",capabilities:{}},{},ctx,ctrl.signal,{api:{plainMs:20,latest:null,sessions:async()=>({ok:true,supported:false}),
      read:async()=>{reads++;return{ok:true,typing:"unknown",machine:"Build VM",messages:[]};}},request:{send:async()=>({ok:true})}});
    await until(()=>reads>0,1000);await wait(60);
    const box=document.querySelector("[data-as-request]"),tip=document.querySelector(".v2a-asreq-tip");
    check("typing unknown: not locked, no reason, Send on (it fails open)",!!box&&box.getAttribute("aria-disabled")!=="true"&&!box.checked&&!(tip?.textContent)&&!box.hasAttribute("aria-describedby")
      &&document.querySelector("#send button[type=submit], form button[type=submit]")?.disabled!==true,`${box?.outerHTML} | ${tip?.textContent}`);
    ctrl.abort();document.querySelector("#host").replaceChildren();
  }
  // Not locked: no tooltip.
  {
    _forgetConversations();const store=new Map();const ctrl=new AbortController();
    const ctx={workspace:"Harbor",lead:null,href:()=>"#",store:{get:(k,d)=>store.has(k)?store.get(k):d,set:(k,v)=>store.set(k,v)},api:async()=>({ok:false})};
    await conversation(document.querySelector("#host"),{id,name:"lead",capabilities:{}},{},ctx,ctrl.signal,{canSend:true,api:{plainMs:20,latest:null,sessions:async()=>({ok:true,supported:false}),
      read:async()=>({ok:true,canSend:true,messages:[]})},request:{send:async()=>({ok:true})}});
    await wait(120);
    const box=document.querySelector("[data-as-request]");
    check("not locked: no tooltip and no description",!document.querySelector(".v2a-asreq-tip")?.textContent&&!box?.hasAttribute("aria-describedby"),box?.outerHTML);
    ctrl.abort();document.querySelector("#host").replaceChildren();
  }
  return out;
}};
