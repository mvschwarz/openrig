// A daemon restart in the middle of a managed compaction: the restarted daemon (a second enforcer over the same instance
// home and seat) picks the attempt up from the record beside its map, as the context monitor reaches it.
import {afterEach, describe, expect, it, vi} from 'vitest';
import {mkdirSync, writeFileSync, readFileSync, renameSync, rmSync, mkdtempSync, statSync, utimesSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, dirname} from 'node:path';
import {randomUUID} from 'node:crypto';
import {Hono} from 'hono';
import {ClaudeCompactionEnforcer, AUTO_PREP_WAIT_MS_DEFAULT, POST_COMPACT_RESTORE_COOLDOWN_MS_DEFAULT, AUTO_RETRY_AFTER_STOP_MS_DEFAULT, RESTART_RECOVERY_WINDOW_MS_DEFAULT, buildPostCompactTurnBoundaryPrompt} from '../src/domain/claude-compaction-enforcer.js';
import {SessionTransport} from '../src/domain/session-transport.js';
import {EventBus} from '../src/domain/event-bus.js';
import {SessionRegistry} from '../src/domain/session-registry.js';
import {SeatDeliveryGuard} from '../src/domain/seat-delivery-guard.js';
import {compactionRoutes} from '../src/routes/compaction.js';
import {DEFAULT_CLAUDE_COMPACTION_POST_RESTORE_AUDIT_INSTRUCTION, type ClaudeCompactionPolicy} from '../src/domain/user-settings/settings-store.js';
import type {AgentActivity} from '../src/domain/types.js';
import {createFullTestDb} from './helpers/test-app.js';
import {seatDeliveryGuardSchema} from '../src/db/migrations/087_seat_delivery_guard.js';
import {outboxEntriesSchema} from '../src/db/migrations/027_outbox_entries.js';

const seat='writer@demo', high={sessionName:seat,runtime:'claude-code',usedPercentage:90};
const homes:string[]=[];
const databases:ReturnType<typeof createFullTestDb>[]=[];
afterEach(()=>{vi.restoreAllMocks();for(const db of databases.splice(0))db.close();for(const h of homes.splice(0))rmSync(h,{recursive:true,force:true});});

function fixture(observeSubmissions=false){
 const home=mkdtempSync(join(tmpdir(),'compaction-restart-'));homes.push(home);
 let clock=10000,generation='generation-one',body='';
 // Transport deadlines and the enforcer's injected sleeps must share the fixture clock.
 vi.spyOn(Date, 'now').mockImplementation(()=>clock);
 const db=observeSubmissions?createFullTestDb():{prepare:()=>({get:()=>undefined,all:()=>[]})} as any;
 if(observeSubmissions){databases.push(db);db.exec(outboxEntriesSchema.sql);db.exec(seatDeliveryGuardSchema.sql);}
 const writes:string[]=[];
 // onWrite sees each text as it is written; busy holds the seat non-idle; failCompact loses a /compact's result; box is
 // what the seat's input box reads.
 const hooks:{onWrite?:(text:string)=>void;busy?:boolean;unreadable?:boolean;needsInput?:boolean;draft?:boolean;runtimeState?:'idle_shell'|'conflict';failCompact?:boolean;box?:string;otherHook?:boolean}={};
 const eventBus=observeSubmissions?new EventBus(db):undefined;
 const policy:ClaudeCompactionPolicy={preparationRoot:'',enabled:true,thresholdPercent:80,preCompactInstruction:'Write a restore map.',compactInstruction:'',messageInline:'',messageFilePath:'',postRestoreAuditInstruction:''};
 const tmux={probeSession:vi.fn(async()=>({state:'present'})),sendKeys:vi.fn(async(_:string,keys:string[])=>{if(keys.includes('Enter')){body='';if(hooks.otherHook)eventBus?.emit({type:'agent.activity',rigId:'fixture',nodeId:'node-one',sessionName:seat,runtime:'claude-code',activity:{state:'running',reason:'Notification',evidenceSource:'runtime_hook',sampledAt:new Date(clock).toISOString(),eventAt:new Date(clock).toISOString(),rawEvent:'Notification'}} as never);}return{ok:true};}),sendText:vi.fn(async(_:string,text:string)=>{
  writes.push(text);body+=text;hooks.onWrite?.(text);
  return hooks.failCompact&&text.startsWith('/compact')?{ok:false,code:'tmux_error',message:'the result was lost'}:{ok:true};
 })};
 const guard=new SeatDeliveryGuard(db,()=>({nodeId:'node-one',session:seat,pane:'%1',occupant:generation}));
 Object.assign(tmux,{deliveryGuard:guard});
 const transport=new SessionTransport({db,rigRepo:{} as any,sessionRegistry:new SessionRegistry(db),...(eventBus?{eventBus}:{}),tmuxAdapter:tmux as any,sleep:async(ms)=>{clock+=ms;},now:()=>new Date(clock),monotonicNow:()=>clock,waitForIdlePollMs:5});
 (transport as any).getSessionMeta=()=>({runtime:'claude-code',attachmentType:'tmux',nodeId:'node-one',pane:'%1',occupant:generation,resumeToken:'native-one'});
 (transport as any).claudeDeliveryObservation=async()=>({state:hooks.runtimeState??'unknown',detail:'injected process observation'});
 (transport as any).classifySendReadiness=async()=>({state:hooks.unreadable?'unknown':hooks.needsInput||hooks.draft?'needs_input':hooks.busy?'running':'idle',reason:hooks.draft?'prompt_draft':'fixture',evidenceSource:hooks.draft?'pane_heuristic':'fixture'});
 (transport as any).diagnoseProducerLink=async()=>'fixture';
 (transport as any).capture=async()=>({ok:true,sessionName:seat,content:body,inputBox:{status:hooks.box??(body?'typed':'empty')}});
 const settings={resolveClaudeCompactionPolicy:()=>policy};
 // A daemon process: a new one shares the instance home, the seat and the clock, and nothing held in memory.
 const daemon=(instance=randomUUID(),options:NonNullable<ConstructorParameters<typeof ClaudeCompactionEnforcer>[2]>={})=>new ClaudeCompactionEnforcer(settings as any,transport,{openrigHome:home,daemonInstance:instance,now:()=>clock,sleep:async(ms)=>{clock+=ms;},resolveOccupantGeneration:()=>generation,...options});
 return{daemon,writes,policy,hooks,transport,tmux,home,body:()=>body,clearInput:()=>{body="";},retainInput:(text:string)=>{body=text;},now:()=>clock,advance:(ms:number)=>{clock+=ms;},generation:(g:string)=>{generation=g;}};
}
type F=ReturnType<typeof fixture>;
const compacts=(f:F)=>f.writes.filter(t=>t.startsWith('/compact'));
const prepPrompts=(f:F)=>f.writes.filter(t=>t.includes('Write a restore map.'));
const boundaries=(f:F)=>f.writes.filter(t=>t===buildPostCompactTurnBoundaryPrompt());
const restores=(f:F)=>f.writes.filter(t=>t.includes('restoring this Claude session after compaction'));
const audits=(f:F)=>f.writes.filter(t=>t.startsWith('Now audit your compaction restore'));
const recordFile=(e:ClaudeCompactionEnforcer)=>join(dirname(e.getPreparationState(seat)!.mapPath),'COMPACTION-STATE.json');
function completeMap(e:ClaudeCompactionEnforcer){
 const a=e.getPreparationState(seat)!;mkdirSync(dirname(a.mapPath),{recursive:true});
 writeFileSync(a.mapPath+'.tmp',`# Restore map\nCurrent work and next step.\n${a.marker}\n`);
 return a;
}
/** What the context monitor does for a seat whose sample is stale (an idle seat after /compact). */
async function staleTick(e:ClaudeCompactionEnforcer){
 if(e.hasPendingPostCompactStage(seat,{cwd:null,runtime:'claude-code'}))await e.drainPendingPostCompactStage({sessionName:seat,runtime:'claude-code'});
}
/** What rig compact --state returns for the seat, read through the route. */
async function stateOf(e:ClaudeCompactionEnforcer){
 const app=new Hono();
 app.use('*',async(c,next)=>{
  c.set('compactionEnforcer' as never,e);
  c.set('db' as never,{prepare:()=>({get:()=>({node_id:'node-one',runtime:'claude-code',cwd:null}),all:()=>[]})});
  await next();
 });
 app.route('/api/compaction',compactionRoutes());
 return(await app.request(`/api/compaction/state?session=${encodeURIComponent(seat)}`)).json();
}
async function compactedBy(f:F,options:NonNullable<ConstructorParameters<typeof ClaudeCompactionEnforcer>[2]>={}){
 const e=f.daemon(undefined,options);await e.maybeAutoCompact(high);completeMap(e);await e.maybeAutoCompact(high);
 expect(compacts(f)).toHaveLength(1);
 return e;
}

it('overlapping audit drains report completion once after releasing the lifecycle lease',async()=>{
 const f=fixture(),held:boolean[]=[];
 let releaseWidth=()=>{},widthStarted=()=>{};
 const widthGate=new Promise<void>(resolve=>{releaseWidth=resolve;});
 const started=new Promise<void>(resolve=>{widthStarted=resolve;});
 const completion=vi.fn(async()=>{held.push(f.transport.deliveryGuard?.ownsLifecycle('node-one')===true);});
 const e=await compactedBy(f,{onRestoreDeliveryComplete:completion,onPostRestoreComplete:async()=>{widthStarted();await widthGate;}});
 await staleTick(e);await staleTick(e);
 const first=e.maybeAutoCompact({...high,usedPercentage:20});
 await started;
 const second=e.drainPendingPostCompactStage({sessionName:seat,runtime:'claude-code'});
 releaseWidth();
 await Promise.all([first,second]);
 expect(audits(f)).toHaveLength(1);
 expect(completion).toHaveBeenCalledTimes(1);
 expect(held).toEqual([false]);
 expect(e.getOwedRestore(seat)).toBeNull();
});

it('a restore drain returning after the audit does not report the audit completion again',async()=>{
 const f=fixture(),completion=vi.fn(async()=>{}),e=await compactedBy(f,{onRestoreDeliveryComplete:completion});
 await staleTick(e);
 const guard=f.transport.deliveryGuard;
 if(!guard)throw new Error('fixture must use the real delivery guard');
 const lifecycle=guard.lifecycle.bind(guard);
 let releaseRestore=()=>{},restoreAdvanced=()=>{},hold=true;
 const restoreGate=new Promise<void>(resolve=>{releaseRestore=resolve;});
 const advanced=new Promise<void>(resolve=>{restoreAdvanced=resolve;});
 // The real lease is released, but the earlier caller has not resumed its finally block yet.
 vi.spyOn(guard,'lifecycle').mockImplementation(async <T>(ids:string[],run:()=>Promise<T>,custody:readonly string[]=[],options:Parameters<SeatDeliveryGuard['lifecycle']>[3]={})=>{
  const result=await lifecycle(ids,run,custody,options);
  if(hold&&e.getOwedRestore(seat)?.stage==='compliance_prompt'){
   hold=false;restoreAdvanced();await restoreGate;
  }
  return result;
 });
 const restore=e.drainPendingPostCompactStage({sessionName:seat,runtime:'claude-code'});
 await advanced;
 await staleTick(e);
 expect(completion).toHaveBeenCalledTimes(1);
 releaseRestore();await restore;
 expect(restores(f)).toHaveLength(1);expect(audits(f)).toHaveLength(1);
 expect(completion).toHaveBeenCalledTimes(1);
});

it.each(['separate','with_restore'] satisfies NonNullable<ClaudeCompactionPolicy['postRestoreAuditMode']>[])('a delivered restore stays complete when its adoption relation reads unknown during the width receipt (%s)',async mode=>{
 const f=fixture();f.policy.postRestoreAuditMode=mode;let relation:boolean|null=true;
 const width=vi.fn(async()=>{f.generation('adopted-generation');relation=null;});
 const e=await compactedBy(f,{sameOccupantByAdoption:()=>relation,onPostRestoreComplete:width});
 await staleTick(e);await staleTick(e);
 f.advance(1000);
 expect(await e.maybeAutoCompact({...high,usedPercentage:20,sampledAt:new Date(f.now()).toISOString()})).toEqual({triggered:true});
 expect(e.getOwedRestore(seat)).toBeNull();
 relation=true;await staleTick(e);
 const restarted=f.daemon(undefined,{sameOccupantByAdoption:()=>relation});await staleTick(restarted);
 expect(audits(f)).toHaveLength(mode==='separate'?1:0);expect(width).toHaveBeenCalledTimes(1);
});

it('a throwing post-restore width receipt in separate mode cannot resend an already delivered audit',async()=>{
 const f=fixture();f.policy.postRestoreAuditMode='separate';
 const width=vi.fn(async()=>{throw new RangeError('PRIVATE RECEIPT ERROR');});
 const completion=vi.fn(async()=>{}),warning=vi.spyOn(console,'warn').mockImplementation(()=>{});
 const e=await compactedBy(f,{onPostRestoreComplete:width,onRestoreDeliveryComplete:completion});
 await staleTick(e);await staleTick(e);
 const outcome=await e.maybeAutoCompact({...high,usedPercentage:20}).catch(error=>error);
 await e.maybeAutoCompact({...high,usedPercentage:20}).catch(error=>error);
 expect(audits(f)).toHaveLength(1);
 expect(outcome).toEqual({triggered:true});
 expect(width).toHaveBeenCalledTimes(1);expect(completion).toHaveBeenCalledTimes(1);
 expect(e.getOwedRestore(seat)).toBeNull();
 expect(warning).toHaveBeenCalledWith('[compaction] post-restore width receipt failed',expect.objectContaining({sessionName:seat,errorClass:'RangeError'}));
 expect(JSON.stringify(warning.mock.calls)).not.toContain('PRIVATE RECEIPT ERROR');
 await staleTick(e);
 const restarted=f.daemon();await staleTick(restarted);
 expect(audits(f)).toHaveLength(1);expect(compacts(f)).toHaveLength(1);
 expect(width).toHaveBeenCalledTimes(1);expect(completion).toHaveBeenCalledTimes(1);
});

it('a restart after /compact still delivers the turn boundary, the restore request and the audit, with no second /compact',async()=>{
 const f=fixture();await compactedBy(f);
 const restarted=f.daemon();
 for(let i=0;i<4;i++)await staleTick(restarted);
 // What the seat receives first: the restore steps its predecessor owed.
 expect(boundaries(f)).toHaveLength(1);expect(restores(f)).toHaveLength(1);expect(audits(f)).toHaveLength(1);
 expect(compacts(f)).toHaveLength(1);
 expect(restarted.hasPendingPostCompactStage(seat,{cwd:null,runtime:'claude-code'})).toBe(false);
 // The record says it's done, so a further restart owes nothing.
 const again=f.daemon();await staleTick(again);expect(boundaries(f)).toHaveLength(1);
});

it('after a restart, rig compact --state shows an owed restore at first look, before any poll',async()=>{
 const f=fixture();await compactedBy(f);
 const restarted=f.daemon();
 expect((await stateOf(restarted)).owedRestore).toMatchObject({stage:'turn_boundary',held:false});
});

it('a restart between the turn boundary and the restore request resumes at the restore request',async()=>{
 const f=fixture();const first=await compactedBy(f);await staleTick(first);expect(boundaries(f)).toHaveLength(1);
 const restarted=f.daemon();await staleTick(restarted);
 expect(boundaries(f)).toHaveLength(1);expect(restores(f)).toHaveLength(1);
});

it.each([0,1,2])('with_restore survives a restart after stage %s without a second audit, even when policy changes',async steps=>{
 const f=fixture();f.policy.postRestoreAuditMode='with_restore';f.policy.postRestoreAuditInstruction='Check the live hold and name gaps.';
 const first=await compactedBy(f);
 const record=recordFile(first),mapPath=first.getPreparationState(seat)!.mapPath;
 for(let i=0;i<steps;i++)await staleTick(first);
 f.policy.postRestoreAuditMode='separate';
 const restarted=f.daemon();for(let i=0;i<4;i++)await staleTick(restarted);
 expect(restores(f)).toHaveLength(1);expect(audits(f)).toHaveLength(0);expect(compacts(f)).toHaveLength(1);
 expect(restores(f)[0]).toContain('OpenRig will not send a separate audit request');
 expect(restores(f)[0]).toContain('Operator post-restore audit instruction: Check the live hold and name gaps.');
 expect(restores(f)[0]).toContain(dirname(mapPath));
 expect(restores(f)[0]).not.toContain('Report the final read-depth table');
 expect(JSON.parse(readFileSync(record,'utf8'))).toMatchObject({phase:'done',postRestoreAuditMode:'with_restore',doneAt:expect.any(Number)});
 expect(restarted.getOwedRestore(seat)).toBeNull();
});

it('a combined restore refused before writing retries with its saved mode after a restart',async()=>{
 const f=fixture();f.policy.postRestoreAuditMode='with_restore';const first=await compactedBy(f);await staleTick(first);
 f.hooks.busy=true;await staleTick(first);expect(restores(f)).toHaveLength(0);
 f.policy.postRestoreAuditMode='separate';f.hooks.busy=false;
 const restarted=f.daemon();for(let i=0;i<3;i++)await staleTick(restarted);
 expect(restores(f)).toHaveLength(1);expect(restores(f)[0]).toContain('RESTORED-');expect(audits(f)).toHaveLength(0);
});

it('a combined attempt reports completion as a combined restore delivery, before any uptake proof',async()=>{
 const f=fixture();f.policy.postRestoreAuditMode='with_restore';const completed=vi.fn(async()=>{});
 const e=f.daemon(undefined,{onRestoreDeliveryComplete:completed});
 await e.maybeAutoCompact(high);completeMap(e);await e.maybeAutoCompact(high);
 for(let i=0;i<2;i++)await staleTick(e);
 expect(completed).not.toHaveBeenCalled();expect(e.hasPendingPostCompactStage(seat)).toBe(true);
 await staleTick(e);
 expect(completed).toHaveBeenCalledTimes(1);
 expect(completed).toHaveBeenCalledWith(expect.objectContaining({postRestoreAuditMode:'with_restore',lastDelivery:expect.objectContaining({stage:'restore_prompt',ok:true})}));
 expect(audits(f)).toHaveLength(0);
});

it.each([false,true])('a combined restore left unconfirmed stays held across ready polls and restart without a second paste (manual=%s)',async manual=>{
 const f=fixture(true);f.policy.postRestoreAuditMode='with_restore';const completed=vi.fn(async()=>{});
 const options={onRestoreDeliveryComplete:completed};
 const e=manual?f.daemon(undefined,options):await compactedBy(f,options);
 if(manual){
  f.policy.enabled=false;
  f.hooks.onWrite=text=>{if(text.includes('Write a restore map.'))completeMap(e);};
  expect(await e.triggerManualCompact({...high,cwd:null},{operatorInitiated:true})).toMatchObject({triggered:true});
  f.hooks.onWrite=undefined;
 }
 await staleTick(e);
 const record=recordFile(e),send=vi.spyOn(f.transport,'send');
 // tmux acknowledges every Enter, but the synthetic Claude seat never takes the restore. Its collapsed
 // paste frame makes the real transport exhaust its guarded Enter retries, without another text write.
 const enter=vi.spyOn(f.tmux,'sendKeys').mockResolvedValue({ok:true});enter.mockClear();
 Object.assign(f.tmux,{
  capturePaneContent:async()=>`● Previous turn\n${'─'.repeat(40)}\n❯ [Pasted text #1 +${f.body().split('\n').length-1} lines]\n${'─'.repeat(40)}\n  ⏵⏵ accept edits on (shift+tab to cycle)\n`,
  lastClientActivity:async()=>null,
 });
 const ready=vi.spyOn(f.transport,'waitForRestoreReadiness').mockResolvedValue({ok:true,sessionName:seat,sent:false,inputPhase:'not_reached',activity:{state:'idle',reason:'fixture',evidenceSource:'pane_heuristic'}});
 await staleTick(e);
 const staged=f.body();expect(staged).toContain('restoring this Claude session after compaction');
 expect(await send.mock.results[0]!.value).toMatchObject({ok:true,submission:'unconfirmed',outcome:'rendered-unconfirmed'});
 expect(enter).toHaveBeenCalledTimes(3);
 ready.mockRejectedValueOnce(new Error('readiness unavailable'));
 await expect(staleTick(e)).rejects.toThrow('readiness unavailable');
 expect(e.getOwedRestore(seat)).toMatchObject({held:true,lastDelivery:{reason:'restore_submission_unconfirmed'}});
 await staleTick(e);
 expect(ready).toHaveBeenCalled();expect(completed).not.toHaveBeenCalled();
 expect(e.getOwedRestore(seat)).toMatchObject({held:true,lastDelivery:{ok:false,reason:'restore_submission_unconfirmed',sent:true}});
 expect(e.getOwedRestore(seat)?.detail).toContain('submission is unconfirmed');
 if(manual)expect((await stateOf(e)).state).toMatchObject({stage:'compact-sent',operatorInitiated:true});
 const restarted=f.daemon(undefined,{onRestoreDeliveryComplete:completed});
 for(let i=0;i<3;i++)await staleTick(restarted);
 expect(completed).not.toHaveBeenCalled();expect(restores(f)).toHaveLength(1);expect(audits(f)).toHaveLength(0);expect(f.body()).toBe(staged);
 expect(JSON.parse(readFileSync(record,'utf8'))).toMatchObject({phase:'compliance_prompt',restoreDeliveryCaveat:'restore_submission_unconfirmed',lastDelivery:{ok:false,reason:'restore_submission_unconfirmed'}});
 expect(restarted.getOwedRestore(seat)).toMatchObject({held:true});
 if(manual)expect((await stateOf(restarted)).state).toMatchObject({stage:'compact-sent',operatorInitiated:true});
 restarted.cancelPreparation(seat);expect(restarted.getOwedRestore(seat)).toBeNull();
 expect(completed).not.toHaveBeenCalled();expect(enter).toHaveBeenCalledTimes(3);expect(f.body()).toBe(staged);
});

it.each([false,true])('an empty-box unconfirmed combined restore finishes uncertainly after readiness and restart (manual=%s)',async manual=>{
 const f=fixture(true);f.policy.postRestoreAuditMode='with_restore';const completed=vi.fn(async()=>{});
 const e=manual?f.daemon():await compactedBy(f);
 if(manual){
  f.policy.enabled=false;f.hooks.onWrite=text=>{if(text.includes('Write a restore map.'))completeMap(e);};
  expect(await e.triggerManualCompact({...high,cwd:null},{operatorInitiated:true})).toMatchObject({triggered:true});
  f.hooks.onWrite=undefined;
 }
 await staleTick(e);
 const record=recordFile(e),send=vi.spyOn(f.transport,'send');
 f.hooks.otherHook=true;
 Object.assign(f.tmux,{capturePaneContent:async()=>`● Previous turn\n${'─'.repeat(40)}\n❯ ${f.body()}\n${'─'.repeat(40)}\n  ⏵⏵ accept edits on (shift+tab to cycle)\n`,lastClientActivity:async()=>null});
 await staleTick(e);
 expect(await send.mock.results[0]!.value).toMatchObject({ok:true,submission:'unconfirmed',verified:false,outcome:'rendered-unconfirmed'});
 expect(f.body()).toBe('');expect(restores(f)).toHaveLength(1);
 const enters=f.tmux.sendKeys.mock.calls.length;
 const ready=vi.spyOn(f.transport,'waitForRestoreReadiness').mockResolvedValue({ok:true,sessionName:seat,sent:false,inputPhase:'not_reached',activity:{state:'idle',reason:'fixture',evidenceSource:'pane_heuristic'}});
 const uptake=vi.fn(async()=>{});
 const restarted=f.daemon(undefined,{onRestoreDeliveryComplete:completed,onRestoreUptakeUnknown:uptake,restoreUptakeWaitMs:1});
 await staleTick(restarted);
 expect(ready).toHaveBeenCalled();expect(restarted.getOwedRestore(seat)).toBeNull();
 expect(restarted.hasPendingPostCompactStage(seat)).toBe(false);
 expect(completed).toHaveBeenCalledTimes(1);
 expect(completed).toHaveBeenCalledWith(expect.objectContaining({lastDelivery:expect.objectContaining({ok:false,reason:'restore_submission_unconfirmed',outcome:'rendered-unconfirmed',submissionStaged:false})}));
 expect(JSON.parse(readFileSync(record,'utf8'))).toMatchObject({phase:'done',lastDelivery:{ok:false,reason:'restore_submission_unconfirmed',submissionStaged:false}});
 for(let i=0;i<3;i++)await staleTick(restarted);
 expect(restores(f)).toHaveLength(1);expect(audits(f)).toHaveLength(0);expect(f.tmux.sendKeys.mock.calls).toHaveLength(enters);
 expect(completed).toHaveBeenCalledTimes(1);
 if(manual)expect((await stateOf(restarted)).state).toMatchObject({stage:'skipped-or-failed',reason:'restore_submission_unconfirmed',operatorInitiated:true});
 f.advance(2);
 await restarted.maybeAutoCompact({...high,usedPercentage:25});await new Promise(resolve=>setImmediate(resolve));
 expect(uptake).toHaveBeenLastCalledWith(expect.objectContaining({postRestoreAuditMode:'with_restore',submissionUnconfirmed:true}));
 const afterDone=f.daemon(undefined,{onRestoreUptakeUnknown:uptake,restoreUptakeWaitMs:1});
 await afterDone.drainPendingPreparedCompact({sessionName:seat,runtime:'claude-code',cwd:null});await new Promise(resolve=>setImmediate(resolve));
 expect(uptake).toHaveBeenCalledTimes(2);
 expect(uptake).toHaveBeenLastCalledWith(expect.objectContaining({submissionUnconfirmed:true}));
 if(manual){
  f.hooks.onWrite=text=>{if(text.includes('Write a restore map.'))completeMap(restarted);};
  expect(await restarted.triggerManualCompact({...high,cwd:null},{operatorInitiated:true})).toMatchObject({triggered:true});
 }
});

it('a delivered manual combined restore recovers restore-sent and can complete with automatic compaction off',async()=>{
 const f=fixture();f.policy.postRestoreAuditMode='with_restore';f.policy.enabled=false;const e=f.daemon();
 f.hooks.onWrite=text=>{if(text.includes('Write a restore map.'))completeMap(e);};
 expect(await e.triggerManualCompact({...high,cwd:null},{operatorInitiated:true})).toMatchObject({triggered:true});
 f.hooks.onWrite=undefined;await staleTick(e);await staleTick(e);
 expect((await stateOf(e)).state).toMatchObject({stage:'restore-sent',operatorInitiated:true});
 const restarted=f.daemon();expect(restarted.hasPendingPostCompactStage(seat,{cwd:null,runtime:'claude-code'})).toBe(true);
 expect((await stateOf(restarted)).state).toMatchObject({stage:'restore-sent',operatorInitiated:true});
 await staleTick(restarted);expect(restarted.getManualCompactionState(seat)?.stage).toBe('audit-sent');
 expect(restores(f)).toHaveLength(1);expect(audits(f)).toHaveLength(0);expect(restarted.getOwedRestore(seat)).toBeNull();
});

it.each([DEFAULT_CLAUDE_COMPACTION_POST_RESTORE_AUDIT_INSTRUCTION,` ${DEFAULT_CLAUDE_COMPACTION_POST_RESTORE_AUDIT_INSTRUCTION} `])('combined mode replaces the factory audit with a short note, including a saved default: %s',async instruction=>{
 const f=fixture();f.policy.postRestoreAuditMode='with_restore';f.policy.postRestoreAuditInstruction=instruction;
 const e=await compactedBy(f);for(let i=0;i<3;i++)await staleTick(e);
 const request=restores(f)[0]!;
 expect(request).not.toContain(DEFAULT_CLAUDE_COMPACTION_POST_RESTORE_AUDIT_INSTRUCTION);
 expect(request).not.toContain('Complete the restore audit in this turn');
 expect(request).toContain("instead of the skill's read-depth table");expect(request).toContain('Write a short restore-uptake note');
 expect(audits(f)).toHaveLength(0);
});

it('combined mode still carries a custom instruction that explicitly asks for a table',async()=>{
 const f=fixture();f.policy.postRestoreAuditMode='with_restore';
 f.policy.postRestoreAuditInstruction='Make a FULL/PARTIAL/NOT_READ table for this regulated restore.';
 const e=await compactedBy(f);for(let i=0;i<3;i++)await staleTick(e);
 expect(restores(f)[0]).toContain(`Operator post-restore audit instruction: ${f.policy.postRestoreAuditInstruction}`);
 expect(audits(f)).toHaveLength(0);
});

it('a combined request still restores when a later journal write fails, then records its completion after idle',async()=>{
 const f=fixture();f.policy.postRestoreAuditMode='with_restore';const e=await compactedBy(f),record=recordFile(e);
 const temporary=`${record}.${process.pid}.tmp`;
 // Fail later writes without touching the earlier record that already holds this attempt's mode.
 f.hooks.onWrite=text=>{if(text===buildPostCompactTurnBoundaryPrompt())mkdirSync(temporary);};
 await staleTick(e);f.hooks.onWrite=undefined;
 expect(e.hasUnsavedRecord(seat)).toBe(true);
 expect(JSON.parse(readFileSync(record,'utf8'))).toMatchObject({postRestoreAuditMode:'with_restore',phase:'turn_boundary'});
 await staleTick(e);expect(restores(f)).toHaveLength(1);expect(audits(f)).toHaveLength(0);
 rmSync(temporary,{recursive:true});e.reconcilePreparations();expect(e.hasUnsavedRecord(seat)).toBe(false);
 expect(JSON.parse(readFileSync(record,'utf8'))).toMatchObject({phase:'compliance_prompt'});
 const restarted=f.daemon();for(let i=0;i<3;i++)await staleTick(restarted);
 expect(restores(f)).toHaveLength(1);expect(audits(f)).toHaveLength(0);
});

it.each(['separate','with_restore'] satisfies NonNullable<ClaudeCompactionPolicy['postRestoreAuditMode']>[])('a failed completion write leaves no active finished record (%s)',async mode=>{
 const f=fixture();f.policy.postRestoreAuditMode=mode;const e=await compactedBy(f),record=recordFile(e),temporary=`${record}.${process.pid}.tmp`;
 const firstAttempt=e.getPreparationState(seat)!.attemptId;
 f.hooks.onWrite=text=>{if(mode==='with_restore'?text.includes('restoring this Claude session'):text.startsWith('Now audit your compaction restore'))mkdirSync(temporary);};
 for(let i=0;i<3;i++)await staleTick(e);f.hooks.onWrite=undefined;
 expect(e.hasUnsavedRecord(seat)).toBe(false);expect(e.getOwedRestore(seat)).toBeNull();
 f.advance(POST_COMPACT_RESTORE_COOLDOWN_MS_DEFAULT+1);
 await e.maybeAutoCompact({...high,usedPercentage:20});await e.maybeAutoCompact(high);
 expect(prepPrompts(f)).toHaveLength(2);expect(e.getPreparationState(seat)?.attemptId).not.toBe(firstAttempt);
 completeMap(e);await e.maybeAutoCompact(high);expect(compacts(f)).toHaveLength(2);
});

it('completion is not repeated by normal polls after a failed write or allowed to overwrite cancellation',async()=>{
 const f=fixture();f.policy.postRestoreAuditMode='with_restore';const completed=vi.fn(async()=>{}),unknown=vi.fn(async()=>{});
 const e=f.daemon(undefined,{onRestoreDeliveryComplete:completed,onRestoreUptakeUnknown:unknown});
 await e.maybeAutoCompact(high);completeMap(e);await e.maybeAutoCompact(high);
 const record=recordFile(e),temporary=`${record}.${process.pid}.tmp`;
 await staleTick(e);await staleTick(e);mkdirSync(temporary);await staleTick(e);
 expect(completed).toHaveBeenCalledTimes(1);expect(e.hasUnsavedRecord(seat)).toBe(false);
 rmSync(temporary,{recursive:true});
 for(let i=0;i<4;i++)await e.maybeAutoCompact({...high,usedPercentage:25});
 expect(completed).toHaveBeenCalledTimes(1);
 e.cancelPreparation(seat);
 const cancelled=JSON.parse(readFileSync(record,'utf8'));
 expect(cancelled.uptakeCancelledAt).toBeTypeOf('number');
 e.reconcilePreparations();expect(JSON.parse(readFileSync(record,'utf8')).uptakeCancelledAt).toBe(cancelled.uptakeCancelledAt);
});

it('a combined restore stays owed while busy, including restart, then finishes without another send or pre-restore receipt',async()=>{
 const f=fixture();f.policy.postRestoreAuditMode='with_restore';const receipt=vi.fn(async()=>{});
 const e=await compactedBy(f);await staleTick(e);await staleTick(e);const sent=f.writes.length;
 f.hooks.busy=true;const restarted=f.daemon(undefined,{onPostRestoreComplete:receipt});
 await restarted.maybeAutoCompact({...high,usedPercentage:12,sampledAt:new Date(f.now()).toISOString()});
 expect(restarted.hasPendingPostCompactStage(seat)).toBe(true);expect(restarted.observedCompaction(seat)?.stage).toBe('restoring');
 expect(receipt).not.toHaveBeenCalled();expect(f.writes).toHaveLength(sent);
 f.advance(1000);f.hooks.busy=false;
 await restarted.maybeAutoCompact({...high,usedPercentage:48,sampledAt:new Date(f.now()).toISOString()});
 expect(receipt).toHaveBeenCalledWith(expect.objectContaining({postRestoreUsedPercentage:48}));
 expect(restarted.hasPendingPostCompactStage(seat)).toBe(false);expect(f.writes).toHaveLength(sent);expect(audits(f)).toHaveLength(0);
});

it.each([undefined,'1970-01-01T00:00:01.000Z','invalid'])('a pre-request or unavailable usage timestamp produces no combined receipt: %s',async sampledAt=>{
 const f=fixture();f.policy.postRestoreAuditMode='with_restore';const receipt=vi.fn(async()=>{});
 const e=f.daemon(undefined,{onPostRestoreComplete:receipt});await e.maybeAutoCompact(high);completeMap(e);await e.maybeAutoCompact(high);
 await staleTick(e);await staleTick(e);await e.maybeAutoCompact({...high,usedPercentage:8,sampledAt});
 expect(receipt).not.toHaveBeenCalled();expect(e.hasPendingPostCompactStage(seat)).toBe(false);
});

it('a throwing combined receipt never resends a known-delivered restore or keeps completion owed',async()=>{
 const f=fixture();f.policy.postRestoreAuditMode='with_restore';const receipt=vi.fn(async()=>{throw new Error('fixture receipt failure');});
 const warn=vi.spyOn(console,'warn').mockImplementation(()=>{});
 const e=f.daemon(undefined,{onPostRestoreComplete:receipt});await e.maybeAutoCompact(high);completeMap(e);await e.maybeAutoCompact(high);
 await staleTick(e);
 // The context monitor catches a poll failure and continues. A receipt failure must not make that next poll resend.
 for(let i=0;i<7;i++){
  f.advance(1000);
  try{await e.maybeAutoCompact({...high,usedPercentage:25,sampledAt:new Date(f.now()).toISOString()});}catch{}
 }
 expect(restores(f)).toHaveLength(1);expect(audits(f)).toHaveLength(0);expect(receipt).toHaveBeenCalledTimes(1);
 expect(e.hasPendingPostCompactStage(seat)).toBe(false);expect(warn).toHaveBeenCalledWith('[compaction] post-restore width receipt failed',expect.objectContaining({sessionName:seat}));
});

it('a native busy completion wait does not invent a 30-minute owner alert',async()=>{
 const f=fixture();f.policy.postRestoreAuditMode='with_restore';const warning=vi.fn(async()=>{});
 const e=f.daemon(undefined,{onRestoreDeliveryFailure:warning,restoreUptakeWaitMs:60_000});
 await e.maybeAutoCompact(high);completeMap(e);await e.maybeAutoCompact(high);await staleTick(e);await staleTick(e);
 const sent=f.writes.length;f.hooks.busy=true;
 await staleTick(e);expect(warning).not.toHaveBeenCalled();f.advance(60_000);
 await staleTick(e);await new Promise(resolve=>setImmediate(resolve));
 expect(warning).not.toHaveBeenCalled();
 expect(e.hasPendingPostCompactStage(seat)).toBe(true);expect(f.writes).toHaveLength(sent);
});

it.each([undefined,'with_restore'] as const)('a prior Stop hook cannot end combined restoration over a visibly running pane; default behavior stays unchanged (%s)',async mode=>{
 const f=fixture();if(mode)f.policy.postRestoreAuditMode=mode;
 const e=f.daemon(undefined,{postCompactSendWaitMs:20});
 await e.maybeAutoCompact(high);completeMap(e);await e.maybeAutoCompact(high);await staleTick(e);await staleTick(e);
 f.advance(1000);const before=f.writes.length;
 const hook:AgentActivity={state:'idle',reason:'hook_stop',evidenceSource:'runtime_hook',sampledAt:new Date(f.now()).toISOString(),
  eventAt:new Date(f.now()-10_000).toISOString(),evidence:null,stale:false,rawEvent:'Stop',hookAgentId:null};
 const pane=['✶ Churning… (12s · ↓ 44 tokens)','────────────────────────────────────────────','❯ ',
  '────────────────────────────────────────────','  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt'].join('\n');
 Object.assign(f.tmux,{hasSession:async()=>true,capturePaneContent:async()=>pane,readWindow:async()=>null,getPaneCommand:async()=>'claude',getPanePid:async()=>null,listPanes:async()=>[],hasSessionEnv:async()=>false});
 (f.transport as any).agentActivityStore={getLatestForNode:()=>hook};
 // Unlike the routine fixture, this test uses the production classifier and pane parser.
 delete (f.transport as any).classifySendReadiness;
 const result=await e.maybeAutoCompact({...high,usedPercentage:12,sampledAt:new Date(f.now()-500).toISOString()});
 if(mode==='with_restore'){
  expect(result).toEqual({triggered:false,reason:'waiting_for_idle'});expect(e.hasPendingPostCompactStage(seat)).toBe(true);
  expect(f.writes).toHaveLength(before);expect(e.getOwedRestore(seat)?.lastDelivery?.activity?.state).toBe('running');
 }else{
  expect(result.triggered).toBe(true);expect(e.hasPendingPostCompactStage(seat)).toBe(false);expect(audits(f)).toHaveLength(1);
 }
});

it.each([false,true])('native unknown completion follows two failed polls then Poll 3 without input or a usage receipt (skip-map=%s)',async skipMap=>{
 const f=fixture();f.policy.postRestoreAuditMode='with_restore';const receipt=vi.fn(async()=>{});
 const warn=vi.spyOn(console,'warn').mockImplementation(()=>{}),e=f.daemon(undefined,{onPostRestoreComplete:receipt});
 if(skipMap)await e.triggerManualCompact(high,{operatorInitiated:true,skipMap:true});
 else{await e.maybeAutoCompact(high);completeMap(e);await e.maybeAutoCompact(high);}
 await staleTick(e);await staleTick(e);const sent=f.writes.length;f.hooks.unreadable=true;
 for(let i=1;i<=2;i++){await staleTick(e);expect(e.hasPendingPostCompactStage(seat)).toBe(true);}
 f.advance(1000);await e.maybeAutoCompact({...high,usedPercentage:25,sampledAt:new Date(f.now()).toISOString()});
 expect(e.hasPendingPostCompactStage(seat)).toBe(false);expect(f.writes).toHaveLength(sent);expect(audits(f)).toHaveLength(0);
 expect(receipt).not.toHaveBeenCalled();expect(warn).toHaveBeenCalledWith('[compaction] restore completion readiness remained unknown; no extra input sent',expect.objectContaining({sessionName:seat}));
});

it('a real input prompt keeps the native hold and names target_needs_input',async()=>{
 const f=fixture();f.policy.postRestoreAuditMode='with_restore';const warning=vi.fn(async()=>{}),e=f.daemon(undefined,{onRestoreDeliveryFailure:warning});
 await e.maybeAutoCompact(high);completeMap(e);await e.maybeAutoCompact(high);await staleTick(e);await staleTick(e);
 f.hooks.needsInput=true;const sent=f.writes.length;
 await staleTick(e);await staleTick(e);await new Promise(resolve=>setImmediate(resolve));
 expect(e.hasPendingPostCompactStage(seat)).toBe(true);expect(f.writes).toHaveLength(sent);
 expect(warning).toHaveBeenCalledWith(expect.objectContaining({postRestoreAuditMode:'with_restore',lastDelivery:expect.objectContaining({reason:'target_needs_input'})}));
});

it.each([true,false])('read-only readiness follows the native draft policy (deliver=%s)',async deliver=>{
 const f=fixture();f.hooks.draft=true;(f.transport as any).deliverOverDraft=()=>deliver;
 const result=await f.transport.waitForRestoreReadiness(seat,{waitForIdleMs:50,allowDraftWhileIdle:true});
 expect(result.ok).toBe(deliver);if(!deliver)expect(result.reason).toBe('target_needs_input');
 expect(f.writes).toHaveLength(0);expect(f.tmux.sendKeys).not.toHaveBeenCalled();
});

it.each(['absent','transport_unavailable'])('read-only readiness never accepts an unknown allowance for a missing transport: %s',async state=>{
 const f=fixture();f.hooks.unreadable=true;f.tmux.probeSession.mockResolvedValue({state});
 const result=await f.transport.waitForRestoreReadiness(seat,{waitForIdleMs:50,allowUnknownWhileIdle:true});
 expect(result).toMatchObject({ok:false,reason:state==='absent'?'session_missing':'tmux_unavailable'});
 expect(f.writes).toHaveLength(0);expect(f.tmux.sendKeys).not.toHaveBeenCalled();
});

it.each(['idle_shell','conflict'] as const)('read-only readiness preserves the Claude runtime refusal: %s',async state=>{
 const f=fixture();f.hooks.runtimeState=state;
 const result=await f.transport.waitForRestoreReadiness(seat,{waitForIdleMs:50,allowUnknownWhileIdle:true});
 expect(result).toMatchObject({ok:false,reason:state==='idle_shell'?'target_runtime_not_running':'target_runtime_conflict'});
 expect(f.writes).toHaveLength(0);expect(f.tmux.sendKeys).not.toHaveBeenCalled();
});

it('read-only readiness refuses an external target before probing it',async()=>{
 const f=fixture(),meta=(f.transport as any).getSessionMeta();
 vi.spyOn(f.transport as any,'getSessionMeta').mockReturnValue({...meta,attachmentType:'external_cli'});
 expect(await f.transport.waitForRestoreReadiness(seat,{waitForIdleMs:50,allowUnknownWhileIdle:true})).toMatchObject({ok:false,reason:'transport_unavailable'});
 expect(f.tmux.probeSession).not.toHaveBeenCalled();expect(f.writes).toHaveLength(0);
});

it('unconfirmed completion retains its current refusal through restart without resending',async()=>{
 const f=fixture(true);f.policy.postRestoreAuditMode='with_restore';const e=await compactedBy(f);await staleTick(e);
 f.hooks.otherHook=true;
 Object.assign(f.tmux,{capturePaneContent:async()=>`● Previous turn\n${'─'.repeat(40)}\n❯ ${f.body()}\n${'─'.repeat(40)}\n  ⏵⏵ accept edits on (shift+tab to cycle)\n`,lastClientActivity:async()=>null});
 await staleTick(e);expect(restores(f)).toHaveLength(1);expect(f.body()).toBe('');
 f.policy.enabled=false;await staleTick(e);
 expect(e.getOwedRestore(seat)?.lastDelivery).toMatchObject({reason:'restore_submission_unconfirmed',readinessReason:'disabled'});
 expect(e.getOwedRestore(seat)?.detail).toContain('disabled');
 const restarted=f.daemon();await staleTick(restarted);
 expect(restarted.getOwedRestore(seat)?.lastDelivery).toMatchObject({reason:'restore_submission_unconfirmed',readinessReason:'disabled'});
 expect(restarted.getOwedRestore(seat)?.detail).toContain('disabled');
 f.policy.enabled=true;
 vi.spyOn(f.transport,'waitForRestoreReadiness').mockResolvedValue({ok:false,sessionName:seat,sent:false,inputPhase:'not_reached',reason:'target_needs_input',activity:{state:'needs_input',reason:'permission_prompt',evidenceSource:'pane_heuristic'}});
 await staleTick(restarted);
 expect(restarted.getOwedRestore(seat)?.detail).toContain('permission_prompt');
 expect(restarted.getOwedRestore(seat)?.detail).not.toContain('disabled');
 expect(restores(f)).toHaveLength(1);expect(audits(f)).toHaveLength(0);
});

it('read-only readiness refuses a binding that changes during runtime observation',async()=>{
 const f=fixture();(f.transport as any).claudeDeliveryObservation=async()=>{f.generation('generation-two');return{state:'unknown',detail:'fixture'};};
 expect(await f.transport.waitForRestoreReadiness(seat,{waitForIdleMs:50})).toMatchObject({ok:false,reason:'target_runtime_conflict'});
 expect(f.writes).toHaveLength(0);expect(f.tmux.sendKeys).not.toHaveBeenCalled();
});

it.each(['disabled','conversation_identity_unknown'])('combined completion retains the native %s hold with mode-aware failure metadata',async reason=>{
 const f=fixture();f.policy.postRestoreAuditMode='with_restore';const warning=vi.fn(async()=>{}),e=f.daemon(undefined,{onRestoreDeliveryFailure:warning});
 await e.maybeAutoCompact(high);completeMap(e);await e.maybeAutoCompact(high);await staleTick(e);await staleTick(e);
 const sent=f.writes.length;if(reason==='disabled')f.policy.enabled=false;
 for(let i=0;i<2;i++)expect(await e.drainPendingPostCompactStage({sessionName:seat,runtime:'claude-code',...(reason==='conversation_identity_unknown'?{identityConflict:true}:{})})).toMatchObject({triggered:false,reason});
 await new Promise(resolve=>setImmediate(resolve));
 expect(e.hasPendingPostCompactStage(seat)).toBe(true);expect(f.writes).toHaveLength(sent);
 expect(warning).toHaveBeenCalledWith(expect.objectContaining({postRestoreAuditMode:'with_restore',lastDelivery:expect.objectContaining({reason})}));
});

it('a restore delivered over an unreadable pane keeps that caveat through a busy poll and restart',async()=>{
 const f=fixture();f.policy.postRestoreAuditMode='with_restore';const first=await compactedBy(f);await staleTick(first);
 f.hooks.unreadable=true;for(let i=0;i<3;i++)await staleTick(first);
 expect(restores(f)).toHaveLength(1);const record=recordFile(first);
 expect(JSON.parse(readFileSync(record,'utf8')).restoreDeliveryCaveat).toBe('delivered_over_unreadable_pane');
 f.hooks.unreadable=false;f.hooks.busy=true;await staleTick(first);
 const completed=vi.fn(async()=>{}),restarted=f.daemon(undefined,{onRestoreDeliveryComplete:completed});
 await staleTick(restarted);f.hooks.busy=false;await staleTick(restarted);
 expect(completed).toHaveBeenCalledWith(expect.objectContaining({lastDelivery:expect.objectContaining({stage:'restore_prompt',reason:'delivered_over_unreadable_pane'})}));
 expect(restores(f)).toHaveLength(1);expect(audits(f)).toHaveLength(0);
});

it('a crash at the combined restore write keeps completion tracking and never changes to a separate audit',async()=>{
 const f=fixture();f.policy.postRestoreAuditMode='with_restore';const first=await compactedBy(f);await staleTick(first);
 const record=recordFile(first);let atWrite='';
 f.hooks.onWrite=text=>{if(text.includes('restoring this Claude session'))atWrite=readFileSync(record,'utf8');};
 await staleTick(first);expect(atWrite).not.toBe('');
 // Reproduce the existing send/record crash window: delivery may repeat, but its mode cannot change.
 writeFileSync(record,atWrite);f.policy.postRestoreAuditMode='separate';f.hooks.onWrite=undefined;
 const unknown=vi.fn(async()=>{}),restarted=f.daemon(undefined,{onRestoreUptakeUnknown:unknown});
 for(let i=0;i<3;i++)await staleTick(restarted);
 expect(restores(f)).toHaveLength(2);expect(audits(f)).toHaveLength(0);
 f.advance(31*60_000);await restarted.drainPendingPreparedCompact({sessionName:seat,runtime:'claude-code'});
 await new Promise(resolve=>setImmediate(resolve));
 expect(unknown).toHaveBeenCalledWith(expect.objectContaining({postRestoreAuditMode:'with_restore',attemptId:JSON.parse(atWrite).attemptId}));
});

it('with_restore after restart still needs a new note beside this attempt map; delivery and other notes do not count',async()=>{
 const f=fixture();f.policy.postRestoreAuditMode='with_restore';const first=await compactedBy(f);
 const mapPath=first.getPreparationState(seat)!.mapPath,folder=dirname(mapPath),note=join(folder,'RESTORED-old.md');
 writeFileSync(note,'old note');const before=new Date(statSync(mapPath).mtimeMs-1000);utimesSync(note,before,before);
 writeFileSync(join(dirname(folder),'RESTORED-other-attempt.md'),'wrong folder');
 for(let i=0;i<3;i++)await staleTick(first);
 const unknown=vi.fn(async()=>{}),settled=vi.fn(async()=>{});
 const restarted=f.daemon(undefined,{onRestoreUptakeUnknown:unknown,onRestoreUptakeSettled:settled});
 await staleTick(restarted);f.advance(31*60_000);
 const poll=()=>restarted.drainPendingPreparedCompact({sessionName:seat,runtime:'claude-code'});
 await poll();await new Promise(resolve=>setImmediate(resolve));
 expect(unknown).toHaveBeenCalledTimes(1);expect(settled).not.toHaveBeenCalled();expect(audits(f)).toHaveLength(0);
 const current=join(folder,'RESTORED-this-attempt.md');writeFileSync(current,'restored; next action');
 const after=new Date(statSync(mapPath).mtimeMs+1000);utimesSync(current,after,after);
 await poll();await new Promise(resolve=>setImmediate(resolve));
 expect(settled).toHaveBeenCalledWith(expect.objectContaining({mapPath,notePath:current}));
 const again=f.daemon(undefined,{onRestoreUptakeUnknown:unknown,onRestoreUptakeSettled:settled});
 await staleTick(again);await again.drainPendingPreparedCompact({sessionName:seat,runtime:'claude-code'});
 await new Promise(resolve=>setImmediate(resolve));expect(settled).toHaveBeenCalledTimes(1);
});

it.each([false,true])('separate and older attempts keep the separate audit after the setting changes (legacy=%s)',async legacy=>{
 const f=fixture();const first=await compactedBy(f);await staleTick(first);
 const record=recordFile(first);
 if(legacy){const saved=JSON.parse(readFileSync(record,'utf8'));delete saved.postRestoreAuditMode;writeFileSync(record,JSON.stringify(saved));}
 f.policy.postRestoreAuditMode='with_restore';const restarted=f.daemon();
 for(let i=0;i<3;i++)await staleTick(restarted);
 expect(restores(f)).toHaveLength(1);expect(restores(f)[0]).not.toContain('OpenRig will not send a separate audit request');
 expect(audits(f)).toHaveLength(1);expect(audits(f)[0]).toContain('FULL, PARTIAL, or NOT_READ');
});

it.each([false,true])('an operator skip-map attempt restores without a map or journal gate (configured root=%s)',async configuredRoot=>{
 const f=fixture();f.policy.postRestoreAuditMode='with_restore';f.policy.enabled=false;
 if(configuredRoot)f.policy.preparationRoot=join(f.home,'no-attempt-directory');
 const unknown=vi.fn(async()=>{}),e=f.daemon(undefined,{onRestoreUptakeUnknown:unknown});
 expect(await e.triggerManualCompact({...high,cwd:null},{operatorInitiated:true,skipMap:true})).toMatchObject({triggered:true});
 for(let i=0;i<3;i++)await staleTick(e);
 expect(restores(f)).toHaveLength(1);expect(audits(f)).toHaveLength(0);
 expect(restores(f)[0]).toContain('There is no map-based uptake check.');
 expect(e.getManualCompactionState(seat)?.stage).toBe('audit-sent');
 f.advance(31*60_000);await e.drainPendingPreparedCompact({sessionName:seat,runtime:'claude-code'});
 await new Promise(resolve=>setImmediate(resolve));expect(unknown).not.toHaveBeenCalled();
});

it('a restart during an open preparation waits on it: no second preparation prompt, and the first map compacts once',async()=>{
 const f=fixture();const first=f.daemon();await first.maybeAutoCompact(high);
 expect(prepPrompts(f)).toHaveLength(1);
 const attempt=first.getPreparationState(seat)!;
 const restarted=f.daemon();await restarted.maybeAutoCompact(high);await restarted.maybeAutoCompact(high);
 // What the seat receives first: no second request to write a map.
 expect(prepPrompts(f)).toHaveLength(1);
 expect(restarted.getPreparationState(seat)).toMatchObject({attemptId:attempt.attemptId,status:'waiting'});
 completeMap(restarted);await restarted.maybeAutoCompact(high);
 expect(compacts(f)).toHaveLength(1);
});

it('a restart while a preparation retry is being written never sends that prompt again',async()=>{
 const f=fixture();const first=f.daemon();
 const send=f.transport.send.bind(f.transport);let refuse=true;
 // The first send is refused before any input, so the next poll retries it.
 vi.spyOn(f.transport,'send').mockImplementation(async(...args)=>{
  if(refuse){refuse=false;return{ok:false,sessionName:seat,sent:false,reason:'session_missing'} as any;}
  return send(...args);
 });
 await first.maybeAutoCompact(high);expect(prepPrompts(f)).toHaveLength(0);
 const record=recordFile(first);let atWrite='';
 f.hooks.onWrite=()=>{atWrite=readFileSync(record,'utf8');};
 await first.maybeAutoCompact(high);expect(prepPrompts(f)).toHaveLength(1);
 // The first daemon stopped as the retry's text was written: its record is as it stood then.
 writeFileSync(record,atWrite);
 const restarted=f.daemon();await restarted.maybeAutoCompact(high);await restarted.maybeAutoCompact(high);
 expect(prepPrompts(f)).toHaveLength(1);
});

it('a restart while /compact was being sent never sends it again, and still owes the restore steps',async()=>{
 const f=fixture();const first=f.daemon();await first.maybeAutoCompact(high);
 const attempt=completeMap(first);
 // The first daemon published the map and began the send, then stopped before the result came back.
 renameSync(attempt.mapPath+'.tmp',attempt.mapPath);
 const record=join(dirname(attempt.mapPath),'COMPACTION-STATE.json');
 writeFileSync(record,JSON.stringify({...JSON.parse(readFileSync(record,'utf8')),compactSending:true}));
 const restarted=f.daemon();await staleTick(restarted);await restarted.maybeAutoCompact(high);
 expect(compacts(f)).toHaveLength(0);expect(boundaries(f)).toHaveLength(1);
});

it('a restart after a /compact whose result was lost owes its restore steps, and neither prepares nor compacts again',async()=>{
 const f=fixture();const first=f.daemon();await first.maybeAutoCompact(high);completeMap(first);
 f.hooks.failCompact=true;await first.maybeAutoCompact(high);f.hooks.failCompact=false;
 // The prior effect resolved externally; the enforcer does not submit the retained command.
 f.clearInput();
 expect(compacts(f)).toHaveLength(1);expect(first.getPreparationState(seat)).toMatchObject({status:'stopped',compact:'uncertain'});
 const restarted=f.daemon();await restarted.maybeAutoCompact(high);
 // What the seat receives first: the restore steps, not a second request to write a map.
 expect(prepPrompts(f)).toHaveLength(1);
 for(let i=0;i<3;i++)await staleTick(restarted);
 expect(boundaries(f)).toHaveLength(1);expect(restores(f)).toHaveLength(1);expect(compacts(f)).toHaveLength(1);
});

it('without a restart, a /compact whose result was lost gets its restore steps, and the stopped attempt is then cleared',async()=>{
 const f=fixture();const e=f.daemon();await e.maybeAutoCompact(high);completeMap(e);
 f.hooks.failCompact=true;await e.maybeAutoCompact(high);f.hooks.failCompact=false;
 // The prior effect resolved externally; the enforcer does not submit the retained command.
 f.clearInput();
 expect(e.getPreparationState(seat)).toMatchObject({status:'stopped',compact:'uncertain'});
 for(let i=0;i<3;i++)await staleTick(e);
 // What the seat receives: the restore steps, with no second /compact.
 expect(boundaries(f)).toHaveLength(1);expect(restores(f)).toHaveLength(1);expect(audits(f)).toHaveLength(1);
 expect(compacts(f)).toHaveLength(1);
 // Finished, it no longer holds the seat's automatic compaction off.
 expect(e.getPreparationState(seat)).toBeNull();
});

it("without a restart, a manual /compact whose result was lost gets its restore on the operator's authority, with automatic compaction off",async()=>{
 const f=fixture();f.policy.enabled=false;const e=f.daemon();
 f.hooks.onWrite=(text)=>{if(text.includes('Write a restore map.'))completeMap(e);};
 f.hooks.failCompact=true;const outcome=await e.triggerManualCompact({...high,cwd:null},{operatorInitiated:true});f.hooks.failCompact=false;
 // The prior effect resolved externally; the enforcer does not submit the retained command.
 f.clearInput();
 for(let i=0;i<3;i++)await staleTick(e);
 expect(boundaries(f)).toHaveLength(1);expect(restores(f)).toHaveLength(1);expect(compacts(f)).toHaveLength(1);
 expect(outcome).toMatchObject({triggered:false,restoreOwed:true});
});

it('without a restart, the restore steps after a lost /compact result wait while the input box holds text, and say so',async()=>{
 const f=fixture();const e=f.daemon();await e.maybeAutoCompact(high);completeMap(e);
 f.hooks.failCompact=true;await e.maybeAutoCompact(high);f.hooks.failCompact=false;
 const written=f.body();expect(written).toMatch(/^\/compact /);
 f.hooks.box='typed';for(let i=0;i<3;i++)await staleTick(e);
 expect(f.body()).toBe(written);
 // What the seat receives first: nothing whose Enter could submit the /compact text that may wait in its box.
 expect(boundaries(f)).toHaveLength(0);
 expect(e.observedCompaction(seat)?.detail).toContain('may have /compact text waiting');
 expect(e.getOwedRestore(seat)).toMatchObject({stage:'turn_boundary',held:true,inputBox:'typed'});
 // An empty box with the seat still busy: nothing is sent, and the step still reads as owed, not idle.
 f.clearInput();f.hooks.box='empty';f.hooks.busy=true;await staleTick(e);f.hooks.busy=false;
 expect(boundaries(f)).toHaveLength(0);
 expect((await stateOf(e)).owedRestore).toMatchObject({stage:'turn_boundary',held:false,inputBox:'empty'});
 for(let i=0;i<3;i++)await staleTick(e);
 expect(boundaries(f)).toHaveLength(1);expect(restores(f)).toHaveLength(1);expect(e.getOwedRestore(seat)).toBeNull();
});

it('after a restart, the restore steps after an in-flight /compact wait while the input box is unreadable, and rig compact --state says so',async()=>{
 const f=fixture();const first=f.daemon();await first.maybeAutoCompact(high);
 const attempt=completeMap(first);renameSync(attempt.mapPath+'.tmp',attempt.mapPath);
 const record=recordFile(first);
 writeFileSync(record,JSON.stringify({...JSON.parse(readFileSync(record,'utf8')),compactSending:true}));
 f.retainInput('/compact retained issued command');f.hooks.box='unrecognized';
 const restarted=f.daemon();
 // A first look before any poll: the owed step shows, with the box not yet checked.
 expect((await stateOf(restarted)).owedRestore).toMatchObject({stage:'turn_boundary',held:false,inputBox:'not_checked'});
 for(let i=0;i<2;i++)await staleTick(restarted);
 expect(boundaries(f)).toHaveLength(0);expect(f.body()).toBe('/compact retained issued command');
 expect((await stateOf(restarted)).owedRestore).toMatchObject({stage:'turn_boundary',held:true,inputBox:'unrecognized',detail:expect.stringContaining('check the pane')});
 // A harness suggestion in the box isn't input.
 f.clearInput();f.hooks.box='likely-suggestion';await staleTick(restarted);
 expect(boundaries(f)).toHaveLength(1);
});

it('a restart after an automatic /compact waited for a busy seat and sent nothing owes no restore, and the map compacts once',async()=>{
 const f=fixture();const first=f.daemon();await first.maybeAutoCompact(high);completeMap(first);
 f.hooks.busy=true;expect(await first.maybeAutoCompact(high)).toMatchObject({reason:'waiting_for_idle'});f.hooks.busy=false;
 expect(compacts(f)).toHaveLength(0);
 const restarted=f.daemon();await staleTick(restarted);
 // What the seat receives first: no restore steps for a compaction that never happened.
 expect(boundaries(f)).toHaveLength(0);
 await restarted.maybeAutoCompact(high);expect(compacts(f)).toHaveLength(1);
});

it("a restart as a manual /compact is written keeps its restore request's map and the operator's authority",async()=>{
 const f=fixture();f.policy.enabled=false;f.policy.preparationRoot=join(f.home,'maps');
 const first=f.daemon();let atWrite='';
 f.hooks.onWrite=(text)=>{
  if(text.includes('Write a restore map.'))completeMap(first);
  if(text.startsWith('/compact'))atWrite=readFileSync(recordFile(first),'utf8');
 };
 expect(await first.triggerManualCompact({...high,cwd:null},{operatorInitiated:true})).toMatchObject({triggered:true});
 const mapPath=first.getPreparationState(seat)!.mapPath;
 // The first daemon stopped as /compact was written; automatic compaction is off, so only the operator's request authorizes the restore.
 writeFileSync(recordFile(first),atWrite);
 const restarted=f.daemon();for(let i=0;i<3;i++)await staleTick(restarted);
 expect(boundaries(f)).toHaveLength(1);expect(restores(f)).toHaveLength(1);
 expect(restores(f)[0]).toContain(mapPath);
});

it('a manual compaction asked for before the first poll after a restart neither prepares again nor replaces the owed restore',async()=>{
 const f=fixture();await compactedBy(f);
 const restarted=f.daemon();
 const outcome=await restarted.triggerManualCompact({...high,cwd:null},{operatorInitiated:true});
 expect(prepPrompts(f)).toHaveLength(1);
 expect(outcome).toMatchObject({triggered:false,reason:'already_in_progress'});
 await staleTick(restarted);expect(boundaries(f)).toHaveLength(1);
});

it('an open record older than the recovery window is not resumed: rig compact --state shows it, and a later compaction says it replaced it',async()=>{
 const f=fixture();await compactedBy(f);f.advance(RESTART_RECOVERY_WINDOW_MS_DEFAULT+1);
 const restarted=f.daemon();
 // A first look at the seat after the restart, before any poll.
 const state=await stateOf(restarted);
 await staleTick(restarted);
 expect(boundaries(f)).toHaveLength(0);
 expect(state.stranded).toMatchObject({phase:'turn_boundary',detail:expect.stringContaining('restore request naming mapPath')});
 expect(restarted.observedCompaction(seat)).toMatchObject({stage:'compacted',detail:expect.stringContaining('OpenRig restart')});
 await restarted.maybeAutoCompact(high);expect(prepPrompts(f)).toHaveLength(2);
 expect(restarted.getPreparationState(seat)?.supersedes).toMatchObject({mapPath:state.stranded.mapPath});
 expect(restarted.observedCompaction(seat)?.detail).toContain('replaces a compaction from before an OpenRig restart');
});

// #3688: a restart that stops retrying a stranded attempt says it can't tell whether the seat still needs it, and the next
// attempt says it replaced that one.
it('a stranded record reports its debt as unknown, and the next attempt as superseded',async()=>{
 const f=fixture();const first=await compactedBy(f);const attemptId=first.getPreparationState(seat)!.attemptId;
 f.advance(RESTART_RECOVERY_WINDOW_MS_DEFAULT+1);
 const ended=vi.fn();
 const restarted=f.daemon(undefined,{onCompactionDebtEnded:ended});
 await stateOf(restarted);await staleTick(restarted);await new Promise(resolve=>setImmediate(resolve));
 expect(ended).toHaveBeenCalledWith({sessionName:seat,reason:'owed_unknown',attemptId});
 await restarted.maybeAutoCompact(high);await new Promise(resolve=>setImmediate(resolve));
 const next=restarted.getPreparationState(seat)!.attemptId;
 expect(next).not.toBe(attemptId);
 expect(ended).toHaveBeenLastCalledWith({sessionName:seat,reason:'attempt_superseded',attemptId:next});
});

// An adopt after a restart (the same native process registered again, no launch) is the same occupant: the owed step stays
// owed for it, and nothing is ended as replaced.
it('a restart that finds the same occupant adopted again keeps its owed compaction step',async()=>{
 const f=fixture();const first=await compactedBy(f);
 expect(first.getOwedRestore(seat)).not.toBeNull();
 f.generation('generation-two');
 const ended=vi.fn();
 const restarted=f.daemon(undefined,{onCompactionDebtEnded:ended,sameOccupantByAdoption:(_s,a,b)=>[a,b].sort().join()==='generation-one,generation-two'});
 await stateOf(restarted);await new Promise(resolve=>setImmediate(resolve));
 expect(ended.mock.calls.map(([end])=>end.reason)).not.toContain('occupant_replaced');
 expect(restarted.getOwedRestore(seat)).not.toBeNull();
});

// #3688: a restart that finds another occupant in the seat (a reboot's relaunch mints a new generation without the
// handover invalidator) settles the earlier occupant's notices.
it.each(['owed','done','ended'])('a restart that finds another occupant settles the earlier occupant\'s compaction (%s)',async(phase)=>{
 const f=fixture();const first=await compactedBy(f);
 // done: every owed step delivered (the uptake check's phase); ended: the attempt was cancelled (a preparation notice's).
 if(phase==='done'){for(let i=0;i<3;i++)await staleTick(first);expect(first.getOwedRestore(seat)).toBeNull();}
 if(phase==='ended')first.cancelPreparation(seat);
 f.generation('generation-two');
 const sent=f.writes.length;
 const ended=vi.fn();
 const restarted=f.daemon(undefined,{onCompactionDebtEnded:ended});
 await stateOf(restarted);await staleTick(restarted);await new Promise(resolve=>setImmediate(resolve));
 expect(f.writes).toHaveLength(sent);
 expect(ended).toHaveBeenCalledWith({sessionName:seat,reason:'occupant_replaced',occupantGeneration:'generation-one',observedGeneration:{live:'generation-two',when:'restart'}});
});

it('#4909: an operator can re-arm a high audit without bypassing the cooldown',async()=>{
 const f=fixture();const e=await compactedBy(f);
 expect(e.rearmAutomaticThreshold(seat)).toBe(false);
 for(let i=0;i<3;i++)await e.maybeAutoCompact(high);
 expect(audits(f)).toHaveLength(1);
 expect((await stateOf(e)).automaticThresholdLatched).toBe(true);
 expect(e.rearmAutomaticThreshold(seat)).toBe(true);
 expect((await stateOf(e)).automaticThresholdLatched).toBe(false);
 expect(await e.maybeAutoCompact(high)).toEqual({triggered:false,reason:'post_restore_cooldown'});
 f.advance(POST_COMPACT_RESTORE_COOLDOWN_MS_DEFAULT);
 expect(await e.maybeAutoCompact(high)).toEqual({triggered:true});
 expect(prepPrompts(f)).toHaveLength(2);
});

// #4909: a restore that ends at or above the threshold leaves the seat latched, and a seat that never dips below it again
// used to stay latched for good.
describe('#4909: a seat latched by a restore above its threshold re-arms once its conversation has grown',()=>{
 const sample=(f:F,usedPercentage:number,over:{sampledAt?:string|null;sessionId?:string|null}={})=>({...high,usedPercentage,sessionId:'native-one',sampledAt:new Date(f.now()).toISOString(),...over});
 /** Compacted and restored at `after`%, the audit sent, and the cooldown over. The baseline is the first reading after the audit. */
 async function restoredAt(after:number,threshold=38){
  const f=fixture();f.policy.thresholdPercent=threshold;
  const e=f.daemon();await e.maybeAutoCompact(sample(f,95));completeMap(e);await e.maybeAutoCompact(sample(f,95));
  expect(compacts(f)).toHaveLength(1);
  // The audit goes in on a sample from before the compaction: never the baseline.
  const old=sample(f,95);
  for(let i=0;i<3;i++)await e.maybeAutoCompact(old);
  expect(audits(f)).toHaveLength(1);
  expect((await stateOf(e)).automaticThresholdLatch).toMatchObject({reason:'waiting_for_reading'});
  f.advance(1000);
  expect(await e.maybeAutoCompact(sample(f,after))).toEqual({triggered:false,reason:'post_restore_cooldown'});
  f.advance(POST_COMPACT_RESTORE_COOLDOWN_MS_DEFAULT);
  return{f,e};
 }
 const latched={triggered:false,reason:'already_triggered_above_threshold'};

 it.each([[38,48,58],[38,56,66],[80,80,85],[80,90,93],[80,96,98],[80,99,100]])('threshold %i, restored at %i: eligible at %i, not a point before',async(threshold,after,rearmAt)=>{
  const{f,e}=await restoredAt(after,threshold);
  expect(await e.maybeAutoCompact(sample(f,rearmAt-1))).toEqual(latched);
  expect(await stateOf(e)).toMatchObject({automaticThresholdLatched:true,automaticThresholdLatch:{reason:'waiting_for_growth',baselineUsedPercentage:after,rearmAtUsedPercentage:rearmAt}});
  f.advance(1000);
  expect(await e.maybeAutoCompact(sample(f,rearmAt))).toEqual({triggered:true});
  expect(prepPrompts(f)).toHaveLength(2);
  const state=await stateOf(e);
  expect(state.automaticThresholdLatched).toBe(false);
  expect(state.automaticThresholdLatch).toBeUndefined();
 });

 it('a sample from before the audit, one with no time, and one from another or an unknown conversation never count',async()=>{
  const{f,e}=await restoredAt(56);
  for(const over of [{sampledAt:new Date(0).toISOString()},{sampledAt:null},{sampledAt:'not a time'},{sessionId:null},{sessionId:'native-two'}]){
   expect(await e.maybeAutoCompact(sample(f,90,over))).toEqual(latched);
  }
  expect((await stateOf(e)).automaticThresholdLatch).toMatchObject({reason:'other_conversation',baselineUsedPercentage:56});
  expect(prepPrompts(f)).toHaveLength(1);
 });

 it('growth during the cooldown makes the seat eligible, and the cooldown still holds it',async()=>{
  const f=fixture();const e=await compactedBy(f);
  for(let i=0;i<3;i++)await e.maybeAutoCompact(sample(f,90));
  f.advance(1000);await e.maybeAutoCompact(sample(f,82));
  f.advance(1000);
  expect(await e.maybeAutoCompact(sample(f,95))).toEqual({triggered:false,reason:'post_restore_cooldown'});
  expect((await stateOf(e)).automaticThresholdLatched).toBe(false);
  expect(prepPrompts(f)).toHaveLength(1);
 });

 it('with the policy off, growth starts nothing',async()=>{
  const{f,e}=await restoredAt(56);f.policy.enabled=false;
  expect(await e.maybeAutoCompact(sample(f,90))).toEqual({triggered:false,reason:'disabled'});
  expect(prepPrompts(f)).toHaveLength(1);
 });

 it('a seat whose compaction an operator cancelled stays stopped however far it grows',async()=>{
  const f=fixture();const e=await compactedBy(f);
  expect((await stateOf(e)).automaticThresholdLatch).toMatchObject({reason:'restore_owed'});
  e.cancelPreparation(seat);
  f.advance(POST_COMPACT_RESTORE_COOLDOWN_MS_DEFAULT+AUTO_RETRY_AFTER_STOP_MS_DEFAULT);
  for(const used of [82,90,100]){f.advance(1000);expect((await e.maybeAutoCompact(sample(f,used))).triggered).toBe(false);}
  expect((await stateOf(e)).automaticThresholdLatch).toEqual({reason:'cancelled'});
  expect(prepPrompts(f)).toHaveLength(1);
 });

 it('a cancel after the restore finished also keeps the seat stopped, until --rearm',async()=>{
  const{f,e}=await restoredAt(56);e.cancelPreparation(seat);
  f.advance(1000);expect(await e.maybeAutoCompact(sample(f,90))).toEqual(latched);
  expect((await stateOf(e)).automaticThresholdLatch).toEqual({reason:'cancelled'});
  expect(e.rearmAutomaticThreshold(seat)).toBe(true);
  f.advance(1000);expect(await e.maybeAutoCompact(sample(f,90))).toEqual({triggered:true});
 });

 it('a restore that carries its audit (with_restore) re-arms on the same growth',async()=>{
  const f=fixture();f.policy.thresholdPercent=38;f.policy.postRestoreAuditMode='with_restore';
  const e=f.daemon();await e.maybeAutoCompact(sample(f,95));completeMap(e);await e.maybeAutoCompact(sample(f,95));
  expect(compacts(f)).toHaveLength(1);
  const old=sample(f,95);
  for(let i=0;i<3;i++)await e.maybeAutoCompact(old);
  expect(restores(f)).toHaveLength(1);expect(audits(f)).toHaveLength(0);
  expect((await stateOf(e)).automaticThresholdLatch).toMatchObject({reason:'waiting_for_reading'});
  f.advance(1000);
  expect(await e.maybeAutoCompact(sample(f,56))).toEqual({triggered:false,reason:'post_restore_cooldown'});
  f.advance(POST_COMPACT_RESTORE_COOLDOWN_MS_DEFAULT);
  expect(await e.maybeAutoCompact(sample(f,65))).toEqual(latched);
  f.advance(1000);
  expect(await e.maybeAutoCompact(sample(f,66))).toEqual({triggered:true});
  expect(prepPrompts(f)).toHaveLength(2);
 });
});

it('#4839: a restart after the restore audit keeps the post-restore cooldown: a high sample prepares no new compaction until it has run',async()=>{
 const f=fixture();const first=await compactedBy(f);
 for(let i=0;i<3;i++)await staleTick(first);
 expect(audits(f)).toHaveLength(1);
 f.advance(POST_COMPACT_RESTORE_COOLDOWN_MS_DEFAULT-60_000);
 // In memory, the restore work's own climb meets the cooldown.
 expect(await first.maybeAutoCompact(high)).toEqual({triggered:false,reason:'post_restore_cooldown'});
 const restarted=f.daemon();
 expect(await restarted.maybeAutoCompact(high)).toEqual({triggered:false,reason:'post_restore_cooldown'});
 expect(prepPrompts(f)).toHaveLength(1);
 f.advance(60_000);
 expect(await restarted.maybeAutoCompact(high)).toEqual({triggered:true});
 expect(prepPrompts(f)).toHaveLength(2);
});

it('#4839: a string doneAt cannot extend the cooldown after restart',async()=>{
 const f=fixture();const first=await compactedBy(f);
 const path=recordFile(first);
 for(let i=0;i<3;i++)await staleTick(first);
 const record=JSON.parse(readFileSync(path,'utf8'));
 expect(typeof record.doneAt).toBe('number');
 writeFileSync(path,JSON.stringify({...record,doneAt:String(record.doneAt)}));
 expect(await f.daemon().maybeAutoCompact(high)).toEqual({triggered:true});
 expect(prepPrompts(f)).toHaveLength(2);
});

it("a record in a shape this daemon doesn't write is ignored, so it can't hold up the seat's compaction",async()=>{
 const f=fixture();const first=f.daemon();await first.maybeAutoCompact(high);
 const record=recordFile(first);
 // As a newer daemon might leave it, before a rollback.
 writeFileSync(record,JSON.stringify({...JSON.parse(readFileSync(record,'utf8')),phase:'a_later_stage'}));
 const restarted=f.daemon();await restarted.maybeAutoCompact(high);
 expect(prepPrompts(f)).toHaveLength(2);
 expect(restarted.hasPendingPostCompactStage(seat,{cwd:null,runtime:'claude-code'})).toBe(false);
});

it("another occupant's record is left alone",async()=>{
 const f=fixture();await compactedBy(f);f.generation('generation-two');
 const restarted=f.daemon();await staleTick(restarted);await restarted.maybeAutoCompact({...high,usedPercentage:20});
 expect(boundaries(f)).toHaveLength(0);expect(restarted.observedCompaction(seat)).toBeNull();
});

it("an enforcer in the same daemon process never treats that process's own record as a predecessor's",async()=>{
 const f=fixture();const first=f.daemon('one-process');
 await first.maybeAutoCompact(high);completeMap(first);await first.maybeAutoCompact(high);
 expect(compacts(f)).toHaveLength(1);
 const second=f.daemon('one-process');await staleTick(second);
 expect(boundaries(f)).toHaveLength(0);
});


it('shows the exact restore refusal, retries it, and clears the failure when the owed stage advances',async()=>{
 const f=fixture(),notice=vi.fn();
 const e=f.daemon(undefined,{onRestoreDeliveryFailure:notice});
 await e.maybeAutoCompact(high);completeMap(e);await e.maybeAutoCompact(high);
 const send=vi.spyOn(f.transport,'send');
 send.mockResolvedValue({ok:false,sessionName:seat,sent:false,reason:'target_activity_unknown',activity:{state:'unknown',reason:'no_activity_signal',evidenceSource:'pane_heuristic',sampledAt:new Date().toISOString(),evidence:'PRIVATE PANE TEXT'}});
 for(let i=0;i<3;i++){f.advance(30000);await staleTick(e);}
 const state=await stateOf(e);
 expect(state.owedRestore).toMatchObject({stage:'turn_boundary',lastDelivery:{ok:false,reason:'target_activity_unknown',activity:{state:'unknown',reason:'no_activity_signal',evidenceSource:'pane_heuristic'},failures:3}});
 expect(state.owedRestore.lastDelivery.at).toBe(new Date(f.now()).toISOString());
 expect(JSON.stringify(state)).not.toContain('PRIVATE PANE TEXT');
 expect(e.observedCompaction(seat)?.detail).toContain('target_activity_unknown');
 expect(notice).toHaveBeenCalledWith(expect.objectContaining({sessionName:seat,attemptId:state.preparation.attemptId}));
 // The diagnostic survives a restart; the existing poll still owns its retry.
 const restarted=f.daemon();expect(restarted.hasPendingPostCompactStage(seat,{runtime:'claude-code'})).toBe(true);
 expect((await stateOf(restarted)).owedRestore.lastDelivery.reason).toBe('target_activity_unknown');
 send.mockRestore();await staleTick(restarted);
 expect((await stateOf(restarted)).owedRestore).toMatchObject({stage:'restore_prompt'});
 expect((await stateOf(restarted)).owedRestore.lastDelivery).toBeUndefined();
 expect(compacts(f)).toHaveLength(1);
});

it('shows a thrown restore error by class without exposing its message or ending the pending stage',async()=>{
 const f=fixture(),e=await compactedBy(f);
 vi.spyOn(f.transport,'send').mockRejectedValue(new TypeError('PRIVATE ERROR MESSAGE'));
 await expect(staleTick(e)).rejects.toThrow(TypeError);
 const state=await stateOf(e);
 expect(state.owedRestore).toMatchObject({stage:'turn_boundary',lastDelivery:{ok:false,errorClass:'TypeError'}});
 expect(JSON.stringify(state)).not.toContain('PRIVATE ERROR MESSAGE');
 e.cancelPreparation(seat);expect(e.getOwedRestore(seat)).toBeNull();
});


it('a busy restore waits without holding the stage or notifying its owner',async()=>{
 const f=fixture(),notice=vi.fn(async()=>{});
 const e=f.daemon(undefined,{onRestoreDeliveryFailure:notice});
 await e.maybeAutoCompact(high);completeMap(e);await e.maybeAutoCompact(high);
 await staleTick(e);await staleTick(e);
 expect(e.getOwedRestore(seat)?.stage).toBe('compliance_prompt');
 vi.spyOn(Date,'now').mockImplementation(f.now);f.hooks.busy=true;
 for(let i=0;i<3;i++){await staleTick(e);f.advance(20000);}
 expect(e.getOwedRestore(seat)).toMatchObject({stage:'compliance_prompt',held:false,lastDelivery:{reason:'wait_for_idle_timeout',activity:{state:'running'},failures:0}});
 expect(e.getOwedRestore(seat)?.detail).toContain('waiting: seat busy');
 expect(notice).not.toHaveBeenCalled();
 f.hooks.busy=false;await staleTick(e);
 expect(e.getOwedRestore(seat)).toBeNull();expect(compacts(f)).toHaveLength(1);
});

it.each(['unresolved','rejected'])('owner notice starts after the lifecycle lease ends and a notice left %s does not hold the drain',async(mode)=>{
 const f=fixture(),held:boolean[]=[];
 const e=f.daemon(undefined,{onRestoreDeliveryFailure:async()=>{
  held.push(f.transport.deliveryGuard!.ownsLifecycle('node-one'));
  if(mode==='rejected')throw new RangeError('PRIVATE NOTICE ERROR');
  await new Promise<void>(()=>{});
 }});
 await e.maybeAutoCompact(high);completeMap(e);await e.maybeAutoCompact(high);
 // A refusal that escalates (a typed draft); unknown readiness waits for its bounded fallback instead.
 vi.spyOn(f.transport,'send').mockResolvedValue({ok:false,sessionName:seat,sent:false,reason:'draft_input_busy'});
 await staleTick(e);await staleTick(e);
 for(let i=0;i<10;i++)await Promise.resolve();
 expect(held).toEqual([false]);
 if(mode==='rejected')expect(e.getOwedRestore(seat)?.lastDelivery?.noticeErrorClass).toBe('RangeError');
 expect(readFileSync(recordFile(e),'utf8')).not.toContain('PRIVATE NOTICE ERROR');
});


it('a restart retains a completed automatic map after its prep deadline and the delayed compact still owes restore', async () => {
 const f=fixture(),first=f.daemon();await first.maybeAutoCompact(high);const a=completeMap(first);
 f.hooks.busy=true;f.advance(AUTO_PREP_WAIT_MS_DEFAULT+1);
 const restarted=f.daemon();await restarted.maybeAutoCompact(high);
 expect(restarted.getPreparationState(seat)).toMatchObject({attemptId:a.attemptId,status:'waiting'});
 expect(prepPrompts(f)).toHaveLength(1);expect(compacts(f)).toHaveLength(0);
 f.hooks.busy=false;await restarted.maybeAutoCompact(high);
 expect(compacts(f)).toHaveLength(1);expect(prepPrompts(f)).toHaveLength(1);
 for(let i=0;i<4;i++)await staleTick(restarted);
 expect(boundaries(f)).toHaveLength(1);expect(restores(f)).toHaveLength(1);expect(audits(f)).toHaveLength(1);
});
it('#2682: a fresh below-threshold sample ends a held attempt; a restart does not bring it back, and a busy seat gets no fresh request until it is idle',async()=>{
 const f=fixture();const e=f.daemon();
 await e.maybeAutoCompact(high);completeMap(e);
 f.hooks.busy=true;
 f.advance(AUTO_PREP_WAIT_MS_DEFAULT+11*60_000);e.reconcilePreparations();
 const held=e.getPreparationState(seat)!;
 expect(held).toMatchObject({status:'waiting',prepared:true,preparedReason:'map_complete_seat_never_idle'});
 await e.maybeAutoCompact({...high,usedPercentage:30});
 expect(e.getPreparationState(seat)).toMatchObject({attemptId:held.attemptId,status:'stopped',reason:'below_threshold_while_prepared'});
 const record=JSON.parse(readFileSync(recordFile(e),'utf8'));
 expect(record).toMatchObject({phase:'ended',reason:'below_threshold_while_prepared',delivery:'delivered',endedAt:expect.any(Number)});
 expect(record.prepared).toBeUndefined();
 f.hooks.busy=false;f.advance(60_000);
 const restarted=f.daemon();
 // The monitor's drain for an idle seat whose sample is stale: nothing is resumed, nothing is sent.
 expect(await restarted.drainPendingPreparedCompact({sessionName:seat,runtime:'claude-code'})).toMatchObject({triggered:false,reason:'no_pending_stage'});
 expect(restarted.getPreparationState(seat)).toBeNull();
 // Past the retry cooldown, a busy seat is not asked again; once it is idle it gets one fresh request, never the old map.
 f.advance(AUTO_RETRY_AFTER_STOP_MS_DEFAULT);f.hooks.busy=true;
 expect(await restarted.maybeAutoCompact(high)).toEqual({triggered:false,reason:'waiting_for_idle'});
 expect(prepPrompts(f)).toHaveLength(1);expect(restarted.getPreparationState(seat)).toBeNull();
 f.hooks.busy=false;
 expect(await restarted.maybeAutoCompact(high)).toEqual({triggered:true});
 expect(prepPrompts(f)).toHaveLength(2);expect(compacts(f)).toHaveLength(0);
 expect(restarted.getPreparationState(seat)!.attemptId).not.toBe(held.attemptId);
});

// #2682: a context drop while the daemon was down. The monitor's drain for a stale sample passes the seat's last known
// usage and conversation; a held map whose context has since dropped, or whose conversation changed, never compacts.
const hs={...high,sessionId:'conversation-one'};
/** An automatic attempt held with its map complete on a busy seat, as the first daemon left it. */
async function heldBy(f:F){
 const e=f.daemon();await e.maybeAutoCompact(hs);completeMap(e);
 f.hooks.busy=true;f.advance(AUTO_PREP_WAIT_MS_DEFAULT+11*60_000);e.reconcilePreparations();
 const held=e.getPreparationState(seat)!;
 expect(held).toMatchObject({status:'waiting',prepared:true});
 return held;
}
const staleDrain=(e:ClaudeCompactionEnforcer,lastUsedPercentage:number,sessionId='conversation-one')=>
 e.drainPendingPreparedCompact({sessionName:seat,runtime:'claude-code',lastUsedPercentage,sessionId});

it('#2682 S1a: a restart between a fresh dip and the deadline: the stale drain sends no /compact, and the attempt is never held',async()=>{
 const f=fixture();const e=f.daemon();await e.maybeAutoCompact(hs);const a=completeMap(e);
 expect(await e.maybeAutoCompact({...hs,usedPercentage:30})).toEqual({triggered:false,reason:'below_threshold'});
 expect(JSON.parse(readFileSync(recordFile(e),'utf8')).belowSince).toEqual(expect.any(Number));
 f.advance(11*60_000);
 const restarted=f.daemon();
 // The seat is idle with an empty box; its newest sample (30%) is no longer fresh.
 expect(await staleDrain(restarted,30)).toMatchObject({triggered:false});
 expect(compacts(f)).toHaveLength(0);
 f.hooks.busy=true;f.advance(AUTO_PREP_WAIT_MS_DEFAULT+AUTO_RETRY_AFTER_STOP_MS_DEFAULT);restarted.reconcilePreparations();
 const state=restarted.getPreparationState(seat)!;
 expect(state).toMatchObject({attemptId:a.attemptId,status:'stopped',reason:'map_complete_seat_never_idle'});
 expect(state.prepared).toBeUndefined();
 f.hooks.busy=false;await staleDrain(restarted,30);
 expect(compacts(f)).toHaveLength(0);
});

it('#2682 S1b: a held attempt, a restart, and a stale sample below the threshold at the drain: it stops, with no /compact',async()=>{
 const f=fixture();const held=await heldBy(f);
 f.hooks.busy=false;f.advance(11*60_000);
 const restarted=f.daemon();
 expect(await staleDrain(restarted,20)).toMatchObject({triggered:false});
 expect(restarted.getPreparationState(seat)).toMatchObject({attemptId:held.attemptId,status:'stopped',reason:'below_threshold_while_prepared'});
 expect(compacts(f)).toHaveLength(0);
 expect(JSON.parse(readFileSync(join(dirname(held.mapPath),'COMPACTION-STATE.json'),'utf8'))).toMatchObject({phase:'ended',reason:'below_threshold_while_prepared'});
});

it('#2682 S1c: a held attempt, a restart, and another conversation at the drain: it stops, with no /compact',async()=>{
 const f=fixture();const held=await heldBy(f);
 f.hooks.busy=false;f.advance(11*60_000);
 const restarted=f.daemon();
 expect(await staleDrain(restarted,90,'conversation-two')).toMatchObject({triggered:false});
 expect(restarted.getPreparationState(seat)).toMatchObject({attemptId:held.attemptId,status:'stopped',reason:'below_threshold_while_prepared'});
 expect(compacts(f)).toHaveLength(0);
});

it('#2682 S1d: a held attempt, a restart, and a stale sample still above with the same conversation: the /compact goes at the window',async()=>{
 const f=fixture();const held=await heldBy(f);
 f.hooks.busy=false;f.advance(11*60_000);
 const restarted=f.daemon();
 expect(await staleDrain(restarted,90)).toEqual({triggered:true});
 expect(compacts(f)).toHaveLength(1);
 expect(restarted.getPreparationState(seat)).toMatchObject({attemptId:held.attemptId,status:'compact-sent'});
});

it('#2682 S1e: a held attempt, a restart, and a stale sample 15 points above the map: it retires as stale, with no /compact; 14 above still sends',async()=>{
 for(const [growth,sends] of [[15,false],[14,true]] as const){
  const f=fixture();const held=await heldBy(f);
  const mapAt=JSON.parse(readFileSync(join(dirname(held.mapPath),'COMPACTION-STATE.json'),'utf8')).mapUsedPercentage;
  expect(mapAt).toEqual(expect.any(Number));
  f.hooks.busy=false;f.advance(11*60_000);
  const restarted=f.daemon();
  const out=await staleDrain(restarted,mapAt+growth);
  if(sends){expect(out).toEqual({triggered:true});expect(compacts(f)).toHaveLength(1);continue;}
  expect(out).toMatchObject({triggered:false});
  expect(restarted.getPreparationState(seat)).toMatchObject({attemptId:held.attemptId,status:'stopped',reason:'prepared_map_stale'});
  expect(compacts(f)).toHaveLength(0);
 }
});

it('#2682 S1f: an armed map not yet held, a stale sample of another conversation at the drain, then an unknown one: no /compact with the old map, in process or after a restart',async()=>{
 for(const variant of ['in-process','restart'] as const){
  const f=fixture();let e=f.daemon();
  await e.maybeAutoCompact(hs);const a=completeMap(e);
  expect(e.getPreparationState(seat),variant).toMatchObject({status:'waiting'});
  expect(e.getPreparationState(seat)!.prepared,variant).toBeUndefined();
  f.advance(60_000);
  if(variant==='restart')e=f.daemon();
  expect(await staleDrain(e,90,'conversation-two'),variant).toEqual({triggered:false,reason:'preparation_stopped'});
  expect(e.getPreparationState(seat),variant).toMatchObject({attemptId:a.attemptId,status:'stopped',reason:'below_threshold_while_prepared'});
  // The next sample names no conversation (unknown is not a mismatch): it must not reach the old map.
  await e.drainPendingPreparedCompact({sessionName:seat,runtime:'claude-code',lastUsedPercentage:90});
  expect(compacts(f),variant).toHaveLength(0);
 }
});

/** An automatic attempt whose request was delivered and which ended with no map at its deadline, past the retry cooldown. */
async function endedPastCooldown(f:F,e:ClaudeCompactionEnforcer){
 expect(await e.maybeAutoCompact(hs)).toEqual({triggered:true});
 f.advance(AUTO_PREP_WAIT_MS_DEFAULT+1);e.reconcilePreparations();
 expect(e.getPreparationState(seat)).toMatchObject({status:'stopped',reason:'preparation_incomplete',delivery:'delivered'});
 f.advance(AUTO_RETRY_AFTER_STOP_MS_DEFAULT+1);
}

it('#2682 S2: the ended-attempt idle gate reads a busy seat once and returns at once, without waiting inside the poll',async()=>{
 const f=fixture();const e=f.daemon();await endedPastCooldown(f,e);
 const wait=vi.spyOn(f.transport,'waitUntilIdle');
 f.hooks.busy=true;const before=f.now();
 expect(await e.maybeAutoCompact(hs)).toEqual({triggered:false,reason:'waiting_for_idle'});
 expect(f.now()-before).toBeLessThan(1000);
 expect(wait).toHaveBeenCalledTimes(1);
 expect(prepPrompts(f)).toHaveLength(1);
 f.hooks.busy=false;
 expect(await e.maybeAutoCompact(hs)).toEqual({triggered:true});
 expect(prepPrompts(f)).toHaveLength(2);
});

it('#2682 n2: a momentarily unknown occupant generation does not erase the ended attempt: the busy seat is still held off after',async()=>{
 const f=fixture();const e=f.daemon();
 await endedPastCooldown(f,e);
 // Neither the occupant resolver nor the binding names the occupant for one poll.
 f.hooks.busy=true;f.generation(null as unknown as string);
 expect(await e.maybeAutoCompact(hs)).toMatchObject({triggered:false});
 f.generation('generation-one');
 expect(await e.maybeAutoCompact(hs)).toEqual({triggered:false,reason:'waiting_for_idle'});
 expect(prepPrompts(f)).toHaveLength(1);
});

// An occupant registered again by an adoption whose relation can't be read for a moment is not another occupant either: the
// ended attempt's gate is kept, and no fresh request goes until it reads.
it('#2682: an adoption relation unread for a moment does not erase the ended attempt: the busy seat is still held off after',async()=>{
 let readable=true;
 const f=fixture();const e=f.daemon(undefined,{sameOccupantByAdoption:()=>(readable?true:null)});
 await endedPastCooldown(f,e);
 f.hooks.busy=true;f.generation('generation-two');readable=false;
 expect(await e.maybeAutoCompact(hs)).toMatchObject({triggered:false});
 expect(prepPrompts(f)).toHaveLength(1);
 readable=true;
 expect(await e.maybeAutoCompact(hs)).toEqual({triggered:false,reason:'waiting_for_idle'});
 expect(prepPrompts(f)).toHaveLength(1);
});

it('#2682 n3: a cancel after a submitted /compact leaves an ended record; after a restart its stop holds, not the busy-seat gate',async()=>{
 const f=fixture();const e=await compactedBy(f);e.cancelPreparation(seat);
 expect(JSON.parse(readFileSync(recordFile(e),'utf8'))).toMatchObject({phase:'ended',delivery:'delivered'});
 f.advance(AUTO_RETRY_AFTER_STOP_MS_DEFAULT+1);
 const restarted=f.daemon();f.hooks.busy=true;
 // The operator's cancel stays a stop on automatic preparation after the restart, as in memory. Until #5073's cancel fix this
 // asserted a new automatic preparation here ({triggered:true}). The busy-seat gate of an ended request (#2682) still isn't
 // what holds the seat: the reason is the cancel's stop, and an explicit request goes.
 expect(await restarted.maybeAutoCompact(hs)).toEqual({triggered:false,reason:'preparation_stopped'});
 expect(prepPrompts(f)).toHaveLength(1);
 expect(restarted.startManualCompact(hs,{operatorInitiated:true})).toHaveProperty('attemptId');
});

it('#2682 P1: a fresh high sample from another conversation, in process or after a restart, or after a dip and a climb back, sends no /compact with the old map',async()=>{
 const other={...high,sessionId:'conversation-two'};
 for(const variant of ['armed','held','held-restart','dip-climb','dip-climb-restart'] as const){
  const f=fixture();let e=f.daemon();
  await e.maybeAutoCompact(hs);const a=completeMap(e);
  if(variant.startsWith('dip-climb')){
   expect(await e.maybeAutoCompact({...hs,usedPercentage:30})).toEqual({triggered:false,reason:'below_threshold'});
   // Back above before the deadline, on a busy seat: no window for the /compact.
   f.hooks.busy=true;await e.maybeAutoCompact(hs);
   if(variant==='dip-climb-restart'){e=f.daemon();await e.maybeAutoCompact(hs);}
   f.advance(AUTO_PREP_WAIT_MS_DEFAULT+11*60_000);e.reconcilePreparations();
   // The attempt that dipped is never held, so its pre-dip map stops at the idle grace as before.
   const state=e.getPreparationState(seat)!;
   expect(state,variant).toMatchObject({attemptId:a.attemptId,status:'stopped',reason:'map_complete_seat_never_idle'});
   expect(state.prepared,variant).toBeUndefined();
   f.hooks.busy=false;await e.maybeAutoCompact(hs);await e.drainPendingPreparedCompact({sessionName:seat,runtime:'claude-code',lastUsedPercentage:90,sessionId:'conversation-one'});
   expect(compacts(f),variant).toHaveLength(0);
   continue;
  }
  if(variant!=='armed'){
   f.hooks.busy=true;f.advance(AUTO_PREP_WAIT_MS_DEFAULT+11*60_000);e.reconcilePreparations();
   expect(e.getPreparationState(seat),variant).toMatchObject({status:'waiting',prepared:true});
   f.hooks.busy=false;f.advance(11*60_000);
   if(variant==='held-restart')e=f.daemon();
  }
  // The /clear and its low sample were missed; the seat is idle with an empty box.
  expect(await e.maybeAutoCompact(other),variant).toMatchObject({triggered:false});
  expect(compacts(f),variant).toHaveLength(0);
  expect(e.getPreparationState(seat),variant).toMatchObject({attemptId:a.attemptId,status:'stopped'});
  // An unknown conversation is not a mismatch: on a fresh copy of the armed case, it compacts with the map as before.
  if(variant==='armed'){
   const g=fixture();const d=g.daemon();await d.maybeAutoCompact(hs);completeMap(d);
   expect(await d.maybeAutoCompact({...high,sessionId:null})).toEqual({triggered:true});
   expect(compacts(g)).toHaveLength(1);
  }
 }
 // The low sample of the /clear seen, but from the new conversation: it ends the armed attempt too, so a later high sample
 // whose conversation reads unknown never compacts with the old conversation's map.
 {
  const h=fixture();const c=h.daemon();await c.maybeAutoCompact(hs);const b=completeMap(c);
  expect(await c.maybeAutoCompact({...other,usedPercentage:20})).toMatchObject({triggered:false});
  expect(c.getPreparationState(seat)).toMatchObject({attemptId:b.attemptId,status:'stopped'});
  await c.maybeAutoCompact({...high,sessionId:null});
  expect(compacts(h)).toHaveLength(0);
 }
 // A request that never went out was made in no conversation: the attempt takes the sample's conversation, and a request
 // and map made in the new one are kept, with one request and the /compact.
 const g=fixture();const d=g.daemon();
 vi.spyOn(g.transport,'send').mockResolvedValueOnce({ok:false,sent:false,reason:'mid_work'} as any);
 expect(await d.maybeAutoCompact(hs)).toEqual({triggered:false,reason:'send_failed'});
 expect(d.getPreparationState(seat)).toMatchObject({status:'sending',delivery:'not_sent'});
 expect(await d.maybeAutoCompact(other)).toEqual({triggered:true});
 completeMap(d);
 expect(await d.maybeAutoCompact(other)).toEqual({triggered:true});
 expect(prepPrompts(g)).toHaveLength(1);
 expect(compacts(g)).toHaveLength(1);
});

it('#2682 P2a: an ended attempt, an idle read, then a stale observation, then a busy seat: no fresh request on the busy poll',async()=>{
 const f=fixture();const e=f.daemon();await endedPastCooldown(f,e);
 expect(await e.maybeAutoCompact({...hs,isObservationCurrent:()=>false})).toEqual({triggered:false,reason:'stale_observation'});
 f.hooks.busy=true;
 expect(await e.maybeAutoCompact(hs)).toEqual({triggered:false,reason:'waiting_for_idle'});
 expect(prepPrompts(f)).toHaveLength(1);
});

it('#2682 P2b: an ended attempt, an idle read, then a peer\'s turn before the send: the request waits for a real idle window, and goes once',async()=>{
 const f=fixture();const e=f.daemon();await endedPastCooldown(f,e);
 const read=f.transport.waitUntilIdle.bind(f.transport);
 // A peer's message starts a turn right after the gate's idle read.
 vi.spyOn(f.transport,'waitUntilIdle').mockImplementationOnce(async(...args)=>{const r=await read(...args);f.hooks.busy=true;return r;});
 expect(await e.maybeAutoCompact(hs)).toMatchObject({triggered:false});
 expect(prepPrompts(f)).toHaveLength(1);
 expect(await e.maybeAutoCompact(hs)).toEqual({triggered:false,reason:'waiting_for_idle'});
 expect(prepPrompts(f)).toHaveLength(1);
 f.hooks.busy=false;
 expect(await e.maybeAutoCompact(hs)).toEqual({triggered:true});
 expect(prepPrompts(f)).toHaveLength(2);
 f.hooks.busy=true;await e.maybeAutoCompact(hs);
 expect(prepPrompts(f)).toHaveLength(2);
 // A replacement that stops with its request never sent (each send found a turn begun) keeps the gate after a restart.
 const g=fixture();const d=g.daemon();await endedPastCooldown(g,d);
 const gateRead=g.transport.waitUntilIdle.bind(g.transport);
 vi.spyOn(g.transport,'waitUntilIdle').mockImplementation(async(...args)=>{const r=await gateRead(...args);g.hooks.busy=true;return r;});
 for(let i=0;i<3;i++){g.hooks.busy=false;await d.maybeAutoCompact(hs);}
 expect(d.getPreparationState(seat)).toMatchObject({status:'stopped',delivery:'not_sent'});
 expect(prepPrompts(g)).toHaveLength(1);
 vi.mocked(g.transport.waitUntilIdle).mockRestore();
 const restarted=g.daemon();g.hooks.busy=true;
 expect(await restarted.maybeAutoCompact(hs)).toEqual({triggered:false,reason:'waiting_for_idle'});
 expect(prepPrompts(g)).toHaveLength(1);
});

it('#2682: an ended attempt whose conversation reads unknown keeps its gate when the unsent replacement moves to another conversation: a busy seat gets no second request',async()=>{
 const f=fixture();const e=f.daemon();
 expect(await e.maybeAutoCompact(high)).toEqual({triggered:true});
 f.advance(AUTO_PREP_WAIT_MS_DEFAULT+1);e.reconcilePreparations();
 expect(e.getPreparationState(seat)).toMatchObject({status:'stopped',delivery:'delivered'});
 f.advance(AUTO_RETRY_AFTER_STOP_MS_DEFAULT+1);
 vi.spyOn(f.transport,'send').mockResolvedValueOnce({ok:false,sent:false,reason:'mid_work'} as any);
 expect(await e.maybeAutoCompact(hs)).toEqual({triggered:false,reason:'send_failed'});
 expect(e.getPreparationState(seat)).toMatchObject({status:'sending',delivery:'not_sent'});
 await e.maybeAutoCompact({...high,usedPercentage:40,sessionId:'conversation-two'});
 f.hooks.busy=true;
 expect(await e.maybeAutoCompact({...high,sessionId:'conversation-two'})).toEqual({triggered:false,reason:'waiting_for_idle'});
 expect(prepPrompts(f)).toHaveLength(1);
});

/** An ended attempt whose conversation reads unknown, then its replacement refused before its request went out, made in
 *  conversation-one. */
async function unsentReplacementAfterUnknownEnded(f:F){
 const e=f.daemon();
 expect(await e.maybeAutoCompact(high)).toEqual({triggered:true});
 f.advance(AUTO_PREP_WAIT_MS_DEFAULT+1);e.reconcilePreparations();
 expect(e.getPreparationState(seat)).toMatchObject({status:'stopped',delivery:'delivered'});
 f.advance(AUTO_RETRY_AFTER_STOP_MS_DEFAULT+1);
 vi.spyOn(f.transport,'send').mockResolvedValueOnce({ok:false,sent:false,reason:'mid_work'} as any);
 expect(await e.maybeAutoCompact(hs)).toEqual({triggered:false,reason:'send_failed'});
 expect(e.getPreparationState(seat)).toMatchObject({status:'sending',delivery:'not_sent'});
 return e;
}

for(const restart of ['before','after'] as const){
 it(`#2682: a restart ${restart} the unsent replacement moves to another conversation keeps the gate of the ended attempt whose conversation reads unknown, as in memory: a busy seat in a third conversation gets no second request`,async()=>{
  const f=fixture();let e=await unsentReplacementAfterUnknownEnded(f);
  if(restart==='before')e=f.daemon();
  await e.maybeAutoCompact({...high,usedPercentage:40,sessionId:'conversation-two'});
  if(restart==='after')e=f.daemon();
  f.hooks.busy=true;
  expect(await e.maybeAutoCompact({...high,sessionId:'conversation-three'})).toEqual({triggered:false,reason:'waiting_for_idle'});
  expect(prepPrompts(f)).toHaveLength(1);
 });
}

it('#2682: a replacement that moved to another conversation and stopped with its request never sent keeps, after a restart, the gate of the ended attempt whose conversation reads unknown: a busy seat in a third conversation gets no request',async()=>{
 const f=fixture();const e=await unsentReplacementAfterUnknownEnded(f);
 await e.maybeAutoCompact({...high,usedPercentage:40,sessionId:'conversation-two'});
 vi.spyOn(f.transport,'send').mockResolvedValue({ok:false,sent:false,reason:'mid_work'} as any);
 for(let i=0;i<4&&e.getPreparationState(seat)?.status!=='stopped';i++)await e.maybeAutoCompact({...high,sessionId:'conversation-two'});
 expect(e.getPreparationState(seat)).toMatchObject({status:'stopped',delivery:'not_sent'});
 vi.mocked(f.transport.send).mockRestore();
 const restarted=f.daemon();f.hooks.busy=true;
 f.advance(AUTO_RETRY_AFTER_STOP_MS_DEFAULT+1);
 await restarted.maybeAutoCompact({...high,sessionId:'conversation-three'});
 expect(prepPrompts(f)).toHaveLength(1);
});

for(const otherUsage of [20,90,null] as (number|null)[]){
 for(const next of ['stale','fresh'] as const){
  it(`#2682: a stale sample of another known conversation (at ${otherUsage}) ends an automatic attempt whose request went out before its map is complete: a later ${next} sample whose conversation reads unknown never compacts with that map`,async()=>{
   const f=fixture();const e=f.daemon();
   expect(await e.maybeAutoCompact(hs)).toEqual({triggered:true});
   expect(await e.drainPendingPreparedCompact({sessionName:seat,runtime:'claude-code',lastUsedPercentage:otherUsage,sessionId:'conversation-two'}))
    .toEqual({triggered:false,reason:'preparation_stopped'});
   completeMap(e);
   if(next==='stale')await e.drainPendingPreparedCompact({sessionName:seat,runtime:'claude-code',lastUsedPercentage:90,sessionId:null});
   else await e.maybeAutoCompact({...high,sessionId:null});
   expect(compacts(f)).toHaveLength(0);
  });
 }
}


it('an unresolved own compact write uses the existing restore-owner notice',async()=>{
 const f=fixture();const notify=vi.fn(async()=>{});
 const e=f.daemon(undefined,{onRestoreDeliveryFailure:notify});
 await e.maybeAutoCompact(high);completeMap(e);
 f.hooks.failCompact=true;await e.maybeAutoCompact(high);f.hooks.failCompact=false;
 const written=f.body();expect(written).toMatch(/^\/compact /);
 for(let i=0;i<3;i++)await staleTick(e);
 expect(f.body()).toBe(written);expect(boundaries(f)).toHaveLength(0);
 expect(notify).toHaveBeenCalledWith(expect.objectContaining({sessionName:seat,
  lastDelivery:expect.objectContaining({reason:'input_box_not_empty',inputBox:'typed'})}));
 expect(JSON.parse(readFileSync(recordFile(e),'utf8'))).toMatchObject({phase:'compact_uncertain',uncertainCompact:true});
});
