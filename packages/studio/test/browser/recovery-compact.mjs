import {aboutWrites} from '/web/places/agents/agent-page.mjs';
export async function run(){
 const x=document.createElement('div');x.className='agentview v2a';x.setAttribute('data-short','');x.innerHTML='<p class="v2a-note" data-stopped><span>Stopped</span><span id="qaacts"></span></p><p class="v2a-note" data-signin-hint>Sign in</p><p class="v2a-note" id="ordinary">ordinary</p>';document.body.append(x);
 const ctrl=new AbortController();
 try{aboutWrites(x.querySelector('#qaacts'),{id:'qa@team',name:'qa',rig:'team',state:'exited'},{api:async()=>({ok:true,intended:'fresh-primed'})},ctrl.signal,{canSend:true,restartOnly:true});x.querySelector('[data-restart]').click();await new Promise(r=>setTimeout(r,30));return [
 {name:'stopped action survives compact layout',ok:getComputedStyle(x.querySelector('[data-stopped]')).display!=='none'},
 {name:'sign-in hint survives compact layout',ok:getComputedStyle(x.querySelector('[data-signin-hint]')).display!=='none'},
 {name:'ordinary compact notes remain collapsed',ok:getComputedStyle(x.querySelector('#ordinary')).display==='none'},
 {name:'stopped fresh-start confirm says Cancel',ok:x.querySelector('[data-confirm]').textContent.includes('Cancel')&&!x.querySelector('[data-confirm]').textContent.includes('Keep it running')},
 ];}finally{ctrl.abort();x.remove();}
}
