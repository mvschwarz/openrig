// Measurement only (pilot-: not part of the suite). 200 presses of "Show earlier messages" on a dense record: every page is 200 chat
// messages, the most one read keeps. Reports press time, new-message time, JS heap and DOM size at checkpoints.
import {conversation,_forgetConversations} from '/web/places/agents/index.mjs';
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const PER=200, PRESSES=Number(new URLSearchParams(location.search).get('presses')||200);
const TOP=(PRESSES+2)*PER;
const m=i=>({id:'d-'+i,from:i%2?'agent':'me',text:`Message ${i}: a paragraph with **some** Markdown, a \`code span\` and a list:\n- one\n- two\n${'words '.repeat(40)}`,at:'2026-12-19T10:00:00.000Z'});
let start=TOP-PER,end=TOP,reads=0,readAt=0;
const ctx={workspace:'dense',lead:null,href:()=> '#',store:{get:(_k,d)=>d,set:()=>{}},api:async()=>({ok:false})};
const api={plainMs:100,firstPage:0,read:async()=>{reads++;readAt=performance.now();return {ok:true,canSend:true,messages:Array.from({length:end-start},(_,i)=>m(start+i)),olderFrom:start*100,generation:'0123456789abcdef'};},
 sessions:async()=>({ok:true,supported:false}),
 older:async p=>{const floor=(p.after??0)/100,hi=p.before/100,lo=Math.max(floor,hi-PER);return {ok:true,messages:Array.from({length:hi-lo},(_,i)=>m(lo+i)),...(lo>floor?{olderFrom:lo*100}:{}),generation:'0123456789abcdef'};}};
const count=()=>document.querySelectorAll('#cv .msg').length;
// The earliest message drawn: a press reads further back, whether or not pages past the cap were let go below.
const earliest=()=>{const f=document.querySelector('#cv .msg');return f?Number(/Message (\d+):/.exec(f.textContent)?.[1]):Infinity;};
const heap=()=>performance.memory?Math.round(performance.memory.usedJSHeapSize/1048576):-1;
const until=async(f,max=60000)=>{const t=performance.now();while(!f()){if(performance.now()-t>max)throw Error('timed out');await wait(5);}return performance.now()-t;};
window.harness={run:async()=>{
 const out=[],check=(name,ok,detail='')=>out.push({name,ok:!!ok,detail:String(detail)});
 _forgetConversations();const ctrl=new AbortController();
 await conversation(document.querySelector('#host'),{id:'dense-agent',name:'Dense agent',capabilities:{terminal:true}},{},ctx,ctrl.signal,{canSend:true,api});
 await until(()=>count()>=PER);
 const marks=new Set([1,5,10,25,50,75,100,125,150,175,200]);const rows=[];const T0=performance.now();let reached=0;
 for(let n=1;n<=PRESSES;n++){
  if(performance.now()-T0>195000)break;reached=n;
  const before=earliest(),btn=document.querySelector('[data-older-show]');if(!btn)break;
  const t0=performance.now();btn.click();await until(()=>earliest()<before);const press=performance.now()-t0;
  if(marks.has(n)){
   // A new message at the bottom: from the read returning it to its row in the page.
   const c=count();end++;start++;const r0=reads;await until(()=>reads>r0);const fromRead=readAt;   await until(()=>[...document.querySelectorAll('#cv .msg')].some(x=>x.textContent.includes(`Message ${end-1}:`)),10000);
   const nm=performance.now()-fromRead;
   rows.push({presses:n,messages:count(),pressMs:Math.round(press),newMessageMs:Math.round(nm),heapMB:heap(),domNodes:document.querySelectorAll('#cv *').length});
  }
 }
 for(const r of rows)check(`after ${r.presses} presses`,true,JSON.stringify(r));
 check('reached',true,JSON.stringify({presses:reached,seconds:Math.round((performance.now()-T0)/1000),messages:count(),heapMB:heap()}));
 ctrl.abort();return out;
}};
