import { it,expect,vi } from "vitest";
import { mkdtempSync,writeFileSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { submitStartupProof } from "../src/commands/startup-proof.js";
it("startup proof reaches the selected entrance with its configured extra headers",async()=>{
  const dir=mkdtempSync(join(tmpdir(),"startup-proof-entrance-"));const file=join(dir,"pass");writeFileSync(file,"Openrig-Door-Pass: fixture-pass\n");
  const seen:Array<{pass:unknown;authorization:unknown}>=[];
  const server=createServer((q,s)=>{seen.push({pass:q.headers["openrig-door-pass"],authorization:q.headers.authorization});s.setHeader("Content-Type","application/json");s.statusCode=q.headers["openrig-door-pass"]==="fixture-pass"?200:401;s.end(JSON.stringify(s.statusCode===200?{ok:true,oriented:"verified",nodeId:"fixture",challengeId:"fixture"}:{error:"entrance pass missing"}));});
  await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
  try{
    const origin=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
    const result=await submitStartupProof({challengeId:"fixture",answer:"fixture"},{env:{OPENRIG_URL:origin,OPENRIG_HEADERS_FILE:file,OPENRIG_ACTIVITY_HOOK_TOKEN:"fixture-hook"},fetchImpl:fetch,readFile:()=>{throw new Error("not needed");}});
    expect(result.ok).toBe(true);expect(seen).toEqual([{pass:"fixture-pass",authorization:"Bearer fixture-hook"}]);
  }finally{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));rmSync(dir,{recursive:true,force:true});vi.unstubAllEnvs();}
});
it("a redirect with an entrance pass is not followed",async()=>{
  const dir=mkdtempSync(join(tmpdir(),"startup-proof-redirect-"));const file=join(dir,"pass");writeFileSync(file,"Openrig-Door-Pass: fixture-pass\n");
  try{
    let request:RequestInit|undefined;
    const fetchImpl=(async (_u:unknown,init:RequestInit)=>{request=init;return new Response("",{status:303,headers:{location:"https://other.invalid/"}});}) as typeof fetch;
    await expect(submitStartupProof({challengeId:"fixture",answer:"fixture"},{env:{OPENRIG_URL:"https://door.invalid",OPENRIG_HEADERS_FILE:file,OPENRIG_ACTIVITY_HOOK_TOKEN:"fixture-hook"},fetchImpl})).rejects.toThrow(/redirected.*not followed/);
    expect(request?.redirect).toBe("manual");expect(request?.headers).toMatchObject({"Openrig-Door-Pass":"fixture-pass",authorization:"Bearer fixture-hook"});
  }finally{rmSync(dir,{recursive:true,force:true});}
});
it("local discovery ignores an unrelated unreadable entrance file",async()=>{
  let request:RequestInit|undefined;
  const fetchImpl=(async (_u:unknown,init:RequestInit)=>{request=init;return new Response(JSON.stringify({ok:true}),{status:200});}) as typeof fetch;
  await submitStartupProof({challengeId:"fixture",answer:"fixture"},{env:{OPENRIG_HOME:"/fixture-home",OPENRIG_HEADERS_FILE:"/missing",OPENRIG_ACTIVITY_HOOK_TOKEN:"fixture-hook"},readFile:()=>JSON.stringify({baseUrl:"http://127.0.0.1:7433"}),fetchImpl});
  expect(request?.redirect).toBeUndefined();expect(request?.headers).toEqual({"content-type":"application/json",authorization:"Bearer fixture-hook"});
});
