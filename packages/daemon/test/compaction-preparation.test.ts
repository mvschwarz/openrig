import {afterEach, expect, it, vi} from 'vitest';
import {Hono} from 'hono';
import {execFileSync} from 'node:child_process';
import {compactionRoutes} from '../src/routes/compaction.js';
import {mkdtempSync, mkdirSync, writeFileSync, renameSync, rmSync, readFileSync, symlinkSync, lstatSync, statSync, utimesSync, chmodSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, dirname} from 'node:path';
import {ClaudeCompactionEnforcer, COMPACTION_RECORD_FILE, AUTO_PREP_WAIT_MS_DEFAULT, AUTO_RETRY_AFTER_STOP_MS_DEFAULT, MANUAL_PREP_WAIT_MS_DEFAULT, MANUAL_SEAT_READ_INTERVAL_MS} from '../src/domain/claude-compaction-enforcer.js';
import {SessionTransport, CAPTURE_READABLE_BUDGET_MS, SEND_READINESS_FRESHNESS_MS} from '../src/domain/session-transport.js';
import {SeatDeliveryGuard} from '../src/domain/seat-delivery-guard.js';
import {TmuxAdapter} from '../src/adapters/tmux.js';
import {ContextMonitor} from '../src/domain/context-monitor.js';
import Database from 'better-sqlite3';
import {ALL_MIGRATIONS} from '../src/db/all-migrations.js';
import {migrate} from '../src/db/migrate.js';
const seat='writer@demo', input={sessionName:seat,runtime:'claude-code',usedPercentage:90};
const homes:string[]=[];
afterEach(()=>{vi.restoreAllMocks();for(const h of homes.splice(0))rmSync(h,{recursive:true,force:true});});
function fixture(manualPrepWaitMs:number|null=1000,guardDb?:Database.Database){
 const home=mkdtempSync(join(tmpdir(),'compaction-preparation-'));homes.push(home);
 let clock=10000,generation='generation-one',activity='idle';
 let onSleep:(()=>Promise<void>)|undefined;
 const db=guardDb??({prepare:()=>({get:()=>undefined,all:()=>[]})} as any);
 const writes:string[]=[],keys:string[][]=[];
 const policy={preparationRoot:'',enabled:true,thresholdPercent:80,preCompactInstruction:'Write a restore map.',compactInstruction:'',messageInline:'',messageFilePath:'',postRestoreAuditInstruction:''};
 const tmux={probeSession:vi.fn(async()=>({state:'present'})),sendText:vi.fn(async(_:string,text:string)=>{writes.push(text);return{ok:true};}),sendKeys:vi.fn(async(_:string,k:string[])=>{keys.push(k);return{ok:true};})};
 const guard=new SeatDeliveryGuard(db,()=>({nodeId:'node-one',session:seat,pane:'%1',occupant:generation}));
 Object.assign(tmux,{deliveryGuard:guard});
 const transport=new SessionTransport({db,rigRepo:{} as any,sessionRegistry:{} as any,tmuxAdapter:tmux as any,sleep:async(ms)=>{clock+=ms;},now:()=>new Date(clock),monotonicNow:()=>clock,waitForIdlePollMs:5});
 (transport as any).getSessionMeta=()=>({runtime:'claude-code',attachmentType:'tmux',nodeId:'node-one',pane:'%1',occupant:generation,resumeToken:'native-one'});
 (transport as any).claudeDeliveryObservation=async()=>({state:'unknown',detail:'injected process observation'});
 (transport as any).classifySendReadiness=async()=>({state:activity,reason:'fixture',evidenceSource:'fixture'});
 (transport as any).diagnoseProducerLink=async()=> 'fixture';
 const settings={resolveClaudeCompactionPolicy:()=>policy};
 const e=new ClaudeCompactionEnforcer(settings as any,transport,{openrigHome:home,...(manualPrepWaitMs===null?{}:{manualPrepWaitMs}),now:()=>clock,sleep:async(ms)=>{clock+=ms;await onSleep?.();},resolveOccupantGeneration:()=>generation});
 return{e,transport,tmux,guard,settings,onSleep:(fn:()=>Promise<void>)=>{onSleep=fn;},writes,keys,policy,home,clock:()=>clock,advance:(ms:number)=>{clock+=ms;},generation:(g:string)=>{generation=g;},activity:(s:string)=>{activity=s;}};
}
function stageMap(f:ReturnType<typeof fixture>,suffix=''){
 const a=f.e.getPreparationState(seat)!;mkdirSync(dirname(a.mapPath),{recursive:true});
 writeFileSync(a.mapPath+'.tmp',`# Restore map\nCurrent work and next step.\n${a.marker}${suffix}\n`);
}
const compacts=(f:ReturnType<typeof fixture>)=>f.writes.filter(t=>t.startsWith('/compact'));
// Real readable capture and managed send, including the adapter's final beforePaste check.
async function tinyPane(kind:'empty'|'unknown'|'typed'='empty',liveProbe=true,manualBudget?:number){
 const f=fixture(manualBudget);vi.spyOn(Date,'now').mockImplementation(()=>f.clock());
 if(manualBudget===undefined){await f.e.maybeAutoCompact(input);stageMap(f);}
 const frame=readFileSync(join(import.meta.dirname,'fixtures/input-box/claude-code-2.1.296/openrig-seat-accept-edits-idle.txt'),'utf8').trimEnd().split('\n');
 const row=frame.findLastIndex(line=>line.startsWith('❯'));
 if(kind==='typed')frame[row]='❯ keep this draft';
 const window={width:11,height:20,own:null as string|null,recorded:''};
 const screen=()=>window.width<120?'clipped pane':kind==='unknown'?'unclassified screen':`\x1b[0m${frame.join('\n')}`;
 const tmux=Object.assign(f.tmux,{
  hasSession:vi.fn(async()=>true),
  readWindow:vi.fn(async()=>({id:'@tiny',userOption:window.recorded})),
  listPanes:vi.fn(async()=>[{id:'%1',index:0,cwd:'/project',width:window.width,height:window.height,active:true}]),
  getWindowLocalOption:vi.fn(async()=>window.own),
  setWindowOption:vi.fn(async(_target:string,option:string,value:string)=>{if(option==='window-size')window.own=value;else window.recorded=value;return{ok:true};}),
  restoreWindowOption:vi.fn(async(_target:string,option:string,value:string|null)=>{if(option==='window-size')window.own=value;else window.recorded=value??'';return{ok:true};}),
  resizeWindow:vi.fn(async(_target:string,width:number,height:number)=>{window.width=width;window.height=height;window.own='manual';return{ok:true};}),
  getPaneCursorPosition:vi.fn(async()=>({x:kind==='typed'?17:2,y:row,width:window.width,height:window.height})),
  capturePaneContent:vi.fn(async()=>screen()),capturePaneScreen:vi.fn(async()=>screen()),
  sendText:vi.fn(async(_target:string,text:string,beforeInput?:()=>void,options?:{beforePaste?:()=>Promise<void>})=>{
   try{await options?.beforePaste?.();beforeInput?.();f.writes.push(text);return{ok:true};}
   catch(error){return{ok:false,code:(error as {code?:string}).code??'fixture_error',message:String(error)};}
  }),
 });
 if(liveProbe)delete(f.transport as any).classifySendReadiness;
 return{...f,tmux,window};
}
// Exercise the real hook freshness, pane classifier, final composer check and transport wait.
// Only the activity-store read and tmux I/O are fixtures; no readiness result is injected.
function exhaustedPrompt(f:Awaited<ReturnType<typeof tinyPane>>){
 const screen=f.tmux.capturePaneScreen.getMockImplementation()!;
 f.tmux.capturePaneScreen.mockImplementation(async()=>(await screen()).replace(/^▎.*$/m,'Context left until auto-compact: 0%'));
 f.tmux.capturePaneContent.mockImplementation(f.tmux.capturePaneScreen.getMockImplementation()!);
}
function preparationHook(f:ReturnType<typeof fixture>){
 const hook={state:'running',reason:'user_prompt_submit',evidenceSource:'runtime_hook',stale:false,eventAt:new Date(f.clock()).toISOString()};
 (f.transport as any).agentActivityStore={getLatestForNode:()=>hook};
}
it('fresh preparation hook ages out before the guarded compact send on a visibly idle pane',async()=>{
 const f=await tinyPane();exhaustedPrompt(f);preparationHook(f);const start=f.clock();
 await f.e.maybeAutoCompact(input);
 expect(compacts(f)).toHaveLength(1);
 expect(f.clock()-start).toBeGreaterThan(15_000);
 expect(f.window).toEqual({width:11,height:20,own:null,recorded:''});
});
for(const budget of [40_000,9_000])it(`manual skip-map final send keeps its original ${budget}ms deadline with a delayed preparation hook`,async()=>{
 const f=await tinyPane('empty',true,budget);f.window.width=120;f.window.height=40;
 exhaustedPrompt(f);
 // The prep hook can arrive between the initial idle observation and final guarded send.
 const wait=f.transport.waitUntilIdle.bind(f.transport);
 f.transport.waitUntilIdle=async(...args)=>{const result=await wait(...args);preparationHook(f);return result;};
 const start=f.clock(),result=await f.e.triggerManualCompact(input,{operatorInitiated:true,skipMap:true});
 expect(f.writes.filter(text=>!text.startsWith('/compact'))).toHaveLength(1);
 expect(result).toMatchObject({triggered:budget>15_000});
 expect(compacts(f)).toHaveLength(budget>15_000?1:0);
 expect(f.clock()-start).toBeLessThanOrEqual(budget);
 expect(f.e.getPreparationState(seat)?.deadlineAt).toBe(start+budget);
});
for(const pane of ['running','permission','unknown'] as const)it(`an aged preparation hook still cannot compact a ${pane} pane`,async()=>{
 const f=await tinyPane(pane==='unknown'?'unknown':'empty');
 if(pane==='running'||pane==='permission'){
  const screen=pane==='running'
   ?readFileSync(join(import.meta.dirname,'fixtures/input-box/claude-code-2.1.296/after-enter-0.4s.J.txt'),'utf8')
   :'Allow this command?\n❯ 1. Yes, continue\n  2. No, cancel\nPress enter to continue';
  f.tmux.capturePaneScreen.mockImplementation(async()=>screen);f.tmux.capturePaneContent.mockImplementation(async()=>screen);
 }
 preparationHook(f);const start=f.clock();await f.e.maybeAutoCompact(input);
 expect(f.clock()-start).toBeGreaterThan(15_000);
 expect(compacts(f)).toHaveLength(0);
});
for(const stop of ['cancel','replacement'] as const)it(`fresh-hook final wait still honors ${stop}`,async()=>{
 const f=await tinyPane();preparationHook(f);
 (f.transport as any).sleep=async(ms:number)=>{f.advance(ms);if(stop==='cancel')f.e.cancelPreparation(seat);else f.generation('generation-two');};
 await f.e.maybeAutoCompact(input);
 expect(compacts(f)).toHaveLength(0);
});
it.each(['live-pane','final-composer'])('submits managed /compact from an 11x20 pane through the %s readable read and restores the window',async gate=>{
 const f=await tinyPane('empty',gate==='live-pane');
 // The pre-existing readable path can classify this fixture and give the inherited sizing back.
 expect((await f.transport.capture(seat,{inputBox:true,readable:{width:120,height:40}})).inputBox).toMatchObject({status:'empty',confidence:'high'});
 expect(f.window).toEqual({width:11,height:20,own:null,recorded:''});
 await f.e.maybeAutoCompact(input);
 expect(f.window).toEqual({width:11,height:20,own:null,recorded:''});
 expect(compacts(f)).toHaveLength(1);
 expect(f.tmux.sendText).toHaveBeenCalledWith(seat,expect.stringMatching(/^\/compact/),expect.any(Function));
});
it.each(['unknown','typed'] as const)('a readable %s pane follows ordinary draft defaults and gives its window back',async kind=>{
 const f=await tinyPane(kind);
 const box=(await f.transport.capture(seat,{inputBox:true,readable:{width:120,height:40}})).inputBox;
 expect(box?.status).toBe(kind==='typed'?'typed':'no-input-box');
 await f.e.maybeAutoCompact(input);
 expect(compacts(f)).toHaveLength(kind==='typed'?1:0);
 expect(f.window).toEqual({width:11,height:20,own:null,recorded:''});
});
it('submits managed /compact when readable redraw settling exceeds the ordinary one-second idle wait',async()=>{
 const f=await tinyPane();
 expect((await f.transport.capture(seat,{inputBox:true,readable:{width:120,height:40}})).inputBox).toMatchObject({status:'empty',confidence:'high'});
 const screen=f.tmux.capturePaneScreen.getMockImplementation()!;
 let looks=0;
 f.tmux.capturePaneScreen.mockImplementation(async()=>++looks<=8?`redrawing ${looks}`:screen());
 const started=f.clock();
 await f.e.maybeAutoCompact(input);
 expect(f.clock()-started).toBeGreaterThan(1000);
 expect(looks).toBeGreaterThan(8);
 expect(f.window).toEqual({width:11,height:20,own:null,recorded:''});
 expect(compacts(f)).toHaveLength(1);
});
it('holds a completed map past its deadline instead of ending it (#2682), and persists the hold',async()=>{
 const f=fixture();await f.e.maybeAutoCompact(input);stageMap(f);
 f.advance(AUTO_PREP_WAIT_MS_DEFAULT+AUTO_RETRY_AFTER_STOP_MS_DEFAULT+1);f.e.reconcilePreparations();
 const state=f.e.getPreparationState(seat)!;
 expect(state).toMatchObject({status:'waiting',prepared:true,preparedReason:'map_complete_seat_never_idle'});
 const record=JSON.parse(readFileSync(join(dirname(state.mapPath),COMPACTION_RECORD_FILE),'utf8'));
 expect(record).toMatchObject({phase:'preparing',prepared:true,preparedReason:'map_complete_seat_never_idle'});expect(record.reason).toBeUndefined();
});
it.each(['incomplete-map','cancel-after-compact'] as const)('persists the computed end reason for %s',async end=>{
 const f=fixture();await f.e.maybeAutoCompact(input);
 if(end!=='incomplete-map')stageMap(f);
 if(end==='cancel-after-compact'){await f.e.maybeAutoCompact(input);expect(compacts(f)).toHaveLength(1);f.e.cancelPreparation(seat);}
 else{f.advance(AUTO_PREP_WAIT_MS_DEFAULT+1);f.e.reconcilePreparations();}
 const state=f.e.getPreparationState(seat)!;
 const reason=end==='incomplete-map'?'preparation_incomplete':'compaction_cancelled';
 expect(state).toMatchObject({status:'stopped',reason});
 const record=JSON.parse(readFileSync(join(dirname(state.mapPath),COMPACTION_RECORD_FILE),'utf8'));
 expect(record.phase).toBe('ended');expect(record.reason).toBe(reason);
});
it('polls wait after delivered prep, ordinary real transport still circulates, exact map releases once',async()=>{
 const f=fixture();expect(AUTO_PREP_WAIT_MS_DEFAULT).toBe(25*60_000);
 await f.e.maybeAutoCompact(input);await f.e.maybeAutoCompact(input);expect(compacts(f)).toHaveLength(0);
 expect(f.e.getPreparationState(seat)).toMatchObject({status:'waiting',delivery:'delivered'});
 await f.transport.send(seat,'ordinary work');expect(f.writes).toContain('ordinary work');
 stageMap(f);await f.e.maybeAutoCompact(input);await f.e.maybeAutoCompact(input);expect(compacts(f)).toHaveLength(1);
});
it('ignores old maps and incomplete or wrong-attempt final and temp files',async()=>{
 const f=fixture();writeFileSync(join(f.home,'RESTORE-MAP-old.md'),'old');await f.e.maybeAutoCompact(input);
 const a=f.e.getPreparationState(seat)!;mkdirSync(dirname(a.mapPath),{recursive:true});
 for(const text of ['partial',a.marker.replace(a.attemptId,'wrong-attempt'),a.marker.replace(a.occupantGeneration!,'wrong-occupant')]){
  writeFileSync(a.mapPath,text);writeFileSync(a.mapPath+'.tmp',text);await f.e.maybeAutoCompact(input);expect(compacts(f)).toHaveLength(0);
 }
 writeFileSync(a.mapPath+'.tmp',`# map\n${a.marker}\n`);await f.e.maybeAutoCompact(input);expect(compacts(f)).toHaveLength(1);
 expect(readFileSync(a.mapPath,'utf8')).toBe(`# map\n${a.marker}\n`);expect(existsSync(a.mapPath+'.tmp')).toBe(false);
});
for(const end of ['expiry','cancel','disable','replacement'])it(`${end} disarms; a late map cannot compact or start automatic prep again`,async()=>{
 const f=fixture();await f.e.maybeAutoCompact(input);
 await f.e.maybeAutoCompact({...input,usedPercentage:20});
 if(end==='expiry')f.advance(AUTO_PREP_WAIT_MS_DEFAULT+1);
 if(end==='cancel')f.e.cancelPreparation(seat);
 if(end==='disable')f.policy.enabled=false;
 if(end==='replacement')f.generation('generation-two');
 f.e.reconcilePreparations();stageMap(f);f.policy.enabled=true;
 await f.e.maybeAutoCompact(input);await f.e.maybeAutoCompact(input);
 expect(compacts(f)).toHaveLength(0);expect(f.writes).toHaveLength(1);expect(f.e.getPreparationState(seat)?.status).toBe('stopped');
 expect(existsSync(f.e.getPreparationState(seat)!.mapPath)).toBe(false);
});
for(const end of ['expiry','disable','replacement'])it(`after ${end}, automatic preparation starts again once the retry cooldown has passed`,async()=>{
 const f=fixture();await f.e.maybeAutoCompact(input);const first=f.e.getPreparationState(seat)!.attemptId;
 await f.e.maybeAutoCompact({...input,usedPercentage:20});
 if(end==='expiry')f.advance(AUTO_PREP_WAIT_MS_DEFAULT+1);
 if(end==='disable')f.policy.enabled=false;
 if(end==='replacement')f.generation('generation-two');
 f.e.reconcilePreparations();f.policy.enabled=true;
 await f.e.maybeAutoCompact(input);expect(f.writes).toHaveLength(1);
 f.advance(AUTO_RETRY_AFTER_STOP_MS_DEFAULT-1);await f.e.maybeAutoCompact(input);expect(f.writes).toHaveLength(1);
 f.advance(1);await f.e.maybeAutoCompact(input);
 const next=f.e.getPreparationState(seat)!;expect(next.attemptId).not.toBe(first);
 expect(next).toMatchObject({mode:'automatic',status:'waiting',delivery:'delivered'});expect(f.writes).toHaveLength(2);expect(compacts(f)).toHaveLength(0);
 stageMap(f);await f.e.maybeAutoCompact(input);expect(compacts(f)).toHaveLength(1);
});
it('a cancel after a stop keeps automatic preparation off after the retry cooldown',async()=>{
 const f=fixture();await f.e.maybeAutoCompact(input);f.advance(AUTO_PREP_WAIT_MS_DEFAULT+1);f.e.reconcilePreparations();
 expect(f.e.getPreparationState(seat)?.status).toBe('stopped');f.e.cancelPreparation(seat);
 f.advance(AUTO_RETRY_AFTER_STOP_MS_DEFAULT+1);await f.e.maybeAutoCompact(input);
 expect(f.writes).toHaveLength(1);expect(f.e.getPreparationState(seat)?.status).toBe('stopped');
});
it('an explicit cancel keeps automatic preparation off after the retry cooldown',async()=>{
 const f=fixture();await f.e.maybeAutoCompact(input);f.e.cancelPreparation(seat);
 f.advance(AUTO_RETRY_AFTER_STOP_MS_DEFAULT+1);await f.e.maybeAutoCompact(input);
 expect(f.writes).toHaveLength(1);expect(f.e.getPreparationState(seat)?.status).toBe('stopped');
});
it('a stopped manual preparation holds automatic preparation only until the retry cooldown has passed',async()=>{
 const f=fixture();expect(await f.e.triggerManualCompact(input,{operatorInitiated:true})).toMatchObject({triggered:false,reason:'preparation_incomplete'});
 expect(f.e.getPreparationState(seat)).toMatchObject({mode:'manual',status:'stopped'});
 const sent=f.writes.length;await f.e.maybeAutoCompact(input);expect(f.writes).toHaveLength(sent);
 f.advance(AUTO_RETRY_AFTER_STOP_MS_DEFAULT);await f.e.maybeAutoCompact(input);
 expect(f.e.getPreparationState(seat)).toMatchObject({mode:'automatic',status:'waiting'});expect(f.writes).toHaveLength(sent+1);
});
it('deadline begins when prep delivery returns, not before its await',async()=>{
 const f=fixture();const original=f.tmux.sendKeys.getMockImplementation()!;f.tmux.sendKeys.mockImplementationOnce(async(...args)=>{f.advance(60000);return original(...args);});
 await f.e.maybeAutoCompact(input);const a=f.e.getPreparationState(seat)!;expect(a.deadlineAt).toBe(f.clock()+AUTO_PREP_WAIT_MS_DEFAULT);
});
it('late successful prep transport completion cannot revive cancellation',async()=>{
 const f=fixture();let release!:()=>void;f.tmux.sendText.mockImplementationOnce(async()=>{await new Promise<void>(r=>release=r);return{ok:true};});
 const pending=f.e.maybeAutoCompact(input);await vi.waitFor(()=>expect(release).toBeTypeOf('function'));
 f.e.cancelPreparation(seat);release();await pending;stageMap(f);await f.e.maybeAutoCompact(input);expect(compacts(f)).toHaveLength(0);expect(f.e.getPreparationState(seat)?.status).toBe('stopped');
});
it('unanswered manual preparation expires within its original budget and is not latent',async()=>{
 const f=fixture();const r=await f.e.triggerManualCompact(input,{operatorInitiated:true});expect(r).toMatchObject({triggered:false,reason:'preparation_incomplete'});expect(compacts(f)).toHaveLength(0);
 stageMap(f);await f.e.maybeAutoCompact(input);expect(compacts(f)).toHaveLength(0);
});
it('explicit retry has a fresh attempt; one-use skip bypasses map only',async()=>{
 const f=fixture();await f.e.triggerManualCompact(input,{operatorInitiated:true});const old=f.e.getPreparationState(seat)!.attemptId;
 const r=await f.e.triggerManualCompact(input,{operatorInitiated:true,skipMap:true});expect(r.triggered).toBe(true);expect(f.e.getPreparationState(seat)!.attemptId).not.toBe(old);expect(compacts(f)).toHaveLength(1);
});
it('skip-map still respects a positive permission prompt',async()=>{
 const f=fixture();f.activity('needs_input');const r=await f.e.triggerManualCompact(input,{operatorInitiated:true,skipMap:true});expect(r.triggered).toBe(false);expect(compacts(f)).toHaveLength(0);
});
it('manual map wait holds no input lease: ordinary delivery completes before map publication',async()=>{
 const f=fixture();f.onSleep(async()=>{
  expect(f.guard.ownsLifecycle('node-one')).toBe(false);
  expect((await f.transport.send(seat,'ordinary during preparation')).ok).toBe(true);
  stageMap(f);
 });
 expect((await f.e.triggerManualCompact(input,{operatorInitiated:true})).triggered).toBe(true);
 expect(f.writes.indexOf('ordinary during preparation')).toBeLessThan(f.writes.findIndex(t=>t.startsWith('/compact')));
 expect(compacts(f)).toHaveLength(1);
});
it('definite prep preflight failures retry boundedly; transport uncertainty never replays',async()=>{
 const f=fixture();const send=vi.spyOn(f.transport,'send');send.mockResolvedValue({ok:false,sessionName:seat,sent:false,reason:'session_missing'});
 for(let i=0;i<5;i++)await f.e.maybeAutoCompact(input);expect(send).toHaveBeenCalledTimes(3);expect(f.e.getPreparationState(seat)?.status).toBe('stopped');
 const g=fixture();const uncertain=vi.spyOn(g.transport,'send').mockRejectedValue(new Error('response lost'));
 for(let i=0;i<4;i++)await g.e.maybeAutoCompact(input);expect(uncertain).toHaveBeenCalledTimes(1);expect(g.e.getPreparationState(seat)?.delivery).toBe('uncertain');
});
it('cancel between compact paste and Enter prevents execution and later replay',async()=>{
 const f=fixture();await f.e.maybeAutoCompact(input);stageMap(f);
 const original=f.tmux.sendText.getMockImplementation()!;f.tmux.sendText.mockImplementationOnce(async(...args)=>{const r=await original(...args);f.e.cancelPreparation(seat);return r;});
 const enters=f.keys.length;await f.e.maybeAutoCompact(input);await f.e.maybeAutoCompact(input);expect(f.keys).toHaveLength(enters);expect(compacts(f)).toHaveLength(1);
});
it('existing context poll reconciles expiry even with no fresh usage',async()=>{
 const f=fixture();await f.e.maybeAutoCompact(input);f.advance(AUTO_PREP_WAIT_MS_DEFAULT+1);
 const monitor=new ContextMonitor({prepare:()=>({all:()=>[]})} as any,{} as any,undefined,f.e);await monitor.pollOnce();expect(f.e.getPreparationState(seat)?.status).toBe('stopped');expect(compacts(f)).toHaveLength(0);
});

for(const mapBeforeRise of [true,false])it(`threshold dip retains the same attempt and deadline (map before rise: ${mapBeforeRise})`,async()=>{
 const f=fixture();await f.e.maybeAutoCompact(input);const original=f.e.getPreparationState(seat)!;
 f.advance(1000);await f.e.maybeAutoCompact({...input,usedPercentage:20});
 expect(f.e.getPreparationState(seat)).toMatchObject({attemptId:original.attemptId,deadlineAt:original.deadlineAt,status:'waiting'});
 if(mapBeforeRise)stageMap(f);
 await f.e.maybeAutoCompact(input);
 if(!mapBeforeRise){expect(compacts(f)).toHaveLength(0);expect(f.writes).toHaveLength(1);stageMap(f);await f.e.maybeAutoCompact(input);}
 await f.e.maybeAutoCompact(input);
 expect(f.e.getPreparationState(seat)).toMatchObject({attemptId:original.attemptId,deadlineAt:original.deadlineAt,status:'compact-sent'});
 // A high tick now delivers the owed boundary; it must not create another preparation/map.
 expect(f.writes.filter(t=>t.includes('automatic compaction preparation is now required'))).toHaveLength(1);
 expect(f.writes.at(-1)).toContain('OpenRig post-compaction turn boundary.');expect(compacts(f)).toHaveLength(1);
});
for(const boundary of ['writeFile','load-buffer','key-list'])it(`actual tmux adapter checks cancellation after ${boundary} await`,async()=>{
 const f=fixture();await f.e.maybeAutoCompact(input);stageMap(f);
 const commands:string[][]=[];let pasted=false,unlinked=false;
 const adapter=new TmuxAdapter(async()=>{throw new Error('unexpected shell execution');},{
  writeFile:async()=>{if(boundary==='writeFile')f.e.cancelPreparation(seat);},
  unlink:async()=>{unlinked=true;},tmpName:()=>'/tmp/injected-payload',bufferName:()=> 'injected-buffer',
 },async argv=>{
  commands.push(argv);
  if(argv[1]==='list-panes'){
   if(pasted && boundary==='key-list')f.e.cancelPreparation(seat);
   return '%1|0|/tmp|80|24|1';
  }
  if(argv[1]==='load-buffer' && boundary==='load-buffer')f.e.cancelPreparation(seat);
  if(argv[1]==='paste-buffer')pasted=true;
  return '';
 });
 vi.spyOn(adapter,'getPaneCursorPosition').mockResolvedValue({x:2,y:2,width:80,height:24});
 vi.spyOn(adapter,'capturePaneContent').mockResolvedValue('Ready\n────────────────────\n❯ \n────────────────────\n? for shortcuts\n');
 adapter.deliveryGuard=f.guard;(f.transport as any).tmuxAdapter=adapter;
 await f.e.maybeAutoCompact(input);await f.e.maybeAutoCompact(input);
 expect(commands.filter(c=>c[1]==='paste-buffer')).toHaveLength(boundary==='key-list'?1:0);
 expect(commands.filter(c=>c[1]==='send-keys')).toHaveLength(0);
 expect(unlinked).toBe(true);expect(f.e.getPreparationState(seat)?.status).toBe('stopped');
});

it('late completion of cancelled manual request cannot overwrite an explicit retry',async()=>{
 const f=fixture();const original=f.tmux.sendKeys.getMockImplementation()!;
 f.tmux.sendKeys.mockImplementationOnce(async(...args)=>{stageMap(f);return original(...args);});
 let release!:(value:any)=>void;
 vi.spyOn(f.transport,'waitUntilIdle').mockImplementationOnce(()=>new Promise(r=>{release=r;}));
 const old=f.e.triggerManualCompact(input,{operatorInitiated:true});
 await vi.waitFor(()=>expect(release).toBeTypeOf('function'));
 const oldId=f.e.getPreparationState(seat)!.attemptId;
 f.e.cancelPreparation(seat);
 expect((await f.e.triggerManualCompact(input,{operatorInitiated:true,skipMap:true})).triggered).toBe(true);
 release({ok:true});const oldResult=await old;expect(oldResult.triggered).toBe(false);
 if(!oldResult.triggered)expect(oldResult.preparation).toMatchObject({attemptId:oldId,delivery:'delivered'});
 expect(f.e.getPreparationState(seat)).toMatchObject({status:'compact-sent'});
 expect(f.e.getPreparationState(seat)!.attemptId).not.toBe(oldId);
 expect(f.e.getManualCompactionState(seat)?.stage).toBe('compact-sent');
});

it('uncertain compact receipt never replays an already submitted command, and its restore steps follow into an empty box',async()=>{
 const f=fixture();await f.e.maybeAutoCompact(input);stageMap(f);
 const send=f.transport.send.bind(f.transport);
 vi.spyOn(f.transport,'send').mockImplementationOnce(async(...args)=>{await send(...args);throw new Error('receipt lost after input');});
 vi.spyOn(f.transport,'capture').mockResolvedValue({ok:true,sessionName:seat,inputBox:{status:'empty'}} as any);
 await f.e.maybeAutoCompact(input);f.advance(60_001);
 await f.e.maybeAutoCompact(input);await f.e.maybeAutoCompact(input);
 // What the seat receives: the turn boundary and its restore request, never a second /compact.
 expect(compacts(f)).toHaveLength(1);expect(f.writes.some(t=>t.includes('restoring this Claude session after compaction'))).toBe(true);
 // Past the retry cooldown too: a /compact that may have run is never followed by a fresh preparation.
 const prompts=f.writes.filter(t=>t.includes('Write a restore map.')).length;
 f.advance(AUTO_RETRY_AFTER_STOP_MS_DEFAULT+1);await f.e.maybeAutoCompact(input);await f.e.maybeAutoCompact(input);
 expect(compacts(f)).toHaveLength(1);expect(f.writes.filter(t=>t.includes('Write a restore map.'))).toHaveLength(prompts);
});

it('skip-map cannot bypass typing guard or a changed occupant',async()=>{
 for(const change of ['guard','hold-mode','occupant']){
  const db=new Database(':memory:');
  try{
   migrate(db,ALL_MIGRATIONS);
   db.exec("INSERT INTO rigs(id,name) VALUES ('rig-demo','demo'); INSERT INTO nodes(id,rig_id,logical_id,runtime) VALUES ('node-one','rig-demo','writer','claude-code');");
   const f=fixture(1000,db);const original=f.transport.waitUntilIdle.bind(f.transport);
   vi.spyOn(f.transport,'waitUntilIdle').mockImplementationOnce(async(...args)=>{
    const r=await original(...args);
    // Activate the real persisted control: a mocked preference read does not
    // exercise the operation boundary or the compatible enabled selector.
    if(change!=='occupant')await f.guard.set('node-one',change==='guard'?true:{mode:'hold'},'operator','protect input during preparation');
    else f.generation('generation-two');
    return r;
   });
   const result=await f.e.triggerManualCompact(input,{operatorInitiated:true,skipMap:true});
   expect(result.triggered).toBe(false);expect(compacts(f)).toHaveLength(0);
   expect(result).toMatchObject({reason:change==='occupant'?'stale_generation':'typing_guard_enabled'});
  }finally{db.close();}
 }
});

it('a post-paste recipient conflict or unclassified transport failure does not replay prep',async()=>{
 for(const failure of [
  {ok:false,sessionName:seat,reason:'target_runtime_conflict',sent:true},
  {ok:false,sessionName:seat,reason:'guard_unavailable',sent:false},
 ]){
  const f=fixture();const send=vi.spyOn(f.transport,'send').mockResolvedValue(failure);
  for(let i=0;i<4;i++)await f.e.maybeAutoCompact(input);
  expect(send).toHaveBeenCalledTimes(1);
  expect(f.e.getPreparationState(seat)?.delivery).toBe('uncertain');
 }
});

it('manual started while auto was off still disarms on a subsequently observed disable',async()=>{
 const f=fixture();f.policy.enabled=false;
 f.onSleep(async()=>{
  f.policy.enabled=true;f.e.reconcilePreparations();
  f.policy.enabled=false;f.e.reconcilePreparations();stageMap(f);
 });
 expect(await f.e.triggerManualCompact(input,{operatorInitiated:true})).toMatchObject({triggered:false,reason:'disabled'});
 f.policy.enabled=true;await f.e.maybeAutoCompact(input);
 expect(compacts(f)).toHaveLength(0);expect(f.writes).toHaveLength(1);
});


it('manual preparation names the request and its existing UTC deadline, including time already spent',async()=>{
 const f=fixture(120_000);
 // Policy resolution consumes part of the already-started manual budget.
 vi.spyOn(f.settings,'resolveClaudeCompactionPolicy').mockImplementationOnce(()=>{f.advance(250);return f.policy;});
 const keys=f.tmux.sendKeys.getMockImplementation()!;
 f.tmux.sendKeys.mockImplementationOnce(async(...args)=>{f.advance(10_000);return keys(...args);});
 f.onSleep(async()=>{stageMap(f);});
 expect((await f.e.triggerManualCompact({...input,usedPercentage:4},{operatorInitiated:true})).triggered).toBe(true);
 const prompt=f.writes[0]!;
 expect(prompt).toContain('OpenRig manual compaction was requested');
 expect(prompt).not.toMatch(/automatic/i);
 expect(prompt).not.toContain('configured compaction threshold');
 expect(prompt).toContain('does not depend on the context threshold');
 expect(prompt).toContain('1970-01-01T00:02:10.000Z');
 expect(prompt).toContain('119750 ms remaining when this request was constructed');
 expect(prompt).toContain('not guaranteed remaining on receipt');
 expect(prompt).toContain('Delivery time, writing the complete restore map, and becoming idle share this deadline');
 expect(f.e.getPreparationState(seat)?.deadlineAt).toBe(130_000);
 expect(compacts(f)).toHaveLength(1);
});

it('automatic preparation gives the post-delivery ceiling without a fabricated pre-send deadline',async()=>{
 const f=fixture();const keys=f.tmux.sendKeys.getMockImplementation()!;
 f.tmux.sendKeys.mockImplementationOnce(async(...args)=>{f.advance(60_000);return keys(...args);});
 await f.e.maybeAutoCompact(input);
 const prompt=f.writes[0]!;
 expect(prompt).toContain('OpenRig automatic compaction preparation is now required');
 expect(prompt).toContain('Current context usage is 90%; configured compaction threshold is 80%');
 expect(prompt).toContain('25-minute ceiling starts after preparation delivery returns');
 expect(prompt).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
 expect(f.e.getPreparationState(seat)?.deadlineAt).toBe(f.clock()+AUTO_PREP_WAIT_MS_DEFAULT);
 expect(prompt).toContain('Keep the normal ranked restore-map content');
 expect(prompt).toContain('ordinary file-edit tool');
 expect(prompt).toContain('OpenRig will atomically publish');
 expect(prompt).not.toContain('then atomically rename it');
 expect(prompt).toContain(f.e.getPreparationState(seat)!.marker);
});

for(const expiry of ['missing map','idle after completed map'])it(`route distinguishes ${expiry} expiry`,async()=>{
 const f=fixture();
 if(expiry==='idle after completed map')f.onSleep(async()=>{stageMap(f);f.activity('busy');});
 vi.spyOn(f.transport,'resolveSessions').mockResolvedValue({ok:true,sessions:[seat]} as any);
 const app=new Hono();
 app.use('*',async(c,next)=>{
  c.set('compactionEnforcer' as never,f.e);
  c.set('sessionTransport' as never,f.transport);
  c.set('contextUsageStore' as never,{getForNode:()=>({availability:'known',usedPercentage:4})});
  // Canonical-only fixture: no bindings table exists for alias normalization.
  c.set('db' as never,{prepare:(sql:string)=>({get:()=>sql.includes('sqlite_master')?undefined:({node_id:'node-one',runtime:'claude-code'})})});
  await next();
 });
 app.route('/api/compaction',compactionRoutes());
 const response=await app.request('/api/compaction/trigger',{
  method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({session:seat}),
 });
 const body=await response.json();
 expect(response.status).toBe(409);
 expect(body.reason).toBe(expiry==='missing map'?'preparation_incomplete':'map_complete_seat_never_idle');
 expect(body.error).toContain(expiry==='missing map'?'restore map was not completed':'map complete, seat never idle');
 expect(body.error).toContain('managed compaction is disarmed');
 expect(f.e.getPreparationState(seat)?.status).toBe('stopped');
 expect(compacts(f)).toHaveLength(0);
});

function routeFixture(f:ReturnType<typeof fixture>, cwd?:string, request:Record<string,unknown>={}){
 vi.spyOn(f.transport,'resolveSessions').mockResolvedValue({ok:true,sessions:[seat]} as any);
 const app=new Hono();
 app.use('*',async(c,next)=>{
  c.set('compactionEnforcer' as never,f.e);
  c.set('sessionTransport' as never,f.transport);
  c.set('contextUsageStore' as never,{getForNode:()=>({availability:'known',usedPercentage:4})});
  // Canonical-only fixture: no bindings table exists for alias normalization.
  c.set('db' as never,{prepare:(sql:string)=>({get:()=>sql.includes('sqlite_master')?undefined:({node_id:'node-one',runtime:'claude-code',cwd})})});
  await next();
 });
 app.route('/api/compaction',compactionRoutes());
 return ()=>app.request('/api/compaction/trigger',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({session:seat,...request})});
}

for(const map of ['complete','removed'])it(`manual route classifies an idle-wait timeout with a ${map} map`,async()=>{
 const f=fixture();f.onSleep(async()=>{stageMap(f);f.activity('busy');});
 // The transport reports its own elapsed wait before the enforcer's clock observes the deadline.
 const idle=vi.spyOn(f.transport,'waitUntilIdle').mockImplementationOnce(async(_session,remaining)=>{
  expect(remaining).toBeGreaterThan(0);
  const a=f.e.getPreparationState(seat)!;
  if(map==='removed')for(const path of [a.mapPath,a.mapPath+'.tmp']){
   rmSync(path,{force:true});expect(existsSync(path)).toBe(false);
  }
  return {ok:false,reason:'wait_for_idle_timeout',waitedMs:remaining,attempts:1} as any;
 });
 const response=await routeFixture(f)();const body=await response.json();
 expect(response.status).toBe(409);
 expect(body.reason).toBe(map==='complete'?'map_complete_seat_never_idle':'preparation_incomplete');
 expect(body.error).toContain(map==='complete'?'map complete, seat never idle':'restore map was not completed');
 expect(body.preparation).toMatchObject({delivery:'delivered',compact:'not_sent'});
 expect(f.e.getPreparationState(seat)).toMatchObject({status:'stopped',reason:body.reason});
 expect(idle).toHaveBeenCalledTimes(1);expect(compacts(f)).toHaveLength(0);expect(f.writes).toHaveLength(1);
});

it('manual route preserves a non-timeout idle-wait refusal after map completion',async()=>{
 const f=fixture();f.onSleep(async()=>{stageMap(f);f.activity('busy');});
 vi.spyOn(f.transport,'waitUntilIdle').mockResolvedValueOnce({ok:false,reason:'transport_unavailable'} as any);
 const response=await routeFixture(f)();const body=await response.json();
 expect(response.status).toBe(409);expect(body.reason).toBe('transport_unavailable');
 expect(compacts(f)).toHaveLength(0);expect(f.writes).toHaveLength(1);
});

// Someone who ran rig compact --skip-map: no map was needed, so a wait that ends without /compact is about the seat never
// reading idle. The result says so, names OpenRig's latest reading of the seat, and never suggests --skip-map again.
for(const pane of ['running','unknown'] as const)it(`a --skip-map request whose seat reads ${pane} to the end of its wait says what happened and never suggests --skip-map`,async()=>{
 const f=fixture();
 let reading={state:'idle',reason:'fixture'};
 (f.transport as any).classifySendReadiness=async()=>({...reading,evidenceSource:'fixture'});
 // The preparation request goes in at an idle seat; every reading after it is the same.
 const wait=f.transport.waitUntilIdle.bind(f.transport);
 f.transport.waitUntilIdle=async(...args)=>{reading=pane==='running'?{state:'running',reason:'fixture_working'}:{state:'unknown',reason:'no_activity_signal'};return wait(...args);};
 const response=await routeFixture(f,undefined,{skipMap:true})();const body=await response.json();
 expect(response.status).toBe(409);
 expect(body.reason).toBe('preparation_incomplete');
 expect(body.error).not.toContain('--skip-map once');
 expect(body.error).not.toContain('use --skip-map');
 expect(body.error).not.toContain('restore map was not completed');
 expect(body.error).toContain("ran with --skip-map, so it didn't wait for a restore map. It waited for the seat to read idle after the preparation request. That didn't happen within the 180-second wait, so /compact was not sent");
 expect(body.error).toContain('/compact was not sent');
 expect(body.error).toContain(pane==='running'?'was still working (fixture_working)':"couldn't tell whether it was working or idle (no_activity_signal)");
 expect(body.error).toContain("--skip-map doesn't change this wait");
 expect(body.error).toContain(`rig capture '${seat}'`);
 expect(body.error).toContain(`rig send '${seat}' /compact --raw --verify`);
 expect(body.preparation).toMatchObject({delivery:'delivered',compact:'not_sent',skipMap:true,
  latestReading:pane==='running'?{state:'running',reason:'fixture_working'}:{state:'unknown',reason:'no_activity_signal'}});
 // --state shows the same facts.
 expect(f.e.getPreparationState(seat)).toMatchObject({status:'stopped',reason:'preparation_incomplete',skipMap:true,latestReading:{state:pane}});
 expect(compacts(f)).toHaveLength(0);expect(f.writes).toHaveLength(1);
 // The preparation request itself told the seat that /compact follows its idle, not its map.
 expect(f.writes[0]).not.toContain('OpenRig will wait for this exact completed map');
 expect(f.writes[0]).toContain('This request was made with --skip-map: OpenRig sends /compact as soon as this seat reads idle, without waiting for the map');
});

it('a request without --skip-map whose map never completes keeps the --skip-map advice, says what it skips, and names the latest reading',async()=>{
 // A budget past two reading intervals, so the map wait reads the seat.
 const f=fixture(3*MANUAL_SEAT_READ_INTERVAL_MS);f.onSleep(async()=>{f.activity('running');});
 const response=await routeFixture(f)();const body=await response.json();
 expect(response.status).toBe(409);
 expect(body.reason).toBe('preparation_incomplete');
 expect(body.error).toContain('restore map was not completed');
 expect(body.error).toContain('was still working (fixture)');
 expect(body.error).toContain('use --skip-map once: it skips only the map, and /compact still waits for the seat to read idle');
 expect(body.preparation).toMatchObject({delivery:'delivered',compact:'not_sent',latestReading:{state:'running',reason:'fixture'}});
 expect(body.preparation.skipMap).toBeUndefined();
 expect(compacts(f)).toHaveLength(0);
 // Without --skip-map the preparation request still says OpenRig waits for the map.
 expect(f.writes[0]).toContain('OpenRig will wait for this exact completed map before managed /compact');
 expect(f.writes[0]).not.toContain('This request was made with --skip-map');
});

it('a completed map whose seat reads unknown to the end of the wait names that reading and the plain /compact route',async()=>{
 const f=fixture();
 let reading={state:'idle',reason:'fixture'};
 (f.transport as any).classifySendReadiness=async()=>({...reading,evidenceSource:'fixture'});
 f.onSleep(async()=>{stageMap(f);reading={state:'unknown',reason:'no_activity_signal'};});
 const response=await routeFixture(f)();const body=await response.json();
 expect(response.status).toBe(409);
 expect(body.reason).toBe('map_complete_seat_never_idle');
 expect(body.error).toContain('map complete, seat never idle');
 expect(body.error).toContain("couldn't tell whether it was working or idle (no_activity_signal)");
 expect(body.error).toContain(`rig send '${seat}' /compact --raw --verify`);
 expect(body.error).not.toContain('--skip-map');
 expect(body.preparation).toMatchObject({latestReading:{state:'unknown',reason:'no_activity_signal'}});
 expect(compacts(f)).toHaveLength(0);
});

// The next three cases come from the independent code read of this change: a wait that runs out before the preparation
// request is written, and a reading's time at the end of the wait.
for(const skipMap of [true,false])it(`a ${skipMap?'--skip-map ':''}request whose wait runs out before its preparation request is written says nothing was sent, and never suggests --skip-map`,async()=>{
 const f=fixture();
 vi.spyOn(f.transport,'send').mockImplementationOnce(async(_session,_text,opts:any)=>{
  f.advance(1000);
  await opts.beforeWrite(); // Reconcile at the real write boundary: stopped, before any input.
  throw new Error('unreachable after the stopped preparation');
 });
 const response=await routeFixture(f,undefined,skipMap?{skipMap:true}:{})();const body=await response.json();
 expect(response.status).toBe(409);
 expect(body.reason).toBe('preparation_incomplete');
 expect(body.preparation).toMatchObject({delivery:'not_sent',compact:'not_sent'});
 expect(body.preparation.skipMap).toBe(skipMap?true:undefined);
 expect(body.error).not.toContain('--skip-map once');
 expect(body.error).not.toContain('use --skip-map');
 expect(body.error).not.toContain('restore map was not completed');
 expect(body.error).not.toContain('Preparation was sent');
 expect(body.error).toContain(`(attempt ${body.preparation.attemptId}): the 180-second wait ran out before its preparation request was written, so nothing was sent to the seat, neither the preparation request nor /compact`);
 if(skipMap)expect(body.error).toContain('It ran with --skip-map, so no restore map was involved.');
 else expect(body.error).not.toContain('--skip-map');
 expect(body.error).toContain(`rig capture '${seat}'`);
 expect(compacts(f)).toHaveLength(0);expect(f.writes).toHaveLength(0);
});

it('the wait handing back its last reading at the deadline keeps the time that reading completed',async()=>{
 const f=fixture();let observedAt=0;
 vi.spyOn(f.transport,'waitUntilIdle').mockImplementationOnce(async(_session,remaining,_signal,opts:any)=>{
  observedAt=f.clock();
  const activity={state:'running',reason:'fixture_working',evidenceSource:'fixture'} as any;
  opts.onObservation(activity);
  expect(f.e.getPreparationState(seat)?.latestReading?.observedAt).toBe(observedAt);
  f.advance(remaining);
  return{ok:false,reason:'wait_for_idle_timeout',error:'fixture timeout',activity,waitedMs:remaining,attempts:1};
 });
 const response=await routeFixture(f,undefined,{skipMap:true})();const body=await response.json();
 expect(body.reason).toBe('preparation_incomplete');
 expect(body.preparation.latestReading).toMatchObject({state:'running',reason:'fixture_working',observedAt});
 expect(f.e.getPreparationState(seat)?.latestReading?.observedAt).toBe(observedAt);
 expect(body.error).toContain(`OpenRig's latest reading of the seat, at ${new Date(observedAt).toISOString()}, was still working (fixture_working).`);
 expect(compacts(f)).toHaveLength(0);
});

it('a wait in which no reading completed says so, and never reads as an unreadable seat',async()=>{
 const f=fixture();
 vi.spyOn(f.transport,'waitUntilIdle').mockImplementationOnce(async(_session,remaining)=>{
  f.advance(remaining);
  // What the transport hands back when no observation completed within the wait.
  return{ok:false,reason:'target_activity_unknown',error:'fixture timeout',waitedMs:remaining,attempts:1,
   activity:{state:'unknown',reason:'no_observation_in_time',evidenceSource:'pane_heuristic',sampledAt:new Date(f.clock()).toISOString(),evidence:null}} as any;
 });
 const response=await routeFixture(f,undefined,{skipMap:true})();const body=await response.json();
 expect(body.reason).toBe('preparation_incomplete');
 expect(body.preparation.latestReading).toBeUndefined();
 expect(body.error).toContain('No reading of the seat completed during the wait.');
 expect(body.error).not.toContain('unreadable');
 expect(compacts(f)).toHaveLength(0);
});

it('preparation receipt: unresolved permission at deadline discloses the delivered prep and exact attempt',async()=>{
 const f=fixture();f.onSleep(async()=>{stageMap(f);f.activity('needs_input');});
 const res=await routeFixture(f)();const body=await res.json();
 expect(res.status).toBe(409);expect(body.reason).toBe('preparation_needs_input');expect(body.error).toContain('Answer the prompt in the seat');
 expect(body.preparation).toMatchObject({attemptId:f.e.getPreparationState(seat)!.attemptId,delivery:'delivered'});
 expect(body.error).toContain('Preparation was sent');expect(body.error).not.toContain('could not be sent');
 expect(body.error).toContain('disarmed');expect(compacts(f)).toHaveLength(0);expect(f.writes).toHaveLength(1);
});
it('preparation receipt: lost send reply is uncertainty, not an unsent refusal',async()=>{
 const f=fixture();vi.spyOn(f.transport,'send').mockRejectedValueOnce(new Error('receipt lost'));
 const body=await (await routeFixture(f)()).json();
 expect(body.preparation.delivery).toBe('uncertain');expect(body.error).toContain('may have reached');
 expect(body.error).not.toContain('Preparation was sent');expect(compacts(f)).toHaveLength(0);
});
it('preparation receipt: positive permission prompt before prep is an unsent refusal',async()=>{
 const f=fixture();f.activity('needs_input');
 const body=await (await routeFixture(f)()).json();
 expect(body.preparation.delivery).toBe('not_sent');expect(body.error).toContain('could not be sent');
 expect(f.writes).toHaveLength(0);
});
it('registered cwd: manual route selects a self-ignoring map inside the launch workspace',async()=>{
 const f=fixture();const cwd=join(f.home,'code repo');mkdirSync(cwd);
 execFileSync('git',['-c','init.templateDir=','init','--quiet',cwd]);
 f.onSleep(async()=>{stageMap(f);});
 expect((await routeFixture(f,cwd)()).status).toBe(200);
 const a=f.e.getPreparationState(seat)!;
 expect(a.mapPath).toBe(join(cwd,'.openrig','compaction','preparation',seat,a.attemptId,'RESTORE-MAP.md'));
 expect(readFileSync(join(cwd,'.openrig','compaction','.gitignore'),'utf8')).toBe('*\n');
 expect(f.writes[0]).toContain(JSON.stringify(a.mapPath));expect(compacts(f)).toHaveLength(1);
 // The map and the ignore file itself stay out of an ordinary git add -A.
 execFileSync('git',['-C',cwd,'add','-A']);
 expect(execFileSync('git',['-C',cwd,'ls-files'],{encoding:'utf8'})).toBe('');
});
it('registered cwd: automatic monitor forwards the launch workspace and isolates sibling maps',async()=>{
 const f=fixture();const cwd=join(f.home,'code repo');mkdirSync(cwd);
 const usage={availability:'known',fresh:true,usedPercentage:90};
 const db={prepare:()=>({all:()=>[{node_id:'node-one',session_id:1,session_name:seat,runtime:'claude-code',cwd,startup_status:'ready'}]})};
 const store={readAndNormalize:()=>usage,persist:(_node: unknown, accepted: unknown)=>accepted};
 const monitor=new ContextMonitor(db as any,store as any,undefined,f.e);
 await monitor.pollOnce();
 const a=f.e.getPreparationState(seat)!;
 expect(a.mapPath).toBe(join(cwd,'.openrig','compaction','preparation',seat,a.attemptId,'RESTORE-MAP.md'));
 await f.e.maybeAutoCompact({...input,sessionName:'sibling@demo',cwd} as any);
 const b=f.e.getPreparationState('sibling@demo')!;
 expect(b.mapPath).not.toBe(a.mapPath);expect(compacts(f)).toHaveLength(0);
});
it('registered cwd: absent, relative or unwritable cwd preserves the legacy map location',async()=>{
 for(const cwd of [undefined,'relative',join('/dev/null','unwritable')]){
  const f=fixture();await f.e.maybeAutoCompact({...input,cwd} as any);
  expect(f.e.getPreparationState(seat)!.mapPath).toBe(join(f.home,'compaction','preparation',seat,f.e.getPreparationState(seat)!.attemptId,'RESTORE-MAP.md'));
  expect(f.writes).toHaveLength(1);
 }
});

it('preparation contract: prompt qualifies later refusal and the shipped skill follows its named map',async()=>{
 const f=fixture();await f.e.maybeAutoCompact(input);
 expect(f.writes[0]).toContain('This preparation turn does not guarantee /compact');
 const skill=readFileSync(new URL('../assets/plugins/openrig-core/skills/claude-compaction-restore/SKILL.md',import.meta.url),'utf8');
 expect(skill).toContain('exact path named in OpenRig');
 expect(skill).toContain('Do not substitute the seat folder');
 expect(skill).toContain('Only when none names a path');
});

it('preparation receipt: unknown activity at the final short send is not an unsent refusal',async()=>{
 const f=fixture(10_000);f.onSleep(async()=>{stageMap(f);});
 const wait=f.transport.waitUntilIdle.bind(f.transport);
 vi.spyOn(f.transport,'waitUntilIdle').mockImplementationOnce(async(...args)=>{
  const result=await wait(...args);f.activity('unknown');return result;
 });
 const body=await (await routeFixture(f)()).json();
 expect(body.reason).toBe('target_activity_unknown');
 expect(body.preparation.delivery).toBe('delivered');expect(body.error).toContain('Preparation was sent');
 expect(body.error).not.toContain('Refused:');expect(compacts(f)).toHaveLength(0);expect(f.writes).toHaveLength(1);
});

for(const kind of ['regular','symlink'])it(`workspace setup: preserves an existing ${kind} ignore file and falls back`,async()=>{
 const f=fixture(),cwd=join(f.home,'repo'),root=join(cwd,'.openrig','compaction');mkdirSync(root,{recursive:true});
 const ignore=join(root,'.gitignore'),outside=join(f.home,'unrelated.txt'),original='# user policy\nlogs/\n!shared.txt\n';
 if(kind==='symlink'){writeFileSync(outside,original);symlinkSync(outside,ignore);}else writeFileSync(ignore,original);
 await f.e.maybeAutoCompact({...input,cwd});
 expect(readFileSync(ignore,'utf8')).toBe(original);
 if(kind==='symlink'){expect(lstatSync(ignore).isSymbolicLink()).toBe(true);expect(readFileSync(outside,'utf8')).toBe(original);}
 const a=f.e.getPreparationState(seat)!;
 expect(a.mapPath).toBe(join(f.home,'compaction','preparation',seat,a.attemptId,'RESTORE-MAP.md'));
 expect(f.writes[0]).toContain(JSON.stringify(a.mapPath));
});
it('workspace setup: reuses an owned equivalent regular ignore without rewriting it',async()=>{
 const f=fixture(),cwd=join(f.home,'repo'),root=join(cwd,'.openrig','compaction');mkdirSync(root,{recursive:true});
 const ignore=join(root,'.gitignore');writeFileSync(ignore,'*\n');utimesSync(ignore,100,100);
 const before=statSync(ignore);
 await f.e.maybeAutoCompact({...input,cwd});
 const after=statSync(ignore),a=f.e.getPreparationState(seat)!;
 expect(after.ino).toBe(before.ino);expect(after.mtimeMs).toBe(before.mtimeMs);expect(readFileSync(ignore,'utf8')).toBe('*\n');
 expect(a.mapPath).toBe(join(root,'preparation',seat,a.attemptId,'RESTORE-MAP.md'));
});
it('workspace setup: a preparation file preserves its bytes and selects the home fallback',async()=>{
 const f=fixture(),cwd=join(f.home,'repo'),root=join(cwd,'.openrig','compaction');mkdirSync(root,{recursive:true});
 const blocker=join(root,'preparation');writeFileSync(blocker,'keep descendant');
 await f.e.maybeAutoCompact({...input,cwd});
 const a=f.e.getPreparationState(seat)!;
 expect(a.mapPath).toBe(join(f.home,'compaction','preparation',seat,a.attemptId,'RESTORE-MAP.md'));
 expect(readFileSync(blocker,'utf8')).toBe('keep descendant');expect(f.writes[0]).toContain(JSON.stringify(a.mapPath));
});
it('workspace setup: publishes only after creating the actual attempt parent',async()=>{
 const f=fixture(),cwd=join(f.home,'repo');mkdirSync(cwd);
 await f.e.maybeAutoCompact({...input,cwd});
 const a=f.e.getPreparationState(seat)!;
 expect(statSync(dirname(a.mapPath)).isDirectory()).toBe(true);
 expect(a.mapPath).toBe(join(cwd,'.openrig','compaction','preparation',seat,a.attemptId,'RESTORE-MAP.md'));
 stageMap(f);await f.e.maybeAutoCompact({...input,cwd});expect(compacts(f)).toHaveLength(1);
});
it.skipIf(process.getuid?.()===0)('workspace setup: an unwritable descendant selects the home fallback',async()=>{
 const f=fixture(),cwd=join(f.home,'repo'),parent=join(cwd,'.openrig','compaction','preparation');mkdirSync(parent,{recursive:true});chmodSync(parent,0o500);
 try{
  await f.e.maybeAutoCompact({...input,cwd});const a=f.e.getPreparationState(seat)!;
  expect(a.mapPath).toBe(join(f.home,'compaction','preparation',seat,a.attemptId,'RESTORE-MAP.md'));
 }finally{chmodSync(parent,0o700);}
});

for(const mode of ['automatic','manual'])it(`${mode}: daemon publishes the complete temp bytes before compact input`,async()=>{
 const f=fixture();let completed='';let inode=0;
 const finish=()=>{stageMap(f);const a=f.e.getPreparationState(seat)!;completed=readFileSync(a.mapPath+'.tmp','utf8');inode=statSync(a.mapPath+'.tmp').ino;expect(existsSync(a.mapPath)).toBe(false);};
 const send=f.tmux.sendText.getMockImplementation()!;
 f.tmux.sendText.mockImplementation(async(...args)=>{
  if(args[1].startsWith('/compact')){
   const a=f.e.getPreparationState(seat)!;
   expect(readFileSync(a.mapPath,'utf8')).toBe(completed);
   expect(statSync(a.mapPath).ino).toBe(inode);expect(existsSync(a.mapPath+'.tmp')).toBe(false);
  }
  return send(...args);
 });
 if(mode==='manual'){f.onSleep(async()=>{finish();});expect((await f.e.triggerManualCompact(input,{operatorInitiated:true})).triggered).toBe(true);}
 else{await f.e.maybeAutoCompact(input);finish();await f.e.maybeAutoCompact(input);}
 expect(compacts(f)).toHaveLength(1);
});
it('an already complete final map remains compatible and is not overwritten by temp bytes',async()=>{
 const f=fixture();await f.e.maybeAutoCompact(input);stageMap(f);
 const a=f.e.getPreparationState(seat)!;renameSync(a.mapPath+'.tmp',a.mapPath);
 const original=readFileSync(a.mapPath,'utf8'),inode=statSync(a.mapPath).ino;
 writeFileSync(a.mapPath+'.tmp',`different map\n${a.marker}\n`);
 await f.e.maybeAutoCompact(input);
 expect(compacts(f)).toHaveLength(1);expect(readFileSync(a.mapPath,'utf8')).toBe(original);expect(statSync(a.mapPath).ino).toBe(inode);
});
it('failed publication retains the temp map and sends no compact',async()=>{
 const f=fixture();await f.e.maybeAutoCompact(input);stageMap(f);
 const a=f.e.getPreparationState(seat)!;mkdirSync(a.mapPath);
 await f.e.maybeAutoCompact(input);await f.e.maybeAutoCompact(input);
 expect(compacts(f)).toHaveLength(0);expect(readFileSync(a.mapPath+'.tmp','utf8')).toContain(a.marker);
});
for(const end of ['expiry','cancel','disable','replacement'])it(`manual ${end} during idle wait never publishes the temp or compacts`,async()=>{
 const f=fixture();f.onSleep(async()=>{stageMap(f);});
 const idle=vi.spyOn(f.transport,'waitUntilIdle').mockImplementationOnce(async()=>{
  if(end==='expiry')f.advance(1001);
  if(end==='cancel')f.e.cancelPreparation(seat);
  if(end==='disable')f.policy.enabled=false;
  if(end==='replacement')f.generation('generation-two');
  return {ok:true,activity:{state:'idle',reason:'fixture',evidenceSource:'fixture'},waitedMs:0,attempts:1} as any;
 });
 expect(await f.e.triggerManualCompact(input,{operatorInitiated:true})).toMatchObject({triggered:false,reason:{expiry:'map_complete_seat_never_idle',cancel:'preparation_cancelled',disable:'disabled',replacement:'stale_generation'}[end]});
 expect(idle).toHaveBeenCalledTimes(1);
 expect(compacts(f)).toHaveLength(0);expect(existsSync(f.e.getPreparationState(seat)!.mapPath)).toBe(false);
});
it('legacy fallback parent is created before asking the seat to edit its temp file',async()=>{
 const f=fixture();await f.e.maybeAutoCompact(input);
 const a=f.e.getPreparationState(seat)!;
 expect(statSync(dirname(a.mapPath)).isDirectory()).toBe(true);
 writeFileSync(a.mapPath+'.tmp',`# legacy map\n${a.marker}\n`);
 await f.e.maybeAutoCompact(input);expect(compacts(f)).toHaveLength(1);
});


for (const mode of ['manual', 'automatic'] as const) it(`configured preparation root: ${mode} publishes outside the launch workspace`, async () => {
 const f=fixture(),cwd=join(f.home,'denied launch directory'),root=join(f.home,'allowed maps');
 mkdirSync(cwd);f.policy.preparationRoot=root;
 // A writable cwd is still selected away from: POSIX writability cannot prove Claude permission.
 mkdirSync(join(cwd,'.claude'));writeFileSync(join(cwd,'.claude','settings.json'),JSON.stringify({permissions:{deny:[`Edit(${cwd}/**)`]}}));
 if(mode==='manual'){
  f.onSleep(async()=>{stageMap(f);});
  expect((await routeFixture(f,cwd)()).status).toBe(200);
 }else{
  await f.e.maybeAutoCompact({...input,cwd});stageMap(f);
  await f.e.maybeAutoCompact({...input,cwd});
 }
 const a=f.e.getPreparationState(seat)!;
 expect(a.mapPath).toBe(join(root,seat,a.attemptId,'RESTORE-MAP.md'));
 expect(readFileSync(join(root,'.gitignore'),'utf8')).toBe('*\n');
 expect(existsSync(join(cwd,'.openrig'))).toBe(false);
 expect(readFileSync(a.mapPath,'utf8')).toContain(a.marker);
 expect(existsSync(a.mapPath+'.tmp')).toBe(false);
 expect(compacts(f)).toHaveLength(1);
 expect(f.writes[0]).toContain(JSON.stringify(a.mapPath+'.tmp'));
 f.policy.preparationRoot=join(f.home,'new maps');
 await f.e.maybeAutoCompact({...input,cwd,usedPercentage:20});
 await f.e.maybeAutoCompact({...input,cwd,usedPercentage:20});
 expect(f.writes.at(-1)).toContain(`This attempt's restore map is ${a.mapPath}; read it.`);
 expect(f.writes.at(-1)).toContain("read this preparation attempt's restore map and use the restore packet as a lookup");
 expect(f.writes.at(-1)).not.toContain('read your newest restore map');
 expect(f.writes.at(-1)).not.toContain(f.policy.preparationRoot);
});

it('configured preparation root: stays bound to the attempt while later seats use new settings',async()=>{
 const f=fixture(),root=join(f.home,'maps');f.policy.preparationRoot=root;
 await f.e.maybeAutoCompact(input);const first=f.e.getPreparationState(seat)!;
 f.policy.preparationRoot=join(f.home,'new maps');
 await f.e.maybeAutoCompact({...input,sessionName:'sibling@demo'});
 expect(f.e.getPreparationState('sibling@demo')!.mapPath).toContain(join(f.policy.preparationRoot,'sibling@demo'));
 expect(f.e.getPreparationState(seat)!.mapPath).toBe(first.mapPath);
 stageMap(f);await f.e.maybeAutoCompact(input);
 expect(readFileSync(first.mapPath,'utf8')).toContain(first.marker);
});

for(const mode of ['manual','automatic'] as const)it(`configured preparation root: ${mode} keeps the bounded command and carries the original long path and instruction into restore`,async()=>{
 const f=fixture();
 const root=join(f.home,...Array.from({length:8},()=> 'allowed-map-directory-'.repeat(4)));
 const instruction='Keep the outstanding decision and its supporting source. '.repeat(30).trim();
 f.policy.preparationRoot=root;f.policy.compactInstruction=instruction;
 const finish=()=>{
  stageMap(f);
  f.policy.preparationRoot=join(f.home,'later maps');
  f.policy.compactInstruction='A later instruction belongs to a later attempt.';
 };
 if(mode==='manual'){
  f.onSleep(async()=>{finish();});
  expect((await f.e.triggerManualCompact(input,{operatorInitiated:true})).triggered).toBe(true);
 }else{
  await f.e.maybeAutoCompact(input);finish();await f.e.maybeAutoCompact(input);
 }
 const attempt=f.e.getPreparationState(seat)!;
 expect(attempt.mapPath).toBe(join(root,seat,attempt.attemptId,'RESTORE-MAP.md'));
 expect(compacts(f)).toHaveLength(1);
 expect(compacts(f)[0]!.length).toBeLessThanOrEqual(600);
 expect(compacts(f)[0]).not.toContain(attempt.mapPath);
 expect(compacts(f)[0]).not.toContain(instruction);
 const unsampled={sessionName:seat,runtime:'claude-code'};
 await f.e.drainPendingPostCompactStage(unsampled);
 await f.e.drainPendingPostCompactStage(unsampled);
 const restore=f.writes.at(-1)!;
 expect(restore).toContain(`This attempt's restore map is ${attempt.mapPath}; read it.`);
 expect(restore).toContain(instruction);
 expect(restore).not.toContain(f.policy.preparationRoot);
 expect(restore).not.toContain(f.policy.compactInstruction);
});

it('configured preparation root: skip-map still uses an optional map completed at this attempt path',async()=>{
 const f=fixture();f.policy.preparationRoot=join(f.home,'allowed maps');
 expect((await f.e.triggerManualCompact(input,{operatorInitiated:true,skipMap:true})).triggered).toBe(true);
 const attempt=f.e.getPreparationState(seat)!;stageMap(f);
 f.policy.preparationRoot=join(f.home,'later maps');
 const unsampled={sessionName:seat,runtime:'claude-code'};
 await f.e.drainPendingPostCompactStage(unsampled);
 await f.e.drainPendingPostCompactStage(unsampled);
 expect(f.writes.at(-1)).toContain(`This attempt's restore map is ${attempt.mapPath}.tmp; read it.`);
 expect(f.writes.at(-1)).not.toContain('No restore map was required');
 expect(f.writes.at(-1)).not.toContain(f.policy.preparationRoot);
 expect(existsSync(attempt.mapPath)).toBe(false);
 expect(compacts(f)).toHaveLength(1);
});

for(const mode of ['manual','automatic'] as const)it(`configured preparation root: ${mode} restore without a usage sample retains the published map until audit`,async()=>{
 const f=fixture();f.policy.preparationRoot=join(f.home,'original maps');
 if(mode==='manual'){
  f.onSleep(async()=>{stageMap(f);});
  expect((await f.e.triggerManualCompact(input,{operatorInitiated:true})).triggered).toBe(true);
 }else{
  await f.e.maybeAutoCompact(input);stageMap(f);await f.e.maybeAutoCompact(input);
 }
 const a=f.e.getPreparationState(seat)!;
 f.policy.preparationRoot=join(f.home,'later maps');
 const send=vi.spyOn(f.transport,'send');
 const unsampled={sessionName:seat,runtime:'claude-code'};
 expect((await f.e.drainPendingPostCompactStage(unsampled)).triggered).toBe(true);
 expect(f.e.getPreparationState(seat)?.mapPath).toBe(a.mapPath);
 expect((await f.e.drainPendingPostCompactStage(unsampled)).triggered).toBe(true);
 expect(f.writes.at(-1)).toContain(`This attempt's restore map is ${a.mapPath}; read it.`);
 expect(f.writes.at(-1)).not.toContain(f.policy.preparationRoot);
 expect(f.e.getPreparationState(seat)?.mapPath).toBe(a.mapPath);
 expect((await f.e.drainPendingPostCompactStage(unsampled)).triggered).toBe(true);
 expect(send.mock.calls).toHaveLength(3);
 for(const call of send.mock.calls)expect(call[2]).toMatchObject({readinessFromPaneOnly:true});
 expect(f.e.getPreparationState(seat)).toBeNull();
 expect(f.e.hasPendingPostCompactStage(seat)).toBe(false);
 expect(readFileSync(a.mapPath,'utf8')).toContain(a.marker);
 expect(compacts(f)).toHaveLength(1);
});

for(const kind of ['file','ignore','symlink'] as const) it(`configured preparation root: ${kind} conflict stops without fallback or rewriting`,async()=>{
 const f=fixture(),root=join(f.home,'maps'),cwd=join(f.home,'cwd');mkdirSync(cwd);
 f.policy.preparationRoot=root;
 if(kind==='file')writeFileSync(root,'keep');
 else{
  mkdirSync(root);
  if(kind==='ignore')writeFileSync(join(root,'.gitignore'),'keep');
  else{writeFileSync(join(f.home,'outside'),'keep');symlinkSync(join(f.home,'outside'),join(root,'.gitignore'));}
 }
 expect(await f.e.maybeAutoCompact({...input,cwd})).toEqual({triggered:false,reason:'preparation_directory_unavailable'});
 expect(f.e.getPreparationState(seat)).toMatchObject({status:'stopped',reason:'preparation_directory_unavailable'});
 expect(f.e.getPreparationState(seat)!.mapPath).toContain(root);
 expect(f.writes).toHaveLength(0);
 expect(existsSync(join(cwd,'.openrig'))).toBe(false);
 expect(existsSync(join(f.home,'compaction'))).toBe(false);
 expect(readFileSync(kind==='file'?root:join(root,'.gitignore'),'utf8')).toBe('keep');
});

it('configured preparation root: manual reports directory failure; explicit skip-map still works',async()=>{
 const f=fixture(),root=join(f.home,'maps');writeFileSync(root,'keep');f.policy.preparationRoot=root;
 expect(await f.e.triggerManualCompact(input,{operatorInitiated:true})).toMatchObject({triggered:false,reason:'preparation_directory_unavailable'});
 expect(f.writes).toHaveLength(0);
 expect((await f.e.triggerManualCompact(input,{operatorInitiated:true,skipMap:true})).triggered).toBe(true);
 expect(readFileSync(root,'utf8')).toBe('keep');
 await f.e.maybeAutoCompact({...input,usedPercentage:20});
 await f.e.maybeAutoCompact({...input,usedPercentage:20});
 expect(f.writes.at(-1)).toContain("No restore map was required for this compaction (--skip-map)");
 expect(f.writes.at(-1)).not.toContain("This attempt's restore map is");
});

for(const mode of ['manual','automatic'] as const)for(const end of ['expiry','cancel','disable','replacement'] as const)it(`configured preparation root: ${mode} ${end} never publishes a late map`,async()=>{
 const f=fixture();f.policy.preparationRoot=join(f.home,'maps');
 const disarm=()=>{
  if(end==='expiry')f.advance(mode==='manual'?1001:AUTO_PREP_WAIT_MS_DEFAULT+1);
  if(end==='cancel')f.e.cancelPreparation(seat);
  if(end==='disable')f.policy.enabled=false;
  if(end==='replacement')f.generation('generation-two');
  f.e.reconcilePreparations();stageMap(f);
 };
 if(mode==='manual'){
  f.onSleep(async()=>{disarm();});
  expect((await f.e.triggerManualCompact(input,{operatorInitiated:true})).triggered).toBe(false);
 }else{
  await f.e.maybeAutoCompact(input);disarm();
 }
 f.policy.enabled=true;await f.e.maybeAutoCompact(input);
 const a=f.e.getPreparationState(seat)!;
 expect(a).toMatchObject({status:'stopped',reason:{expiry:'preparation_incomplete',cancel:'preparation_cancelled',disable:'disabled',replacement:'stale_generation'}[end]});
 expect(existsSync(a.mapPath)).toBe(false);expect(existsSync(a.mapPath+'.tmp')).toBe(true);
 expect(compacts(f)).toHaveLength(0);expect(f.writes).toHaveLength(1);
});

it.skipIf(process.getuid?.()===0)('configured preparation root: an unwritable descendant stops without fallback',async()=>{
 const f=fixture(),root=join(f.home,'maps'),parent=join(root,seat);mkdirSync(parent,{recursive:true});chmodSync(parent,0o500);
 f.policy.preparationRoot=root;
 try{
  expect(await f.e.maybeAutoCompact(input)).toEqual({triggered:false,reason:'preparation_directory_unavailable'});
  expect(f.writes).toHaveLength(0);expect(existsSync(join(f.home,'compaction'))).toBe(false);
 }finally{chmodSync(parent,0o700);}
});

// Manual preparation owns this bounded attention wait; generic sends still refuse attention.
it('manual attention clears within the same attempt with one preparation and one compact',async()=>{
 const f=fixture();let sleeps=0;let id='';
 f.onSleep(async()=>{
  expect(f.guard.ownsLifecycle('node-one')).toBe(false);
  if(++sleeps===1){stageMap(f);id=f.e.getPreparationState(seat)!.attemptId;f.activity('needs_input');}
  else{expect(f.e.getPreparationState(seat)!.attemptId).toBe(id);f.activity('idle');}
 });
 expect((await f.e.triggerManualCompact(input,{operatorInitiated:true})).triggered).toBe(true);
 expect(f.writes.filter(t=>!t.startsWith('/compact'))).toHaveLength(1);expect(compacts(f)).toHaveLength(1);
});
it('manual unresolved attention consumes the deadline and never revives',async()=>{
 const f=fixture();const start=f.clock();f.onSleep(async()=>{stageMap(f);f.activity('needs_input');});
 expect(await f.e.triggerManualCompact(input,{operatorInitiated:true})).toMatchObject({triggered:false,reason:'preparation_needs_input'});
 expect(f.clock()).toBe(start+1000);expect(compacts(f)).toHaveLength(0);
 f.activity('idle');stageMap(f);await f.e.maybeAutoCompact(input);expect(compacts(f)).toHaveLength(0);
});
// The manual wait reads the seat while the map is written too, and the attempt keeps only the latest reading: a prompt
// is reported while it's there and named at expiry only when the latest reading still shows it.
const readsBy=(ms:number)=>Math.floor(ms/MANUAL_SEAT_READ_INTERVAL_MS)+1;
it('manual: a prompt before the map is reported in --state and names the expiry',async()=>{
 const f=fixture(20_000);const seen:any[]=[];
 f.onSleep(async()=>{f.activity('needs_input');seen.push(f.e.getPreparationState(seat)?.awaitingInput);});
 expect(await f.e.triggerManualCompact(input,{operatorInitiated:true})).toMatchObject({triggered:false,reason:'preparation_needs_input'});
 expect(seen).toContainEqual(expect.objectContaining({reason:'target_needs_input',current:true}));
 expect(compacts(f)).toHaveLength(0);
});
it('manual: a prompt before the map, answered, then the completed map compacts on the same attempt',async()=>{
 const f=fixture(20_000);let n=0;let attempt='';const seen:any[]=[];
 f.onSleep(async()=>{n++;attempt||=f.e.getPreparationState(seat)!.attemptId;seen.push(f.e.getPreparationState(seat)?.awaitingInput);
  if(n<30)f.activity('needs_input');else{f.activity('idle');stageMap(f);}});
 expect((await f.e.triggerManualCompact(input,{operatorInitiated:true})).triggered).toBe(true);
 expect(seen).toContainEqual(expect.objectContaining({current:true}));
 expect(f.e.getPreparationState(seat)).toMatchObject({attemptId:attempt,status:'compact-sent'});
 expect(compacts(f)).toHaveLength(1);
});
it.each(['running','unknown'] as const)('manual: a prompt answered into %s is not reported as current at expiry',async(after)=>{
 const f=fixture(20_000);let n=0;vi.spyOn(Date,'now').mockImplementation(()=>f.clock());
 f.onSleep(async()=>{n++;stageMap(f);f.activity(n<8?'needs_input':after);});
 expect(await f.e.triggerManualCompact(input,{operatorInitiated:true})).toMatchObject({triggered:false,reason:'map_complete_seat_never_idle'});
 const state=f.e.getPreparationState(seat)!;
 if(after==='running')expect(state.awaitingInput).toBeUndefined();
 else expect(state.awaitingInput).toMatchObject({reason:'target_needs_input',current:false});
 expect(compacts(f)).toHaveLength(0);
});
it('manual: prompt, then idle, then busy before the map is done: no stale prompt, the map expiry as before',async()=>{
 const f=fixture(20_000);let n=0;
 f.onSleep(async()=>{n++;f.activity(n<30?'needs_input':n<50?'idle':'running');});
 expect(readsBy(20_000)).toBeGreaterThanOrEqual(4);
 expect(await f.e.triggerManualCompact(input,{operatorInitiated:true})).toMatchObject({triggered:false,reason:'preparation_incomplete'});
 expect(f.e.getPreparationState(seat)!.awaitingInput).toBeUndefined();
 expect(compacts(f)).toHaveLength(0);
});
// The idle wait after the map can run to the deadline, so readings it completes must reach the attempt as they land: a
// --state read (which also reconciles the deadline) during that wait describes the seat now.
it.each(['running','unknown'] as const)('manual: a prompt answered into %s while the post-map wait runs; --state reads during the wait, and at the deadline, see no current prompt',async(after)=>{
 const f=fixture(20_000);vi.spyOn(Date,'now').mockImplementation(()=>f.clock());
 let n=0;let prompt:any;let attempt='';
 f.onSleep(async()=>{n++;if(n===1){attempt=f.e.getPreparationState(seat)!.attemptId;stageMap(f);f.activity('needs_input');}
  else if(n===2){prompt=f.e.getPreparationState(seat)?.awaitingInput;f.activity(after);}});
 // After the prompt the seat works on, or can't be read; on the third such reading of one wait, two --state reads land:
 // one as it is, one at the deadline, while that wait is still in flight.
 const read=(f.transport as any).classifySendReadiness;let later=0;let during:any;let atDeadline:any;
 (f.transport as any).classifySendReadiness=async(...args:any[])=>{
  if(n>=2&&++later===3){
   during=f.e.getPreparationState(seat)?.awaitingInput??null;
   f.advance(f.e.getPreparationState(seat)!.deadlineAt!-f.clock());
   atDeadline=f.e.getPreparationState(seat);
  }
  return read(...args);
 };
 const outcome=await f.e.triggerManualCompact(input,{operatorInitiated:true});
 expect(prompt).toMatchObject({reason:'target_needs_input',current:true});
 // A working seat clears the prompt; one that can't be read keeps it only as an earlier observation, never a current one.
 const earlier=after==='running'?undefined:expect.objectContaining({reason:'target_needs_input',current:false});
 expect(during??undefined).toEqual(earlier);
 expect(atDeadline).toMatchObject({attemptId:attempt,status:'stopped',reason:'map_complete_seat_never_idle'});
 expect(atDeadline.awaitingInput).toEqual(earlier);
 expect(outcome).toMatchObject({triggered:false,reason:'map_complete_seat_never_idle'});
 expect(compacts(f)).toHaveLength(0);
});
it('manual default accepts a map after120s but before180s',async()=>{
 expect(MANUAL_PREP_WAIT_MS_DEFAULT).toBe(180_000);
 const f=fixture(null);const start=f.clock();f.onSleep(async()=>{if(f.clock()>=start+130_000)stageMap(f);});
 expect((await f.e.triggerManualCompact(input,{operatorInitiated:true})).triggered).toBe(true);
 expect(f.e.getPreparationState(seat)!.deadlineAt).toBe(start+180_000);expect(compacts(f)).toHaveLength(1);
});
it('manual default refuses a map after180s permanently',async()=>{
 const f=fixture(null);const start=f.clock();
 expect(await f.e.triggerManualCompact(input,{operatorInitiated:true})).toMatchObject({triggered:false,reason:'preparation_incomplete'});
 expect(f.clock()).toBe(start+180_000);stageMap(f);await f.e.maybeAutoCompact(input);expect(compacts(f)).toHaveLength(0);
});
for(const end of ['cancel','disable','replacement'])it(`manual attention wait preserves ${end}`,async()=>{
 const f=fixture();let sleeps=0;f.onSleep(async()=>{
  if(++sleeps===1){stageMap(f);f.activity('needs_input');return;}
  if(end==='cancel')f.e.cancelPreparation(seat);
  if(end==='disable')f.policy.enabled=false;
  if(end==='replacement')f.generation('generation-two');
 });
 expect(await f.e.triggerManualCompact(input,{operatorInitiated:true})).toMatchObject({triggered:false,reason:{cancel:'preparation_cancelled',disable:'disabled',replacement:'stale_generation'}[end]});
 expect(compacts(f)).toHaveLength(0);expect(f.writes).toHaveLength(1);
});
it('manual explicit retry cannot use the stopped attempt marker',async()=>{
 const f=fixture();await f.e.triggerManualCompact(input,{operatorInitiated:true});const old=f.e.getPreparationState(seat)!;
 f.onSleep(async()=>{const current=f.e.getPreparationState(seat)!;expect(current.attemptId).not.toBe(old.attemptId);mkdirSync(dirname(current.mapPath),{recursive:true});writeFileSync(current.mapPath+'.tmp',old.marker);});
 expect((await f.e.triggerManualCompact(input,{operatorInitiated:true})).triggered).toBe(false);expect(compacts(f)).toHaveLength(0);
});
it('manual uncertain compact receipt never retries input',async()=>{
 const f=fixture();f.onSleep(async()=>{stageMap(f);});const send=f.transport.send.bind(f.transport);
 vi.spyOn(f.transport,'send').mockImplementation(async(...args)=>{const r=await send(...args);if(args[1].startsWith('/compact'))throw new Error('receipt lost');return r;});
 expect((await f.e.triggerManualCompact(input,{operatorInitiated:true})).triggered).toBe(false);
 await f.e.maybeAutoCompact(input);await f.e.maybeAutoCompact(input);
 expect(compacts(f)).toHaveLength(1);expect(f.e.getPreparationState(seat)?.compact).toBe('uncertain');
});


for (const end of ['cancel', 'disable', 'replacement'] as const) it(`automatic: completed map still stops on ${end} during idle grace`, async () => {
 const f=fixture();await f.e.maybeAutoCompact(input);stageMap(f);
 f.advance(AUTO_PREP_WAIT_MS_DEFAULT+1);f.e.reconcilePreparations();
 expect(f.e.getPreparationState(seat)?.status).toBe('waiting');
 if(end==='cancel')f.e.cancelPreparation(seat);
 if(end==='disable')f.policy.enabled=false;
 if(end==='replacement')f.generation('generation-two');
 f.e.reconcilePreparations();
 expect(f.e.getPreparationState(seat)).toMatchObject({status:'stopped',reason:
  {cancel:'preparation_cancelled',disable:'disabled',replacement:'stale_generation'}[end]});
 expect(compacts(f)).toHaveLength(0);
});


for(const fresh of [false,null,"below","high"] as const)it(`an armed completed map reaches the next idle boundary with usage freshness ${fresh}`,async()=>{
 const f=fixture();
 // The idle-wait deadline and injected sleep must advance on the same clock.
 vi.spyOn(Date,'now').mockImplementation(()=>f.clock());
 await f.e.maybeAutoCompact(input);stageMap(f);
 f.advance(AUTO_PREP_WAIT_MS_DEFAULT+1);f.activity('running');
 const row={node_id:'node-one',session_id:1,session_name:seat,runtime:'claude-code',cwd:null,startup_status:'ready'};
 const db={prepare:()=>({all:()=>[row]})};
 const store={readAndNormalize:()=>fresh===null?null:{availability:'known',fresh:typeof fresh==='string',usedPercentage:fresh==='below'?20:90},persist:(_node: unknown, accepted: unknown)=>accepted};
 const monitor=new ContextMonitor(db as any,store as any,undefined,f.e);
 const beforeBusyPoll=f.clock();
 await monitor.pollOnce();expect(compacts(f)).toHaveLength(0);
 expect(f.clock()-beforeBusyPoll).toBeLessThanOrEqual(SEND_READINESS_FRESHNESS_MS+CAPTURE_READABLE_BUDGET_MS);
 expect(f.e.getPreparationState(seat)?.status).toBe('waiting');
 f.activity('idle');await monitor.pollOnce();
 expect(compacts(f)).toHaveLength(fresh==='below'?0:1);expect(f.writes.filter(t=>!t.startsWith('/compact'))).toHaveLength(1);
 if(fresh==='below')expect(f.e.getPreparationState(seat)?.status).toBe('waiting');
});


it('a manual map completed in the last sleep reports a completed-map idle expiry',async()=>{
 const f=fixture(250);let a:ReturnType<typeof f.e.getPreparationState>;
 const keys=f.tmux.sendKeys.getMockImplementation()!;
 f.tmux.sendKeys.mockImplementationOnce(async(...args)=>{a=f.e.getPreparationState(seat);return keys(...args);});
 f.onSleep(async()=>{mkdirSync(dirname(a!.mapPath),{recursive:true});writeFileSync(a!.mapPath+'.tmp',`# Complete map\n${a!.marker}\n`);});
 expect(await f.e.triggerManualCompact(input,{operatorInitiated:true})).toMatchObject({triggered:false,reason:'map_complete_seat_never_idle'});
 expect(compacts(f)).toHaveLength(0);
});
