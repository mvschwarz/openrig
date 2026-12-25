import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Hono } from "hono";
import { SettingsStore } from "../src/domain/user-settings/settings-store.js";
import { ConfigStore } from "../../cli/src/config-store.js";
import { bootAllowList } from "../src/server.js";
import { browserBoundary } from "../src/middleware/browser-boundary.js";
let dir: string;
beforeEach(() => { dir=mkdtempSync(join(tmpdir(),"allowlist-observation-")); for(const k of ["OPENRIG_ALLOWED_HOSTS","OPENRIG_ALLOWED_ORIGINS"]) vi.stubEnv(k,undefined); });
afterEach(() => { vi.unstubAllEnvs(); rmSync(dir,{recursive:true,force:true}); });
it("both settings readers show an explicitly empty environment clearing a saved list", () => {
  const config=join(dir,"config.json"); const daemon=new SettingsStore(config); const cli=new ConfigStore(config);
  for(const key of ["daemon.allowed_hosts","daemon.allowed_origins"] as const) {
    const env=key.endsWith("hosts")?"OPENRIG_ALLOWED_HOSTS":"OPENRIG_ALLOWED_ORIGINS";
    daemon.set(key,key.endsWith("hosts")?"saved.example":"https://saved.example");
    vi.stubEnv(env,"");
    expect(bootAllowList(env,key,daemon)).toBe("");
    expect.soft(daemon.resolveOne(key)).toMatchObject({value:"",source:"env"});
    expect.soft(cli.resolveWithSource(key)).toMatchObject({value:"",source:"env"});
  }
});
it("booted middleware keeps its saved lists until the next construction and leaves local default reachable", async () => {
  const store=new SettingsStore(join(dir,"config.json"));store.set("daemon.allowed_hosts","first.example");store.set("daemon.allowed_origins","https://first.example");
  function app(){ const a=new Hono();a.use("/api/*",browserBoundary({webUiEnabled:false,bearerTokens:[],allowedHosts:bootAllowList("OPENRIG_ALLOWED_HOSTS","daemon.allowed_hosts",store),allowedOrigins:bootAllowList("OPENRIG_ALLOWED_ORIGINS","daemon.allowed_origins",store),hostName:()=>"fixture.local",discoverSelfNames:async()=>[],warn:()=>{}}));a.get("/api/read",c=>c.json({ok:true}));return a; }
  const first=app();store.set("daemon.allowed_hosts","second.example");store.set("daemon.allowed_origins","https://second.example");
  const send=(a:Hono,host:string,origin?:string)=>a.request("/api/read",{headers:{Host:host,...(origin?{Origin:origin}:{})}});
  expect((await send(first,"first.example","https://first.example")).status).toBe(200);
  expect((await send(first,"second.example")).status).toBe(403);
  const second=app();expect((await send(second,"second.example","https://second.example")).status).toBe(200);
  vi.stubEnv("OPENRIG_ALLOWED_HOSTS","");vi.stubEnv("OPENRIG_ALLOWED_ORIGINS","");
  const cleared=app();expect((await send(cleared,"second.example")).status).toBe(403);expect((await send(cleared,"localhost")).status).toBe(200);
});
