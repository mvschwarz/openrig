// Core's Slack gateway records a person's answer with no
// identity provenance, so Decided and Work said 'someone'. Studio names the person, in Slack, only on POSITIVE evidence: the gateway posted
// this ask to that person, and the recorded answer's own reply row is the gateway's Slack answer. Never from 'slack-ask-settled' timing.
// Shapes as Core records them.
import test from 'node:test';import assert from 'node:assert/strict';
import {slackAsked,slackPosted,isSlackReply,slackReplyStep,recordedViaSlack,toItem} from '../server/places/lib/items.mjs';import {actorWords,historyActor,historyLabel,provenSeat,recordedAnswerAttribution} from '../web/places/work/view.mjs';
const OWNER='cus-example0000002@external',ITEM='qitem-20261116085014-000000000000000b',REPLY='qitem-human-answer-75dc329e058337fc537f';
const hist=[
  {ts:'2026-11-16T08:50:14.869Z',actorSession:'workshop-lead@bakery',state:'pending',transitionNote:'created'},
  {ts:'2026-11-16T08:50:36.500Z',actorSession:'daemon@kernel',state:'pending',transitionNote:`slack-posted thread_ts=1 message_ts=1 channel=C0 human=${OWNER} seat=workshop-lead@bakery conversation=${ITEM}`},
  {ts:'2026-11-16T09:00:00.000Z',actorSession:OWNER,state:'pending',transitionNote:'updated'},
  {ts:'2026-11-16T11:04:35.678Z',actorSession:OWNER,state:'done',transitionNote:'direct human reply received'},
  {ts:'2026-11-16T11:04:36.235Z',actorSession:'daemon@kernel',state:'done',transitionNote:'slack-ask-settled notification_key=x:301 channel=C0'}];
const replyRow={qitemId:REPLY,sourceSession:OWNER,destinationSession:'workshop-lead@bakery',replyTo:ITEM,
  tags:['owner-slack','inbound','thread',`reply-to:${ITEM}`,'human-answer','slack-body:9746650cd3aecd21']};
const item=(r={})=>({id:ITEM,ask:{recorded:{by:{kind:'you',address:OWNER},at:'2026-11-16T11:04:35.611Z',provenance:null,reply:REPLY,...r}}});
const daemonWith=(row,status=200)=>async(p)=>p===`/api/queue/${REPLY}`?{status,body:row}:{status:404,body:null};

test('Slack only from the answer\'s own gateway reply row plus the gateway\'s post to that person',async()=>{
  assert.equal(slackAsked(hist),OWNER);
  assert.equal(slackAsked(hist.map((t)=>({...t,actorSession:t.actorSession==='daemon@kernel'?'someone@rig':t.actorSession}))),null,'not written by the daemon');
  assert.equal(slackAsked([...hist,{...hist[1],transitionNote:'slack-posted human=other@external'}]),null,'two different people asked: no guess');
  assert.equal(slackAsked(hist.map((t)=>({...t,transitionNote:t.transitionNote.replace('@external ','@external.evil ')}))),null,'the whole address token');
  assert.equal(isSlackReply(replyRow,ITEM,OWNER),true);
  for(const[bad,why]of[[{...replyRow,tags:replyRow.tags.filter((t)=>!t.startsWith('slack-body:'))},'no Slack body tag'],[{...replyRow,tags:replyRow.tags.filter((t)=>t!=='human-answer')},'not an answer'],
    [{...replyRow,tags:replyRow.tags.filter((t)=>t!=='inbound')},'not inbound'],[{...replyRow,sourceSession:'sam@external'},'from someone else'],[{...replyRow,replyTo:'qitem-other',tags:replyRow.tags.filter((t)=>!t.startsWith('reply-to:'))},'another item']])
    assert.equal(isSlackReply(bad,ITEM,OWNER),false,why);
  assert.equal(await recordedViaSlack(daemonWith(replyRow),item(),hist),true);
  assert.equal(slackReplyStep(hist,OWNER,'2026-11-16T11:04:35.611Z'),hist[3],'only the step that applied the reply');
  assert.equal(await recordedViaSlack(daemonWith(replyRow),item(),hist.filter((t)=>!/slack-posted/.test(t.transitionNote))),false,'never asked in Slack');
  assert.equal(await recordedViaSlack(daemonWith(replyRow),item({provenance:'principal:v1'}),hist),false,'existing provenance is kept');
  assert.equal(await recordedViaSlack(daemonWith(replyRow),item({reply:null}),hist),false,'no reply row named');
  assert.equal(await recordedViaSlack(daemonWith(null,404),item(),hist),false,'reply row unreadable');
  // A Studio answer between the Slack post and the card cleanup has no Slack reply row, so it is never 'in Slack'.
  const studioReply={qitemId:REPLY,sourceSession:OWNER,replyTo:ITEM,tags:['human-answer',`reply-to:${ITEM}`]};
  assert.equal(await recordedViaSlack(daemonWith(studioReply),item(),hist),false,'a Studio answer inside the Slack window');
  assert.equal(await recordedViaSlack(daemonWith(replyRow),{...item(),ask:{recorded:{...item().ask.recorded,by:{kind:'agent',address:'lead@rig'}}}},hist),false,'only a person');
});

test('the words: you / the person, in Slack; without the gateway\'s record, still someone',()=>{
  assert.equal(actorWords({kind:'you',address:OWNER},null,'slack'),'you, in Slack');
  assert.equal(actorWords({kind:'person',address:'sam@external',name:'Sam'},null,'slack'),'Sam, in Slack');
  assert.equal(actorWords({kind:'you',address:OWNER},null),'someone','no provenance and no gateway record');
  assert.equal(actorWords({kind:'agent',name:'lead'},null,'slack'),'someone','only a person answers in Slack');
  // The history step reads 'Answered by you in Slack', never 'Done by'; the Answered line keeps 'you, in Slack'.
  const h={state:'done',actor:{kind:'you'},provenance:null,via:'slack'};
  assert.equal(`${historyLabel(h)} by ${historyActor(h,{})}`,'Answered by you in Slack');
  assert.equal(`${historyLabel({...h,actor:{kind:'person',name:'Sam'}})} by ${historyActor({...h,actor:{kind:'person',name:'Sam'}},{})}`,'Answered by Sam in Slack');
  assert.equal(historyLabel({state:'done'}),'Done');assert.equal(historyLabel({state:'in-progress'}),'In progress');
});

// Core stamps a mapped Slack button answer 'gateway:slack:v1'. Studio names the person, in Slack,
// from that stamp alone. Without it nothing changes; a relay arrives as claimed:v1 and reads as before.
test('Core\'s gateway:slack:v1 stamp reads as the person, in Slack; the history step says Answered',()=>{
  assert.equal(actorWords({kind:'you',address:OWNER},'gateway:slack:v1'),'you, in Slack');
  assert.equal(actorWords({kind:'person',address:'sam@external',name:'Sam'},'gateway:slack:v1'),'Sam, in Slack');
  assert.equal(actorWords({kind:'agent',name:'lead'},'gateway:slack:v1'),'someone','only a person answers in Slack');
  const h={state:'done',actor:{kind:'person',name:'Sam'},provenance:'gateway:slack:v1'};
  assert.equal(`${historyLabel(h)} by ${historyActor(h,{})}`,'Answered by Sam in Slack');
  assert.equal(actorWords({kind:'person',name:'Sam'},'claimed:v1'),'Sam','a relay degrades to claimed: not in Slack');
  assert.equal(actorWords({kind:'person',name:'Sam'},'gateway:other:v1'),'someone','no other new value is trusted');
});

// The shared click. The card was posted to the owner; the second person pressed it. Core accepted it as
// theirs (card: 'by alex-qa@external … not answered by <owner>'). Studio names whoever actually answered in Slack, per Core.
test('a colleague\'s Slack click on the owner\'s card is theirs, in Slack; the evidence stays the gateway\'s own reply row',async()=>{
  const SAM='alex-qa@external',SR='qitem-human-answer-dba8126e71f373a5dcf4';
  const samRow={...replyRow,qitemId:SR,sourceSession:SAM};
  const samItem={id:ITEM,ask:{recorded:{by:{kind:'person',address:SAM,name:'Alex'},at:'2026-11-20T06:21:25.840Z',provenance:null,reply:SR}}};
  const d=async(p)=>p===`/api/queue/${SR}`?{status:200,body:samRow}:{status:404,body:null};
  assert.equal(slackAsked(hist),OWNER,'posted to the owner');assert.equal(slackPosted(hist),true);
  assert.equal(await recordedViaSlack(d,samItem,hist),true,'the click is the person who clicked, in Slack');
  assert.equal(await recordedViaSlack(async()=>({status:200,body:{...samRow,sourceSession:OWNER}}),samItem,hist),false,'a reply row from someone else never names them');
  assert.equal(await recordedViaSlack(d,samItem,hist.filter((t)=>!/slack-posted/.test(t.transitionNote))),false,'never posted in Slack: never in Slack');
  assert.equal(slackPosted(hist.map((t)=>({...t,actorSession:t.actorSession==='daemon@kernel'?'someone@rig':t.actorSession}))),false,'only the daemon posts');
});

// Core stamps a person's answer that came by their urgent text route 'gateway:text:v1', with the person their phone maps to.
// It read 'someone'. Studio names that person, by text, as it names a Slack answer's person, in Slack. A text proves a person,
// never a seat, and its history steps keep their state's label: Core stamps texted words that answered nothing the same way.
test('Core\'s gateway:text:v1 stamp reads as the person, by text, from Core\'s row through to the recorded answer',()=>{
  assert.equal(actorWords({kind:'you',address:OWNER},'gateway:text:v1'),'you, by text');
  assert.equal(actorWords({kind:'person',address:'pat@external',name:'Pat'},'gateway:text:v1'),'Pat, by text');
  assert.equal(actorWords({kind:'agent',name:'lead'},'gateway:text:v1'),'someone','only a person answers by text');
  assert.equal(provenSeat({kind:'unknown',address:'lead@test-rig'},'gateway:text:v1'),null,'never a seat');
  const h={state:'done',actor:{kind:'person',name:'Pat'},provenance:'gateway:text:v1'};
  assert.equal(`${historyLabel(h)} by ${historyActor(h,{})}`,'Done by Pat, by text');
  const row={qitemId:'qitem-texted-answer',state:'done',destinationSession:'pat@external',sourceSession:'asker@test-rig',summary:'Approve the release now?',humanIntent:'decision',
    answers:[{by:'pat@external',text:'yes',at:'2026-12-24T10:00:00Z',recordedIdentity:{provenance:'gateway:text:v1',principal:'pat'}}]};
  const i=toItem(row,{who:{person:{entityId:'owner'},people:[{id:'pat',name:'Pat'}]}});
  assert.equal(recordedAnswerAttribution(i),'Pat, by text');
});
