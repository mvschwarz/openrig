import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { DaemonClient } from "../src/client.js";
import { psCommand, type PsDeps } from "../src/commands/ps.js";

afterEach(() => { vi.unstubAllEnvs(); process.exitCode = undefined; vi.restoreAllMocks(); });
const rigs = [{ rigId: "r1", name: "fixture-rig" }];
async function listen(s: Server) {
  await new Promise<void>(r => s.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(s.address() as {port: number}).port}`;
}
async function scenario(step: string, extra: boolean) {
  const value = "qa-local-fixture-value";
  let foreignRequests = 0, foreignHeader = false;
  const data = (url: string) => url.includes("/nodes") ? [{logicalId:"worker", rigName:"fixture-rig", runtime:"codex", sessionStatus:"running"}]
    : url.includes("hosted-members") ? {members:[]} : rigs;
  const foreign = createServer((req,res) => {
    foreignRequests++; foreignHeader ||= req.headers["x-fixture"] === value;
    res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(data(req.url!)));
  });
  const other = await listen(foreign);
  const target = createServer((req,res) => {
    const url = req.url!;
    const redirect = step === "list" && url === "/api/ps" || step === "nodes" && url.includes("/nodes")
      || step === "archive" && url.includes("includeArchived") || step === "members" && url.includes("hosted-members")
      || step === "resources" && url.includes("resources");
    if (redirect) { res.writeHead(302, {Location:other+url}); res.end(); return; }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(step === "archive" && url === "/api/ps" ? [] : data(url)));
  });
  const url = await listen(target);
  const home = mkdtempSync(join(tmpdir(), "ps-headers-"));
  const file = join(home,"headers"); writeFileSync(file, `X-Fixture: ${value}\n`, {mode:0o600});
  vi.stubEnv("OPENRIG_HOME", home); vi.stubEnv("OPENRIG_SESSION_NAME", "");
  const deps: PsDeps = { lifecycleDeps:{} as PsDeps["lifecycleDeps"],
    clientFactory: u => new DaemonClient(u, {fetchImpl:fetch, timeoutMs:1500}),
    hostRegistryLoader: () => ({ok:true, registry:{hosts:[{id:"fixture",transport:"http",url,...(extra?{headers_file:file}:{})}]}}),
  };
  const command = new Command(); command.exitOverride(); command.addCommand(psCommand(deps));
  vi.spyOn(console,"log").mockImplementation(()=>{}); vi.spyOn(console,"error").mockImplementation(()=>{});
  let threw = false;
  try {
    const args = ["node","rig","ps","--host","fixture"];
    if (step === "resources") args.push("--resources","--json");
    else if (step === "plain") args.push("--json");
    else { args.push("--nodes","--rig","fixture-rig"); if (!["archive","members"].includes(step)) args.push("--json"); }
    await command.parseAsync(args);
  } catch { threw = true; }
  finally { target.closeAllConnections(); foreign.closeAllConnections(); await Promise.all([new Promise<void>(r=>target.close(()=>r())),new Promise<void>(r=>foreign.close(()=>r()))]); }
  return {foreignRequests, foreignHeader, failed:threw || !!process.exitCode};
}
describe("registered host headers retain redirect scope in ps", () => {
  for (const step of ["list","nodes","archive","members"]) it(`does not forward extras through ${step}`, async()=> {
    const result = await scenario(step,true);
    expect(result.foreignHeader).toBe(false); expect(result.foreignRequests).toBe(0);
  });
  it("reports a resource redirect as failure", async()=> { const r=await scenario("resources",true); expect(r.foreignRequests).toBe(0); expect(r.failed).toBe(true); });
  it("preserves ordinary following without a headers file", async()=> { const r=await scenario("list",false); expect(r.foreignRequests).toBeGreaterThan(0); expect(r.foreignHeader).toBe(false); });
});
