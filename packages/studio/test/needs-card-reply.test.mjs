// Every Needs you card takes a reply, and the person sees it land. An open decision with
// no answer stays on Decide; a reply to an open card is a note (Core's annotate). Closed cards have no note box. 'Your replies' shows what was
// sent, and what Core recorded next. Invented daemon.
import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {handle as needs} from '../server/places/needs.mjs';import {_closeStores,_resetAgents} from '../server/places/lib/context.mjs';
const dirs=[];test.afterEach(()=>{_closeStores();_resetAgents();for(const d of dirs.splice(0))fs.rmSync(d,{recursive:true,force:true});});
const DEC='qitem-20261117000000-aaaaaaaa',FYI='qitem-20261117000001-bbbbbbbb',OTHER='qitem-20261117000002-cccccccc';
function fake(){const rows=new Map([
  [DEC,{qitemId:DEC,summary:'Approve the plan',state:'pending',destinationSession:'maya@external',sourceSession:'lead@team',tags:[],tsUpdated:'2026-11-17T07:00:00Z',decisionRevision:'r1',humanIntent:'decision'}],
  [FYI,{qitemId:FYI,summary:'Disk is low',state:'pending',destinationSession:'maya@external',sourceSession:'ops@team',tags:[],tsUpdated:'2026-11-17T07:00:00Z',humanIntent:'update'}],
  [OTHER,{qitemId:OTHER,summary:'Not yours',state:'pending',destinationSession:'sam@external',sourceSession:'ops@team',tags:[],tsUpdated:'2026-11-17T07:00:00Z'}]]);
  const trans=new Map(),posts=[];
  const d=async(p)=>{const u=new URL(p,'http://d');
    if(u.pathname==='/api/team-operations/capabilities')return{status:200,body:{capabilities:{'needs-me.read':'supported'}}};
    if(u.pathname==='/api/attention')return{status:200,body:{readAt:'x',perspective:{basis:'chosen-here'},items:[...rows.values()].filter((r)=>r.destinationSession==='maya@external'&&r.state==='pending').map((r)=>({id:`queue:${r.qitemId}`,kind:'action',asker:r.sourceSession,revision:r.decisionRevision})),sources:[{source:'queue',state:'available'}]}};
    if(u.pathname==='/api/queue/list'){let o=[...rows.values()];const dd=u.searchParams.get('destinationSession');if(dd)o=o.filter((r)=>r.destinationSession===dd);return{status:200,body:o};}
    const m=u.pathname.match(/^\/api\/queue\/([^/]+)(\/transitions)?$/);if(m){const r=rows.get(decodeURIComponent(m[1]));if(!r)return{status:404,body:null};return m[2]?{status:200,body:trans.get(r.qitemId)??[]}:{status:200,body:r};}
    return{status:404,body:null};};
  d.post=async(p,b)=>{posts.push(b);if(b.verb==='answer'){const r=rows.get(b.qitemId);if(r.decisionRevision!==b.expectedRevision)return{status:409,body:{message:'stale'}};rows.set(r.qitemId,{...r,state:'done',decisionRevision:'r2'});}return{status:200,body:{ok:true}};};
  return{d,rows,trans,posts};}
const cfgOf=()=>{const x=fs.mkdtempSync(path.join(os.tmpdir(),'card-reply-'));dirs.push(x);return{daemon:`http://f-${path.basename(x)}`,dataDir:path.join(x,'data'),daemonId:'d-reply',roots:{work:x}};};
async function call(d,cfg,{method='GET',p,body}){const r={};await needs({method,url:`http://x/api/places/needs/${p}`,body},{},{path:p,viewer:{owner:true,entityId:'maya'},daemon:d,cfg,json:(_r,c,b)=>{r.code=c;r.body=b;return true;},readBody:async(q)=>JSON.stringify(q.body??{})});return r;}

test('a reply is always a note, never an answer, even on an unanswered decision; another person\'s item takes one too',async()=>{
  const {d,posts}=fake(),cfg=cfgOf();
  let r=await call(d,cfg,{method:'POST',p:'reply',body:{viewKey:'maya',id:DEC,text:'Ship it',operationId:'op-0123456789ab',revision:'r1'}});
  assert.equal(r.code,200,JSON.stringify(r.body));assert.equal(r.body.kind,'note');assert.equal(posts.at(-1).verb,'annotate','answering stays on Decide with the seen revision');
  r=await call(d,cfg,{method:'POST',p:'reply',body:{viewKey:'maya',id:FYI,text:'Thanks, noted',operationId:'op-0123456789cd'}});
  assert.equal(r.body.kind,'note');assert.equal(posts.at(-1).verb,'annotate');assert.equal(posts.at(-1).annotation,'Thanks, noted');assert.equal(posts.at(-1).actorSession,'maya@external');
  // No walls inside: Sam's card takes Maya's note, recorded as Maya.
  r=await call(d,cfg,{method:'POST',p:'reply',body:{viewKey:'maya',id:OTHER,text:'hi',operationId:'op-0123456789ef'}});
  assert.equal(r.code,200,JSON.stringify(r.body));assert.equal(posts.at(-1).qitemId,OTHER);assert.equal(posts.at(-1).actorSession,'maya@external');
  r=await call(d,cfg,{method:'POST',p:'reply',body:{viewKey:'maya',id:FYI,text:'  ',operationId:'op-0123456789aa'}});assert.equal(r.code,400,'nothing to send');
});

test('Your replies: Sent, then Picked up by <seat> only when recorded, then <seat> answered with the answer',async()=>{
  const {d,rows,trans}=fake(),cfg=cfgOf();
  await call(d,cfg,{method:'POST',p:'reply',body:{viewKey:'maya',id:FYI,text:'Please look',operationId:'op-0123456789cd'}});
  let s=(await call(d,cfg,{p:'sent'})).body;assert.equal(s.items[0].status,'sent');assert.equal(s.items[0].preview,'Please look');
  trans.set(FYI,[{ts:'2099-01-01T00:00:00Z',state:'pending',actorSession:'daemon@kernel'}]);
  assert.equal((await call(d,cfg,{p:'sent'})).body.items[0].status,'sent','the daemon is not an owner picking it up');
  trans.set(FYI,[{ts:'2099-01-01T00:00:00Z',state:'in-progress',actorSession:'ops@team'}]);
  s=(await call(d,cfg,{p:'sent'})).body;assert.equal(s.items[0].status,'picked-up');
  trans.set(FYI,[{ts:'2099-01-01T00:00:00Z',state:'in-progress',actorSession:'ops@team'},{ts:'2099-01-01T00:01:00Z',state:'done',actorSession:'ops@team'}]);
  rows.set(FYI,{...rows.get(FYI),state:'done',resolution:'Freed 30 GB.'});
  s=(await call(d,cfg,{p:'sent'})).body;assert.equal(s.items[0].status,'answered');assert.equal(s.items[0].answer,'Freed 30 GB.');
});

test('a lost note acknowledgement is uncertain; a definite refusal still permits a retry',async()=>{
  const {d,posts}=fake(),cfg=cfgOf(),post=d.post;
  d.post=async(p,b)=>{await post(p,b);return{status:503,body:{message:'Acknowledgement lost after the note was recorded'}};};
  let r=await call(d,cfg,{method:'POST',p:'reply',body:{viewKey:'maya',id:FYI,text:'Please check',operationId:'op-uncertain-1234'}});
  assert.equal(posts.length,1);assert.equal(posts[0].verb,'annotate');
  assert.equal(r.code,200);assert.equal(r.body.ok,false);assert.equal(r.body.outcome,'unknown');
  assert.equal((await call(d,cfg,{p:'sent'})).body.items.length,0,'no confirmed send is invented');
  d.post=async()=>({status:403,body:{message:'Explicitly refused'}});
  r=await call(d,cfg,{method:'POST',p:'reply',body:{viewKey:'maya',id:FYI,text:'Try again',operationId:'op-refused-12345'}});
  assert.equal(r.code,403);assert.equal(r.body.ok,false);assert.equal(r.body.outcome,'refused');assert.equal(r.body.why,'Explicitly refused');
});

test('the page: the words, and Ask opens the reply box where conversations aren\'t set up',()=>{
  const src=fs.readFileSync(new URL('../web/places/needs/index.mjs',import.meta.url),'utf8');
  for(const w of ['Sending…','"Sent"} · ${when(n.at)}','Not confirmed. Check this card before sending again.',"Didn't send: ",'>Retry<','Your replies','Add a note for ${agent}…','Reply to ${agent}…','"Your reply"','"Add a note to this request"','"Add note"','`Picked up by ${who(x.by)} · ${when(x.by.at)}`','`${capFirst(who(x.by))} answered · ${when(x.by.at)}`','data-focusreply'])
    assert.ok(src.includes(w),w);
  assert.ok(!src.includes('Seen by'),'never Seen');
});

test('bound to the seen revision; a closed row takes no note (real Core refuses); one Core write per send',async()=>{
  const {d,rows,posts}=fake(),cfg=cfgOf();
  let r=await call(d,cfg,{method:'POST',p:'reply',body:{viewKey:'maya',id:DEC,text:'Old view',operationId:'op-revision-0001',revision:'r0'}});
  assert.equal(r.code,409);assert.equal(r.body.outcome,'changed');assert.equal(posts.length,0,'a changed item is never written to');
  r=await call(d,cfg,{method:'POST',p:'reply',body:{viewKey:'maya',id:FYI,text:'Once',operationId:'op-once-00000001'}});assert.equal(r.body.outcome,'sent');
  const at=r.body.at;r=await call(d,cfg,{method:'POST',p:'reply',body:{viewKey:'maya',id:FYI,text:'Once',operationId:'op-once-00000001'}});
  assert.equal(r.body.outcome,'sent');assert.equal(r.body.at,at);assert.equal(posts.length,1,'Core annotate is append-only: the same operation id is posted once');
  const post=d.post;d.post=async(p,b)=>{await post(p,b);return{status:502,body:null};};
  r=await call(d,cfg,{method:'POST',p:'reply',body:{viewKey:'maya',id:FYI,text:'Lost',operationId:'op-lost-00000001'}});assert.equal(r.body.outcome,'unknown');
  r=await call(d,cfg,{method:'POST',p:'reply',body:{viewKey:'maya',id:FYI,text:'Lost',operationId:'op-lost-00000001'}});assert.equal(r.body.outcome,'unknown');
  assert.equal(posts.length,2,'an unconfirmed send is never re-posted');
  rows.set(FYI,{...rows.get(FYI),state:'done'});d.post=post;
  r=await call(d,cfg,{method:'POST',p:'reply',body:{viewKey:'maya',id:FYI,text:'Late',operationId:'op-closed-0000001'}});
  assert.equal(r.code,409);assert.equal(r.body.outcome,'refused');assert.equal(posts.length,2,'a closed row takes no note');
});

test('the page keeps a refused or changed draft, never redraws a view the person left, and Ask reaches an own-words box',()=>{
  const src=fs.readFileSync(new URL('../web/places/needs/index.mjs',import.meta.url),'utf8');
  assert.ok(src.includes('.value=${live(draft)}></textarea>'),'the draft is put back');assert.ok(src.includes('if (signal.aborted) { fresh(); return; }'));
  assert.ok(src.includes('data-note-box='),'Ask opens a separate note editor');
  assert.ok(src.includes('!decided && i.open !== false'),'no reply box on a decided or closed card');
});


test('reply replay protection survives more than 100 newer receipts, keeps unknown sends, and binds the complete note',async()=>{
  const {d,posts}=fake(),cfg=cfgOf(),post=d.post;
  const send=(operationId,text='New note',id=FYI)=>call(d,cfg,{method:'POST',p:'reply',body:{viewKey:'maya',id,text,operationId,...(id===DEC?{revision:'r1'}:{})}});
  assert.equal((await send('op-old-confirmed-0001','Old confirmed')).body.outcome,'sent');
  d.post=async(p,b)=>{await post(p,b);return{status:503,body:null};};
  assert.equal((await send('op-old-pending-00001','Old pending')).body.outcome,'unknown');d.post=post;
  for(let i=0;i<101;i++)assert.equal((await send('op-newer-'+String(i).padStart(8,'0'),'New note '+i)).body.outcome,'sent');
  const count=posts.length;
  assert.equal((await send('op-old-confirmed-0001','Old confirmed')).body.outcome,'sent');
  assert.equal((await send('op-old-pending-00001','Old pending')).body.outcome,'unknown');
  assert.equal(posts.length,count,'neither old operation is posted again after newer sends');
  _closeStores();_resetAgents();
  assert.equal((await send('op-old-confirmed-0001','Old confirmed')).body.outcome,'sent');
  assert.equal((await send('op-old-pending-00001','Old pending')).body.outcome,'unknown');
  assert.equal(posts.length,count,'reopening the store keeps replay protection');
  const common='a'.repeat(200);assert.equal((await send('op-bound-full-note-01',common+' first')).body.outcome,'sent');
  assert.equal((await send('op-bound-full-note-01',common+' second')).code,409);
  assert.equal((await send('op-bound-full-note-01',common+' first',DEC)).code,409);
  assert.equal(posts.length,count+1,'a reused id for another complete note is refused');
});

test('Your replies sorts the newest 50 confirmed sends and excludes pending reservations',async()=>{
  const {d}=fake(),cfg=cfgOf();
  const {storeFor}=await import('../server/places/lib/context.mjs');const store=storeFor(cfg);const base=Date.now();
  await store.update('sent',()=>({data:{byPerson:{maya:Object.fromEntries(Array.from({length:62},(_,i)=>['op-listed-'+i,{id:FYI,kind:'note',at:new Date(base+i*1000).toISOString(),preview:'Note '+i}]).concat([['op-not-confirmed',{id:FYI,pending:true,started:new Date(base+90000).toISOString()}]]))}},result:true}));
  const r=(await call(d,cfg,{p:'sent'})).body;assert.equal(r.items.length,50);assert.equal(r.items[0].preview,'Note 61');assert.equal(r.items.at(-1).preview,'Note 12');assert(!r.items.some(x=>x.pending));
});

test('a confirmed operation answers from its receipt even after the card changed or closed; a new Send of the same words is a new note',async()=>{
  const {d,rows,posts}=fake(),cfg=cfgOf();
  let r=await call(d,cfg,{method:'POST',p:'reply',body:{viewKey:'maya',id:FYI,text:'Looks good',operationId:'op-receipt-000001'}});assert.equal(r.body.outcome,'sent');
  const at=r.body.at,n=posts.length;
  rows.set(FYI,{...rows.get(FYI),decisionRevision:'r9'});   // the card changed after the answer was lost on the way back
  r=await call(d,cfg,{method:'POST',p:'reply',body:{viewKey:'maya',id:FYI,text:'Looks good',operationId:'op-receipt-000001'}});
  assert.equal(r.body.outcome,'sent');assert.equal(r.body.at,at);assert.equal(posts.length,n,'answered from the receipt, nothing re-posted');
  rows.set(FYI,{...rows.get(FYI),state:'done'});
  r=await call(d,cfg,{method:'POST',p:'reply',body:{viewKey:'maya',id:FYI,text:'Looks good',operationId:'op-receipt-000001'}});
  assert.equal(r.body.outcome,'sent','closed since: still Sent, from the receipt');
  const src=fs.readFileSync(new URL('../web/places/needs/index.mjs',import.meta.url),'utf8');
  assert.ok(src.includes('if (!uncertain && ctx.store.get(k) === op && (confirmed || cur?.attempt === attempt)) ctx.store.set(k, null);'),'after a confirmed or refused send, the same words get a new operation id');
  assert.ok(src.includes('notes.set(`draft:${box.dataset.reply}`, box.value);')&&src.includes('notes.has(`draft:${keyOf(i)}`)'),'an emptied draft stays empty');
});

// The page's own Send branch against the real reply route. A is committed but its answer
// is held; a revisit recovers A's receipt; B (the same words, on purpose) commits but its acknowledgement is lost; THEN A's old answer arrives.
// A may retire only its own operation: B's retry protection, draft and status stay, and retrying B posts nothing new.
test('an older confirmation never retires a newer uncertain send of the same words',async()=>{
  const {d,posts}=fake(),cfg=cfgOf(),FYI_K=`reply-op:${FYI}:Looks good`;
  const src=fs.readFileSync(new URL('../web/places/needs/index.mjs',import.meta.url),'utf8');
  const branch=src.slice(src.indexOf('      if (ds.send || ds.resend)'),src.indexOf('      if (ds.retryRead !=='));
  assert.ok(branch.length>500,'the Send branch was found');
  const click=new Function('ds','notes','el','ctx','d','t','CSS','opId','replyState','fresh','location','signal','find','draw','readWords','writeWords',`const writeApi=(p,i)=>ctx.api(p,i);const forPath=(p)=>p;const viewOf=()=>d.viewKey;return (async()=>{${branch}})();`);
  const ops=new Map(),notes=new Map(),sent=[];let n=0;
  const real=async(body)=>(await call(d,cfg,{method:'POST',p:'reply',body})).body;
  const send=(api,signal=new AbortController().signal)=>click({send:FYI},notes,{querySelector:(s)=>s.startsWith('textarea')?{value:'Looks good'}:null},
    {store:{get:(k)=>ops.get(k),set:(k,v)=>ops.set(k,v)},api:async(_p,init)=>{sent.push(init.body.operationId);return api(init.body);},go:()=>{}},
    {viewKey:'maya'},{},{escape:(s)=>s},()=>`op-client-${String(++n).padStart(12,'0')}`,()=>'',()=>{},{pathname:'/needs',search:''},signal,()=>({id:FYI,revision:null}),()=>{},()=>'',()=>{});
  let committed,release;const aCommitted=new Promise((r)=>{committed=r;}),gate=new Promise((r)=>{release=r;}),left=new AbortController();
  const a=send(async(body)=>{const r=await real(body);committed();await gate;return r;},left.signal);
  await aCommitted;left.abort();
  await send(real);   // the revisit: the same operation answers from A's receipt
  assert.equal(posts.length,1,'A is one note');assert.equal(sent[1],sent[0]);
  await send(async(body)=>{await real(body);return {ok:false,status:0};});   // B: committed, acknowledgement lost
  const bOp=sent.at(-1);assert.notEqual(bOp,sent[0]);assert.equal(posts.length,2);assert.equal(notes.get(`reply:${FYI}`).outcome,'uncertain');
  release();await a;   // A's old confirmation arrives now
  assert.equal(ops.get(FYI_K),bOp,"B keeps its retry protection");
  assert.equal(notes.get(`reply:${FYI}`).outcome,'uncertain','the status stays on B');assert.equal(notes.get(`draft:${FYI}`),'Looks good',"B's draft is kept");
  await send(real);   // Retry B
  assert.equal(sent.at(-1),bOp,'the retry reuses B');assert.equal(posts.length,2,'two intentions, two Core notes');
  assert.equal(notes.get(`reply:${FYI}`).outcome,'sent');assert.equal(ops.get(FYI_K),null,'once B is confirmed, the next Send is new');
});

// Two ATTEMPTS of the same operation. A commits with its answer held; a revisit retries A (same id), which
// confirms from the receipt; then A's first attempt finally fails (status 0). The note was sent once: it stays Sent, never Not confirmed.
test('an older failed attempt never regresses a confirmed note of the same operation',async()=>{
  const {d,posts}=fake(),cfg=cfgOf(),K=`reply-op:${FYI}:Looks good`;
  const src=fs.readFileSync(new URL('../web/places/needs/index.mjs',import.meta.url),'utf8');
  const branch=src.slice(src.indexOf('      if (ds.send || ds.resend)'),src.indexOf('      if (ds.retryRead !=='));
  const click=new Function('ds','notes','el','ctx','d','t','CSS','opId','replyState','fresh','location','signal','find','draw','readWords','writeWords',`const writeApi=(p,i)=>ctx.api(p,i);const forPath=(p)=>p;const viewOf=()=>d.viewKey;return (async()=>{${branch}})();`);
  const ops=new Map(),notes=new Map(),sent=[];let n=0;
  const real=async(body)=>(await call(d,cfg,{method:'POST',p:'reply',body})).body;
  const send=(api,signal=new AbortController().signal)=>click({send:FYI},notes,{querySelector:(s)=>s.startsWith('textarea')?{value:'Looks good'}:null},
    {store:{get:(k)=>ops.get(k),set:(k,v)=>ops.set(k,v)},api:async(_p,init)=>{sent.push(init.body.operationId);return api(init.body);},go:()=>{}},
    {viewKey:'maya'},{},{escape:(s)=>s},()=>`op-client-${String(++n).padStart(12,'0')}`,()=>'',()=>{},{pathname:'/needs',search:''},signal,()=>({id:FYI,revision:null}),()=>{},()=>'',()=>{});
  let committed,release;const aCommitted=new Promise((r)=>{committed=r;}),gate=new Promise((r)=>{release=r;}),left=new AbortController();
  const a=send(async(body)=>{await real(body);committed();await gate;return {ok:false,status:0};},left.signal);   // A's first attempt: lost
  await aCommitted;left.abort();
  await send(real);   // the revisit: the same operation, a new attempt, answered from A's receipt
  assert.equal(sent[1],sent[0],'the same operation');assert.equal(notes.get(`reply:${FYI}`).outcome,'sent');assert.equal(ops.get(K),null);
  release();await a;   // the first attempt's failure arrives now
  assert.equal(notes.get(`reply:${FYI}`).outcome,'sent','still Sent: an older attempt never undoes a confirmation');
  assert.equal(posts.length,1,'one note');
  assert.ok(src.includes('const own = cur?.attempt === attempt || (confirmed && cur?.op === op);'));
});

// Same operation, reversed outcomes: a first attempt's genuine refusal is held; a reopened retry commits but its receipt is lost.
// The first refusal must not discard the newer uncertain attempt's operation slot, or retrying it would append twice.
test('an older refusal preserves a newer uncertain attempt of the same operation',async()=>{
  const {d,posts}=fake(),cfg=cfgOf(),K=`reply-op:${FYI}:Looks good`;
  const src=fs.readFileSync(new URL('../web/places/needs/index.mjs',import.meta.url),'utf8');
  const branch=src.slice(src.indexOf('      if (ds.send || ds.resend)'),src.indexOf('      if (ds.retryRead !=='));
  const click=new Function('ds','notes','el','ctx','d','t','CSS','opId','replyState','fresh','location','signal','find','draw','readWords','writeWords',`const writeApi=(p,i)=>ctx.api(p,i);const forPath=(p)=>p;const viewOf=()=>d.viewKey;return (async()=>{${branch}})();`);
  const ops=new Map(),notes=new Map(),sent=[];let n=0;
  const real=async(body)=>(await call(d,cfg,{method:'POST',p:'reply',body})).body;
  const send=(api,signal=new AbortController().signal)=>click({send:FYI},notes,{querySelector:(s)=>s.startsWith('textarea')?{value:'Looks good'}:null},
    {store:{get:(k)=>ops.get(k),set:(k,v)=>ops.set(k,v)},api:async(_p,init)=>{sent.push(init.body.operationId);return api(init.body);},go:()=>{}},
    {viewKey:'maya'},{},{escape:(s)=>s},()=>`op-client-${String(++n).padStart(12,'0')}`,()=>'',()=>{},{pathname:'/needs',search:''},signal,()=>({id:FYI,revision:null}),()=>{},()=>'',()=>{});
  let refused,release;const ready=new Promise((r)=>{refused=r;}),gate=new Promise((r)=>{release=r;}),left=new AbortController();
  const a=send(async()=>{refused();await gate;return{ok:false,status:409,outcome:'refused',why:'Invented genuine first-attempt refusal'};},left.signal);
  await ready;left.abort();
  await send(async(body)=>{await real(body);return{ok:false,status:0,outcome:'unknown'};});
  const op=sent[0];assert.equal(sent[1],op);assert.equal(posts.length,1);assert.equal(notes.get(`reply:${FYI}`).outcome,'uncertain');
  release();await a;
  assert.equal(ops.get(K),op,'the old refusal cannot retire the newer uncertain attempt');
  assert.equal(notes.get(`reply:${FYI}`).outcome,'uncertain');assert.equal(notes.get(`draft:${FYI}`),'Looks good');
  await send(real);assert.equal(sent.at(-1),op);assert.equal(posts.length,1,'retry of the one intended note adds no append');
  assert.equal(notes.get(`reply:${FYI}`).outcome,'sent');assert.equal(ops.get(K),null);
});

test('own sign-in D3+: viewing another person\'s queue, a write lands there and is recorded as the verified actor; with no verified person it still goes, as the item\'s person',async()=>{
  const {d,posts}=fake(),cfg=cfgOf();
  const as=async(viewer,body)=>{const r={};await needs({method:'POST',url:'http://x/api/places/needs/reply',body},{},{path:'reply',viewer,daemon:d,cfg,json:(_r,c,b)=>{r.code=c;r.body=b;return true;},readBody:async()=>JSON.stringify(body)});return r;};
  let r=await as({owner:true,entityId:'maya',viewEntityId:'maya',actorEntityId:'sam'},{viewKey:'maya',id:FYI,text:'Noted for Maya',operationId:'op-0123456789aa'});
  assert.equal(r.code,200,JSON.stringify(r.body));assert.equal(posts.at(-1).qitemId,FYI,'it lands on the viewed person\'s item');assert.equal(posts.at(-1).actorSession,'sam@external','recorded as the verified actor: answered for Maya by Sam');
  r=await as({owner:true,entityId:'maya',viewEntityId:'maya',actorEntityId:null},{viewKey:'maya',id:FYI,text:'x',operationId:'op-0123456789bb'});
  assert.equal(r.code,200,'fail open: never refused for want of a person');assert.equal(posts.at(-1).actorSession,'maya@external','written as the item\'s own person');
});

test('everyone who can see Needs you gets answer controls: a verified person, someone with no person of their own, anyone admitted',async()=>{
  const {d}=fake(),cfg=cfgOf();
  const read=async(viewer)=>{const r={};await needs({method:'GET',url:'http://x/api/places/needs/items'},{},{path:'items',viewer,daemon:d,cfg,json:(_r,c,b)=>{r.code=c;r.body=b;return true;},readBody:async()=>'{}'});return r;};
  const mod = await import('../server/places/needs.mjs');
  assert.equal('NOT_LINKED' in mod,false,'no "you can look but not answer" line exists any more');
  let r=await read({owner:true,entityId:'maya',viewEntityId:'maya',actorEntityId:null});
  assert.equal(r.code,200);assert.equal(r.body.canAnswer,true,'viewing Maya with no verified person: still answers (as the card\'s person)');assert.equal(r.body.answerWhy,null);
  r=await read({owner:true,entityId:'maya',viewEntityId:'maya',actorEntityId:'maya'});
  assert.equal(r.body.canAnswer,true);assert.equal(r.body.answerWhy,null);
  r=await read({owner:true,entityId:'maya',viewEntityId:'maya',actorEntityId:null,admittedEmail:'reviewer@example.invalid'});
  assert.equal(r.body.canAnswer,true,'an admitted reviewer on a one-person machine answers (recorded with actedBy)');
});

test('an admitted person the machine has no person for (a reviewer) answers as the viewed person, and the record says who acted',async()=>{
  const {d,posts}=fake(),cfg=cfgOf();
  const as=async(viewer,body)=>{const r={};await needs({method:'POST',url:'http://x/api/places/needs/reply',body},{},{path:'reply',viewer,daemon:d,cfg,json:(_r,c,b)=>{r.code=c;r.body=b;return true;},readBody:async()=>JSON.stringify(body)});return r;};
  const r=await as({owner:true,entityId:'maya',viewEntityId:'maya',actorEntityId:null,admittedEmail:'reviewer@example.invalid'},{viewKey:'maya',id:FYI,text:'Looks right',operationId:'op-0123456789dd'});
  assert.equal(r.code,200,JSON.stringify(r.body));assert.equal(posts.at(-1).actorSession,'maya@external','written as the viewed person');
  assert.equal(posts.at(-1).auditNotes.actedBy,'reviewer@example.invalid','never as if Maya did it: the verified email is recorded as who acted');
  const s=await as({owner:true,entityId:'maya',viewEntityId:'maya',actorEntityId:'sam'},{viewKey:'maya',id:FYI,text:'x',operationId:'op-0123456789ee'});
  assert.equal(s.code,200);assert.equal(posts.at(-1).auditNotes.actedBy,undefined,'a linked person needs no actedBy');
});

test('an admitted reviewer\'s ANSWER and WITHDRAW carry actedBy too',async()=>{
  const {d,posts}=fake(),cfg=cfgOf(),who={owner:true,entityId:'maya',viewEntityId:'maya',actorEntityId:null,admittedEmail:'reviewer@example.invalid'};
  const post=async(path,body)=>{const r={};await needs({method:'POST',url:`http://x/api/places/needs/${path}`,body},{},{path,viewer:who,daemon:d,cfg,json:(_r,c,b)=>{r.code=c;r.body=b;return true;},readBody:async()=>JSON.stringify(body)});return r;};
  let r=await post('answer',{viewKey:'maya',id:DEC,revision:'r1',text:'Approved',operationId:'op-0123456789f1'});
  assert.equal(r.code,200,JSON.stringify(r.body));const ans=posts.filter((x)=>x.verb==='answer').at(-1);
  assert.equal(ans.actorSession,'maya@external');assert.equal(ans.auditNotes.actedBy,'reviewer@example.invalid','an answer records who acted');
  const before=posts.length;
  r=await post('layer',{viewKey:'maya',id:FYI,layer:'withdrawn',reason:'Not needed any more'});
  assert.equal(r.code,200,JSON.stringify(r.body));assert.equal(posts.length,before+1,'the withdraw reached Core');
  const w=posts.at(-1);assert.equal(w.qitemId,FYI);assert.equal(w.actorSession,'maya@external');assert.equal(w.auditNotes.actedBy,'reviewer@example.invalid','a withdraw records who acted');
});

test('own sign-in: on the local route with no person to record, a write is this machine\'s owner (the customer seat), never refused',async()=>{
  const {d,posts}=fake(),cfg=cfgOf();
  const as=async(viewer,body)=>{const r={};await needs({method:'POST',url:'http://x/api/places/needs/reply',body},{},{path:'reply',viewer,daemon:d,cfg,json:(_r,c,b)=>{r.code=c;r.body=b;return true;},readBody:async()=>JSON.stringify(body)});return r;};
  const r=await as({owner:true,entityId:'maya',viewEntityId:'maya',actorEntityId:null,actorSession:'owner@box',actorLocal:true},{viewKey:'maya',id:FYI,text:'From the machine',operationId:'op-0123456789cc'});
  assert.equal(r.code,200,JSON.stringify(r.body));assert.equal(posts.at(-1).actorSession,'owner@box');
});

test('behind a door, someone admitted with no person and no email: an answer and a reply name them, never as the card\'s own person alone',async()=>{
  const {d,posts}=fake(),cfg=cfgOf(),who={owner:true,entityId:'maya',viewEntityId:'maya',actorEntityId:null,actorSession:null,actorLocal:false};
  const post=async(path,body)=>{const r={};await needs({method:'POST',url:`http://x/api/places/needs/${path}`,body},{},{path,viewer:who,daemon:d,cfg,json:(_r,c,b)=>{r.code=c;r.body=b;return true;},readBody:async()=>JSON.stringify(body)});return r;};
  let r=await post('answer',{viewKey:'maya',id:DEC,revision:'r1',text:'Approved',operationId:'op-0123456789f7'});
  assert.equal(r.code,200,JSON.stringify(r.body));
  assert.equal(posts.filter((x)=>x.verb==='answer').at(-1).auditNotes.actedBy,'Someone signed in to this Studio','an answer names who acted');
  r=await post('reply',{viewKey:'maya',id:FYI,text:'Looks right',operationId:'op-0123456789f8'});
  assert.equal(r.code,200,JSON.stringify(r.body));
  assert.equal(posts.at(-1).auditNotes.actedBy,'Someone signed in to this Studio','a reply names who acted');
});

// A reply kept in this browser as it was typed (with its newline) goes once Core confirms it, though what's sent is trimmed; words
// that differ from what went (a newer edit, another tab's) stay.
test('a confirmed reply clears its kept words however they were spaced; newer words stay',async()=>{
  const {d}=fake(),cfg=cfgOf();
  const src=fs.readFileSync(new URL('../web/places/needs/index.mjs',import.meta.url),'utf8');
  const branch=src.slice(src.indexOf('      if (ds.send || ds.resend)'),src.indexOf('      if (ds.retryRead !=='));
  const click=new Function('ds','notes','el','ctx','d','t','CSS','opId','replyState','fresh','location','signal','find','draw','readWords','writeWords',`const writeApi=(p,i)=>ctx.api(p,i);const forPath=(p)=>p;const viewOf=()=>d.viewKey;return (async()=>{${branch}})();`);
  const run=async(kept)=>{
    const ops=new Map(),notes=new Map(),writes=[];let n=0;
    notes.set(`draft:${FYI}`,'Looks good\n');
    await click({send:FYI},notes,{querySelector:(s)=>s.startsWith('textarea')?{value:'Looks good\n'}:null},
      {store:{get:(k)=>ops.get(k),set:(k,v)=>ops.set(k,v)},api:async(_p,init)=>(await call(d,cfg,{method:'POST',p:'reply',body:init.body})).body,go:()=>{}},
      {viewKey:'maya'},{},{escape:(s)=>s},()=>`op-client-${String(++n).padStart(12,'0')}`,()=>'',()=>{},{pathname:'/needs',search:''},new AbortController().signal,
      ()=>({id:FYI,revision:null}),()=>{},()=>kept,(_i,kind,text)=>writes.push([kind,text]));
    return writes;
  };
  assert.deepEqual(await run('Looks good\n'),[['reply','']],'the confirmed words, as typed, are cleared');
  assert.deepEqual(await run('Looks good, and one more thing'),[],'newer words stay');
});

// The card moved to Later (or left the list another way) while its reply was on its way: the confirmed words are still its own to clear.
test('a confirmed reply clears its kept words though its card left the list before the answer came',async()=>{
  const {d}=fake(),cfg=cfgOf();
  const src=fs.readFileSync(new URL('../web/places/needs/index.mjs',import.meta.url),'utf8');
  const branch=src.slice(src.indexOf('      if (ds.send || ds.resend)'),src.indexOf('      if (ds.retryRead !=='));
  const click=new Function('ds','notes','el','ctx','d','t','CSS','opId','replyState','fresh','location','signal','find','draw','readWords','writeWords',`const writeApi=(p,i)=>ctx.api(p,i);const forPath=(p)=>p;const viewOf=()=>d.viewKey;return (async()=>{${branch}})();`);
  const ops=new Map(),notes=new Map(),writes=[];let n=0,moved=false;
  const card={id:FYI,revision:null};
  notes.set(`draft:${FYI}`,'Looks good');
  await click({send:FYI},notes,{querySelector:(s)=>s.startsWith('textarea')?{value:'Looks good'}:null},
    {store:{get:(k)=>ops.get(k),set:(k,v)=>ops.set(k,v)},api:async(_p,init)=>{const r=(await call(d,cfg,{method:'POST',p:'reply',body:init.body})).body;moved=true;return r;},go:()=>{}},
    {viewKey:'maya'},{},{escape:(s)=>s},()=>`op-client-${String(++n).padStart(12,'0')}`,()=>'',()=>{},{pathname:'/needs',search:''},new AbortController().signal,
    ()=>(moved?undefined:card),()=>{},(i)=>(i===card?'Looks good':''),(i,kind,text)=>writes.push([i===card,kind,text]));
  assert.deepEqual(writes,[[true,'reply','']],'the card it was sent from has its reply cleared');
});
