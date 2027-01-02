// An old reader's unconfirmed page cannot borrow the newest record's generation for a cached picture.
import { conversation, _forgetConversations } from "/web/places/agents/index.mjs";
const image="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK1sAAAAASUVORK5CYII=";
const wait=(ms=30)=>new Promise((r)=>setTimeout(r,ms));
const until=async(f)=>{for(let i=0;i<100&&!f();i++)await wait();return f();};
export async function run(){
 const checks=[],check=(name,ok,detail="")=>checks.push({name,ok:!!ok,detail:String(detail)});
 _forgetConversations();const root=document.createElement("div"),ac=new AbortController();document.body.append(root);
 const agent={id:"history-picture@sample",name:"Reader",conversation:"conversation-one",capabilities:{}};
 const token={id:"old-token",from:"me",text:"[Image #1] Older copy",at:"2027-01-01T10:00:00Z"};
 const direct={id:"old-path",from:"me",text:"/work/.openrig/uploads/pasted-20270101T100001-direct.png",at:"2027-01-01T10:00:01Z"};
 const scope=JSON.stringify([agent.conversation,"generation-one"]),bindings=[{scope,id:token.id,names:["pasted-20270101T100000-cached.png"],recordPath:true}];
 const store=new Map();let confirmed=false,olderCalls=0,sends=0;
 const ctx={workspace:"history-picture-scope",href:()=>"#",store:{get:(k,d)=>store.has(k)?store.get(k):k.endsWith("picture-records:"+agent.id)?JSON.stringify(bindings):d,set:(k,v)=>store.set(k,v)},api:async()=>({ok:false})};
 const api={latest:null,plainMs:20,picture:async()=>({ok:true,path:direct.text}),send:async()=>{sends++;return {ok:true,delivered:true};},sessions:async()=>({ok:true,supported:false}),pictureUrl:(name)=>image+"#"+name,
  read:async()=>({ok:true,canSend:true,generation:"generation-one",olderFrom:100,messages:[{id:"newest",from:"agent",text:"Newest window",at:"2027-01-01T11:00:00Z"}]}),
  older:async()=>{olderCalls++;return confirmed?{ok:true,olderFrom:0,messages:[token,direct]}:{ok:true,unconfirmed:true,messages:[token,direct]};},
 };
 const records=()=>JSON.parse([...store.entries()].find(([key])=>key.endsWith("picture-records:"+agent.id))?.[1]??JSON.stringify(bindings));
 const urls=()=>[...root.querySelectorAll("#cv .msg:not([data-pending]) [data-msg-pics] img")].map((i)=>i.getAttribute("src"));
 try{
  await conversation(root,agent,{},ctx,ac.signal,{api});
  const dt=new DataTransfer();dt.items.add(new File([new Uint8Array([137,80,78,71])],"direct.png",{type:"image/png"}));const input=root.querySelector("input[type=file]");input.files=dt.files;input.dispatchEvent(new Event("change"));root.querySelector("form").dispatchEvent(new Event("submit",{cancelable:true}));await until(()=>sends===1);await wait(100);
  root.querySelector("[data-older-show]")?.click();await until(()=>olderCalls===1&&root.textContent.includes("Older copy"));await wait(100);
  check("an unconfirmed page keeps token-only messages as Picture",!urls().some((url)=>url.endsWith("-cached.png"))&&!!root.querySelector("[data-msg-pic-word]"),JSON.stringify(urls()));
  check("an unconfirmed page still renders its own direct recorded path",urls().some((url)=>url.endsWith("-direct.png")),JSON.stringify(urls()));
  check("an unconfirmed page cannot create a cached association for a just-sent path",!records().some((b)=>b.id===direct.id));
  confirmed=true;root.querySelector("[data-older-show]")?.click();await until(()=>olderCalls===2);await wait(100);
  check("a confirmed reread can use its path-proven cached occurrence",urls().some((url)=>url.endsWith("-cached.png")),JSON.stringify(urls()));
  check("a confirmed page can create its path-proven association",records().some((b)=>b.id===direct.id));
  check("confirming the page preserves the direct-path picture",urls().some((url)=>url.endsWith("-direct.png")),JSON.stringify(urls()));
 }finally{ac.abort();root.remove();}
 return checks;
}
