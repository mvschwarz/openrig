// Regression: a human request reached a banner-only native conversation before its first sign-in.
import test from 'node:test';import assert from 'node:assert/strict';import http from 'node:http';
import {createHost} from '../server/host.mjs';
for(const [state,refused,readFails] of [['running',false,false],['exited',false,false],['exited',true,false],['running',false,true]]) {
 test(`sign-in keeps a person's banner-only request: ${state}, resume ${refused?'refused':'allowed'}, read ${readFails?'failed':'complete'}`,async t=>{
  const seat='lead@team',writes=[],sends=[];
  const cfg={port:0,daemon:'http://core.invalid',sdkRuntime:'http://sdk.invalid',workspace:'QA',lead:seat,customer:'owner@team',owner:{name:'Owner'},origins:[],writes:true,appsRoot:null,roots:{},dataDir:null,tokenWaitMs:1,tokenPollMs:1};
  const response=(body,status=200)=>new Response(JSON.stringify(body),{status});
  const fetchImpl=async(url,init={})=>{
   const u=new URL(url);if(u.origin===cfg.sdkRuntime)return response({current:{claude:{signedIn:true,since:'2026-12-06T14:00:00Z'}}});
   if(u.pathname==='/api/ps')return response([{rigId:'team'}]);
   if(u.pathname==='/api/rigs/team/nodes')return response([{canonicalSessionName:seat,runtime:'claude-code',logicalId:'workshop.lead',nodeKind:'agent',sessionStatus:state,startupStatus:'attention_required',latestError:'Claude cannot continue until the user logs in.',startupCompletedAt:null}]);
   if(init.method==='POST')writes.push({path:u.pathname,body:JSON.parse(init.body||'{}')});
   if(u.pathname.startsWith('/api/seat/stop/'))return response({code:'already_stopped'},409);
   if(u.pathname==='/api/rigs/team/nodes/workshop.lead/launch')return response(refused?{ok:false,code:'unresumable'}:{ok:true},refused?409:200);
   return response({},404);
  };
  const chat={handle:async(req,verb,body)=>{
   if(verb==='roster')return[200,{groups:[{agents:[{key:'lead-key',seat,runtime:'claude-code',logicalId:'workshop.lead',available:state==='running',conversation:'original-conversation',state}]}]}];
   if(req?.method==='POST'){sends.push(body);return[200,{delivery:'delivered'}];}
   await new Promise(r=>setTimeout(r,10));
   if(readFails)return[503,{why:'read failed'}];
   return[200,{messages:[{from:'user',text:'Make the tea room checklist and wait for my choice.',at:'t1'},...Array.from({length:25},(_,i)=>({from:'agent',text:'Not logged in · Please run /login',at:'t'+(i+2)}))]}];
  }};
  const h=await createHost(cfg,{fetchImpl,boxChat:chat,accessGate:null}),server=http.createServer(h);
  await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>server.close());cfg.port=server.address().port;
  const origin=`http://127.0.0.1:${cfg.port}`;
  const post=async()=>{const r=await fetch(origin+'/api/studio/agents/after-sign-in',{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({provider:'claude'})});assert.equal(r.status,200);return r.json();};
  await Promise.all([post(),post()]);
  assert.equal(writes.filter(x=>x.path.includes('/api/seat/launch/')).length,0,'never a fresh seat launch that discards the request');
  assert.equal(writes.filter(x=>x.path.endsWith('/nodes/workshop.lead/launch')).length,state==='running'||readFails?0:1,'default native resume only for a stopped seat, once');
  assert.equal(sends.length,refused||readFails?0:1,'one wake, never after a refused resume');
  if(sends.length){assert.equal(sends[0].conversation,'original-conversation');assert.equal(sends[0].text,'Claude is signed in now (on Accounts). Please carry on.');assert.ok(!sends[0].text.includes('tea room'),'the original request is not resent');}
 });
}
