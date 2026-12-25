// A good inventory response does not make failed per-rig activity reads complete.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHost } from "../server/host.mjs";

for (const shared of [false, true]) test(`failed activity after a good read is partial: ${shared ? "shared discovery" : "per-rig Core nodes"}`, async t => {
  let clock = Date.parse("2026-12-08T15:00:00Z"), failed = false;
  const node = {logicalId:"x.lead",canonicalSessionName:"lead@team",runtime:"codex",startupStatus:"ready",label:null,activityState:{display:"idle"}};
  const cfg = {port:0,daemon:"http://daemon.invalid",bearer:"",workspace:"Northwind",lead:"lead@team",customer:null,owner:{name:"Maya"},writes:false,appsRoot:null,roots:{},origins:[],dataDir:null,agentRigs:"all"};
  const chat = {handle:async(_req,verb)=>verb==="roster"?[200,{groups:[{rig:"team",agents:[{key:"k-lead",seat:"lead@team",runtime:"codex",logicalId:"x.lead",available:true,conversation:"c",state:"running",activity:{state:"idle",at:"2026-12-08T15:00:00Z"}}]}]}]:[404,{}]};
  if(shared) chat.discovery=()=>({at:clock,rigs:[{rigName:"team",rigId:"r-team",nodes:failed?null:[node]}]});
  const fetchImpl=async url=>{
    const path=new URL(String(url)).pathname;
    if(path==="/api/rigs/r-team/nodes"&&failed)return new Response("{}",{status:503});
    const body={"/api/ps":[{rigName:"team",rigId:"r-team"}],"/api/rigs/r-team/nodes":[node],"/api/team-operations/capabilities":{capabilities:{"needs-me.read":"supported"}},"/api/attention":{items:[],sources:[{source:"queue",state:"complete"}]}}[path];
    return new Response(JSON.stringify(body??{}),{status:body?200:404});
  };
  const handler=await createHost(cfg,{boxChat:chat,now:()=>clock,fetchImpl});
  const server=http.createServer(handler);await new Promise(r=>server.listen(0,"127.0.0.1",r));t.after(()=>server.close());cfg.port=server.address().port;
  const get=async p=>(await fetch(`http://127.0.0.1:${cfg.port}${p}`)).json();
  assert.deepEqual(await get("/api/places/needs/badge"),{count:0},"known idle before the failed read");
  failed=true;clock+=245000;
  const badge=await get("/api/places/needs/badge");
  assert.equal(badge.partial,true,`the activity is unread, not certainly idle: ${JSON.stringify(badge)}`);
  assert.equal((await get("/api/studio/agents")).activityUnread,true);
  failed=false;clock+=245000;
  assert.deepEqual(await get("/api/places/needs/badge"),{count:0},"a later complete activity read clears partial");
});
