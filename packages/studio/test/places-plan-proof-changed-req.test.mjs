// The changed-requirement view. Invented records, GET-only Core.
import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {handle} from '../server/places/work.mjs';import {parseProof,linkReach,markMissingEvidence,URL_KEEPS_VERDICT} from '../server/places/lib/planproof.mjs';
import {wordDiff} from '../web/places/work/plan.mjs';
import {slicePage,countWords,stageWords,missionMap} from './browser/work-plan-static.mjs';import {technicalSentence,agreedAnswer,olderUnlabelled} from '../web/places/work/plan.mjs';
import {_closeStores,_resetAgents} from '../server/places/lib/context.mjs';
const dirs=[];test.afterEach(()=>{_closeStores();_resetAgents();for(const d of dirs.splice(0))fs.rmSync(d,{recursive:true,force:true});});
const SPEC='---\nid: S.1\n---\n# Slice S.1\n## Requirements\n- R1 Keep the photo for a month.\n  Observable: the photo is still there.\n- R2 Print it.\n  Observable: it prints.\n';
const SLICE='alpha/missions/photos/slices/a/';
const R2='## R2\nVerdict: Proven\nEvidence:\n- notes.md\nHow: printed.\n';
function fixture(proof,extra={}){const root=fs.mkdtempSync(path.join(os.tmpdir(),'reader-changed-req-'));dirs.push(root);
  const files={'alpha/project.yaml':'schema: openrig.project/v0alpha1\nmetadata:\n  id: alpha\n','alpha/missions/photos/mission.yaml':'schema: openrig.mission/v0alpha1\nmetadata:\n  id: M.1\ncomposition:\n  slices:\n    - ref: slices/a/slice.yaml\n',
    [SLICE+'SPEC.md']:SPEC,[SLICE+'PROOF.md']:`# Proof\n${proof}\n${R2}`,[SLICE+'notes.md']:'# Notes\n',[SLICE+'shots/one.png']:'png',...extra};
  for(const[p,s]of Object.entries(files)){fs.mkdirSync(path.dirname(path.join(root,p)),{recursive:true});fs.writeFileSync(path.join(root,p),s);}
  return{cfg:{daemon:'http://invented',dataDir:path.join(root,'.data'),daemonId:'invented-reader-changed',roots:{work:root}}};}
async function get(cfg,q,items={},rows=[]){let body;await handle({method:'GET',url:'http://x/api/places/work/plan?'+q},{},{path:'/plan',viewer:{owner:true,entityId:'maya',name:'Maya',people:[{id:'maya',name:'Maya'},{id:'ana',name:'Ana'}]},cfg,json:(_r,_s,b)=>{body=b;return true;},
  daemon:async p=>{const u=new URL(p,'http://fake');if(u.pathname==='/api/queue/list'){let r=rows;for(const t of u.searchParams.getAll('tag'))r=r.filter(x=>x.tags.includes(t));return{status:200,body:r};}const id=decodeURIComponent(u.pathname.split('/').pop());return items[id]==='down'?{status:503,body:{}}:items[id]?{status:200,body:items[id]}:{status:404,body:{}};}});return body;}
const slice=(cfg,items,rows)=>get(cfg,'project=alpha&mission=photos&slice=a',items,rows);
const ctx={href:(t)=>JSON.stringify(t)};
const rowHtml=(b,id)=>slicePage(b,ctx).match(new RegExp(`<tr id="${id}">.*?</tr>`,'s'))[0];
const text=(h)=>h.replace(/<[^>]*>/g,'').replace(/&#39;/g,"'").replace(/&amp;/g,'&');
const proven=(ev,more='')=>`## R1\nVerdict: Proven\nEvidence:\n${ev.map(e=>`- ${e}`).join('\n')}\nHow: checked on ws01.\n${more}`;
const CHANGE='Change:\n- kind: what\n- was: Keep the photo for a week.\n- to: Keep the photo for a month.\n- why: The owner wants longer.\n';
const changed=(ev,agreed='the owner said so')=>`## R1\nVerdict: Changed\nNow: Proven\nEvidence:\n${ev.map(e=>`- ${e}`).join('\n')}\nHow: checked on ws01.\n${CHANGE}- agreed: ${agreed}\n`;

// ---- the folder link: an evidence path to a folder resolves and opens Files at that folder ----
test('an evidence link to a folder resolves and links the folder; a missing folder or file still reads missing',async()=>{
  const{cfg}=fixture(proven(['shots/','[the shots](shots)','gone/','nothere.md']));const b=await slice(cfg);const r1=b.slice.rows.find(r=>r.id==='R1');
  assert.deepEqual(r1.evidence[0].file,{root:'work',path:SLICE+'shots',dir:true},'a folder with a trailing slash');
  assert.deepEqual(r1.evidence[1].file,{root:'work',path:SLICE+'shots',dir:true},'a Markdown link to a folder');
  assert.equal(r1.evidence[0].missing,undefined);assert.equal(r1.evidence[2].missing,true,'a missing folder');assert.equal(r1.evidence[3].missing,true,'a missing file');
  const h=rowHtml(b,'R1');
  assert.ok(h.includes(`href="${JSON.stringify({file:{root:'work',path:SLICE+'shots',dir:true}}).replace(/"/g,'&quot;')}">shots/</a>`),'Files at that folder, named as a folder');
  assert.ok(text(h).includes('gone (not found)')&&text(h).includes('nothere.md (not found)'));
});
test('a file evidence link still resolves as a file (no folder mark)',async()=>{
  const{cfg}=fixture(proven(['notes.md']));const b=await slice(cfg);assert.deepEqual(b.slice.rows[0].evidence[0].file,{root:'work',path:SLICE+'notes.md'});assert.equal(b.slice.rows[0].status,'proven');});

// ---- the kept verdict ----
test('one missing of two: the recorded verdict stays, with the quiet line and the evidence list; the counts follow it',async()=>{
  const{cfg}=fixture(changed(['notes.md','missing.md']));const b=await slice(cfg);const r1=b.slice.rows.find(r=>r.id==='R1');
  assert.equal(r1.status,'changed-proven');assert.deepEqual(r1.unreachable,['missing.md']);
  assert.equal(b.slice.counts.proven,2);assert.equal(b.slice.counts.notKnown,false);assert.equal(countWords(b.slice,{short:true}),'2 of 2 proven');
  const h=rowHtml(b,'R1'),t=text(h);
  assert.match(h,/>Changed<\/span> <a class="chip ok"[^>]*>Now: Proven<\/a>/,'the recorded verdict, not Not known');
  assert.ok(t.includes("1 linked file can't be opened."));assert.match(h,/color:var\(--wait\)[^>]*>1 linked file can(&#39;|')t be opened\./,'amber');
  const list=/<details class="more"><summary class="sub">Open the evidence list<\/summary>(.*?)<\/details>/s.exec(h);
  assert.ok(list,'Open the evidence list');assert.ok(list[1].includes('notes.md</a>')&&text(list[1]).includes('missing.md (not found)'),'each link, the missing one marked');
  assert.ok(!t.includes('Not known'));
  // The mission map's box follows the kept verdict.
  const m=await get(cfg,'project=alpha&mission=photos');assert.equal(countWords(m.slices[0],{short:true}),'2 of 2 proven');
});
test('two missing beside one readable link: "2 linked files can\'t be opened."',async()=>{
  const{cfg}=fixture(proven(['notes.md','a.md','[b](b.md)']));const b=await slice(cfg);
  assert.equal(b.slice.rows[0].status,'proven');assert.ok(text(rowHtml(b,'R1')).includes("2 linked files can't be opened."));});
test('no file or item reached reads Not known with the reason; URL-only evidence keeps its verdict',async()=>{
  const{cfg:c2}=fixture(proven(['missing.md','gone/']));const b2=await slice(c2);const r1=b2.slice.rows[0];
  assert.equal(r1.status,'unknown');assert.match(r1.why,/missing\.md, gone\//);assert.equal(r1.unreachable,undefined);
  assert.equal(b2.slice.counts.notKnown,true);assert.equal(countWords(b2.slice,{short:true}),'Not known · 1 recorded as proven');
  assert.ok(!text(rowHtml(b2,'R1')).includes("can't be opened"));
  const m=await get(c2,'project=alpha&mission=photos');assert.equal(countWords(m.slices[0],{short:true}),'Not known · 1 recorded as proven');
  const{cfg:c3}=fixture(proven(['https://e.test/run','https://e.test/log']));const b3=await slice(c3);assert.equal(b3.slice.rows[0].status,'proven','URL-only: kept');
  assert.ok(!text(rowHtml(b3,'R1')).includes("can't be opened"));
});
// THE DISPUTED CASE, as it goes today (URL_KEEPS_VERDICT = false): every file/item link failed
// and a URL is linked too, so the verdict reads Not known; the URL is unchecked.
test('disputed case: a URL beside only failed file/item links reads Not known (URL_KEEPS_VERDICT is false)',async()=>{
  assert.equal(URL_KEEPS_VERDICT,false);
  const{cfg}=fixture(proven(['https://e.test/run','missing.md',QID]));const b=await slice(cfg);const r1=b.slice.rows[0];
  assert.equal(r1.status,'unknown');assert.match(r1.why,/missing\.md, a linked item/);assert.ok(!r1.why.includes(QID));
  assert.deepEqual(markMissingEvidence([{status:'proven',how:'h',evidence:[{kind:'url',ref:'https://e.test'},{kind:'path',ref:'m.md',missing:true}]}])[0].status,'unknown');
});
test('linkReach: a resolved file or found item is reached; a missing file, a not-found or unanswerable item is not; a URL is unchecked',()=>{
  assert.equal(linkReach({kind:'path',ref:'a.md',file:{root:'w',path:'a.md'}}),'reached');assert.equal(linkReach({kind:'path',ref:'a.md',missing:true}),'not-reached');
  assert.equal(linkReach({kind:'item',ref:QID}),'reached');assert.equal(linkReach({kind:'item',ref:QID,missing:true}),'not-reached');assert.equal(linkReach({kind:'item',ref:QID,unchecked:true}),'not-reached');
  assert.equal(linkReach({kind:'url',ref:'https://e.test'}),'unchecked');assert.equal(linkReach({label:'x',ref:'https://e.test',url:'https://e.test'}),'unchecked');
  assert.equal(linkReach({label:'x',ref:QID,item:QID}),'reached');assert.equal(linkReach({kind:'text',label:'prose'}),null);
});
test('an item Core finds is reached evidence (verdict kept, missing file named); one Core doesn\'t find, alone, is Not known and marked like a missing file',async()=>{
  const found={[QID]:{qitemId:QID,state:'done',sourceSession:'lead@team',summary:'The QA pass',tags:[]}};
  const{cfg}=fixture(proven([`[the QA pass](${QID})`,'missing.md']));const b=await slice(cfg,found);
  assert.equal(b.slice.rows[0].status,'proven');assert.deepEqual(b.slice.rows[0].unreachable,['missing.md']);assert.ok(text(rowHtml(b,'R1')).includes("1 linked file can't be opened."));
  const nf=await slice(cfg,{});const r=nf.slice.rows[0];
  assert.equal(r.status,'unknown','not found + missing file: nothing reached');assert.match(r.why,/the QA pass, missing\.md/);
  assert.ok(text(rowHtml(nf,'R1')).includes('the QA pass (not found)'),'marked like a missing file');
  const{cfg:c2}=fixture(proven([QID]));const only=await slice(c2,{});assert.equal(only.slice.rows[0].status,'unknown','the only link, not found');
  assert.ok(!only.slice.rows[0].why.includes(QID),'never the id');
  const down=await slice(c2,{[QID]:'down'});assert.equal(down.slice.rows[0].status,'unknown','Core can\'t be asked: not reached');
  assert.ok(text(rowHtml(down,'R1')).includes("(can't check right now)"));
  const ok=await slice(c2,found);assert.equal(ok.slice.rows[0].status,'proven');
  const{cfg:c3}=fixture(proven(['notes.md',QID]));const two=await slice(c3,{});assert.equal(two.slice.rows[0].status,'proven');assert.deepEqual(two.slice.rows[0].unreachable,['a linked item'],'counted in the can\'t-be-opened number, never by its id');
});

// ---- "Lines the reader doesn't recognise" ----
test('unrecognised R-section lines are kept verbatim, in order, after the known fields, escaped',()=>{
  const p=parseProof('# P\n## R1\nVerdict: Proven\nOriginal promise evidence (2026-11-16, kept as recorded): see the run.\nEvidence:\n- notes.md\nnot a bullet <b>x</b>\nHow: ok.\n  a second How line\nwas: out of its place\n- a loose bullet\n');
  assert.deepEqual(p.sections.R1.asWritten,['Original promise evidence (2026-11-16, kept as recorded): see the run.','not a bullet <b>x</b>','  a second How line','was: out of its place','- a loose bullet']);
  assert.deepEqual(p.sections.R1.evidence,['notes.md']);assert.equal(p.sections.R1.how,'ok.');
});
test('As written shows on the page after the recognised fields, escaped, and a section with none shows nothing',async()=>{
  const{cfg}=fixture(proven(['notes.md'],'Original promise evidence (2026-11-16, kept as recorded): <img src=x onerror=alert(1)>\nSecond line.\n'));
  const b=await slice(cfg);const h=rowHtml(b,'R1');
  assert.deepEqual(b.slice.rows[0].asWritten,['Original promise evidence (2026-11-16, kept as recorded): <img src=x onerror=alert(1)>','Second line.']);
  const at=h.indexOf('<span class="lab" style="display:block;margin-top:6px">Also in the record</span><span class="sub" style="white-space:pre-wrap">Original promise evidence (2026-11-16, kept as recorded): &lt;img src=x onerror=alert(1)&gt;</span><span class="sub" style="white-space:pre-wrap">Second line.</span>');
  assert.ok(at>0,'one line per recorded line, escaped');assert.ok(!h.includes('wk-raw'),'prose, not a mono block');assert.ok(at>h.indexOf('checked on ws01.'),'after the recognised fields');assert.ok(!h.includes('<img'));
  assert.ok(!rowHtml(b,'R2').includes('Also in the record'));assert.ok(!rowHtml(b,'R1').includes('As written'),'the heading is Also in the record');
});

// ---- what changed ----
test('wordDiff: removed then added words, runs merged, exact words; null past its bound',()=>{
  assert.deepEqual(wordDiff('Keep the photo for a week.','Keep the photo for a month.'),[{op:'same',text:'Keep the photo for a'},{op:'del',text:'week.'},{op:'add',text:'month.'}]);
  assert.deepEqual(wordDiff('a b c','a x y c'),[{op:'same',text:'a'},{op:'del',text:'b'},{op:'add',text:'x y'},{op:'same',text:'c'}]);
  assert.deepEqual(wordDiff('same words','same  words'),[{op:'same',text:'same words'}],'whitespace only is no change');
  assert.deepEqual(wordDiff('','new'),[{op:'add',text:'new'}]);assert.deepEqual(wordDiff('Old',''),[{op:'del',text:'Old'}]);
  assert.deepEqual(wordDiff('Photo','photo'),[{op:'del',text:'Photo'},{op:'add',text:'photo'}],'exact, not normalised');
  assert.equal(wordDiff('a '.repeat(600),'b '.repeat(600)),null);
});
test('What changed leads with the diff; Was and Now sit under Show the whole promise; a long same stretch reads …',async()=>{
  const{cfg}=fixture(changed(['notes.md']));const b=await slice(cfg);const h=rowHtml(b,'R1');
  assert.match(h,/<span style="display:block">What changed: Keep the photo for a <del style="color:var\(--muted\)">week\.<\/del> <ins style="text-decoration:underline;text-decoration-color:var\(--accent\)[^"]*">month\.<\/ins><\/span>/);
  assert.match(h,/<details class="more"><summary class="sub">Show the whole promise<\/summary><span class="sub">Was: Keep the photo for a week\.<\/span><span class="sub">Now: Keep the photo for a month\.<\/span><\/details>/);
  assert.ok(!h.includes('Changed to:'));
  const long=(w)=>`One two three four five six seven eight nine ten ${w} eleven twelve thirteen fourteen fifteen sixteen.`;
  const{cfg:c2}=fixture(changed(['notes.md']).replace('- was: Keep the photo for a week.',`- was: ${long('alpha')}`).replace('- to: Keep the photo for a month.',`- to: ${long('beta')}`));
  assert.ok(text(rowHtml(await slice(c2),'R1')).includes('What changed: … seven eight nine ten alpha beta eleven twelve thirteen fourteen fifteen sixteen.'));
});
test('a recorded one-line summary: is the What changed line instead of the diff',async()=>{
  const{cfg}=fixture(changed(['notes.md']).replace('- why:','- summary: A month, not a week.\n- why:'));const b=await slice(cfg);const h=rowHtml(b,'R1');
  assert.equal(b.slice.rows[0].change.summary,'A month, not a week.');assert.ok(h.includes('<span style="display:block">What changed: A month, not a week.</span>'));assert.ok(!h.includes('<ins'));
  assert.ok(h.includes('Show the whole promise'));
});

// ---- Details for checking ----
test('the expander reads Details for checking, Against inside it in the mono style',async()=>{
  const{cfg}=fixture(proven(['notes.md'],'Against: build 4f2a9c1\n'));const h=rowHtml(await slice(cfg),'R1');
  assert.match(h,/<details class="more"><summary class="sub">Details for checking<\/summary><span class="sub" style="font-family:var\(--mono\)">Against: build 4f2a9c1<\/span><\/details>/);
  assert.ok(!h.includes('>More<'));
});

// ---- Agreed ----
const QID='qitem-20261120120000-0000000000000001';
const request=(source,extra={})=>({[QID]:{qitemId:QID,state:'done',sourceSession:source,destinationSession:'lead@team',summary:'Keep photos for a month',tags:['project:alpha'],tsCreated:'2026-11-20T12:00:00Z',tsUpdated:'2026-11-20T12:00:00Z',...extra}});
test('Agreed citing a person\'s request names them: "Maya asked for it on 20 Nov →", linked, never the raw id; never "the owner"',async()=>{
  const{cfg}=fixture(changed(['notes.md'],`the owner's request ${QID}`));const b=await slice(cfg,request('maya@external'));
  const h=rowHtml(b,'R1');
  assert.ok(h.includes(`Agreed: <a class="or-link" href="${JSON.stringify({item:QID}).replace(/"/g,'&quot;')}">Maya asked for it on 20 Nov →</a>`),h);
  assert.ok(!text(h).includes(QID),'no raw queue id in the words');
  const idDate=await slice(cfg,request('maya@external',{tsCreated:undefined}));assert.ok(text(rowHtml(idDate,'R1')).includes('Agreed: Maya asked for it on 20 Nov →'),'no tsCreated: the day in its id');
  assert.equal(at(await slice(cfg,request('ana@external'))),'Agreed: Ana asked for it on 20 Nov →','another person, by name');
  assert.equal(at(await slice(cfg,request('zed@external'))),'Agreed: Someone asked for it on 20 Nov →','a person with no recorded name');
  const agent=await slice(cfg,request('lead@team'));assert.ok(text(rowHtml(agent,'R1')).includes('Agreed: Keep photos for a month →'),'an agent\'s request is named by its title');
});

// ---- follow-ups ----
const NODATE='qitem-legacyrequest42';
const at=(b)=>text(rowHtml(b,'R1')).match(/Agreed: [^\n]*?→/)?.[0];
test('Agreed: an unreadable request reads "the request from <day>" (the day in its id), linked; never the id or "item"',async()=>{
  const{cfg}=fixture(changed(['notes.md'],`the owner's request ${QID}`));const u=await slice(cfg,{});const h=rowHtml(u,'R1');
  assert.equal(at(u),'Agreed: the request from 20 Nov →');assert.ok(h.includes(`href="${JSON.stringify({item:QID}).replace(/"/g,'&quot;')}">the request from 20 Nov →</a>`));
  assert.ok(!text(h).includes(QID)&&!/\bitem\b/.test(text(h).match(/Agreed:[^\n]*/)[0]));
  const{cfg:c2}=fixture(changed(['notes.md'],`see ${NODATE}`));assert.equal(at(await slice(c2,{})),'Agreed: the request →','no date anywhere: no invented one');
});
test('Agreed: a placeholder title (empty, "request", "owner request", the id) reads "the request from <day>", tsCreated first',async()=>{
  const{cfg}=fixture(changed(['notes.md'],`asked in ${QID}`));
  for(const summary of ['request','Owner request.','The request',QID,'  '])
    assert.equal(at(await slice(cfg,request('lead@team',{summary,tsCreated:'2026-11-21T12:00:00Z'}))),'Agreed: the request from 21 Nov →',JSON.stringify(summary));
  assert.equal(at(await slice(cfg,request('lead@team',{summary:'request',tsCreated:undefined}))),'Agreed: the request from 20 Nov →','else the day in its id');
  assert.equal(at(await slice(cfg,request('lead@team',{summary:'Owner request for longer photos'}))),'Agreed: Owner request for longer photos →','a real title stays');
  assert.equal(at(await slice(cfg,request('maya@external',{summary:'request'}))),'Agreed: Maya asked for it on 20 Nov →','the person-sent words stay');
});
test('As written renders inline Markdown: links resolve like evidence (file, folder, missing), **bold**, `code` literal; never a field',async()=>{
  const lines='Original promise evidence (2026-11-16, kept as recorded): [Before](notes.md) and [after](shots/), [gone](gone.md).\n**Kept** as `[x](y) **not bold**` <b>raw</b>\nVerdict-ish: Proven, not a field\n';
  const{cfg}=fixture(proven(['notes.md'],lines));const b=await slice(cfg);const r1=b.slice.rows[0];const h=rowHtml(b,'R1');
  assert.equal(r1.asWritten.length,3);assert.equal(r1.status,'proven');assert.equal(r1.unreachable,undefined,'an As-written link never counts as evidence');
  const q=(o)=>JSON.stringify(o).replace(/"/g,'&quot;');
  assert.ok(h.includes(`<a class="or-link" href="${q({file:{root:'work',path:SLICE+'notes.md'}})}">Before</a> and <a class="or-link" href="${q({file:{root:'work',path:SLICE+'shots',dir:true}})}">after</a>, gone (gone.md).`),h);
  assert.ok(h.includes('<b style="font-weight:500">Kept</b> as <code>[x](y) **not bold**</code> &lt;b&gt;raw&lt;/b&gt;'));
  assert.ok(text(h).includes('Verdict-ish: Proven, not a field'));assert.ok(!h.includes('[Before]('));
});

// ---- a wrapped change value continues its field ----
test('a wrapped why: continues the change field and is not As written; a blank line ends it',()=>{
  const p=parseProof('## R1\nVerdict: Changed\nChange:\n  kind: what\n  was: A week.\n  to: A month.\n  why: The owner saw photos vanish\n    after a week, and asked for longer.\n  agreed: Maya\nNow: Proven\nEvidence:\n- notes.md\nHow: ok.\n');
  assert.equal(p.sections.R1.change.why,'The owner saw photos vanish after a week, and asked for longer.');assert.deepEqual(p.sections.R1.asWritten,[]);
  const q=parseProof('## R1\nVerdict: Changed\nChange:\n  kind: what\n  was: A week.\n  to: A month.\n  why: Longer.\n\nA loose note after the change.\nNow: Proven\n');
  assert.equal(q.sections.R1.change.why,'Longer.');assert.deepEqual(q.sections.R1.asWritten,['A loose note after the change.']);
});

// ---- one what-change plus how-changes is valid (invented words) ----
const R3=(second)=>`## R1\nTitle: Keep the photo for a month\nVerdict: Changed\nChange:\n  kind: what\n  was: Keep the photo for a week.\n  to: Keep the photo for a month.\n  why: The owner wants longer.\n  agreed: Owner request ${QID}, 2026-11-20.\n${second}Now: Proven\nEvidence:\n- notes.md\nHow: checked on ws01.\n`;
test('a what-change plus a how-change reads Changed · Now: Proven, both shown; the how-change decides nothing',async()=>{
  const{cfg}=fixture(R3('Change:\n  kind: how\n  was: Print view line: "A4 portrait."\n  to: Print view line: "Choose A4 and portrait in the dialog."\n  why: The browser kept Letter.\n'));
  const b=await slice(cfg);const r1=b.slice.rows[0];
  assert.equal(r1.status,'changed-proven');assert.equal(r1.change.kind,'what');assert.equal(r1.howChanges.length,1);assert.equal(r1.howChanges[0].why,'The browser kept Letter.');
  assert.equal(b.slice.counts.proven,2);
  const h=text(rowHtml(b,'R1'));
  assert.ok(h.includes('Changed what you get')&&h.includes('What changed: Keep the photo for a week. month.'),h);
  assert.ok(h.includes("Changed how it's done")&&h.includes('The browser kept Letter.')&&h.includes('Recorded; not a decision for you.'),h);
  assert.ok(h.indexOf("Changed how it's done")>h.indexOf('Changed what you get'),'under the what-change');
  const{cfg:c2}=fixture(R3('Change:\n  kind: how\n  why: a\nChange:\n  kind: how\n  why: b\n'));assert.equal((await slice(c2)).slice.rows[0].howChanges.length,2,'any number of how-changes');
});
test('two what-changes, or a Change without its kind among several, read Not known with every record shown',async()=>{
  const{cfg}=fixture(R3('Change:\n  kind: what\n  was: Keep it a day.\n  to: Keep it forever.\n  why: c\n'));const b=await slice(cfg);
  assert.equal(b.slice.rows[0].status,'unknown');assert.match(b.slice.rows[0].why,/more than one Change record for what you get/);
  const h=rowHtml(b,'R1');assert.ok(h.includes('Keep it forever.')&&h.includes('Keep the photo for a month.'),'both shown');
  const{cfg:c2}=fixture(R3('Change:\n  was: x\n  why: c\n'));const b2=await slice(c2);
  assert.equal(b2.slice.rows[0].status,'unknown');assert.match(b2.slice.rows[0].why,/doesn't say whether it changes what or how/);
  const{cfg:c3}=fixture('## R1\nVerdict: Changed\nChange:\n  was: x\n  to: y\n  why: z\n  agreed: Maya\nNow: Proven\nEvidence:\n- notes.md\nHow: ok.\n');
  assert.equal((await slice(c3)).slice.rows[0].status,'unknown','a single Change without its kind');
});

// Keep Studio light on the daemon: the items a section cites are read together, each once, not one after another.
test('cited evidence items are read in parallel, once each', async () => {
  const A = 'qitem-20261120120000-aaaaaaaaaaaaaaaa', B = 'qitem-20261120120001-bbbbbbbbbbbbbbbb';
  const {cfg} = fixture(proven([A, B, A]));
  let inflight = 0, most = 0; const reads = [];
  const row = (id) => ({qitemId: id, state: 'done', sourceSession: 'lead@team', destinationSession: 'maya@external', summary: 'An item', tags: [], tsCreated: '2026-11-20T12:00:00Z'});
  let body;
  await handle({method: 'GET', url: 'http://x/api/places/work/plan?project=alpha&mission=photos&slice=a'}, {}, {path: '/plan', viewer: {owner: true, entityId: 'maya', name: 'Maya'}, cfg,
    json: (_r, _s, b) => { body = b; return true; },
    daemon: async (p) => { const u = new URL(p, 'http://fake'); if (u.pathname === '/api/queue/list') return {status: 200, body: []};
      const id = decodeURIComponent(u.pathname.split('/').pop()); reads.push(id); inflight++; most = Math.max(most, inflight);
      await new Promise((r) => setTimeout(r, 30)); inflight--; return {status: 200, body: row(id)}; }});
  assert.equal(body.ok, true);
  assert.deepEqual(reads.filter((x) => x === A || x === B).sort(), [A, B], 'each cited item read once');
  assert.ok(most >= 2, `the reads overlapped (most in flight: ${most})`);
  assert.equal(body.slice.rows.find((r) => r.id === 'R1').status, 'proven');
});

// 'problems' was struck and 'problems,' added back; a kept word with new punctuation after it is the same word.
test('the word diff keeps a word whose following punctuation changed', () => {
  const ops = wordDiff('Fix proven problems without changing what it offers.', 'Fix proven problems, and show how many are loading.');
  assert.deepEqual(ops, [{op: 'same', text: 'Fix proven problems,'}, {op: 'del', text: 'without changing what it offers.'}, {op: 'add', text: 'and show how many are loading.'}]);
  assert.deepEqual(wordDiff('Keep it.', 'Keep it'), [{op: 'same', text: 'Keep it'}], 'punctuation alone is not a change in words');
});

// ---- 'Not known (promise view)' ----
const ROW=(n,tags,state='done')=>({qitemId:`qitem-20261118000000-${String(n).padStart(16,'0')}`,summary:`Invented ${n}`,state,tags,destinationSession:'impl@team',sourceSession:'lead@team',tsUpdated:'2026-11-18T00:00:00Z'});
const LABELLED=ROW(1,['project:alpha','mission:M.1','slice:S.1']),UNTAGGED=ROW(2,['mission:M.1','slice:S.1']),OTHER=ROW(3,['project:beta','mission:M.1','slice:S.1'],'in-progress');
test('a known proof count with an unlabelled row: the count shows, the gap is said smaller, the stage is not Not known and not Done',async()=>{
  const{cfg}=fixture(changed(['notes.md']));const b=await slice(cfg,{},[LABELLED,UNTAGGED,OTHER]);const s=b.slice;
  assert.equal(s.counts.notKnown,false);assert.equal(countWords(s),'2 of 2 proven · 1 changed','no (of N originally) when it is the same count');
  assert.notEqual(s.stage.key,'unknown');assert.notEqual(s.stage.key,'done','Done stays unestablished');assert.equal(s.stage.labelGap,1);assert.equal(s.unlabelled,1);
  assert.equal(stageWords(s),'Proven','a label gap alone reads Proven, not Proving or Done');
  const h=slicePage(b,ctx);assert.ok(text(h).includes("1 work item here isn't labelled with this project, so Studio can't mark the slice done yet."));
  assert.ok(!text(h).includes("can't tell whether the work is finished"));
  // The binding rule stands: the unlabelled row isn't the slice's work (listed as possibly related); another project's row never binds.
  assert.deepEqual(s.items.map(i=>i.id),[LABELLED.qitemId]);assert.ok(b.mayBeRelated.some(x=>x.id===UNTAGGED.qitemId&&x.noProject));
  assert.ok(!s.items.some(i=>i.id===OTHER.qitemId)&&!b.mayBeRelated.some(x=>x.id===OTHER.qitemId));
  const two=await slice(cfg,{},[LABELLED,UNTAGGED,ROW(4,['mission:M.1','slice:S.1'])]);assert.ok(text(slicePage(two,ctx)).includes("2 work items here aren't labelled with this project, so Studio can't mark the slice done yet."));
  // The mission card: the counts, plus a quiet older-items line, never Not known for this alone.
  const m=await get(cfg,'project=alpha&mission=photos',{},[LABELLED,UNTAGGED]);const box=text(missionMap(m,ctx));
  assert.ok(box.includes('2 of 2 proven')&&box.includes("1 older item isn't labelled")&&!box.includes('Not known'),box);
  assert.equal(olderUnlabelled(3),"3 older items aren't labelled");
});
test('without the unlabelled row the same slice is Done; with unknown proof it stays Not known for the proof, not the label',async()=>{
  const{cfg}=fixture(changed(['notes.md']));const b=await slice(cfg,{},[LABELLED]);assert.equal(b.slice.stage.key,'done');assert.equal(b.slice.unlabelled,undefined);
  const{cfg:c2}=fixture(proven(['missing.md']));const u=await slice(c2,{},[LABELLED,UNTAGGED]);
  assert.equal(u.slice.stage.key,'unknown');assert.match(u.slice.stage.why,/missing\.md/);assert.ok(!/labelled/.test(u.slice.stage.why));
});
test('a how-change shows its person-readable reason; request, commit and build ids sit under Details for checking',async()=>{
  const why='The old line named A4 only. The new words say which settings to choose. Commit 09b283e, from network request qitem-net-00000000000000000008, 2026-11-20; served since 2026-11-20 13:24Z as part of build IiEz4Iy_puvVVgp3V4zw2.';
  const{cfg}=fixture(R3(`Change:\n  kind: how\n  was: Print line one.\n  to: Print line two.\n  why: ${why}\n`));const h=rowHtml(await slice(cfg),'R1');
  const det=/<span class="lab" style="color:var\(--muted\)">Changed how it's done<\/span>(.*?)<details class="more"><summary class="sub">Details for checking<\/summary>(.*?)<\/details>/s.exec(h);
  assert.ok(det,h);assert.equal(text(det[1]),'The old line named A4 only. The new words say which settings to choose.Recorded; not a decision for you.');
  assert.ok(!/qitem-net|09b283e|IiEz4Iy/.test(det[1]),'no ids in the main view');
  assert.ok(det[2].includes('Was: Print line one.')&&det[2].includes('Changed to: Print line two.')&&det[2].includes('style="font-family:var(--mono)">Commit 09b283e, from network request qitem-net-00000000000000000008'));
  assert.ok(technicalSentence('Built as build IiEz4Iy_puvVVgp3V4zw2.')&&technicalSentence('See qitem-20261120122200-0000000000000009.')&&technicalSentence('Commit 09b283e.'));
  assert.ok(!technicalSentence('The browser kept a Letter setting.')&&!technicalSentence('Copy only: the A4 layout is unchanged.')&&!technicalSentence('It was added on 2026-11-20.'));
});
test('Agreed names only what the record names: an agent request with a human answer, without one, and a person-sent request',async()=>{
  const{cfg}=fixture(changed(['notes.md'],`asked in ${QID}`));
  const answered=request('lead@team',{answers:[{by:'lead@team',text:'agent note',at:'2026-11-20T13:00:00Z'},{by:'ana@external',text:'Yes',at:'2026-11-21T09:00:00Z'}]});
  assert.equal(at(await slice(cfg,answered)),'Agreed: Keep photos for a month, answered by Ana on 21 Nov →');
  assert.equal(at(await slice(cfg,request('lead@team',{summary:'request',answers:[{by:'ana@external',at:'2026-11-21T09:00:00Z'}]}))),'Agreed: the request from 20 Nov, answered by Ana on 21 Nov →');
  assert.equal(at(await slice(cfg,request('lead@team',{answers:[{by:'lead@team',text:'agent only',at:'2026-11-21T09:00:00Z'}]}))),'Agreed: Keep photos for a month →','an agent\'s answer names no one');
  const plain=at(await slice(cfg,request('lead@team')));assert.equal(plain,'Agreed: Keep photos for a month →');
  assert.ok(!/Maya|Ana|Someone|owner/.test(plain),'an agent-sourced request never shows a person\'s name, even with Maya viewing');
  assert.equal(at(await slice(cfg,request('maya@external',{answers:[{by:'ana@external',at:'2026-11-21T09:00:00Z'}]}))),'Agreed: Maya asked for it on 20 Nov →','person-sent keeps its words');
  assert.equal(agreedAnswer({byPerson:false,answeredBy:null,answeredAt:null}),', answered by someone');
});
