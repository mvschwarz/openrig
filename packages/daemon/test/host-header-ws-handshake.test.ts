import { afterEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { createNodeWebSocket } from "@hono/node-ws";
import { serve, type ServerType } from "@hono/node-server";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { registerTerminalWs } from "../src/routes/terminal-ws.js";
import { hostReadThrough } from "../src/domain/hosts/read-through.js";

const servers: ServerType[] = [], dirs: string[] = [], sockets: WebSocket[] = [];
afterEach(async()=> {
  for(const s of sockets.splice(0)) if(s.readyState===s.OPEN) s.close();
  for(const s of servers.splice(0)){s.closeAllConnections();await new Promise<void>(r=>s.close(()=>r()));}
  for(const d of dirs.splice(0))rmSync(d,{recursive:true,force:true});
});
async function listen(app:Hono, inject:(server:ServerType)=>void) {
  let server:ServerType;
  const port=await new Promise<number>(r=> {server=serve({fetch:app.fetch,port:0,hostname:"127.0.0.1"},i=>r(i.port));inject(server);servers.push(server);});
  return port;
}
async function run(redirect:boolean) {
  const value="local-websocket-fixture";
  let foreignCalls=0; const seen:{upgrade:boolean;matches:boolean}[]=[];
  const foreign=createServer((_req,res)=>{foreignCalls++;res.writeHead(400);res.end();});
  foreign.on("upgrade",(_req,socket)=>{foreignCalls++;socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");});
  await new Promise<void>(r=>foreign.listen(0,"127.0.0.1",r));servers.push(foreign);
  const foreignPort=(foreign.address() as {port:number}).port;
  const target=new Hono(),targetWs=createNodeWebSocket({app:target});
  target.get("/api/terminal/:session",async(c,next)=> {
    const upgrade=c.req.header("upgrade")==="websocket";seen.push({upgrade,matches:c.req.header("x-fixture")===value});
    if(!upgrade)return c.json({ready:true});
    if(redirect)return c.redirect(`http://127.0.0.1:${foreignPort}/socket`,302);
    await next();
  },targetWs.upgradeWebSocket(()=>({onOpen(_e,ws){ws.send("fixture-screen");}})));
  const targetPort=await listen(target,targetWs.injectWebSocket);
  const home=mkdtempSync(join(tmpdir(),"terminal-headers-"));dirs.push(home);const file=join(home,"headers");writeFileSync(file,`X-Fixture: ${value}\n`,{mode:0o600});
  const registry={hosts:[{id:"fixture",transport:"http" as const,url:`http://127.0.0.1:${targetPort}`,headers_file:file}],pullReceivers:[]};
  const primary=new Hono();primary.use("*",async(c,next)=>{c.set("hostRegistryLoader" as never,(()=>({ok:true,registry})) as never);await next();});primary.use("/api/*",hostReadThrough());
  const primaryWs=createNodeWebSocket({app:primary});registerTerminalWs(primary,primaryWs.upgradeWebSocket as never,{bearerToken:null,remoteOpenTimeoutMs:1000});
  const primaryPort=await listen(primary,primaryWs.injectWebSocket);
  const outcome=await new Promise<string>(resolve=> {
    const ws=new WebSocket(`ws://127.0.0.1:${primaryPort}/api/terminal/worker?host=fixture`);sockets.push(ws);
    const timer=setTimeout(()=>{ws.close();resolve("timeout");},2500);
    ws.onmessage=e=>{clearTimeout(timer);ws.close();resolve(String(e.data));};
    ws.onclose=()=>{clearTimeout(timer);resolve("closed");};ws.onerror=()=>{clearTimeout(timer);resolve("error");};
  });
  return {seen,foreignCalls,outcome};
}
describe("extra headers on a real terminal relay",()=> {
  it("sends the configured header on both the check and native WebSocket upgrade",async()=> {const r=await run(false);expect(r.outcome).toBe("fixture-screen");expect(r.seen).toEqual([{upgrade:false,matches:true},{upgrade:true,matches:true}]);expect(r.foreignCalls).toBe(0);});
  it("does not forward the header when the socket upgrade redirects",async()=> {const r=await run(true);expect(r.seen).toEqual([{upgrade:false,matches:true},{upgrade:true,matches:true}]);expect(r.outcome).toBe("closed");expect(r.foreignCalls).toBe(0);});
});
