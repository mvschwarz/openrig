import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonClient, operatorAuthHeaders } from "../src/client.js";
import { runRemoteHttpOp } from "../src/remote-host-ops.js";
import { resolveHost, validateHostRegistry } from "../src/host-registry.js";
import { doctorLegs } from "../src/commands/host.js";
import { hostsRoutes } from "../../daemon/src/routes/hosts.js";
import { ReverseChannelHub, peerPath, type HomeChannel } from "../../daemon/src/domain/hosts/reverse-channel.js";

const dirs:string[]=[],hubs:ReverseChannelHub[]=[];
afterEach(()=>{for(const h of hubs.splice(0))h.detach("mini");vi.unstubAllEnvs();for(const d of dirs.splice(0))rmSync(d,{recursive:true,force:true});});
function fixture(homeAuth=true) {
  const home=mkdtempSync(join(tmpdir(),"reverse-cli-"));dirs.push(home);mkdirSync(join(home,"secrets"));
  const homeToken="home-terminal-fixture",peerToken="peer-pair-fixture";
  writeFileSync(join(home,"terminal-token"),homeToken,{mode:0o600});
  writeFileSync(join(home,"secrets/host-mini.token"),peerToken,{mode:0o600});
  const raw={hosts:[{id:"mini",transport:"reverse",bearer_file:join(home,"secrets/host-mini.token")}]};
  writeFileSync(join(home,"hosts.yaml"),`hosts:\n  - id: mini\n    transport: reverse\n    bearer_file: ${join(home,"secrets/host-mini.token")}\n`);
  vi.stubEnv("OPENRIG_HOME",home);vi.stubEnv("OPENRIG_URL","http://127.0.0.1:39999");vi.stubEnv("OPENRIG_AUTH_BEARER_TOKEN","");vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN","");
  const hub=new ReverseChannelHub();hubs.push(hub);let channel:HomeChannel;
  const calls:Array<{id:string;path:string}>=[];let cancels=0;
  const reply=(id:string,status=200,body:unknown={ok:true})=>channel.onFrame(JSON.stringify({t:"res",id,status,headers:{"content-type":"application/json"},body:JSON.stringify(body)}));
  channel=hub.attach("mini",{readyState:1,close(){},send(data){
    const f=JSON.parse(data);if(f.t==="cancel"){cancels++;return;}if(f.t!=="req")return;
    calls.push({id:f.id,path:f.path});if(f.path==="/api/hold")return;
    const path=peerPath(f.method,f.path,false);
    queueMicrotask(()=>reply(f.id,!path.ok?403:f.headers.authorization!==`Bearer ${peerToken}`?401:200,!path.ok?{error:"reverse_channel_path_invalid"}:f.path==="/healthz"?{ok:true,selfHostId:"peer"}:f.path==="/api/ps"?[]:{ok:true}));
  }});
  const app=new Hono();app.route("/api/hosts",hostsRoutes({bearerToken:homeAuth?homeToken:null,reverseHub:hub}));
  const fetchImpl:typeof fetch=async(input,init)=>app.request(typeof input==="string"?input:input instanceof URL?input.href:input,init);
  const make=(url:string)=>{const c=new DaemonClient(url,{fetchImpl,timeoutMs:500});c.remoteTarget=true;return c;};
  const load=()=>validateHostRegistry(raw,"fixture");
  return {home,homeToken,app,calls,reply,make,load,direct:hub.fetchVia(undefined),get cancels(){return cancels;}};
}
describe("reverse host CLI and request lifetime",()=>{
  it("normal operator headers read the terminal-token file and reach the home relay",async()=>{
    const f=fixture();const r=await f.make("http://127.0.0.1:39999").get("/api/hosts/mini/via/api/ps",{headers:operatorAuthHeaders()});expect(r.status).toBe(200);expect(f.calls).toHaveLength(1);
  });
  it("a --host operation uses that same normal local credential",async()=>{
    const f=fixture();const r=await runRemoteHttpOp("mini","GET","/api/ps",undefined,{clientFactory:f.make,hostRegistryLoader:f.load},{});expect(r.ok).toBe(true);expect(f.calls).toHaveLength(1);
  });
  it("doctor reads a connected reverse machine's ordinary health endpoint",async()=>{
    const f=fixture();vi.stubEnv("OPENRIG_AUTH_BEARER_TOKEN",f.homeToken);const l=f.load();if(!l.ok)throw new Error(l.error);const r=resolveHost(l.registry,"mini");if(!r.ok)throw new Error(r.error);
    const rows=await doctorLegs(r.host,{run:async()=>{throw new Error("no SSH");},tcpProbe:async()=>"unknown",httpGet:async(url,headers)=>{const response=await f.make(url).getText("",{headers});return{status:response.status,body:response.data};}});
    expect(rows.find(row=>row.step==="transport-reachability")?.status).toBe("pass");
  });
  it("canceling an HTTP read tells the channel to discard that request",async()=>{
    const f=fixture(),ac=new AbortController();const request=f.app.request("http://127.0.0.1:39999/api/hosts/mini/via/api/hold",{headers:operatorAuthHeaders(),signal:ac.signal});
    for(let n=0;n<30&&!f.calls.length;n++)await new Promise(r=>setTimeout(r,5));expect(f.calls).toHaveLength(1);ac.abort();await new Promise(r=>setTimeout(r,10));const observed=f.cancels;f.reply(f.calls[0]!.id);await request;expect(observed).toBe(1);
  });
  it("a terminal-token environment override wins over a stale token file",async()=>{
    const f=fixture();writeFileSync(join(f.home,"terminal-token"),"stale-fixture");vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN",f.homeToken);const r=await runRemoteHttpOp("mini","GET","/api/ps",undefined,{clientFactory:f.make,hostRegistryLoader:f.load},{});expect(r.ok).toBe(true);
  });
  it("a tokenless home stays usable without a terminal credential",async()=>{
    const f=fixture(false);rmSync(join(f.home,"terminal-token"));const r=await runRemoteHttpOp("mini","GET","/api/ps",undefined,{clientFactory:f.make,hostRegistryLoader:f.load},{});expect(r.ok).toBe(true);
  });
  it("the channel's existing direct fetch observes cancellation",async()=>{
    const f=fixture(),ac=new AbortController();const result=f.direct("http://reverse-channel.openrig.invalid/mini/api/hold",{signal:ac.signal}).catch((e:Error)=>e.name);ac.abort();expect(await result).toBe("AbortError");expect(f.cancels).toBe(1);
  });
});
