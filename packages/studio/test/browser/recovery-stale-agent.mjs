// Controlled in-browser state transition using the Agents harness: no model, daemon or task is touched.
import place,{recoveryEditing} from '/web/places/agents/index.mjs';
const wait=ms=>new Promise(r=>setTimeout(r,ms));
export async function run(){
 const out=[],check=(name,ok)=>out.push({name,ok:!!ok});
 const {H,ctx:base}=window.harness;const root=document.querySelector('#main');
 const originalTimeout=globalThis.setTimeout;
 globalThis.setTimeout=(f,ms,...args)=>originalTimeout(f,ms===15000?20:ms,...args);
 let ctrl=new AbortController(),redraws=0;
 const id='stale@qa',draft='UNSENT: keep the quantity numeric.';
 const ctx={...base,api:(...args)=>base.api(...args),go:async()=>{redraws++;ctrl.abort();ctrl=new AbortController();await place.main(root,{agent:id,tab:'conv'},ctx,ctrl.signal);}};
 try{
  H.roster=[{id,name:'stale',rig:'qa',app:'codex',state:'running',capabilities:{conversation:true,terminal:true,work:true},about:{activity:'idle'}}];H.needs=[];H.conv=[{from:'agent',text:'Draft written.'}];H.latest={[id]:[{from:'agent',text:'Draft written.'}]};
  ctx.store.set('draft:'+JSON.stringify([id,'']),draft);
  await place.main(root,{agent:id,tab:'conv'},ctx,ctrl.signal);
  let box=root.querySelector('#send textarea');check('composer mounted with kept draft',box?.value===draft);
  box.focus();check('focused kept composer delays redraw',recoveryEditing(root,box));
  H.roster=H.roster.map(a=>({...a,state:'exited',capabilities:{conversation:false,terminal:false,work:true},conversationWhy:'not-running'}));
  for(let i=0;i<100&&!root.querySelector('[data-true-state="stopped"]');i++)await wait(20);
  check('a confirmed stop updates the chip while the person types',!!root.querySelector('[data-true-state="stopped"]'));
  check('focused composer is not replaced mid-word',root.querySelector('#send textarea')===box&&redraws===0);
  box.blur();
  for(let i=0;i<100&&!root.querySelector('[data-stopped]');i++)await wait(20);
  const kept=root.querySelector('textarea[readonly]');
  check('leaving the field reveals Restart without reload',!!root.querySelector('[data-stopped] [data-restart]')&&redraws===1);
  check('the actual unsent draft is visible read-only',kept?.value===draft&&kept.getBoundingClientRect().height>0);
  check('saved but unfocused draft does not block recovery forever',!recoveryEditing(root,document.body));
  const other=document.createElement('textarea');other.value='Unkept decision answer';root.append(other);
  check('an unkept inline answer still delays redraw',recoveryEditing(root,document.body));other.remove();
  const dialog=document.createElement('div');dialog.setAttribute('role','alertdialog');root.append(dialog);check('an open confirm still delays redraw',recoveryEditing(root,document.body));dialog.remove();
  check('the kept source words remain unchanged',ctx.store.get('draft:'+JSON.stringify([id,'']))===draft);
 }finally{ctrl.abort();globalThis.setTimeout=originalTimeout;}
 return out;
}
