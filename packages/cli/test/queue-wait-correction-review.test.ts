import { execFileSync } from "node:child_process";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import type { AddressInfo } from "node:net";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { queueCommand, type QueueDeps } from "../src/commands/queue.js";
import { DaemonClient, DaemonConnectionError } from "../src/client.js";
import { migrate } from "../../daemon/src/db/migrate.js";
import { ALL_MIGRATIONS } from "../../daemon/src/db/all-migrations.js";
import { EventBus } from "../../daemon/src/domain/event-bus.js";
import { QueueRepository } from "../../daemon/src/domain/queue-repository.js";
import { queueRoutes } from "../../daemon/src/routes/queue.js";
import { allowFetchTarget } from "./fetch-guard.js";

vi.mock("../src/daemon-lifecycle.js", async () => ({
  ...await vi.importActual("../src/daemon-lifecycle.js"),
  getDaemonStatus: vi.fn(async () => ({ state: "running", healthy: true, port: 0 })),
}));

// rig queue wait: waits for new work addressed to the seat, prints it and exits, so a background task's exit wakes the
// session that started it. It goes through the daemon's real wait route here, against an in-memory queue.
const SEAT = "dev-impl@team";
let db: Database.Database;
let bus: EventBus;
let repo: QueueRepository;
let server: ReturnType<typeof serve>;
let url: string;
let output: string[];

beforeAll(async () => {
  const app = new Hono<any>();
  app.use("*", async (c, next) => { c.set("queueRepo", repo); c.set("eventBus", bus); await next(); });
  app.route("/api/queue", queueRoutes());
  server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve, reject) => { server.once("listening", resolve); server.once("error", reject); });
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => { server.close(() => resolve()); });
});
beforeEach(() => {
  // Windows can assign this fixture a dynamic port below 32768.
  allowFetchTarget(url);
  db = new Database(":memory:");
  migrate(db, ALL_MIGRATIONS);
  bus = new EventBus(db);
  repo = new QueueRepository(db, bus, { validateRig: () => true });
  vi.stubEnv("OPENRIG_SESSION_NAME", SEAT);
  output = [];
  vi.spyOn(console, "log").mockImplementation((...v) => { output.push(v.join(" ")); });
  vi.spyOn(console, "error").mockImplementation((...v) => { output.push(v.join(" ")); });
  process.exitCode = undefined;
});
afterEach(() => { process.exitCode = undefined; vi.unstubAllEnvs(); vi.restoreAllMocks(); db.close(); });

const create = (summary: string, destinationSession = SEAT) =>
  repo.create({ sourceSession: "lead@team", destinationSession, body: `${summary}.`, summary, nudge: false });
const run = async (args: string[], client: unknown = new DaemonClient(url, { sessionName: SEAT })) => {
  const deps = { lifecycleDeps: {}, clientFactory: () => client } as unknown as QueueDeps;
  await queueCommand(deps).parseAsync(["node", "rig", "wait", ...args]);
  return { code: process.exitCode ?? 0, output: output.join("\n") };
};



describe("correction workflow boundaries",()=>{
 const pause=()=>new Promise(resolve=>setTimeout(resolve,20));
 const taken=async(summary="Question")=>{const row=await create(summary);repo.claim({qitemId:row.qitemId,destinationSession:SEAT});return row.qitemId;};
 const close=(id:string,actorSession:string)=>repo.update({qitemId:id,actorSession,state:"done",closureReason:"no-follow-on",resolution:"B"} as never);
 it("documented explicit ID recovers an answer before a replacement wait starts",async()=>{
  const id=await taken();close(id,"person@external");await pause();
  expect(JSON.parse((await run(["--claimed",id,"--timeout","0","--json"])).output)).toMatchObject({outcome:"closed",closed:[{qitemId:id,closedBy:"person@external"}]});
 });
 it("newly claimed question answered during the daemon wait is discovered without an explicit ID",async()=>{
  const client=new DaemonClient(url,{sessionName:SEAT});const get=client.get.bind(client);
  let id:string|undefined;let timer:ReturnType<typeof setTimeout>|undefined;
  client.get=(async(path:string,options?:unknown)=>{
   if(path.startsWith("/api/queue/wait")&&!id){id=await taken();const qid=id;timer=setTimeout(()=>close(qid,"person@external"),50);}
   return get(path,options as never);
  }) as typeof client.get;
  try{expect(JSON.parse((await run(["--timeout","1","--json"],client)).output)).toMatchObject({outcome:"closed",closed:[{qitemId:expect.any(String),closedBy:"person@external"}]});}
  finally{if(timer)clearTimeout(timer);}
 });
 it("a later note must not repeat a closure already reported by the previous wait",async()=>{
  const id=await taken();close(id,"person@external");
  const first=JSON.parse((await run(["--claimed",id,"--timeout","0","--json"])).output);
  expect(first).toMatchObject({outcome:"closed",claimed:[]});output=[];await pause();
  const client=new DaemonClient(url,{sessionName:SEAT});const get=client.get.bind(client);let noted=false;
  client.get=(async(path:string,options?:unknown)=>{
   if(path.startsWith("/api/queue/wait")&&!noted){noted=true;repo.update({qitemId:id,actorSession:"later@team",transitionNote:"Evidence link added; no new answer"});}
   return get(path,options as never);
  }) as typeof client.get;
  const second=JSON.parse((await run(["--timeout","0","--json"],client)).output);
  expect(second,JSON.stringify({first,second,closing:repo.closingTransition(id,"done")})).toMatchObject({outcome:"timeout",items:[],claimed:[]});
 });
 it("automatic discovery includes a claimed answer behind 100 newer terminal rows",async()=>{
  const client=new DaemonClient(url,{sessionName:SEAT});const get=client.get.bind(client);let id:string|undefined;
  client.get=(async(path:string,options?:unknown)=>{
   if(path.startsWith("/api/queue/wait")&&!id){
    id=await taken("Earliest answered question");close(id,"person@external");await pause();
    for(let n=0;n<100;n++){const other=await taken(`Newer own close ${n}`);close(other,SEAT);}
   }
   return get(path,options as never);
  }) as typeof client.get;
  const result=JSON.parse((await run(["--timeout","0","--json"],client)).output);
  expect(repo.list({destinationSession:SEAT,state:"done",limit:-1})).toHaveLength(101);
  expect(result,JSON.stringify({missedId:id,result})).toMatchObject({outcome:"closed",closed:[{qitemId:id,closedBy:"person@external"}]});
 });
 it("the guide's bare wait misses an outgoing request; the receipt's explicit ID reports it",async()=>{
  const sent=await repo.create({sourceSession:SEAT,destinationSession:"operator@kernel",body:"Do work",summary:"Do work",nudge:false});
  repo.claim({qitemId:sent.qitemId,destinationSession:"operator@kernel"});close(sent.qitemId,"operator@kernel");await pause();
  const bare=JSON.parse((await run(["--timeout","0","--json"])).output);expect(bare).toMatchObject({outcome:"timeout",claimed:[]});output=[];
  const named=JSON.parse((await run(["--claimed",sent.qitemId,"--timeout","0","--json"])).output);
  expect(named).toMatchObject({outcome:"closed",closed:[{qitemId:sent.qitemId,closedBy:"operator@kernel"}]});
 });
 it("a failed final task-list read reports its error instead of nothing new",async()=>{
  const client=new DaemonClient(url,{sessionName:SEAT});const get=client.get.bind(client);let waited=false;
  client.get=(async(path:string,options?:unknown)=>{
   if(path.startsWith("/api/queue/wait"))waited=true;
   if(path.startsWith("/api/queue/list")&&waited)return {status:500,data:{error:"final_list_failed"}};
   return get(path,options as never);
  }) as typeof client.get;
  const result=await run(["--timeout","0","--json"],client);expect(result.code).toBe(2);expect(result.output).toContain("final_list_failed");expect(result.output).not.toContain('"outcome": "timeout"');
 });
});
