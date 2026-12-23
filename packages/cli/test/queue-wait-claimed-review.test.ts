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


describe("reviewer affected contracts",()=>{
 const taken=async()=>{const row=await create("Review question");repo.claim({qitemId:row.qitemId,destinationSession:SEAT});return row.qitemId;};
 const close=(id:string,actorSession:string)=>repo.update({qitemId:id,actorSession,state:"done",closureReason:"no-follow-on",resolution:"B"} as never);
 it("actual API attributes closure to its original actor despite a later note",async()=>{
  const id=await taken();close(id,"person@external");
  repo.update({qitemId:id,actorSession:"later@team",transitionNote:"follow-up note"});
  const body=JSON.parse((await run(["--claimed",id,"--json"])).output);
  expect(body).toMatchObject({outcome:"closed",closed:[{qitemId:id,state:"done",closedBy:"person@external"}],claimed:[]});
 });
 it("own close stays ignored even if another actor adds a later note",async()=>{
  const id=await taken();close(id,SEAT);
  repo.update({qitemId:id,actorSession:"later@team",transitionNote:"follow-up note"});
  const body=JSON.parse((await run(["--claimed",id,"--timeout","0","--json"])).output);
  expect(body).toMatchObject({outcome:"timeout",claimed:[],items:[]});
 });
 it("an actually reopened task retains custody and does not report its old close",async()=>{
  const id=await taken();close(id,"person@external");
  repo.update({qitemId:id,actorSession:SEAT,state:"in-progress",reopen:true,transitionNote:"more work"});
  const body=JSON.parse((await run(["--claimed",id,"--timeout","0","--json"])).output);
  expect(body).toMatchObject({outcome:"timeout",claimed:[id],items:[]});
 });
 it("an answer during the final timed wait is reported as closed, not nothing new",async()=>{
  const id=await taken();const client=new DaemonClient(url,{sessionName:SEAT});
  const get=client.get.bind(client);let timer:ReturnType<typeof setTimeout>|undefined;
  client.get=(async(path:string,options?:unknown)=>{
   if(path.startsWith("/api/queue/wait"))timer=setTimeout(()=>close(id,"person@external"),50);
   return get(path,options as never);
  }) as typeof client.get;
  try{
   const result=await run(["--claimed",id,"--timeout","1","--json"],client);const body=JSON.parse(result.output);
   const actual=repo.getById(id);expect(actual?.state).toBe("done");
   expect(body,JSON.stringify({actualState:actual?.state,actualClose:repo.closingTransition(id,actual!.state),body})).toMatchObject({outcome:"closed",closed:[{qitemId:id,closedBy:"person@external"}]});
  }finally{if(timer)clearTimeout(timer);}
 });
 it("actual handoff is reported as handed-off, not an answered question",async()=>{
  const id=await taken();await repo.handoff({qitemId:id,fromSession:SEAT,toSession:"next@team",nudge:false});
  vi.stubEnv("OPENRIG_SESSION_NAME","observer@team");
  const body=JSON.parse((await run(["--seat","observer@team","--claimed",id,"--json"])).output);
  expect(body).toMatchObject({outcome:"closed",closed:[{qitemId:id,state:"handed-off",closedBy:SEAT}],claimed:[]});
 });
 it("a task claimed by the conversation while its existing wait runs is still watched for a Studio answer",async()=>{
  const client=new DaemonClient(url,{sessionName:SEAT});const get=client.get.bind(client);
  let id:string|undefined;
  client.get=(async(path:string,options?:unknown)=>{
   if(path.startsWith("/api/queue/wait")&&!id){
    id=await taken(); // Same interleaving documented in the guide: hook claims before pending read.
    close(id,"person@external");
   }
   return get(path,options as never);
  }) as typeof client.get;
  const result=await run(["--timeout","1","--json"],client);const body=JSON.parse(result.output);
  expect(repo.getById(id!)?.state).toBe("done");
  expect(body,JSON.stringify({id,body})).toMatchObject({outcome:"closed",closed:[{qitemId:id,closedBy:"person@external"}]});
 });

});
