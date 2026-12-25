// Controlled browser proof: reload loses an in-flight request while sessionStorage survives. No real Core or agent is touched.
import { aboutWrites, _forgetRestarts, followReturn, restartNote, restartSaid } from '/web/places/agents/agent-page.mjs';
const wait = ms => new Promise(r => setTimeout(r, ms));
export async function run() {
 const checks=[]; const check=(name,ok)=>checks.push({name,ok:!!ok});
 const root=document.createElement('div');document.body.append(root);
 let ctrl, writes=0, state='stopped', reads=0, gw=false, hold=null;
 const a={id:'reload@qa',name:'reload',rig:'qa',app:'codex',state:'stopped'};
 const ctx={lead:'lead@qa',api:async p=>{
  if(p.endsWith('/restart-plan'))return {ok:true,intended:'resume'};
  if(p.endsWith('/restart')){writes++;return gw?{ok:false,status:524,unreached:true,why:"This couldn't be loaded right now."}:hold?new Promise(r=>{hold.release=r;}):new Promise(()=>{});}
  if(p==='/api/studio/agents'){reads++;return {agents:[{...a,state}]};}
  return {ok:true};
 }};
 const mount=()=>{ctrl?.abort();ctrl=new AbortController();root.innerHTML='<div id="q-actions"></div><p id="q-said"></p>';aboutWrites(root.querySelector('#q-actions'),a,ctx,ctrl.signal,{canSend:true,restartOnly:true,saidEl:root.querySelector('#q-said'),settleMs:1000,pollMs:10});};
 const disabled=()=>root.querySelector('[data-restart]')?.disabled;
 const said=()=>root.querySelector('#q-said').textContent;
 async function begin(){ctrl?.abort();_forgetRestarts();sessionStorage.clear();state='stopped';mount();root.querySelector('[data-restart]').click();await wait(10);root.querySelector('[data-confirm-go]').click();await wait(10);}
 function reload(){ctrl.abort();_forgetRestarts();mount();}
 try {
  await begin();check('in-flight Restart disables its action',disabled());check('pending saved before any answer',JSON.parse(sessionStorage.getItem('studio:restart:reload@qa'))?.running===true);
  const before=reads;reload();check('reload holds immediately',disabled());await wait(20);check('reload reads immediately',reads>before);check('stopped read keeps the hold',disabled());
  state='unknown';await wait(25);check('unknown cannot release the hold',disabled());
  state='running';await wait(25);check('running releases the hold',!disabled());check('running says it restarted, never which conversation',said()==="reload restarted.");check('reload did not send another Restart',writes===1);
  await begin();reload();await wait(25);mount();await wait(25);check('a redraw still keeps the hold',disabled());await wait(1100);check('original deadline releases the hold after redraw',!disabled());check('bound with no evidence: Studio says it can\'t tell',said()==="Studio didn't hear back, so it can't say whether reload restarted.");check('timeout did not send another Restart',writes===2);
  ctrl.abort();_forgetRestarts();sessionStorage.setItem('studio:restart:reload@qa',JSON.stringify({running:true,said:'',page:location.pathname+location.search,at:Date.now()-2000}));mount();await wait(20);check('an already elapsed bound does not hold for another minute',!disabled());
  ctrl.abort();_forgetRestarts();sessionStorage.clear();state='stopped';const w0=writes;mount();root.querySelector('[data-restart]').click();await wait(10);state='running';root.querySelector('[data-confirm-go]').click();await wait(20);check('a confirm left open while the agent came back restarts nothing',writes===w0);check('it says the agent runs again',said()==="reload is running again, so it wasn't restarted.");a.state='stopped';
  ctrl.abort();_forgetRestarts();sessionStorage.clear();state='stopped';a.state='stopped';gw=true;const w1=writes;mount();root.querySelector('[data-restart]').click();await wait(10);root.querySelector('[data-confirm-go]').click();await wait(15);check('a gateway timeout (524) holds Restart, never "Nothing changed"',disabled()&&!/Nothing changed/.test(said()));state='running';await wait(40);check('read back running: it restarted',said()==="reload restarted.");check('a gateway timeout sends nothing twice',writes===w1+1);gw=false;a.state='stopped';
  // Needs you's ?restart=1, the page back at its plain address while the Restart is pending, the agent
  // running: the new page's header note says "Restarting…", then the answer.
  ctrl.abort();_forgetRestarts();sessionStorage.clear();state='stopped';a.state='stopped';hold={};const plain=location.pathname+location.search;
  history.replaceState(null,'',plain+(location.search?'&':'?')+'restart=1');mount();root.querySelector('[data-restart]').click();await wait(10);root.querySelector('[data-confirm-go]').click();await wait(15);
  history.replaceState(null,'',plain);ctrl.abort();state='running';
  const note=document.createElement('p');note.hidden=true;root.append(note);const c2=new AbortController();restartNote(note,{...a,state:'running'},c2.signal);
  check('back at the plain address while it restarts: the header says Restarting…',!note.hidden&&note.textContent==='Restarting…');
  hold.release({ok:true,at:new Date().toISOString(),state:'resumed',resumed:true});await wait(30);
  check('then what happened, on the page the person is on',note.textContent===restartSaid('reload',{ok:true,resumed:true}));
  const c3=new AbortController(),note2=document.createElement('p');root.append(note2);restartNote(note2,{...a,state:'running'},c3.signal);
  check('and it stays through a redraw of that page',note2.textContent===note.textContent);
  c2.abort();c3.abort();note.remove();note2.remove();hold=null;a.state='stopped';
  ctrl.abort();let backs=0;state='unknown';ctrl=new AbortController();followReturn(a,ctx,ctrl.signal,()=>backs++,{everyMs:5});await wait(20);check('unknown does not redraw a stopped agent as back',backs===0);state='running';await wait(20);check('confirmed running redraws it',backs===1);
 } finally {ctrl?.abort();_forgetRestarts();sessionStorage.clear();root.remove();}
 return checks;
}
