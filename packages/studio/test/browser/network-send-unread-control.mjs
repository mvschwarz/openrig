import {networkAgent} from '/web/places/agents/index.mjs';
export async function run() {
 const root=document.createElement('div');document.body.append(root);const ac=new AbortController();const store=new Map();let posted=false,posts=0;
 const words='Please do the same thing again.';
 const old={id:'qitem-old',at:new Date(Date.now()-10000).toISOString(),direction:'sent',state:'done',text:words,answer:'Earlier job completed.'};
 const ctx={workspace:'Fixture',lead:'team-lead@team',href:()=>'/fixture',store:{get:(k,d)=>store.has(k)?store.get(k):d,set:(k,v)=>store.set(k,v)},
  api:async(p,o={})=>{
   if(p.endsWith('/requests')) {if(o.method==='POST'){posts++;posted=true;return {unknown:true,why:'Connection lost while sending.'};}return posted?{requests:[],why:'The local request rows could not be read.'}:{requests:[old]};}
   if(p.endsWith('/messages'))return {available:true,messages:[{id:'m1',at:new Date().toISOString(),from:'A',to:'B',text:posted?'New DM':'Initial DM'}]};
   return {agents:[{id:'peer-send-control',name:'Helper Two',app:'openrig'}],network:{id:'nettest',name:'Fixture'}};
  }};
 try {
  await networkAgent(root,'peer-send-control',{tab:'conv'},ctx,ac.signal);
  const form=root.querySelector('#nreq');const input=form.elements.namedItem('text');input.value=words;input.oninput();
  await form.onsubmit({preventDefault(){}});
  const pending=Array.from(root.querySelectorAll('[data-pending]')).map(x=>x.textContent);
  const kept=JSON.stringify([...store.entries()]);
  return {checks:[{name:'uncertain second send remains visible when only the old request was read',pass:pending.some(x=>x.includes(words))},{name:'uncertain second send stays persisted through unread refresh',pass:kept.includes('unconfirmed')&&kept.includes(words)},{name:'only one send was attempted',pass:posts===1}],pending,store:[...store.entries()],thread:root.querySelector('#nthread').textContent,notice:root.querySelector('#nread-note').textContent,posts};
 }finally{ac.abort();root.remove();}
}
