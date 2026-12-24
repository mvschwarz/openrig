// Run from the repository root: node --import tsx packages/tui/scripts/bench-execution.ts
import { executionContentLines } from '../src/execution/execution-model.ts';
import { performance } from 'node:perf_hooks';
import { createHash } from 'node:crypto';
const n = 2000;
const ids = Array.from({length:n}, (_, i) => `OPR.0.5.8.${i}`);
const execution = {view:'execution' as const, mission:'release', sources:{}, q1_lanes:ids.map((id,i)=>({slice:id,qitem_id:`q${i}`,seat:`dev-${i}`})), q2_sequencing:ids.map((id,i)=>({slice_id:id,dir:`slice-${i}`,depends_on:[],blocked_on_rows:[]})), q3_care:ids.map(id=>({slice_id:id,build_wave:'active-parallel'})), q4_ladder:ids.map((id,i)=>({slice_id:id,dir:`slice-${i}`,locked:{value:false},built:{candidate_sha:'INDETERMINATE'},reviewed:{value:false},folded:{value:false},adopted:{value:false}})), q5_park:ids.map((_,i)=>({qitem_id:`q${i}`,pickup_state:'working'}))};
for(let i=0;i<2;i++) executionContentLines(execution,undefined,[],null,100);
const times=[]; let hash='';
for(let i=0;i<5;i++){const start=performance.now(); const result=executionContentLines(execution,undefined,[],null,100); times.push(performance.now()-start); hash=createHash('sha256').update(JSON.stringify(result)).digest('hex');}
console.log(JSON.stringify({n,times,hash}));
