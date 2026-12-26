// A release in progress: its page says how far it has got ("1 of 4 done" with a bar) by the mission
// page's own rule, and its map fits the width the page gives it, so a fourth box is never cut off at 1440px. Invented records.
import test from 'node:test';import assert from 'node:assert/strict';
import {releasePage,progressHtml,missionMap,missionProgress,mapBoxWidth,MAP_MIN_BOX,PROGRESS_WORDS,fitOnResize} from './browser/work-plan-static.mjs';
const ctx={href:(t)=>JSON.stringify(t),lead:'lead@nwx'};
const slice=(key,stage,extra={})=>({key,title:key,column:0,stage:{key:stage},deps:[],...extra});
const rel=(slices,mission={})=>({mission:{id:'beta',title:'Public beta',shape:{shape:'release',statusWords:'In progress'},lifecycle:{none:true},...mission},slices});

test('the count comes from each slice\'s own records when Core\'s execution view is not there: Done or Proven is done',()=>{
  const p=missionProgress(rel([slice('a','done'),slice('b','build'),slice('c','review'),slice('d','build')]));
  assert.deepEqual({done:p.done,total:p.total,known:p.known},{done:1,total:4,known:true});
  assert.equal(p.line,'1 Done · 2 Building · 1 In review');
  assert.equal(PROGRESS_WORDS.done(1,4),'1 of 4 done');});

test('Core\'s execution view wins when the host read it (the TUI\'s own numbers and words)',()=>{
  const p=missionProgress(rel([slice('a','done'),slice('b','build')],{execution:{complete:3,total:5,working:1,waiting:0,proofUnknown:1,open:true,now:[],waves:[]}}));
  assert.deepEqual({done:p.done,total:p.total,known:p.known},{done:3,total:5,known:true});
  assert.equal(p.line,'3/5 outcomes complete · 1 working · 1 proof unknown');});
test('an execution view without a number of done isn\'t drawn as a bar (no NaN): the slices\' own records count instead',()=>{
  const p=missionProgress(rel([slice('a','done'),slice('b','build')],{execution:{total:5,working:1,open:true,now:[],waves:[]}}));
  assert.deepEqual({done:p.done,total:p.total,known:p.known},{done:1,total:2,known:true});});

test('a slice whose place can\'t be read makes the count Not known, never a guess; proposals are outside the totals; nothing to count draws nothing',()=>{
  const unread=missionProgress(rel([slice('a','done'),{key:'b',title:'b',column:0,runUnknown:true,deps:[]}]));
  assert.equal(unread.known,false);assert.equal(unread.done,null);
  const html=progressHtml(rel([slice('a','done'),{key:'b',title:'b',column:0,runUnknown:true,deps:[]}]));
  assert.ok(html.includes('Not known yet (2 slices)'),html);assert.ok(!html.includes('wk-bar'),'no bar for a count that is not known');
  assert.equal(missionProgress(rel([slice('a','done'),slice('p','plan',{proposed:{by:'lead'}})])).total,1);
  assert.equal(progressHtml(rel([])),'');});

test('the release page carries the progress line above its map, with the bar at the done share',()=>{
  const html=releasePage(rel([slice('a','done'),slice('b','build'),slice('c','review'),slice('d','build')]),ctx);
  assert.ok(html.includes('data-progress'),'the progress line');assert.ok(html.includes('1 of 4 done'));assert.ok(html.includes('width:25%'));
  assert.ok(html.indexOf('data-progress')<html.indexOf('<h3 class="h3s">Slices</h3>'),'above the map');});

test('the map fits the width it gets: 232px boxes when they fit, narrower down to a floor, then the map scrolls',()=>{
  assert.equal(mapBoxWidth(4,1040),232,'four boxes need 1,032px');
  assert.equal(mapBoxWidth(4,924),Math.floor((924-32-72)/4),'the old 924px frame: narrower boxes, all four whole');
  assert.equal(mapBoxWidth(8,924),MAP_MIN_BOX,'past the floor the map scrolls instead');
  assert.equal(mapBoxWidth(4,0),232,'not laid out yet: the drawn width stays');
  const html=missionMap(rel([slice('a','done'),slice('b','build'),slice('c','review'),slice('d','build')]),ctx);
  for(const i of [0,1,2,3])assert.ok(html.includes(`data-col="${i}"`),`box ${i} carries its place in the row`);});

test('a past moment (a replay) counts the slices where they were then, never today\'s execution view',()=>{
  const today={execution:{complete:4,total:4,working:0,waiting:0,proofUnknown:0,open:false,now:[],waves:[]}};
  const p=missionProgress({...rel([slice('a','done'),slice('b','build'),slice('c','build'),slice('d','build')],today),past:true});
  assert.deepEqual({done:p.done,total:p.total,known:p.known},{done:1,total:4,known:true});
  assert.equal(missionProgress(rel([slice('a','done')],today)).done,4,'the present keeps Core\'s execution view');});

test('a replay counts each slice by where the log puts it then; a slice the log has nothing for yet makes the count Not known, never Planned',()=>{
  const at=(key,past)=>({...slice(key,'build'),past,stage:null});
  const placed=missionProgress({...rel([at('a','proven'),at('b','qa'),at('c','building'),at('d','planned')]),past:true});
  assert.deepEqual({done:placed.done,total:placed.total,known:placed.known},{done:1,total:4,known:true});
  assert.equal(placed.line,'1 Proven · 1 In QA · 1 Building · 1 Planned');
  const notYet=missionProgress({...rel([at('a','proven'),at('b','building'),at('c','unknown')]),past:true});
  assert.equal(notYet.known,false);assert.equal(notYet.done,null);
  assert.ok(progressHtml({...rel([at('a','proven'),at('b','unknown')]),past:true}).includes('Not known yet (2 slices)'));});

test('a slice whose plan can\'t be read makes the count Not known; a slice with no plan yet still counts',()=>{
  const unread=missionProgress(rel([slice('a','done'),{key:'b',title:'b',column:0,deps:[],specWhy:'EACCES'}]));
  assert.equal(unread.known,false);assert.equal(unread.done,null);
  const none=missionProgress(rel([slice('a','done'),{key:'b',title:'b',column:0,deps:[],specWhy:'missing'}]));
  assert.deepEqual({done:none.done,total:none.total,known:none.known},{done:1,total:2,known:true});});

test('the release progress box has its own class, so the work list\'s progress cells (.wk-prog) never style it',()=>{
  for(const html of [progressHtml(rel([slice('a','done'),slice('b','build')])),progressHtml(rel([slice('a','done'),{key:'b',title:'b',column:0,runUnknown:true,deps:[]}]))]){
    assert.match(html,/class="wk-relprog"/);assert.doesNotMatch(html,/class="wk-prog/);}});

test('a page repainted many times (Live, a replay) listens for resize once, and a resize fits the map as last painted',()=>{
  const was=globalThis.addEventListener,added=[];
  globalThis.addEventListener=(type,fn,opts)=>added.push({type,fn,opts});
  try{
    const page=new AbortController(),fitted=[];
    for(const n of [1,2,3])fitOnResize(page.signal,()=>fitted.push(n));
    assert.equal(added.length,1,'one listener for the page');assert.equal(added[0].type,'resize');assert.equal(added[0].opts.signal,page.signal,'it goes when the page does');
    added[0].fn();assert.deepEqual(fitted,[3],'the newest paint is fitted, once');
    fitOnResize(new AbortController().signal,()=>{});assert.equal(added.length,2,'another page has its own');
  }finally{if(was===undefined)delete globalThis.addEventListener;else globalThis.addEventListener=was;}});

test('a slice whose proof can\'t be read (and no Core scope or execution view) is Not known, never Planned; a proof not written yet still counts',()=>{
  const unreadable={key:'u',title:'u',column:0,stage:{key:'unknown'},proofWhy:'EACCES',deps:[]};
  const p=missionProgress(rel([unreadable]));
  assert.equal(p.known,false);assert.equal(p.done,null);assert.equal(p.line,'1 Not known');
  assert.ok(progressHtml(rel([unreadable])).includes('Not known yet (1 slice)'));
  // Core's scope decides when there is one; a missing proof is a slice not proven yet, counted.
  assert.equal(missionProgress(rel([{...unreadable,scope:{total:2,paired:2}}])).done,1);
  assert.equal(missionProgress(rel([{...unreadable,proofWhy:'missing'}])).known,true);});

test('a past moment counts each slice where the log put it then, whatever today\'s plan or proof read says',()=>{
  const then=(past,extra={})=>({key:past,title:past,column:0,stage:{key:'unknown'},past,proofWhy:'EACCES',specWhy:'EACCES',deps:[],...extra});
  const p=missionProgress({...rel([then('building'),then('proven')]),past:true});
  assert.deepEqual({done:p.done,total:p.total,known:p.known,line:p.line},{done:1,total:2,known:true,line:'1 Building · 1 Proven'});
  // A slice the log had nothing for then stays Not known.
  assert.equal(missionProgress({...rel([then('unknown')]),past:true}).known,false);});
