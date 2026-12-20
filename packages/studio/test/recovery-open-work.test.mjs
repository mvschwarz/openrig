import test from 'node:test';import assert from 'node:assert/strict';
import {followItem} from '../web/places/work/index.mjs';
import {agentsOf,rowOf} from '../web/places/work/list.mjs';
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const item={id:'qitem-stock-original',title:'Stock list',state:'blocked',open:true,updatedAt:'2026-12-06T14:00:00Z',assignee:{kind:'agent',address:'helper@team'}};
const roster=(state,activity='idle')=>({agents:[{id:'helper@team',name:'helper',app:'codex',state,about:{activity}}]});
test('blocked is open work: stopping its agent pauses it while the separate person decision stays answerable',()=>{
 assert.equal(rowOf(item,agentsOf(roster('exited'))).held.reason,'stopped');
 assert.equal(rowOf({...item,open:false},agentsOf(roster('exited'))).held,null);
 assert.equal(rowOf({...item,assignee:{kind:'you'}},agentsOf(roster('exited'))).held,null,'the person action stays first');
});
test('an unchanged open item follows its assignee recovery, without redrawing for healthy activity or during typing',async()=>{
 let current=roster('running'),busy=false,draws=0,reads=0;
 const ctrl=new AbortController(),win={document:{visibilityState:'visible'}};
 const ctx={api:async p=>{reads++;return p==='/api/studio/agents'?current:{item:{...item}};}};
 followItem(item.id,item,ctx,ctrl.signal,()=>draws++,{win,everyMs:10,maxMs:20,busy:()=>busy,roster:current});
 try {
  current=roster('running','working');await wait(65);assert.equal(draws,0,'working vs idle never replaces the page');
  busy=true;current=roster('exited');await wait(65);assert.equal(draws,0,'kept text is not replaced while typing');
  busy=false;await wait(45);assert.equal(draws,1,'the unchanged original item redraws for its stopped agent');
  ctrl.abort();const count=reads;await wait(35);assert.equal(reads,count,'leaving stops both reads');
 }finally{ctrl.abort();}
});
test('a failed roster read cannot invent or clear a recovery condition; a hidden item makes no read',async()=>{
 let current={ok:false},reads=0,draws=0;
 const ctrl=new AbortController(),win={document:{visibilityState:'hidden'}};
 const ctx={api:async p=>{reads++;return p==='/api/studio/agents'?current:{item};}};
 followItem(item.id,item,ctx,ctrl.signal,()=>draws++,{win,everyMs:10,maxMs:20,roster:roster('exited')});
 try{await wait(40);assert.equal(reads,0);win.document.visibilityState='visible';await wait(45);assert.ok(reads>0);assert.equal(draws,0);current=roster('running');await wait(45);assert.equal(draws,1,'a confirmed return clears the condition on that item');}finally{ctrl.abort();}
});
