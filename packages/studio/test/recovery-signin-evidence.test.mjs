// A fresh machine: Claude's provider_auth_error occurs even when it never had credentials.
import test from 'node:test';
import assert from 'node:assert/strict';
import { aboutOf, signinCurrent } from '../server/host.mjs';
import { conditionsOf } from '../server/places/recovery.mjs';
const node = { runtime:'claude-code', sessionStatus:'running', needsAttention:true, agentActivity:{reason:'provider_auth_error'} };
const cfg={sdkRuntime:'http://sdk.example'};
const read = body => signinCurrent(cfg,{fetchImpl:async()=>new Response(JSON.stringify(body))});
test('a never-signed-in box offers Sign in, never again, on its one shared recovery fact',async()=>{
 const current=await read({current:{claude:{signedIn:false}},accounts:{claude:[]}});
 const about=aboutOf(node,{current});assert.equal(about.signinNeeded,'claude');assert.equal(about.signinLost,false);
 const [c]=await conditionsOf({here:{name:'Bench',agents:[{id:'lead@team',name:'lead',state:'running',about}]}});
 assert.equal(c.title,"lead on Bench can't work until Claude is signed in");assert.equal(c.action.label,'Sign in');
});
test('the same live refusal with an existing account overrides native signed-out or green status',async()=>{
 for(const body of [
  {current:{claude:{signedIn:true}},accounts:{claude:[]}},
  {current:{claude:{signedIn:false,via:'token'}},accounts:{claude:[]}},
  {current:{claude:{signedIn:false}},accounts:{claude:[{active:false,label:'test@example.test'}]}},
 ]) {const current=await read(body);assert.equal(aboutOf(node,{current}).signinLost,true);}
 // Neither an unrelated provider account nor a read failure establishes an earlier Claude account.
 const unrelated=await read({current:{claude:{signedIn:false}},accounts:{codex:[{}]}});
 for(const current of [unrelated,null,'failed',{}])assert.equal(aboutOf(node,{current}).signinLost,false);
});
test('account evidence alone cannot create a failure; a newer healthy Core reading clears it',()=>{
 const current={claude:{signedIn:true,hasAccount:true}};
 const a=aboutOf({...node,needsAttention:false},{current});assert.equal(a.signinNeeded,null);assert.equal(a.signinLost,false);
 const codex={runtime:'codex',startupStatus:'attention_required',latestError:'Codex could not refresh the stored token; an operator must sign in again.'};
 assert.equal(aboutOf(codex,{current:null}).signinLost,true,'Codex explicitly names the refused stored token');
});

test('native generic startup refusal plus an existing Codex account stays lost despite a green app',async()=>{
 const n={runtime:'codex',sessionStatus:'running',startupStatus:'attention_required',latestError:"Startup requires attention: Codex needs you to sign in or configure provider credentials."};
 const current=await read({current:{codex:{signedIn:true}},accounts:{codex:[{active:true}]}});
 const about=aboutOf(n,{current});assert.equal(about.signinNeeded,'codex');assert.equal(about.signinLost,true);
 const [condition]=await conditionsOf({here:{name:'Bench',agents:[{id:'helper@team',name:'helper',state:'running',about}]}});
 assert.equal(condition.action.label,'Sign in again');
 for(const current of [null,'failed',{codex:{signedIn:false}}])assert.equal(aboutOf(n,{current}).signinLost,false);
 assert.equal(aboutOf({...n,startupStatus:'ready'},{current}).signinLost,false);
});

test('Hosted page combines only its own app read, without mutating the shared roster',async()=>{
 const {signinEvidence,signinLostWithAccount}=await import('../web/places/agents/recovery.mjs');
 const {heldBy}=await import('../web/places/accounts/index.mjs');
 const a={id:'helper@team',name:'helper',about:{thisMachine:true,signinNeeded:'codex',signinLost:false}};
 const roster={agents:[a]},before=JSON.stringify(roster);
 const own={current:{codex:{signedIn:true}},accounts:{codex:[{accountId:'private',active:true}]}};
 assert.equal(signinLostWithAccount(a,signinEvidence(own)),true);
 assert.deepEqual(heldBy(roster,'codex',own),{lost:['helper'],waiting:[]});
 assert.deepEqual(heldBy(roster,'codex',null),{lost:[],waiting:['helper']});
 assert.equal(JSON.stringify(roster),before);
 assert.equal(JSON.stringify(signinEvidence(own)).includes('private'),false);
 assert.equal(signinLostWithAccount({...a,about:{thisMachine:true}},signinEvidence(own)),false);
});
