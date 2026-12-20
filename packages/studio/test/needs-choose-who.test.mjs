// Needs you said "Choose who you are to see what's waiting on you." with nothing to click, and the
// tour's first step leads there. It now lists the people as buttons the shell already handles (data-person, as in the You menu).
import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {handle as needs} from '../server/places/needs.mjs';import {_closeStores,_resetAgents} from '../server/places/lib/context.mjs';
const dirs=[];test.afterEach(()=>{_closeStores();_resetAgents();for(const d of dirs.splice(0))fs.rmSync(d,{recursive:true,force:true});});
const WEB=fs.readFileSync(new URL('../web/places/needs/index.mjs',import.meta.url),'utf8'),SHELL=fs.readFileSync(new URL('../web/shell/app.mjs',import.meta.url),'utf8');
test('with no person resolved, the items read is the team\'s list, never a "pick your name" dead end',async()=>{
  const x=fs.mkdtempSync(path.join(os.tmpdir(),'choose-'));dirs.push(x);
  const d=async(p)=>{const u=new URL(p,'http://d');if(u.pathname==='/api/team-operations/capabilities')return{status:200,body:{capabilities:{'needs-me.read':'supported'}}};
    if(u.pathname==='/api/attention')return{status:200,body:{readAt:'x',items:[],sources:[{source:'queue',state:'available'}]}};
    if(u.pathname==='/api/queue/list')return{status:200,body:[]};return{status:404,body:null};};
  let body;await needs({method:'GET',url:'http://x/api/places/needs/items'},{},{path:'items',viewer:{owner:false,people:[{id:'maya',name:'Maya'},{id:'sam',name:'Sam'}]},daemon:d,
    cfg:{daemon:`http://f-${path.basename(x)}`,dataDir:path.join(x,'data'),daemonId:'d-choose',roots:{work:x}},json:(_r,_s,b)=>{body=b;return true;}});
  assert.equal(body.known,true);assert.equal(body.chooseWho,undefined);assert.equal(body.everyone,true,'the team\'s list, with the picker as a view');
  assert.deepEqual(body.people.map((p)=>p.id),['maya','sam']);assert.equal(body.canAnswer,true);
});
test('the page has no "choose who you are" dead end: the team list\'s picker is the shell\'s own data-person choice',()=>{
  assert.ok(!WEB.includes('d.chooseWho'),'nothing waits on a pick');
  assert.ok(WEB.includes('data-person=${p.id}'),'the team view offers the people to view as');
  assert.ok(SHELL.includes('if (t.dataset.person || t.dataset.personDefault) {')&&SHELL.includes('api("/api/studio/person", { method: "POST"'),'the shell handles data-person anywhere in the app');
});
