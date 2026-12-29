// Controlled layout regression: the actual Cards template and CSS, including a long location name.
import { render } from '/web/shell/tpl.mjs';
import { buildModel, parseScope } from '/web/places/agents/locations.mjs';
import { cardsTpl } from '/web/places/agents/views.mjs';
window.harness={run:async()=>{
  const checks=[],root=document.querySelector('#main');
  for(const count of [2,20,120]){
    const agents=Array.from({length:count},(_,i)=>({id:`seat${i}@qa`,name:`seat${i}`,rig:'qa',pod:'qa',app:'codex',state:'running',capabilities:{conversation:true,terminal:true},about:{activity:i?'idle':'needs-input'}}));
    const model=buildModel({hereName:'Controlled first-voyage computer with a deliberately long label',agents});
    const ctx={href:t=>t.agent?`/agents/${t.agent}`:'/needs'};
    render(cardsTpl(model,model.rows,parseScope(''),ctx,'default'),root);
    await new Promise(requestAnimationFrame);
    const heading=root.querySelector('.v2-sech'),rect=heading.getBoundingClientRect(),bounds=root.getBoundingClientRect();
    checks.push({name:`${count} agents: long phone location heading stays inside its section`,ok:rect.right<=bounds.right+1&&root.scrollWidth<=root.clientWidth,detail:{headingWidth:rect.width,headingHeight:rect.height,client:root.clientWidth,scroll:root.scrollWidth}});
  }
  return checks;
}};
window.harnessReady=true;
