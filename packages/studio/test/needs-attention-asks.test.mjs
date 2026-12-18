// Core adds /api/attention?kind=action (only the queue's asks and parks, the same shape and 'asked' rule,
// the view resolved first). Needs you asks for it; a Core without it ignores the parameter. The read names no view: it's the whole team's
// asks, each with its recipient (the pick is a view of the list, never a filter on the read). Invented daemon; run on a test lane.
import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {handle as needs} from '../server/places/needs.mjs';import {_closeStores,_resetAgents} from '../server/places/lib/context.mjs';
const dirs=[];test.afterEach(()=>{_closeStores();_resetAgents();for(const d of dirs.splice(0))fs.rmSync(d,{recursive:true,force:true});});
test('Needs you asks Core for the asks only (kind=action) and reads only the queue source',async()=>{
  const asked=[];const d=async(p)=>{const u=new URL(p,'http://d');
    if(u.pathname==='/api/team-operations/capabilities')return{status:200,body:{capabilities:{'needs-me.read':'supported'}}};
    if(u.pathname==='/api/attention'){asked.push(u.searchParams);return{status:200,body:{readAt:'x',perspective:{basis:'chosen-here'},items:[],
      sources:[{source:'queue',state:'available'},{source:'proofs',state:'partial',detail:'skipped by kind=action'}]}};}
    if(u.pathname==='/api/queue/list')return{status:200,body:[]};return{status:404,body:null};};
  const x=fs.mkdtempSync(path.join(os.tmpdir(),'needs-asks-'));dirs.push(x);
  let body;await needs({method:'GET',url:'http://x/api/places/needs/items'},{},{path:'items',viewer:{owner:true,entityId:'maya'},daemon:d,
    cfg:{daemon:`http://f-${path.basename(x)}`,dataDir:path.join(x,'data'),daemonId:'d-asks',roots:{work:x}},json:(_r,_s,b)=>{body=b;return true;}});
  assert.equal(asked[0].get('kind'),'action');assert.equal(asked[0].get('view'),null,'one read of every person\'s asks, never one person\'s');
  assert.equal(body.known,true);assert.equal(body.partial,null,'a skipped non-queue leg never makes Needs you look incomplete');
});
