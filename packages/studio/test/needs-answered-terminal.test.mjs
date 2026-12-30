import test, {beforeEach,afterEach} from 'node:test';
import assert from 'node:assert/strict';
import { fakeEl } from './browser/tpl-string.mjs';
import needs, { keyOf } from '../web/places/needs/index.mjs';
import { answerTiming as decideTiming } from "../web/places/needs/index.mjs";
// What Decide sends, not its hold (needs-quick-hold.test.mjs): here it sends at once.
decideTiming.decideHoldMs = 0;

let saved;
beforeEach(()=>{saved={document:globalThis.document,location:globalThis.location,CSS:globalThis.CSS};globalThis.document={querySelector:()=>({})};globalThis.location={pathname:'/needs',search:''};globalThis.CSS={escape:s=>s};});
afterEach(()=>Object.assign(globalThis,saved));

for (const [name, extra, link] of [
  ['local agent', {}, true],
  ['another machine', {machine:'other'}, false],
  ['person', {from:{kind:'person',name:'Maya',address:'maya@external'}}, false],
  ['conversation', {from:{kind:'conversation',name:'Claude Code',address:'conversation-123@kernel'}}, false],
  // The asker comes first, as on the open card: an agent that asked on a person's behalf has the link; a person asking through an agent doesn't.
  ['agent asker', {asker:{kind:'agent',name:'dev-build',address:'dev-build@starter'},from:{kind:'person',name:'Maya',address:'maya@external'}}, true],
  ['person asker', {asker:{kind:'person',name:'Maya',address:'maya@external'}}, false],
  // An agent that has left: no one to reach, on the receipt as on the open card.
  ['gone agent', {senderGone:{note:'dev-build was removed from starter.'}}, false],
]) test(`the immediate answered receipt retains only ${name}'s available terminal`, async () => {
  const id='qitem-terminal-'+name.replaceAll(' ','-');
  const item={id,title:'Choose word matching',revision:'dr-1',layer:'current',open:true,
    from:{kind:'agent',name:'dev-build',address:'dev-build@starter'},
    ask:{intent:'decision',questions:[{id:'matching',question:'Matching?',options:[{id:'normalize',label:'Normalize',recommended:true}]}],answers:{}},...extra};
  const closed={...item,open:false,ask:{...item.ask,recorded:{text:'Normalize',by:{kind:'you'}}}};
  let posts=0;
  const data={known:true,viewKey:id,items:[item],counts:{current:1},workstreams:[],unregistered:[],none:1,canWrite:true,canAnswer:true};
  const ctx={api:async(u,o)=>o?.method==='POST'?(posts++,data.items=[],{ok:true,outcome:'recorded',item:closed,sentTo:item.from.address}):data,
    href:x=>x.agent?`/agents/${encodeURIComponent(x.agent)}?tab=${x.tab}`:'/needs',badge(){},go(){},store:{get:()=>null,set(){}}};
  const el=fakeEl({innerHTML:'',listeners:{},contains:()=>true,querySelector:()=>null,querySelectorAll:()=>[],addEventListener(t,fn){this.listeners[t]=fn;}});
  const ac=new AbortController();
  try {
    const key=keyOf(item);
    await needs.main(el,{layer:'current',stream:'all',open:key},ctx,ac.signal);
    await el.listeners.click({target:{closest:()=>({disabled:false,textContent:'',setAttribute(){},dataset:{opt:key,q:'matching',o:'normalize'}})}});
    await el.listeners.click({target:{closest:()=>({disabled:false,textContent:'',setAttribute(){},dataset:{decide:key}})}});
    for(let n=0;n<20;n++)await new Promise(r=>setImmediate(r));
    assert.equal(posts,1);
    assert.match(el.innerHTML,/Answered/);
    if(link)assert.match(el.innerHTML,/data-sender-terminal><a class="lnk" href="\/agents\/dev-build%40starter\?tab=term">Open dev-build(?:'|&#39;)s terminal →<\/a>/);
    else assert.doesNotMatch(el.innerHTML,/data-sender-terminal/);
  } finally {ac.abort();}
});
