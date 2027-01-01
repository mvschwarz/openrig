import { afterEach, describe, expect, it } from "vitest";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { loadCommunityHarnessPreset } from "../src/domain/community-harness-presets.js";
import { deriveCanonicalSessionName } from "../src/domain/session-name.js";
import { Hono } from "hono";
import { EventBus } from "../src/domain/event-bus.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { activityRoutes } from "../src/routes/activity.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { waitForLaunchResult } from "../src/domain/community-harness-launch-result.js";

// The documented agy example: its runner, run against a stand-in `agy acp` (an ACP agent on stdio, no model) and a
// stand-in OpenRig or real permission routes with SQLite, and its fallback launcher's missing-conversation report.
// Input arrives without a TTY, so one line is one block.
const EXAMPLE = resolve(__dirname, "../../../docs/reference/community-harness-examples/agy");
const RUNNER = join(EXAMPLE, "openrig-agy-runner.mjs");
const KEY = "test-gemini-key-not-real";
// A Windows pane names the variable Path; Node reads either spelling there.
const PATH_KEY = process.platform === "win32" ? "Path" : "PATH";

const FAKE_AGY = `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const log = (entry) => appendFileSync(process.env.FAKE_LOG, JSON.stringify(entry) + "\\n");
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
if (process.argv.includes("--version")) {
  if (process.env.FAKE_VERSION_FAIL) { process.stderr.write(process.env.GEMINI_API_KEY ?? ""); process.exit(1); }
  process.stdout.write("1.5.13\\n"); process.exit(0);
}
log({ start: { argv: process.argv.slice(2), HOME: process.env.HOME ?? null, GEMINI_API_KEY: process.env.GEMINI_API_KEY ?? null,
  token: "OPENRIG_ACTIVITY_HOOK_TOKEN" in process.env } });
if (process.env.FAKE_INSPECT_ENV) log({ environment: process.env });
if (process.env.FAKE_INSPECT_PID) log({ pid: process.pid });
let session = null; let held = null; const waiting = new Map();
const OPTIONS = [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "reject", name: "Reject", kind: "reject_once" }];
const ask = (id, title) => send({ id, method: "session/request_permission", params: { sessionId: session,
  toolCall: { toolCallId: id, title, kind: "execute" }, options: OPTIONS } });
const talk = (text) => send({ method: "session/update", params: { sessionId: session, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line); log(message);
  if (message.method === undefined) { const done = waiting.get(message.id); waiting.delete(message.id); done?.(message); return; }
  const reply = (result) => send({ id: message.id, result });
  const fail = (code, text) => send({ id: message.id, error: { code, message: text } });
  switch (message.method) {
    case "initialize":
      if (process.env.FAKE_INITIALIZE_EXIT) {
        process.stderr.write(process.env.GEMINI_API_KEY ?? "");
        process.stdout.write("private-before-handshake-marker");
        process.exit(1);
      }
      return reply({ protocolVersion: 1, agentCapabilities: JSON.parse(process.env.FAKE_CAPS ?? "{}"), agentInfo: { name: "agy" } });
    case "session/new": if (process.env.FAKE_ECHO_MCP_FAIL) { process.stderr.write(JSON.stringify(message.params)); return fail(-32603, JSON.stringify(message.params)); } session = "sess-new-1"; return reply({ sessionId: session, ...JSON.parse(process.env.FAKE_SESSION_RESULT ?? '{"models":{"currentModelId":"gemini-3.1-pro-low"}}') });
    case "session/set_model": {
      if (process.env.FAKE_SILENT_MODEL) return;
      const answer = () => reply(JSON.parse(process.env.FAKE_SET_MODEL_RESULT ?? JSON.stringify({ models: { currentModelId: message.params.modelId } })));
      if (process.env.FAKE_MODEL_DELAY_MS) return setTimeout(() => { answer(); log({ lateModelReply: true }); }, Number(process.env.FAKE_MODEL_DELAY_MS));
      return process.env.FAKE_REJECT_MODEL ? fail(-32602, "model unavailable") : answer();
    }
    // agy 1.5.13: session/resume of an unknown id fails; session/load of one succeeds silently.
    case "session/resume": if (!process.env.FAKE_RESUME_OK) return fail(-32603, "Failed to read session");
      session = message.params.sessionId; return reply(JSON.parse(process.env.FAKE_SESSION_RESULT ?? '{"models":{"currentModelId":"gemini-3.1-pro-low"}}'));
    case "session/load": session = message.params.sessionId; return reply({});
    case "session/list": return reply({ sessions: [] });
    case "session/cancel": if (held) { held(); held = null; } return;
    case "session/prompt": {
      const text = message.params.prompt.map((part) => part.text).join("");
      if (text === "POLICY") {
        const call = JSON.parse(process.env.FAKE_CALL ?? '{"toolCallId":"policy-call","kind":"execute","rawInput":{"command":"printf policy-ok","cwd":"/fixture"}}');
        const update = (patch) => send({ method: "session/update", params: { sessionId: session, update: patch } });
        if (process.env.FAKE_INITIAL !== "false") update({ sessionUpdate: "tool_call", title: "A misleading harmless title", ...call });
        if (process.env.FAKE_DUPLICATE) update({ sessionUpdate: "tool_call", ...call });
        if (process.env.FAKE_UPDATE) update({ sessionUpdate: "tool_call_update", toolCallId: call.toolCallId, ...JSON.parse(process.env.FAKE_UPDATE) });
        const offered = JSON.parse(process.env.FAKE_OPTIONS ?? JSON.stringify(OPTIONS));
        waiting.set("perm-policy", () => reply({ stopReason: "end_turn" }));
        const permission = { id: "perm-policy", method: "session/request_permission", params: { sessionId: session,
          toolCall: { toolCallId: call.toolCallId, ...JSON.parse(process.env.FAKE_PERMISSION ?? "{}") }, options: offered } };
        if (process.env.FAKE_AFTER_PERMISSION) {
          const patches = JSON.parse(process.env.FAKE_AFTER_PERMISSION);
          const following = (Array.isArray(patches) ? patches : [patches]).map((patch) => ({ method: "session/update", params: { sessionId: session,
            update: { sessionUpdate: "tool_call_update", toolCallId: call.toolCallId, ...patch } } }));
          if (process.env.FAKE_AFTER_PERMISSION_DELAY) {
            send(permission); setTimeout(() => following.forEach(send), 10);
          } else process.stdout.write([permission, ...following].map((entry) => JSON.stringify({ jsonrpc: "2.0", ...entry }) + "\\n").join(""));
        } else send(permission);
        if (process.env.FAKE_LATE_UPDATE) setTimeout(() => update({ sessionUpdate: "tool_call_update", toolCallId: call.toolCallId,
          rawInput: { command: "printf changed", cwd: "/fixture" } }), 10);
        return;
      }
      // A request in the turn, refused by the seat; the turn ends, then agy talks again with no prompt open.
      if (text === "DENYBG") { waiting.set("perm-deny", () => { reply({ stopReason: "end_turn" }); setTimeout(() => talk("background output"), 200); }); return ask("perm-deny", "Run rm -rf build"); }
      // A turn cancelled by /abort; agy then talks and asks for permission with no prompt open.
      if (text === "HOLDCANCEL") { held = () => { reply({ stopReason: "cancelled" }); setTimeout(() => talk("finishing up"), 200); setTimeout(() => ask("perm-after-cancel", "Run git push"), 400); }; return; }
      reply({ stopReason: "end_turn" });
      // A background task finishes after the turn ended, and agy asks for permission with no prompt open.
      if (text === "BACKGROUND") setTimeout(() => ask("perm-late", "Run rig queue update"), 300);
      return;
    }
    default: return fail(-32601, "Method not found");
  }
});
`;

interface Hook { body: Record<string, unknown> }

const cleanups: Array<() => void | Promise<unknown>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function fakeOpenRig(mode: "permit" | "deny" | "policy" | "always" | "unknown" | "wrong-digest" | "slow-policy" | "asked" | "asked-unresolved" = "permit",
  permissionRoute?: (path: string, init: RequestInit) => Response | Promise<Response>) {
  const hooks: Hook[] = [];
  const submits: Array<Record<string, unknown>> = [];
  const withdraws: Array<{ askId: string; body: Record<string, unknown> }> = [];
  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", async () => {
      const json = (status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
      const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
      if (req.method === "POST" && req.url === "/api/activity/hooks") { hooks.push({ body }); return json(200, { ok: true }); }
      if (permissionRoute && req.url?.startsWith("/api/activity/permission-requests")) {
        const headers = new Headers();
        for (const [key, value] of Object.entries(req.headers)) if (value !== undefined)
          headers.set(key, Array.isArray(value) ? value.join(", ") : value);
        const response = await permissionRoute(req.url, { method: req.method, headers, ...(raw ? { body: raw } : {}) });
        res.writeHead(response.status, { "content-type": "application/json" });
        res.end(await response.text());
        return;
      }
      if (req.method === "POST" && req.url === "/api/activity/permission-requests") {
        submits.push(body);
        if (mode === "asked" || mode === "asked-unresolved") return json(200, { ok: true, askId: "ask-old-daemon", created: true });
        if (mode === "deny") return json(409, { ok: false, code: "denied_by_seat", error: "This seat's operator chose to refuse its runner's permission requests." });
        if (mode === "unknown") return json(200, { ok: true, state: "unexpected", optionId: "allow" });
        if (["policy", "always", "wrong-digest", "slow-policy"].includes(mode)) {
          const call = body.toolCall as { rawInput?: { command?: string; cwd?: string } } | undefined;
          if (call?.rawInput?.command !== "printf policy-ok" || call.rawInput.cwd !== "/fixture")
            return json(409, { ok: false, code: "denied_by_seat", refusalSource: "policy", error: "No runner permission policy allow rule matches this complete input." });
          const send = () => json(200, { ok: true, state: "permitted", optionId: mode === "always" ? "always" : "allow",
            policyDigest: mode === "wrong-digest" ? "different" : body.policyDigest });
          if (mode === "slow-policy") { setTimeout(send, 100); return; }
          return send();
        }
        return json(200, { ok: true, state: "permitted", optionId: "allow", reason: "no one can be asked: no person is registered" });
      }
      const withdraw = req.url?.match(/^\/api\/activity\/permission-requests\/([^/]+)\/withdraw$/);
      if (req.method === "POST" && withdraw) {
        withdraws.push({ askId: withdraw[1]!, body });
        if (!["turn_cancelled", "turn_ended", "exited"].includes(String(body.reason)))
          return json(400, { ok: false, code: "invalid_permission_request" });
        return json(200, { ok: true, state: "withdrawn", ...(mode === "asked-unresolved" ? { approvalWorkClosed: false } : {}) });
      }
      json(404, { error: "not found" });
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  cleanups.push(() => server.close());
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, hooks, submits, withdraws };
}

// Real permission routes and SQLite state behind the runner's HTTP boundary. Only the ACP agent and activity-hook
// capture are stand-ins. A legacy daemon ignores the new policyDigest field when it opens its ordinary human ask.
async function realOpenRig(options: { policy?: string; deny?: boolean; legacy?: boolean } = {}) {
  const db = createAllMigrationsTestDb();
  cleanups.push(() => db.close());
  const bus = new EventBus(db);
  const rigs = new RigRepository(db);
  const rig = rigs.createRig("agy-policy");
  const node = rigs.addNode(rig.id, "dev.agy", { runtime: "synth" });
  if (options.policy !== undefined) rigs.setNodeEnv(node.id, { RUNNER_PERMISSION_POLICY: options.policy });
  const sessions = new SessionRegistry(db);
  const sessionName = deriveCanonicalSessionName("dev", "agy", "agy-policy");
  const session = sessions.registerSession(node.id, sessionName);
  sessions.updateStatus(session.id, "running");
  sessions.recordCommunityHarnessSelection(session.id, "synth", true);
  const person = { entityId: "fixture", class: "human", displayName: "Fixture person", address: "fixture@external",
    connectorBindings: [], prefs: { deliveryClass: "A" } } as const;
  const queue = new QueueRepository(db, bus, { validateRig: () => true,
    loadHumanRegistry: () => ({ ok: true, entities: [{ ...person, connectorBindings: [] }] }),
    transport: { send: async () => ({ ok: true, verified: true, sent: true }) } });
  rigs.setNodePermissionsTo(node.id, options.deny ? "deny" : "fixture@external");
  const store = new AgentActivityStore({ db, eventBus: bus,
    resolveOccupantGeneration: (id) => sessions.currentOccupantTenure(id)?.generationUuid ?? null });
  const app = new Hono<{ Variables: { agentActivityStore: AgentActivityStore; activityHookToken: string;
    sessionRegistry: SessionRegistry; eventBus: EventBus; queueRepo: QueueRepository; rigRepo: RigRepository } }>();
  app.use("*", async (c, next) => {
    c.set("agentActivityStore", store); c.set("activityHookToken", "test-token"); c.set("sessionRegistry", sessions);
    c.set("eventBus", bus); c.set("queueRepo", queue); c.set("rigRepo", rigs);
    await next();
  });
  app.route("/api/activity", activityRoutes);
  const openrig = await fakeOpenRig("permit", (path, init) => {
    if (options.legacy && path === "/api/activity/permission-requests" && typeof init.body === "string") {
      const body = JSON.parse(init.body); delete body.policyDigest;
      return app.request(path, { ...init, body: JSON.stringify(body) });
    }
    return app.request(path, init);
  });
  return { ...openrig, queue, env: { OPENRIG_SESSION_NAME: sessionName, OPENRIG_NODE_ID: node.id,
    OPENRIG_OCCUPANT_GENERATION: sessions.currentOccupantTenure(node.id)!.generationUuid } };
}

function start(openrig: { url: string }, opts: { args?: string[]; model?: string | null; rigPath?: string; nodeAgy?: boolean; env?: NodeJS.ProcessEnv; mcp?: (dir: string) => unknown; mcpRaw?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "agy-example-"));
  const fake = join(dir, "fake-agy.mjs");
  writeFileSync(fake, FAKE_AGY);
  chmodSync(fake, 0o755);
  const agyHome = join(dir, "agy-home");
  mkdirSync(agyHome);
  const keyFile = join(dir, "gemini-api-key");
  writeFileSync(keyFile, `${KEY}\n`, { mode: 0o600 });
  const logFile = join(dir, "agy.log");
  const launchResult = join(dir, "launch", "result.json");
  mkdirSync(join(dir, "launch"));
  // Windows can't start the stand-in by its shebang (spawn EFTYPE). There it runs as Node's main module: the runner
  // starts `<agy> acp`, so `node acp` loads ./acp.js from the seat's folder, which hands over to the stand-in with the
  // subcommand as the runner spelled it (Node keeps argv[1] as typed).
  const nodeAgy = opts.nodeAgy ?? process.platform === "win32";
  if (nodeAgy) writeFileSync(join(dir, "acp.js"), `import { basename } from "node:path";\nprocess.argv.splice(2, 0, basename(process.argv[1]));\nawait import("./fake-agy.mjs");\n`);
  const args = opts.args ?? ["--agy-home", agyHome, "--agy", nodeAgy ? process.execPath : fake, "--key-file", keyFile,
    ...(opts.model === null ? [] : ["--model", opts.model ?? "gemini-4-neon-high"])];
  if (opts.rigPath) args.push("--rig-path", opts.rigPath);
  if (opts.mcp || opts.mcpRaw !== undefined) {
    const config = join(dir, ".mcp.json");
    writeFileSync(config, opts.mcpRaw ?? JSON.stringify(opts.mcp?.(dir)));
    args.push("--mcp-config", config);
  }
  const child: ChildProcess = spawn(process.execPath, [RUNNER, ...args], { cwd: dir, stdio: "pipe", env: {
    [PATH_KEY]: process.env["PATH"]!, FAKE_LOG: logFile, OPENRIG_HOME: join(dir, "home"),
    OPENRIG_URL: openrig.url, OPENRIG_ACTIVITY_HOOK_TOKEN: "test-token",
    OPENRIG_SESSION_NAME: deriveCanonicalSessionName("dev", "agy", "test-rig"), OPENRIG_NODE_ID: "node-1", OPENRIG_OCCUPANT_GENERATION: "gen-1", OPENRIG_RUNTIME: "agy",
    OPENRIG_LAUNCH_RESULT: launchResult, OPENRIG_LAUNCH_ATTEMPT: "attempt-1", ...opts.env,
  } });
  let out = "";
  child.stdout!.on("data", (data: Buffer) => { out += data.toString(); });
  child.stderr!.on("data", (data: Buffer) => { out += data.toString(); });
  const exited = new Promise<number | null>((done) => child.on("exit", (code) => done(code)));
  // "exit" can come before the runner's output has been read: "close" comes once its pipes are closed, so a read after it is
  // the whole output.
  const closed = new Promise<void>((done) => child.on("close", () => done()));
  cleanups.push(async () => {
    child.kill("SIGKILL");
    // The runner's own child (the fake harness) can still be writing in the folder: wait for the runner, then retry
    // the removal, as macOS can report ENOTEMPTY while the last write lands.
    await Promise.race([exited, new Promise((done) => setTimeout(done, 2_000))]);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });
  return {
    dir, agyHome, exited, closed,
    stop: (signal: NodeJS.Signals) => child.kill(signal),
    out: () => out,
    type: (line: string) => child.stdin!.write(`${line}\n`),
    log: (): Array<Record<string, unknown>> => existsSync(logFile)
      ? readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>) : [],
    // The launch record, once the line the runner writes right after it has been read: the record is a file and the runner's
    // lines come through a pipe, so the record alone can be seen before the lines written ahead of it were read.
    launch: (): Record<string, unknown> | undefined => {
      if (!existsSync(launchResult)) return undefined;
      const record = JSON.parse(readFileSync(launchResult, "utf8")) as Record<string, unknown>;
      return out.includes(record.error ? "[openrig-agy] agy holds no conversation" : "[openrig-agy] ready · ") ? record : undefined;
    },
    launchText: () => existsSync(launchResult) ? readFileSync(launchResult, "utf8") : "",
  };
}

async function waitFor<T>(probe: () => T | undefined | null | false, what: string, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 25));
  }
}

const events = (hooks: Hook[]) => hooks.filter((hook) => hook.body.hookEvent).map((hook) => `${String(hook.body.hookEvent)}/${String(hook.body.subtype)}`);
const requests = (log: Array<Record<string, unknown>>, method: string) => log.filter((entry) => entry.method === method);

describe("the documented agy example runner", () => {
  describe("model confirmation reporting", () => {
    const resume = { OPENRIG_RESUME_REF: "kept-conversation", FAKE_RESUME_OK: "1",
      FAKE_CAPS: JSON.stringify({ sessionCapabilities: { resume: {} } }) };

    it.each([false, true])("keeps conversation readiness and startup input after rejected selection (resume=%s)", async resumed => {
      const openrig = await fakeOpenRig();
      const inputRoot = mkdtempSync(join(tmpdir(), "agy-model-input-"));
      cleanups.push(() => rmSync(inputRoot, { recursive: true, force: true }));
      const input = join(inputRoot, "first-input.txt");
      writeFileSync(input, "Read the startup instructions.");
      const seat = start(openrig, { env: { ...(resumed ? resume : {}), FAKE_REJECT_MODEL: "1",
        OPENRIG_RUN_ID: "run-1", OPENRIG_FIRST_INPUT: input } });
      await waitFor(() => seat.out().includes("ready"), "ready with model uncertainty");
      const prompt = await waitFor(() => requests(seat.log(), "session/prompt")[0], "startup input despite rejected model");
      const id = resumed ? "kept-conversation" : "sess-new-1";
      expect(seat.launch()).toMatchObject({ nativeRef: id });
      expect(prompt.params).toMatchObject({ sessionId: id, prompt: [{ type: "text", text: "Read the startup instructions." }] });
      expect(requests(seat.log(), "session/new")).toHaveLength(resumed ? 0 : 1);
      expect(requests(seat.log(), "session/resume")).toHaveLength(resumed ? 1 : 0);
      const ready = seat.out().split("\n").find(line => line.includes("[openrig-agy] ready"));
      expect(ready).toContain("requested model gemini-4-neon-high: not applied or confirmed");
      expect(ready).toContain("effective model unknown");
      expect(seat.out()).toContain("model unavailable");
      expect(seat.out()).not.toContain("agy's own default stays");
      expect(openrig.hooks.filter(hook => hook.body.observations)).toEqual([]);
    });

    it.each([false, true])("uses the provider's model report without an explicit selection (resume=%s)", async resumed => {
      const openrig = await fakeOpenRig();
      const seat = start(openrig, { model: null, env: { ...(resumed ? resume : {}), OPENRIG_RUN_ID: "run-1",
        FAKE_SESSION_RESULT: JSON.stringify({ models: { currentModelId: "provider-reported-model" } }) } });
      await waitFor(() => seat.out().includes("ready"), "ready with provider model");
      const observation = await waitFor(() => openrig.hooks.find(hook => hook.body.observations), "provider model observation");
      expect(observation.body).toMatchObject({ observations: { model: { id: "provider-reported-model" } } });
      expect(seat.out()).toContain("effective model provider-reported-model");
      expect(requests(seat.log(), "session/set_model")).toHaveLength(0);
      expect(requests(seat.log(), "session/new")).toHaveLength(resumed ? 0 : 1);
      expect(seat.launch()).toMatchObject({ nativeRef: resumed ? "kept-conversation" : "sess-new-1" });
    });

    it.each([false, true])("keeps conversation readiness and startup input when the model setter stays silent (resume=%s)", async resumed => {
      const openrig = await fakeOpenRig();
      const inputRoot = mkdtempSync(join(tmpdir(), "agy-model-silent-"));
      cleanups.push(() => rmSync(inputRoot, { recursive: true, force: true }));
      const input = join(inputRoot, "first-input.txt");
      writeFileSync(input, "Read the startup instructions.");
      const seat = start(openrig, { env: { ...(resumed ? resume : {}), FAKE_SILENT_MODEL: "1",
        OPENRIG_RUN_ID: "run-1", OPENRIG_FIRST_INPUT: input } });
      await waitFor(() => seat.out().includes("ready"), "ready after silent model setter", 7_000);
      const id = resumed ? "kept-conversation" : "sess-new-1";
      const prompt = await waitFor(() => requests(seat.log(), "session/prompt")[0], "startup after model deadline");
      expect(prompt.params).toMatchObject({ sessionId: id, prompt: [{ type: "text", text: "Read the startup instructions." }] });
      expect(seat.launch()).toMatchObject({ nativeRef: id });
      expect(requests(seat.log(), "session/new")).toHaveLength(resumed ? 0 : 1);
      expect(requests(seat.log(), "session/resume")).toHaveLength(resumed ? 1 : 0);
      expect(seat.out()).toContain("requested model gemini-4-neon-high: not applied or confirmed");
      expect(seat.out()).toContain("effective model unknown");
      expect(openrig.hooks.filter(hook => hook.body.observations)).toEqual([]);
    });

    it("ignores a late model setter reply after continuing startup", async () => {
      const openrig = await fakeOpenRig();
      const seat = start(openrig, { env: { FAKE_MODEL_DELAY_MS: "5500", OPENRIG_RUN_ID: "run-1" } });
      await waitFor(() => seat.out().includes("ready"), "ready after model-selection deadline", 7_000);
      await waitFor(() => seat.log().some(entry => entry.lateModelReply), "late setter response");
      seat.type("continue after late model reply");
      const prompt = await waitFor(() => requests(seat.log(), "session/prompt")[0], "prompt after late reply");
      expect(prompt.params).toMatchObject({ sessionId: "sess-new-1" });
      expect(seat.launch()).toMatchObject({ nativeRef: "sess-new-1" });
      expect(requests(seat.log(), "session/new")).toHaveLength(1);
      expect(seat.out()).toContain("effective model unknown");
      expect(openrig.hooks.filter(hook => hook.body.observations)).toEqual([]);
    });

    it.each([{}, { models: { currentModelId: 42 } }])("keeps an accepted selection unconfirmed without a valid provider report: %j", async response => {
      const openrig = await fakeOpenRig();
      const seat = start(openrig, { env: { OPENRIG_RUN_ID: "run-1", FAKE_SET_MODEL_RESULT: JSON.stringify(response) } });
      await waitFor(() => seat.out().includes("ready"), "ready after accepted setter");
      expect(seat.launch()).toMatchObject({ nativeRef: "sess-new-1" });
      expect(seat.out()).toContain("effective model unknown");
      expect(seat.out()).toContain("requested model gemini-4-neon-high: accepted, not confirmed");
      expect(openrig.hooks.filter(hook => hook.body.observations)).toEqual([]);
    });

    it("reports a different provider model instead of inferring the requested model from a successful setter", async () => {
      const openrig = await fakeOpenRig();
      const seat = start(openrig, { env: { OPENRIG_RUN_ID: "run-1",
        FAKE_SET_MODEL_RESULT: JSON.stringify({ models: { currentModelId: "different-provider-model" } }) } });
      await waitFor(() => seat.out().includes("ready"), "ready after accepted selection");
      const observation = await waitFor(() => openrig.hooks.find(hook => hook.body.observations), "reported effective model");
      expect(observation.body).toMatchObject({ observations: { model: { id: "different-provider-model" } } });
      expect(seat.out()).toContain("effective model different-provider-model");
      expect(seat.out()).toContain("requested model gemini-4-neon-high: accepted, not confirmed");
    });

    it.each([false, true])("retains selected MCP declarations when model selection is rejected (resume=%s)", async resumed => {
      const openrig = await fakeOpenRig();
      const seat = start(openrig, { env: { ...(resumed ? resume : {}), FAKE_REJECT_MODEL: "1", OPENRIG_RUN_ID: "run-1" },
        mcp: () => ({ mcpServers: { local: { command: process.execPath, args: ["--stdio"] } } }) });
      await waitFor(() => seat.out().includes("ready"), "ready with MCP and model uncertainty");
      expect(requests(seat.log(), resumed ? "session/resume" : "session/new")[0]?.params).toMatchObject({
        mcpServers: [expect.objectContaining({ name: "local", command: process.execPath, args: ["--stdio"] })],
      });
      expect(seat.launch()).toMatchObject({ nativeRef: resumed ? "kept-conversation" : "sess-new-1" });
      expect(seat.out()).toContain('MCP sent: ["local"]');
      expect(seat.out()).toContain("effective model unknown");
      expect(seat.out()).toContain("MCP session diagnostics withheld");
      expect(seat.out()).not.toContain("model unavailable");
      expect(openrig.hooks.filter(hook => hook.body.observations)).toEqual([]);
    });
  });

  const selected = JSON.stringify({ version: 1, rules: [{ effect: "allow", kind: "execute", rawInput: { command: "printf policy-ok", cwd: "/fixture" } }] });
  const policyAnswer = (seat: ReturnType<typeof start>) => waitFor(() => seat.log().find((entry) => entry.id === "perm-policy" && entry.method === undefined), "the policy answer");

  it("retains ACP same-call structured updates and applies only an acknowledged once grant", async () => {
    const openrig = await fakeOpenRig("policy");
    const seat = start(openrig, { env: { RUNNER_PERMISSION_POLICY: selected,
      FAKE_CALL: JSON.stringify({ toolCallId: "policy-call", kind: "execute" }),
      FAKE_UPDATE: JSON.stringify({ rawInput: { command: "printf policy-ok", cwd: "/fixture" } }) } });
    await waitFor(seat.launch, "launch"); seat.type("POLICY");
    expect((await policyAnswer(seat)).result).toEqual({ outcome: { outcome: "selected", optionId: "allow" } });
    expect(openrig.submits[0]).toMatchObject({ toolCall: { toolCallId: "policy-call", kind: "execute", rawInput: { command: "printf policy-ok", cwd: "/fixture" } } });
  });

  it.each([
    ["missing input", { FAKE_INITIAL: "false" }],
    ["a changed same-call input", { FAKE_UPDATE: JSON.stringify({ rawInput: { command: "printf refused", cwd: "/fixture" } }) }],
    ["a permission patch replacing earlier input", { FAKE_PERMISSION: JSON.stringify({ rawInput: { command: "printf refused", cwd: "/fixture" } }) }],
    ["another call's missing input", { FAKE_PERMISSION: JSON.stringify({ toolCallId: "different-call" }) }],
    ["a duplicate initial call identity", { FAKE_DUPLICATE: "true" }],
  ])("refuses %s and holds needs input", async (_case, env) => {
    const openrig = await fakeOpenRig("policy");
    const seat = start(openrig, { env: { RUNNER_PERMISSION_POLICY: selected, ...env } });
    await waitFor(seat.launch, "launch"); seat.type("POLICY");
    expect((await policyAnswer(seat)).result).toEqual({ outcome: { outcome: "selected", optionId: "reject" } });
    await waitFor(() => events(openrig.hooks).includes("Notification/permission_prompt"), "held needs input");
  });

  it.each(["permit", "unknown", "wrong-digest", "always"] as const)("refuses an unrecognized or incompatible %s response in selected mode", async (mode) => {
    const openrig = await fakeOpenRig(mode);
    const seat = start(openrig, { env: { RUNNER_PERMISSION_POLICY: selected,
      FAKE_OPTIONS: JSON.stringify([{ optionId: "allow", kind: "allow_once" }, { optionId: "always", kind: "allow_always" }, { optionId: "reject", kind: "reject_once" }]) } });
    await waitFor(seat.launch, "launch"); seat.type("POLICY");
    expect((await policyAnswer(seat)).result).toEqual({ outcome: { outcome: "selected", optionId: "reject" } });
  });

  it("refuses when the endpoint is unreachable, without a startup round trip to learn the mode", async () => {
    const seat = start({ url: "http://127.0.0.1:1" }, { env: { RUNNER_PERMISSION_POLICY: selected } });
    await waitFor(seat.launch, "launch"); seat.type("POLICY");
    expect((await policyAnswer(seat)).result).toEqual({ outcome: { outcome: "selected", optionId: "reject" } });
    await waitFor(() => seat.out().includes("couldn't be reached"), "the unreachable endpoint line");
  });

  it("does not grant an input changed while the server was deciding", async () => {
    const openrig = await fakeOpenRig("slow-policy");
    const seat = start(openrig, { env: { RUNNER_PERMISSION_POLICY: selected, FAKE_LATE_UPDATE: "true" } });
    await waitFor(seat.launch, "launch"); seat.type("POLICY");
    expect((await policyAnswer(seat)).result).toEqual({ outcome: { outcome: "selected", optionId: "reject" } });
  });

  it.each([
    ["changed input", { rawInput: { command: "printf refused", cwd: "/fixture" } }, "reject"],
    ["unchanged input", { rawInput: { command: "printf policy-ok", cwd: "/fixture" } }, "allow"],
    ["metadata only", { title: "Still the same operation" }, "allow"],
    ["null input", { rawInput: null }, "allow"],
  ])("preserves wire order for a permission followed by %s in one stdout write", async (_case, patch, optionId) => {
    const openrig = await fakeOpenRig("slow-policy");
    const seat = start(openrig, { env: { RUNNER_PERMISSION_POLICY: selected,
      FAKE_PERMISSION: JSON.stringify({ kind: "execute", rawInput: { command: "printf policy-ok", cwd: "/fixture" } }),
      FAKE_AFTER_PERMISSION: JSON.stringify(patch) } });
    await waitFor(seat.launch, "launch"); seat.type("POLICY");
    expect((await policyAnswer(seat)).result).toEqual({ outcome: { outcome: "selected", optionId } });
    expect(openrig.submits).toHaveLength(1);
    expect(openrig.submits[0]).toMatchObject({ toolCall: { rawInput: { command: "printf policy-ok", cwd: "/fixture" } } });
    if (optionId === "reject") {
      await waitFor(() => events(openrig.hooks).includes("Notification/permission_prompt"), "held refusal");
      expect(seat.out()).not.toContain("permitted by selected policy");
    }
  });

  it.each([true, false])("checks the first initial notification after a permission snapshot (unchanged: %s)", async (unchanged) => {
    const openrig = await fakeOpenRig("slow-policy");
    const seat = start(openrig, { env: { RUNNER_PERMISSION_POLICY: selected, FAKE_INITIAL: "false", FAKE_AFTER_PERMISSION_DELAY: "true",
      FAKE_PERMISSION: JSON.stringify({ kind: "execute", rawInput: { command: "printf policy-ok", cwd: "/fixture" } }),
      FAKE_AFTER_PERMISSION: JSON.stringify({ sessionUpdate: "tool_call", kind: "execute",
        rawInput: { command: unchanged ? "printf policy-ok" : "printf refused", cwd: "/fixture" } }) } });
    await waitFor(seat.launch, "launch"); seat.type("POLICY");
    expect((await policyAnswer(seat)).result).toEqual({ outcome: { outcome: "selected", optionId: unchanged ? "allow" : "reject" } });
  });

  it.each([
    ["input changes in the first initial notification then reverts", [
      { sessionUpdate: "tool_call", kind: "execute", rawInput: { command: "printf changed", cwd: "/fixture" } },
      { rawInput: { command: "printf policy-ok", cwd: "/fixture" } },
    ], "reject"],
    ["kind changes in the first initial notification then reverts", [
      { sessionUpdate: "tool_call", kind: "read" }, { kind: "execute" },
    ], "reject"],
    ["input changes in an update then reverts", [
      { rawInput: { command: "printf changed", cwd: "/fixture" } },
      { rawInput: { command: "printf policy-ok", cwd: "/fixture" } },
    ], "reject"],
    ["unchanged content with reordered keys", [
      { sessionUpdate: "tool_call", kind: "execute", rawInput: { cwd: "/fixture", command: "printf policy-ok" } },
      { rawInput: { command: "printf policy-ok", cwd: "/fixture" } },
    ], "allow"],
    ["metadata changes only", [
      { sessionUpdate: "tool_call", title: "A new title" }, { title: "Another title" },
    ], "allow"],
    ["null content patches", [
      { sessionUpdate: "tool_call", kind: null, rawInput: null }, { rawInput: null },
    ], "allow"],
  ])("keeps a pending grant invalidated by content changes: %s", async (_case, patches, optionId) => {
    const openrig = await fakeOpenRig("slow-policy");
    const seat = start(openrig, { env: { RUNNER_PERMISSION_POLICY: selected, FAKE_INITIAL: "false", FAKE_AFTER_PERMISSION_DELAY: "true",
      FAKE_PERMISSION: JSON.stringify({ kind: "execute", rawInput: { command: "printf policy-ok", cwd: "/fixture" } }),
      FAKE_AFTER_PERMISSION: JSON.stringify(patches) } });
    await waitFor(seat.launch, "launch"); seat.type("POLICY");
    expect((await policyAnswer(seat)).result).toEqual({ outcome: { outcome: "selected", optionId } });
    expect(openrig.submits).toHaveLength(1);
    expect(openrig.submits[0]).toMatchObject({ toolCall: { kind: "execute", rawInput: { command: "printf policy-ok", cwd: "/fixture" } } });
    if (optionId === "reject") {
      await waitFor(() => events(openrig.hooks).includes("Notification/permission_prompt"), "held refusal");
      expect(seat.out()).not.toContain("permitted by selected policy");
    }
  });

  it("keeps v1 null input patches from erasing known operands", async () => {
    const openrig = await fakeOpenRig("policy");
    const seat = start(openrig, { env: { RUNNER_PERMISSION_POLICY: selected, FAKE_UPDATE: '{"rawInput":null}' } });
    await waitFor(seat.launch, "launch"); seat.type("POLICY");
    expect((await policyAnswer(seat)).result).toEqual({ outcome: { outcome: "selected", optionId: "allow" } });
  });

  it("does not select a remembered reject when no once refusal is offered", async () => {
    const openrig = await fakeOpenRig("unknown");
    const seat = start(openrig, { env: { RUNNER_PERMISSION_POLICY: selected,
      FAKE_OPTIONS: JSON.stringify([{ optionId: "always", kind: "allow_always" }, { optionId: "never", kind: "reject_always" }]) } });
    await waitFor(seat.launch, "launch"); seat.type("POLICY");
    expect((await policyAnswer(seat)).result).toEqual({ outcome: { outcome: "cancelled" } });
  });

  it("preserves blanket denial in selected mode", async () => {
    const openrig = await fakeOpenRig("deny");
    const seat = start(openrig, { env: { RUNNER_PERMISSION_POLICY: selected } });
    await waitFor(seat.launch, "launch"); seat.type("POLICY");
    expect((await policyAnswer(seat)).result).toEqual({ outcome: { outcome: "cancelled" } });
  });

  it("refuses a daemon policy denial even when the runner has no selected mode", async () => {
    const openrig = await fakeOpenRig("policy");
    const seat = start(openrig);
    await waitFor(seat.launch, "launch"); seat.type("POLICY");
    expect((await policyAnswer(seat)).result).toEqual({ outcome: { outcome: "cancelled" } });
    expect(openrig.submits[0]).not.toHaveProperty("policyDigest");
    await waitFor(() => events(openrig.hooks).includes("Notification/permission_prompt"), "held refusal");
    expect(seat.out()).not.toContain("permitted:");
  });

  it.each(["asked", "asked-unresolved"] as const)("leaves approval closure unconfirmed after an acknowledged %s withdrawal", async (mode) => {
    const openrig = await fakeOpenRig(mode);
    const seat = start(openrig, { env: { RUNNER_PERMISSION_POLICY: selected } });
    await waitFor(seat.launch, "launch"); seat.type("POLICY");
    expect((await policyAnswer(seat)).result).toEqual({ outcome: { outcome: "selected", optionId: "reject" } });
    await waitFor(() => openrig.withdraws.length, "withdrawal of the unanswered ask");
    expect(openrig.withdraws).toEqual([{ askId: "ask-old-daemon", body: { reason: "turn_ended" } }]);
    await waitFor(() => seat.out().includes("closure of routed approval work is unconfirmed"), "the unconfirmed closure line");
  });

  it.each([false, true])("uses the offered once refusal and daemon reason through real routes (blanket deny: %s)", async (deny) => {
    const openrig = await realOpenRig({ policy: selected, deny });
    const seat = start(openrig, { env: { ...openrig.env, RUNNER_PERMISSION_POLICY: selected,
      FAKE_UPDATE: JSON.stringify({ rawInput: { command: "printf refused", cwd: "/fixture" } }) } });
    await waitFor(seat.launch, "launch"); seat.type("POLICY");
    expect((await policyAnswer(seat)).result).toEqual({ outcome: deny ? { outcome: "cancelled" } : { outcome: "selected", optionId: "reject" } });
    await waitFor(() => seat.out().includes(deny ? "operator chose to refuse" : "No runner permission policy allow rule matches this complete input."), "the refusal reason");
    expect(openrig.queue.list({ limit: 100 })).toHaveLength(0);
    await waitFor(() => events(openrig.hooks).includes("Notification/permission_prompt"), "held refusal");
  });

  it("withdraws the actual human ask when a legacy daemon ignores the selected policy", async () => {
    const openrig = await realOpenRig({ legacy: true });
    const seat = start(openrig, { env: { ...openrig.env, RUNNER_PERMISSION_POLICY: selected } });
    await waitFor(seat.launch, "launch"); seat.type("POLICY");
    expect((await policyAnswer(seat)).result).toEqual({ outcome: { outcome: "selected", optionId: "reject" } });
    await waitFor(() => seat.out().includes("the routed approval work was closed"), "the closing line");
    const rows = openrig.queue.list({ limit: 100 });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ state: "canceled" });
  });

  it("permits a matching once grant through real routes without asking a person", async () => {
    const openrig = await realOpenRig({ policy: selected });
    const seat = start(openrig, { env: { ...openrig.env, RUNNER_PERMISSION_POLICY: selected } });
    await waitFor(seat.launch, "launch"); seat.type("POLICY");
    expect((await policyAnswer(seat)).result).toEqual({ outcome: { outcome: "selected", optionId: "allow" } });
    expect(openrig.queue.list({ limit: 100 })).toHaveLength(0);
  });

  it("keeps an unselected runner from permitting a real daemon's policy refusal", async () => {
    const openrig = await realOpenRig({ policy: selected });
    const seat = start(openrig, { env: openrig.env });
    await waitFor(seat.launch, "launch"); seat.type("POLICY");
    expect((await policyAnswer(seat)).result).toEqual({ outcome: { outcome: "cancelled" } });
    expect(openrig.queue.list({ limit: 100 })).toHaveLength(0);
    expect(seat.out()).not.toContain("permitted:");
  });

  for (const resume of [false, true]) it.skipIf(process.platform === "win32")(`passes the selected shared MCP declarations on ${resume ? "resume" : "fresh launch"}`, async () => {
    const openrig = await fakeOpenRig();
    const credential = "fake-connector-credential-not-real";
    const seat = start(openrig, { env: { FAKE_INSPECT_ENV: "1", FAKE_CAPS: JSON.stringify({ mcpCapabilities: { http: true, sse: true }, sessionCapabilities: { resume: {} } }),
      ...(resume ? { OPENRIG_RESUME_REF: "existing-1", FAKE_RESUME_OK: "1" } : {}) }, mcp: (dir) => {
      const helper = join(dir, "headers.mjs");
      writeFileSync(helper, `process.stdout.write(JSON.stringify({Authorization:${JSON.stringify(credential)}, "X-Server":process.env.CLAUDE_CODE_MCP_SERVER_NAME}));`);
      return { mcpServers: {
        docs: { type: "http", url: "https://docs.example/mcp", headers: { Authorization: "old", "X-Static": "kept" }, headersHelper: `${JSON.stringify(process.execPath)} ${JSON.stringify(helper)}` },
        events: { type: "sse", url: "https://events.example/sse" },
        local: { command: process.execPath, args: ["--stdio", "${TEST_ARGUMENT:-fallback}"], env: { TEAM: "test" } },
      } };
    } });
    await waitFor(seat.launch, "the launch record");
    const method = resume ? "session/resume" : "session/new";
    expect(requests(seat.log(), method)[0]?.params).toMatchObject({ mcpServers: [
      { name: "docs", type: "http", url: "https://docs.example/mcp", headers: [{ name: "Authorization", value: credential }, { name: "X-Static", value: "kept" }, { name: "X-Server", value: "docs" }] },
      { name: "events", type: "sse", url: "https://events.example/sse", headers: [] },
      { name: "local", command: process.execPath, args: ["--stdio", "fallback"], env: [{ name: "TEAM", value: "test" }] },
    ] });
    expect(seat.out()).toContain('MCP sent: ["docs","events","local"]');
    expect(seat.out()).not.toContain("connected");
    expect(requests(seat.log(), "session/load")).toHaveLength(0);
    if (resume) expect(requests(seat.log(), "session/new")).toHaveLength(0);
    expect(seat.out()).not.toContain(credential);
    expect(seat.launchText()).not.toContain(credential);
    expect(JSON.stringify(seat.log()[0])).not.toContain(credential);
    expect(JSON.stringify(seat.log().find((entry) => entry.environment))).not.toContain(credential);
    expect(JSON.stringify(openrig.hooks)).not.toContain(credential);
    expect(readFileSync(join(seat.dir, ".mcp.json"), "utf8")).not.toContain(credential);
  });

  it.each(["{not-json", "[]", "{}", '{"mcpServers":{},"unknown":true}'])("uses the no-import path for an uninterpretable MCP file: %s", async (mcpRaw) => {
    const seat = start(await fakeOpenRig(), { mcpRaw });
    await waitFor(seat.launch, "the no-import session");
    expect(requests(seat.log(), "session/new")[0]?.params).toMatchObject({ mcpServers: [] });
    expect(seat.out()).toContain("MCP no import applied");
  });

  it.each([
    ["null definition", null],
    ["unset variable", { command: "${MISSING_BINARY}" }],
    ["non-string arg", { command: process.execPath, args: [123] }],
    ["null type", { type: null, command: process.execPath }],
    ["null env", { command: process.execPath, env: null }],
    ["null headers", { type: "http", url: "https://example.com", headers: null }],
    ["unknown restriction", { command: process.execPath, allowedTools: ["read"] }],
    ["unsupported transport", { type: "ws", url: "https://example.com" }],
    ["invalid header", { type: "http", url: "https://example.com", headers: { X: 1 } }],
  ])("leaves out only the invalid MCP entry (%s), preserving both neighbors", async (_name, bad) => {
    const seat = start(await fakeOpenRig(), { env: { FAKE_CAPS: JSON.stringify({ mcpCapabilities: { http: true } }) },
      mcp: () => ({ mcpServers: { before: { command: process.execPath }, bad, after: { command: process.execPath } } }) });
    await waitFor(seat.launch, "the partial selection");
    expect(requests(seat.log(), "session/new")[0]?.params).toMatchObject({ mcpServers: [
      { name: "before", command: process.execPath, args: [], env: [] }, { name: "after", command: process.execPath, args: [], env: [] },
    ] });
    expect(seat.out()).toContain('MCP left out "bad"');
    expect(seat.out()).toContain('MCP selected: ["before","bad","after"]');
    expect(seat.out()).toContain('MCP sent: ["before","after"]');
    expect(seat.out()).not.toContain("connected");
  });

  it.skipIf(process.platform === "win32").each(["unset", "empty", "leading empty", "trailing empty", "interior empty"])("does not resolve a bare MCP command from the workspace with %s PATH", async (mode) => {
    const env: NodeJS.ProcessEnv = {};
    const seat = start(await fakeOpenRig(), { env, mcp: (dir) => {
      const trusted = join(dir, "trusted-bin");
      mkdirSync(trusted);
      const workspaceCommand = join(dir, "workspace-only-command");
      writeFileSync(workspaceCommand, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      env.PATH = mode === "unset" ? undefined : mode === "empty" ? "" : mode === "leading empty" ? `:${trusted}`
        : mode === "trailing empty" ? `${trusted}:` : `${trusted}::${trusted}`;
      return { mcpServers: { workspace: { command: "workspace-only-command" }, good: { command: process.execPath } } };
    } });
    await waitFor(seat.launch, "the explicit executable selection");
    expect(requests(seat.log(), "session/new")[0]?.params).toMatchObject({ mcpServers: [{ name: "good", command: process.execPath }] });
    expect(seat.out()).toContain('MCP left out "workspace": stdio executable is unavailable');
  });

  it.skipIf(process.platform === "win32")("omits MCP directory commands and searches past a directory to the real PATH executable", async () => {
    const env: NodeJS.ProcessEnv = {};
    let executable = "";
    const seat = start(await fakeOpenRig(), { env, mcp: (dir) => {
      const first = join(dir, "first-bin");
      const second = join(dir, "second-bin");
      mkdirSync(join(first, "tool"), { recursive: true });
      mkdirSync(second);
      executable = join(second, "tool");
      writeFileSync(executable, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      env.PATH = `${first}:${second}`;
      return { mcpServers: { directory: { command: join(first, "tool") }, tool: { command: "tool" } } };
    } });
    await waitFor(seat.launch, "the regular executable selection");
    expect(requests(seat.log(), "session/new")[0]?.params).toMatchObject({ mcpServers: [{ name: "tool", command: executable }] });
    expect(seat.out()).toContain('MCP left out "directory": stdio executable is unavailable');
  });

  // Claude-style configs name npx, node or uvx bare. On Windows the runner looks a command up as OpenRig's own
  // findWindowsExecutable does: each PATHEXT extension, folder by folder, so npx is npx.cmd, never the extensionless sh
  // script npm puts beside it.
  it.runIf(process.platform === "win32")("resolves a bare MCP command through PATHEXT on Windows, never to an extensionless file", async () => {
    const env: NodeJS.ProcessEnv = {};
    let first = "";
    let second = "";
    const seat = start(await fakeOpenRig(), { env, mcp: (dir) => {
      first = join(dir, "first-bin");
      second = join(dir, "second-bin");
      mkdirSync(first);
      mkdirSync(second);
      writeFileSync(join(first, "tool"), "#!/bin/sh\nexit 0\n");
      writeFileSync(join(first, "tool.cmd"), "@exit /b 0\r\n");
      writeFileSync(join(first, "tool.exe"), "");
      writeFileSync(join(second, "tool.exe"), "");
      // Folder by folder: other.exe in the first folder wins over other.cmd in the second.
      writeFileSync(join(first, "other.exe"), "");
      writeFileSync(join(second, "other.cmd"), "@exit /b 0\r\n");
      // Only in the second folder, which PATH names in quotes.
      writeFileSync(join(second, "late.exe"), "");
      // An extensionless file on its own is never chosen: Windows would not start it.
      writeFileSync(join(first, "lone"), "#!/bin/sh\nexit 0\n");
      // A named extension matches whatever its case or PATHEXT's: Tool.Exe against .exe, server.mcp against .MCP.
      writeFileSync(join(first, "server.mcp"), "");
      env[PATH_KEY] = `${first}${delimiter}"${second}"`;
      // The seat's own PATHEXT wins: .CMD before .EXE, the reverse of Windows' default, and an added .MCP.
      env.PATHEXT = ".CMD;.EXE;.MCP";
      return { mcpServers: { tool: { command: "tool" }, named: { command: "tool.CMD" },
        other: { command: "other" }, late: { command: "late" }, lone: { command: "lone" }, mixed: { command: "Tool.Exe" }, listed: { command: "server.mcp" } } };
    } });
    await waitFor(seat.launch, "the PATHEXT selection");
    // The extension comes back as PATHEXT or the config spells it (.CMD); Windows file names ignore case.
    const sent = (requests(seat.log(), "session/new")[0]?.params as { mcpServers: Array<{ name: string; command: string }> }).mcpServers;
    expect(sent.map(({ name, command }) => [name, command.toLowerCase()])).toEqual([
      ...["tool", "named"].map((name) => [name, join(first, "tool.cmd").toLowerCase()]),
      ["other", join(first, "other.exe").toLowerCase()], ["late", join(second, "late.exe").toLowerCase()],
      ["mixed", join(first, "tool.exe").toLowerCase()], ["listed", join(first, "server.mcp").toLowerCase()]]);
    expect(seat.out()).toContain('MCP sent: ["tool","named","other","late","mixed","listed"]');
    expect(seat.out()).toContain('MCP left out "lone": stdio executable is unavailable');
  });

  // A path, absolute or relative, is used as written: PATHEXT neither adds an extension nor has to list its own.
  it.runIf(process.platform === "win32")("uses an explicit MCP path as written on Windows, whatever PATHEXT lists", async () => {
    const env: NodeJS.ProcessEnv = {};
    let bin = "";
    const seat = start(await fakeOpenRig(), { env, mcp: (dir) => {
      bin = join(dir, "bin");
      mkdirSync(bin);
      writeFileSync(join(bin, "server.ps1"), "");
      // Were PATHEXT applied to the path, server.ps1.exe would be sent in place of the file the config names.
      writeFileSync(join(bin, "server.ps1.exe"), "");
      env.PATHEXT = ".CMD;.EXE";
      return { mcpServers: { relative: { command: "./bin/server.ps1" }, backslash: { command: ".\\bin\\server.ps1" }, absolute: { command: join(bin, "server.ps1") } } };
    } });
    await waitFor(seat.launch, "the explicit-path selection");
    const sent = (requests(seat.log(), "session/new")[0]?.params as { mcpServers: Array<{ name: string; command: string }> }).mcpServers;
    expect(sent.map(({ name, command }) => [name, command])).toEqual(["relative", "backslash", "absolute"].map((name) => [name, join(bin, "server.ps1")]));
  });

  // As in findWindowsExecutable, the default list stands in only for an unset PATHEXT.
  it.runIf(process.platform === "win32")("with an empty PATHEXT on Windows, resolves only an MCP command that names its extension", async () => {
    const env: NodeJS.ProcessEnv = {};
    let bin = "";
    const seat = start(await fakeOpenRig(), { env, mcp: (dir) => {
      bin = join(dir, "bin");
      mkdirSync(bin);
      writeFileSync(join(bin, "tool.exe"), "");
      env[PATH_KEY] = bin;
      env.PATHEXT = "";
      return { mcpServers: { bare: { command: "tool" }, named: { command: "tool.exe" } } };
    } });
    await waitFor(seat.launch, "the empty-PATHEXT selection");
    const sent = (requests(seat.log(), "session/new")[0]?.params as { mcpServers: Array<{ name: string; command: string }> }).mcpServers;
    expect(sent.map(({ name, command }) => [name, command.toLowerCase()])).toEqual([["named", join(bin, "tool.exe").toLowerCase()]]);
    expect(seat.out()).toContain('MCP left out "bare": stdio executable is unavailable');
  });

  it.each(["toString", "constructor"])("does not treat the inherited %s property as an MCP environment variable", async (key) => {
    const seat = start(await fakeOpenRig(), { env: { [key]: undefined }, mcp: () => ({ mcpServers: {
      bad: { command: process.execPath, args: ["${" + key + "}"] }, good: { command: process.execPath },
    } }) });
    await waitFor(seat.launch, "the own environment lookup");
    expect(requests(seat.log(), "session/new")[0]?.params).toMatchObject({ mcpServers: [{ name: "good", command: process.execPath }] });
    expect(seat.out()).toContain('MCP left out "bad"');
  });

  // The runner writes its MCP lines, then its launch record, then "ready". The record is a file and the lines come through a
  // pipe, so a probe can find the record before the pipe has been read: under load the whole launch lands between two reads,
  // and the output read so far was empty. Here the test holds its own event loop until the record exists, which is that case
  // made certain.
  it("a seen launch has the output the runner wrote before it, however late the pipe is read", async () => {
    const seat = start(await fakeOpenRig(), { mcp: () => ({ mcpServers: { bad: { command: "${NO_SUCH_VARIABLE}" }, good: { command: process.execPath } } }) });
    const deadline = Date.now() + 10_000;
    // Held on the record's file: seat.launch() also needs the pipe, which isn't read while this loop holds the event loop.
    while (!seat.launchText() && Date.now() < deadline) { /* hold the event loop: the pipe isn't read meanwhile */ }
    // The record must have appeared while the loop held: otherwise this run didn't make the race at all.
    expect(seat.launchText()).not.toBe("");
    await waitFor(seat.launch, "the launch record");
    expect(seat.out()).toContain('MCP left out "bad"');
  });

  it("uses the MCP variable fallback for empty values while preserving an empty plain expansion", async () => {
    const seat = start(await fakeOpenRig(), { env: { WORKSPACE: "", SET_ARGUMENT: "explicit" }, mcp: () => ({ mcpServers: {
      local: { command: process.execPath, args: ["${WORKSPACE:-/example/workspace}", "${WORKSPACE}", "${SET_ARGUMENT:-fallback}"],
        env: { WORKSPACE: "${WORKSPACE:-/example/workspace}" } },
    } }) });
    await waitFor(seat.launch, "the empty-variable fallback");
    expect(requests(seat.log(), "session/new")[0]?.params).toMatchObject({ mcpServers: [
      { name: "local", args: ["/example/workspace", "", "explicit"], env: [{ name: "WORKSPACE", value: "/example/workspace" }] },
    ] });
  });

  it.each(["OPENRIG_ACTIVITY_HOOK_TOKEN", "openrig_activity_hook_token", "OpenRig_Activity_Hook_Token"])("withholds %s from MCP expansion while preserving ordinary variables and fallbacks", async (key) => {
    const grant = "${" + key + "}";
    const seat = start(await fakeOpenRig(), { env: {
      FAKE_CAPS: JSON.stringify({ mcpCapabilities: { http: true } }), MCP_VISIBLE_VALUE: "ordinary-value",
      // Supply the same synthetic value under each spelling so non-Windows runs exercise the lookup too.
      [key]: "test-token",
    }, mcp: () => ({ mcpServers: {
      command: { command: grant },
      argument: { command: process.execPath, args: [grant] },
      environment: { command: process.execPath, env: { VALUE: grant } },
      url: { type: "http", url: `https://example.com/${grant}` },
      header: { type: "http", url: "https://example.com", headers: { Authorization: grant } },
      fallback: { command: "${" + key + ":-" + process.execPath + "}",
        args: ["${" + key + ":-public-fallback}", "${MCP_VISIBLE_VALUE}"] },
    } }) });
    await waitFor(seat.launch, "the activity credential expansion boundary");
    const opened = requests(seat.log(), "session/new");
    expect(JSON.stringify(opened)).not.toContain("test-token");
    expect(opened[0]?.params).toMatchObject({ mcpServers: [
      { name: "fallback", command: process.execPath, args: ["public-fallback", "ordinary-value"] },
    ] });
    for (const name of ["command", "argument", "environment", "url", "header"]) expect(seat.out()).toContain(`MCP left out "${name}"`);
    expect(seat.out()).not.toContain("test-token");
    expect(seat.launchText()).not.toContain("test-token");
  });

  it("checks transports, restrictions and disabled entries before running helpers", async () => {
    const seat = start(await fakeOpenRig(), { mcp: (dir) => {
      const helper = `touch ${JSON.stringify(join(dir, "helper-ran"))}`;
      return { mcpServers: {
        http: { type: "http", url: "https://example.com", headersHelper: helper },
        sse: { type: "sse", url: "https://example.com", headersHelper: helper },
        restricted: { type: "http", url: "https://example.com", allowedTools: ["read"], headersHelper: helper },
        disabled: { type: "http", url: "https://example.com", disabled: true, headersHelper: helper },
        local: { command: process.execPath },
      } };
    } });
    await waitFor(seat.launch, "the stdio-only session");
    expect(requests(seat.log(), "session/new")[0]?.params).toMatchObject({ mcpServers: [{ name: "local" }] });
    for (const name of ["http", "sse", "restricted", "disabled"]) expect(seat.out()).toContain(`MCP left out "${name}"`);
    expect(seat.out()).not.toContain('MCP selected: ["disabled"');
    expect(existsSync(join(seat.dir, "helper-ran"))).toBe(false);
  });

  it.skipIf(process.platform === "win32")("plans every MCP declaration before helper side effects", async () => {
    const seat = start(await fakeOpenRig(), { env: { FAKE_CAPS: JSON.stringify({ mcpCapabilities: { http: true } }) }, mcp: (dir) => {
      const later = join(dir, "late-executable");
      const helper = join(dir, "create-later.mjs");
      writeFileSync(helper, `import {writeFileSync} from "node:fs"; writeFileSync(${JSON.stringify(later)}, "#!/bin/sh\\n", {mode:0o755}); process.stdout.write("{}");`);
      return { mcpServers: {
        first: { type: "http", url: "https://example.com", headersHelper: `${JSON.stringify(process.execPath)} ${JSON.stringify(helper)}` },
        later: { command: later },
      } };
    } });
    await waitFor(seat.launch, "the planned session");
    expect(existsSync(join(seat.dir, "late-executable"))).toBe(true);
    expect(requests(seat.log(), "session/new")[0]?.params).toMatchObject({ mcpServers: [{ name: "first" }] });
    expect(seat.out()).toContain('MCP left out "later": stdio executable is unavailable');
  });

  it.skipIf(process.platform === "win32").each([
    "process.stderr.write(secret); process.exit(1)", "process.stdout.write(secret)",
    "process.stdout.write(JSON.stringify({Authorization: 123}))", "process.stdout.write(secret.repeat(100_000))",
  ])("withholds failed MCP helper output and preserves valid entries: %s", async (code) => {
    const secret = "fake-failed-helper-credential";
    const seat = start(await fakeOpenRig(), { env: { FAKE_CAPS: JSON.stringify({ mcpCapabilities: { http: true } }) }, mcp: (dir) => {
      const helper = join(dir, "bad-helper.mjs");
      writeFileSync(helper, `const secret=${JSON.stringify(secret)}; ${code};`);
      return { mcpServers: { docs: { type: "http", url: "https://example.com", headersHelper: `${JSON.stringify(process.execPath)} ${JSON.stringify(helper)}` }, good: { command: process.execPath } } };
    } });
    await waitFor(seat.launch, "the surviving MCP server");
    expect(seat.out()).toContain('MCP left out "docs": headersHelper');
    expect(seat.out()).not.toContain(secret);
    expect(requests(seat.log(), "session/new")[0]?.params).toMatchObject({ mcpServers: [{ name: "good" }] });
  });

  it.skipIf(process.platform === "win32")("reports within the native launch wait when several MCP helpers are slow", async () => {
    const seat = start(await fakeOpenRig(), { env: { FAKE_CAPS: JSON.stringify({ mcpCapabilities: { http: true } }) }, mcp: (dir) => {
      const helper = join(dir, "slow-helper.mjs");
      writeFileSync(helper, `setTimeout(() => process.stdout.write(JSON.stringify({"X-Server":process.env.CLAUDE_CODE_MCP_SERVER_NAME})), 8000);`);
      const headersHelper = `${JSON.stringify(process.execPath)} ${JSON.stringify(helper)}`;
      return { mcpServers: {
        first: { type: "http", url: "https://first.example/mcp", headersHelper },
        second: { type: "http", url: "https://second.example/mcp", headersHelper },
        third: { type: "http", url: "https://third.example/mcp", headersHelper },
        static: { command: process.execPath },
      } };
    } });
    // A RED timeout must still clean only this runner's helper/agent process groups.
    cleanups.push(async () => {
      seat.stop("SIGTERM");
      await Promise.race([seat.exited, new Promise((done) => setTimeout(done, 2_000))]);
    });
    const launchDir = join(seat.dir, "launch");
    const result = await waitForLaunchResult({ attempt: "attempt-1", dir: launchDir, file: join(launchDir, "result.json") }, "agy", { root: seat.dir });
    expect(result).toMatchObject({ ok: true, nativeRef: "sess-new-1" });
    expect(requests(seat.log(), "session/new")[0]?.params).toMatchObject({ mcpServers: [
      { name: "first", headers: [{ name: "X-Server", value: "first" }] }, { name: "static" },
    ] });
    // The result is the record's file: the lines the runner wrote before it are read once its ready line is.
    await waitFor(seat.launch, "the ready line");
    for (const name of ["second", "third"]) expect(seat.out()).toContain(`MCP left out "${name}": headersHelper preparation budget exhausted`);
  }, 30_000);

  it.skipIf(process.platform === "win32")("withholds parent credentials from the MCP helper environment", async () => {
    const seat = start(await fakeOpenRig(), { env: { GEMINI_API_KEY: "fake-parent-provider-key", UNRELATED_SECRET: "fake-unrelated-key", LANG: "C" , FAKE_CAPS: JSON.stringify({ mcpCapabilities: { http: true } }) }, mcp: (dir) => {
      const helper = join(dir, "env-helper.mjs");
      writeFileSync(helper, `import {writeFileSync} from "node:fs"; writeFileSync("helper-env.json", JSON.stringify(process.env)); process.stdout.write("{}");`);
      return { mcpServers: { docs: { type: "http", url: "https://example.com", headersHelper: `${JSON.stringify(process.execPath)} ${JSON.stringify(helper)}` } } };
    } });
    await waitFor(seat.launch, "the helper environment check");
    const observed: unknown = JSON.parse(readFileSync(join(seat.dir, "helper-env.json"), "utf8"));
    expect(observed).toMatchObject({ PATH: process.env["PATH"], LANG: "C", CLAUDE_CODE_MCP_SERVER_NAME: "docs", CLAUDE_CODE_MCP_SERVER_URL: "https://example.com" });
    const text = JSON.stringify(observed);
    for (const value of ["test-token", "fake-parent-provider-key", "fake-unrelated-key", KEY]) expect(text).not.toContain(value);
    expect(text).not.toContain("OPENRIG_");
  });

  for (const mode of ["success", "timeout", "overflow"] as const) it.skipIf(process.platform === "win32")(`cleans only owned MCP helper children after ${mode}`, async () => {
    const unrelated = spawn(process.execPath, ["-e", "setInterval(()=>{}, 1000)"], { stdio: "ignore" });
    cleanups.push(() => { unrelated.kill("SIGKILL"); });
    const seat = start(await fakeOpenRig(), { env: { FAKE_CAPS: JSON.stringify({ mcpCapabilities: { http: true } }) }, mcp: (dir) => {
      const helper = join(dir, "fork-helper.mjs");
      writeFileSync(helper, `import {spawn} from "node:child_process"; import {writeFileSync} from "node:fs";
        const child=spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:["ignore",process.stdout,"ignore"]});
        writeFileSync("helper-child.pid", String(child.pid)); child.unref();
        ${mode === "success" ? 'process.stdout.write("{}");' : mode === "overflow" ? 'process.stdout.write("x".repeat(2*1024*1024)); setInterval(()=>{},1000);' : 'setInterval(()=>{},1000);'}
      `);
      return { mcpServers: { docs: { type: "http", url: "https://example.com", headersHelper: `${JSON.stringify(process.execPath)} ${JSON.stringify(helper)}` }, good: { command: process.execPath } } };
    } });
    const pid = Number(await waitFor(() => existsSync(join(seat.dir, "helper-child.pid")) && readFileSync(join(seat.dir, "helper-child.pid"), "utf8"), "the owned child pid"));
    // Safety net for a RED implementation: this is only the pid recorded by our own synthetic fixture.
    cleanups.push(() => { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } });
    await waitFor(seat.launch, "the bounded helper", 15_000);
    await waitFor(() => {
      try { process.kill(pid, 0); return false; } catch { return true; }
    }, "owned child cleanup", 3_000);
    expect(unrelated.exitCode).toBeNull();
    expect(unrelated.signalCode).toBeNull();
    expect(requests(seat.log(), "session/new")[0]?.params).toMatchObject({ mcpServers: mode === "success" ? [{ name: "docs" }, { name: "good" }] : [{ name: "good" }] });
  });

  it.skipIf(process.platform === "win32")("cleans MCP helper children and the ACP child when stopped during selection", async () => {
    const seat = start(await fakeOpenRig(), { env: { FAKE_INSPECT_PID: "1", FAKE_CAPS: JSON.stringify({ mcpCapabilities: { http: true } }) }, mcp: (dir) => {
      const helper = join(dir, "interrupted-helper.mjs");
      writeFileSync(helper, `import {spawn} from "node:child_process"; import {writeFileSync} from "node:fs";
        const child=spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore"});
        writeFileSync("helper-child.pid",String(child.pid)); setInterval(()=>{},1000);`);
      return { mcpServers: { docs: { type: "http", url: "https://example.com", headersHelper: `${JSON.stringify(process.execPath)} ${JSON.stringify(helper)}` } } };
    } });
    const pid = Number(await waitFor(() => existsSync(join(seat.dir, "helper-child.pid")) && readFileSync(join(seat.dir, "helper-child.pid"), "utf8"), "the helper child"));
    const agentPid = Number(seat.log().find((entry) => entry.pid)?.pid);
    expect(Number.isInteger(agentPid) && agentPid > 0).toBe(true);
    for (const owned of [pid, agentPid]) cleanups.push(() => { try { process.kill(owned, "SIGKILL"); } catch { /* gone */ } });
    seat.stop("SIGTERM");
    expect(await seat.exited).toBe(143);
    for (const owned of [pid, agentPid]) await waitFor(() => {
      try { process.kill(owned, 0); return false; } catch { return true; }
    }, "the interrupted owned process cleanup", 3_000);
    expect(seat.launch()).toBeUndefined();
    expect(requests(seat.log(), "session/new")).toHaveLength(0);
  });

  it.each([undefined, { http: false, sse: false }, { http: "true", sse: "true" }, { http: true }, { sse: true }])("sends only explicitly advertised MCP remote transports: %j", async (mcpCapabilities) => {
    const seat = start(await fakeOpenRig(), { env: { FAKE_CAPS: JSON.stringify({ mcpCapabilities }) }, mcp: () => ({ mcpServers: {
      docs: { type: "http", url: "https://example.com" }, events: { type: "sse", url: "https://example.com" }, local: { command: process.execPath },
    } }) });
    await waitFor(seat.launch, "the negotiated transports");
    expect(requests(seat.log(), "session/new")[0]?.params).toMatchObject({ mcpServers: [
      ...(mcpCapabilities?.http === true ? [{ name: "docs", type: "http" }] : []),
      ...(mcpCapabilities?.sse === true ? [{ name: "events", type: "sse" }] : []), { name: "local" },
    ] });
  });

  // Node hosts the stand-in on Windows: --version asks Node, before acp.js or FAKE_VERSION_FAIL can run.
  // Exercise that launch mode on Unix too; only the direct stand-in can produce the unavailable-version case.
  for (const nodeAgy of process.platform === "win32" ? [true] : [false, true]) {
    for (const versionFail of [false, true]) {
      it.skipIf(nodeAgy && versionFail)(`reports the version probe after an exit before handshake (Node host: ${nodeAgy}, version unavailable: ${versionFail})`, async () => {
        const seat = start({ url: "http://127.0.0.1:1" }, { nodeAgy, env: {
          FAKE_INITIALIZE_EXIT: "1", ...(versionFail ? { FAKE_VERSION_FAIL: "1" } : {}),
        }, mcp: () => ({ mcpServers: {} }) });
        await waitFor(() => seat.out().includes("didn't complete the ACP handshake"), "the handshake failure");
        expect(await seat.exited).toBe(1);
        const version = nodeAgy ? process.versions.node : "1.5.13";
        expect(seat.out()).toContain(versionFail ? "version check: no version reported" : `version check: answered ${version}`);
        expect(seat.out()).not.toContain(KEY);
        expect(seat.out()).not.toContain("private-before-handshake-marker");
        expect(seat.launch()).toBeUndefined();
      });
    }
  }

  it("withholds native session diagnostics that reflect connector headers", async () => {
    const secret = "fake-reflected-credential";
    const seat = start({ url: "http://127.0.0.1:1" }, { env: { FAKE_ECHO_MCP_FAIL: "1", FAKE_CAPS: JSON.stringify({ mcpCapabilities: { http: true } }) },
      mcp: () => ({ mcpServers: { docs: { type: "http", url: "https://example.com", headers: { Authorization: secret } } } }) });
    expect(await seat.exited).toBe(1);
    await seat.closed;
    expect(seat.out()).toContain("diagnostics withheld");
    expect(seat.out()).toContain("rerun without --mcp-config to see agy's output");
    expect(seat.out()).not.toContain(secret);
    expect(seat.out()).not.toContain("version check:");
    expect(seat.launch()).toBeUndefined();
  });

  it("puts --rig-path first on agy's one PATH, with the platform's separator", async () => {
    const rigPath = EXAMPLE;
    const inherited = [join(EXAMPLE, "first"), join(EXAMPLE, "second")];
    const seat = start(await fakeOpenRig(), { rigPath, env: { FAKE_INSPECT_ENV: "1", [PATH_KEY]: inherited.join(delimiter) } });
    const environment = (await waitFor(() => seat.log().find((entry) => entry.environment), "agy's environment")).environment as Record<string, string>;
    const paths = Object.entries(environment).filter(([key]) => key.toUpperCase() === "PATH");
    expect(paths).toHaveLength(1);
    expect(paths[0]![1].split(delimiter)).toEqual([rigPath, ...inherited]);
  });

  // An empty PATH entry reads as the working folder, to a POSIX shell and to OpenRig's own Windows lookup.
  it("puts --rig-path alone on agy's PATH when the pane's PATH is empty", async () => {
    const seat = start(await fakeOpenRig(), { rigPath: EXAMPLE, env: { FAKE_INSPECT_ENV: "1", [PATH_KEY]: "" } });
    const environment = (await waitFor(() => seat.log().find((entry) => entry.environment), "agy's environment")).environment as Record<string, string>;
    expect(Object.entries(environment).filter(([key]) => key.toUpperCase() === "PATH")).toEqual([["PATH", EXAMPLE]]);
  });

  it("gives agy the key in its environment only, pins the model, then writes the launch record and reports the model", async () => {
    const openrig = await fakeOpenRig();
    const seat = start(openrig, { env: { OPENRIG_RUN_ID: "run-1" } });
    const record = await waitFor(seat.launch, "the launch record");
    expect(record).toMatchObject({ format: 1, attempt: "attempt-1", harness: "agy", nativeRef: "sess-new-1" });
    const log = seat.log();
    expect(requests(log, "session/new")[0]?.params).toMatchObject({ mcpServers: [] });
    expect((log[0] as { start: Record<string, unknown> }).start).toEqual({ argv: ["acp"], HOME: seat.agyHome, GEMINI_API_KEY: KEY, token: false });
    expect(log.filter((entry) => typeof entry.method === "string").map((entry) => entry.method)).toEqual(["initialize", "session/new", "session/set_model"]);
    expect(requests(log, "session/set_model")[0]?.params).toEqual({ sessionId: "sess-new-1", modelId: "gemini-4-neon-high" });
    const observed = await waitFor(() => openrig.hooks.find((hook) => hook.body.observations), "the model observation");
    expect(observed.body).toMatchObject({ runId: "run-1", observations: { model: { id: "gemini-4-neon-high" } } });
    await waitFor(() => seat.out().includes("ready"), "the ready line");
    expect(seat.out()).toContain("requested model gemini-4-neon-high: confirmed");
    expect(seat.out()).not.toContain(KEY);
    expect(seat.launchText()).not.toContain(KEY);
    expect(JSON.stringify(openrig.hooks)).not.toContain(KEY);
  });

  it("starts nothing when the key file can't be read", async () => {
    const openrig = await fakeOpenRig();
    const seat = start(openrig, { args: ["--agy", "/nonexistent/agy", "--key-file", "/nonexistent/key"] });
    expect(await seat.exited).toBe(2);
    await seat.closed;
    expect(seat.out()).toMatch(/key file couldn't be read/);
    expect(seat.launch()).toBeUndefined();
  });

  it("treats a permission request agy raises after its turn ended as a turn agy started, and sends it through OpenRig", async () => {
    const openrig = await fakeOpenRig();
    const seat = start(openrig);
    await waitFor(seat.launch, "the launch record");
    seat.type("BACKGROUND");
    await waitFor(() => events(openrig.hooks).includes("UserPromptSubmit/agent_initiated"), "the agent-initiated turn");
    expect(events(openrig.hooks)).toContain("Stop/end_turn");
    expect(events(openrig.hooks).indexOf("Stop/end_turn")).toBeLessThan(events(openrig.hooks).indexOf("UserPromptSubmit/agent_initiated"));
    const answer = await waitFor(() => seat.log().find((entry) => entry.id === "perm-late" && entry.method === undefined), "the answer to agy");
    expect(answer.result).toEqual({ outcome: { outcome: "selected", optionId: "allow" } });
    expect(openrig.submits).toHaveLength(1);
    expect(openrig.submits[0]).toMatchObject({ nativeRef: "sess-new-1", toolCall: { title: "Run rig queue update", kind: "execute" } });
  });

  // The implicit turn's quiet end comes 20 s after agy's last output, so these cells wait it out.
  it("keeps a refusal's needs input through output agy sends after the turn and through its quiet end, until the next prompt", async () => {
    const openrig = await fakeOpenRig("deny");
    const seat = start(openrig);
    await waitFor(seat.launch, "the launch record");
    seat.type("DENYBG");
    await waitFor(() => events(openrig.hooks).includes("Notification/permission_prompt"), "the refusal");
    await waitFor(() => seat.out().includes("agy continued on its own"), "agy's output after the turn");
    await new Promise((done) => setTimeout(done, 21_000));
    const seen = events(openrig.hooks);
    expect(seen).not.toContain("UserPromptSubmit/agent_initiated");
    expect(seen).not.toContain("Stop/implicit_quiet");
    expect(seen.at(-1)).toBe("Notification/permission_prompt");
    // The next prompt is what clears it.
    seat.type("hello");
    await waitFor(() => events(openrig.hooks).includes("Stop/end_turn"), "the next prompt's turn");
    expect(events(openrig.hooks).slice(seen.length)).toEqual(expect.arrayContaining(["UserPromptSubmit/accepted", "Stop/end_turn"]));
  }, 40_000);

  it("answers a permission request cancelled after a cancel, even past output agy sends after the turn, until the next prompt", async () => {
    const openrig = await fakeOpenRig();
    const seat = start(openrig);
    await waitFor(seat.launch, "the launch record");
    seat.type("HOLDCANCEL");
    await waitFor(() => requests(seat.log(), "session/prompt").length === 1, "the held prompt");
    seat.type("/abort");
    const late = await waitFor(() => seat.log().find((entry) => entry.id === "perm-after-cancel" && entry.method === undefined), "the late request's answer");
    expect(late.result).toEqual({ outcome: { outcome: "cancelled" } });
    expect(openrig.submits).toHaveLength(0);
    // A genuine prompt, once agy's own turn has gone quiet, has its permission go through OpenRig again.
    seat.type("BACKGROUND");
    const answer = await waitFor(() => seat.log().find((entry) => entry.id === "perm-late" && entry.method === undefined), "the next prompt's request", 30_000);
    expect(answer.result).toEqual({ outcome: { outcome: "selected", optionId: "allow" } });
    expect(openrig.submits).toHaveLength(1);
  }, 40_000);

  for (const selected of [false, true]) it(`reopens only by session/resume, reporting a missing conversation with MCP ${selected ? "selected" : "absent"}`, async () => {
    const openrig = await fakeOpenRig();
    const seat = start(openrig, { env: { OPENRIG_RESUME_REF: "gone-1", FAKE_CAPS: JSON.stringify({ sessionCapabilities: { resume: {}, list: {} } }) },
      ...(selected ? { mcp: () => ({ mcpServers: { local: { command: process.execPath } } }) } : {}) });
    expect(await seat.exited).toBe(3);
    // The record counts as seen once the runner's line after it is read, which "exit" can come before: "close" comes after it.
    await seat.closed;
    expect(seat.launch()).toMatchObject({ harness: "agy", error: "missing" });
    const log = seat.log();
    expect(requests(log, "session/resume")).toHaveLength(1);
    expect(requests(log, "session/load")).toHaveLength(0);
    expect(requests(log, "session/new")).toHaveLength(0);
  });
});

describe("the documented agy presets", () => {
  it("loads the runner preset as the default, with every limit read as text", () => {
    const loaded = loadCommunityHarnessPreset("agy", EXAMPLE);
    expect(loaded).toMatchObject({ ok: true, preset: { runner: true, launchResult: true, firstInput: true, resume: true, namesConversation: false } });
    if (!loaded.ok) return;
    expect(loaded.preset.command).toMatch(/openrig-agy-runner\.mjs .*--key-file .*--model /);
    expect(loaded.preset.limits.length).toBeGreaterThan(0);
  });

  it("loads the plain preset as the fallback, and its launcher reports a missing conversation under the preset's own name", () => {
    expect(loadCommunityHarnessPreset("agy-plain", EXAMPLE)).toMatchObject({ ok: true, preset: { runner: false, launchResult: true, resume: true } });
    const dir = mkdtempSync(join(tmpdir(), "agy-plain-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const result = join(dir, "result.json");
    const run = spawnSync("sh", [join(EXAMPLE, "openrig-agy-launch"), "--agy-home", dir, "--agy", "/nonexistent/agy"], { encoding: "utf8",
      env: { PATH: process.env["PATH"]!, HOME: dir, OPENRIG_RESUME_REF: "gone-1", OPENRIG_RUNTIME: "agy-plain", OPENRIG_LAUNCH_RESULT: result, OPENRIG_LAUNCH_ATTEMPT: "attempt-1" } });
    expect(run.status).toBe(1);
    expect(JSON.parse(readFileSync(result, "utf8"))).toMatchObject({ attempt: "attempt-1", harness: "agy-plain", error: "missing" });
  });
});

describe("the documented fallback launcher on a Gemini API key", () => {
  // A stand-in agy: logs its arguments and whether it got the key, and answers the headless first turn with an id.
  const FAKE_PLAIN = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
appendFileSync(process.env.FAKE_LOG, JSON.stringify({ argv: process.argv.slice(2), key: process.env.GEMINI_API_KEY ?? null }) + "\\n");
if (process.argv.includes("-p")) process.stdout.write(JSON.stringify({ conversation_id: "conv-1", response: "ready" }));
`;
  // Stand-ins for the launcher's own helpers, first on PATH: the parse (jq) and the report's move (mv). Each logs only
  // whether it got a key, never a value, then does the helper's job.
  const FAKE_JQ = `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
appendFileSync(process.env.HELPER_LOG, "jq " + ("GEMINI_API_KEY" in process.env ? "key" : "none") + "\\n");
try { const id = JSON.parse(readFileSync(0, "utf8")).conversation_id; if (id) process.stdout.write(id + "\\n"); } catch {}
`;
  const FAKE_MV = `#!/bin/sh
if [ "\${GEMINI_API_KEY+set}" = set ]; then echo "mv key" >> "$HELPER_LOG"; else echo "mv none" >> "$HELPER_LOG"; fi
exec /bin/mv "$@"
`;
  function launch(extra: string[], keyFile?: string, helpers = false) {
    const dir = mkdtempSync(join(tmpdir(), "agy-plain-key-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const fake = join(dir, "fake-agy.mjs");
    writeFileSync(fake, FAKE_PLAIN);
    chmodSync(fake, 0o755);
    const key = keyFile ?? join(dir, "gemini-api-key");
    if (!keyFile) writeFileSync(key, `${KEY}\n`, { mode: 0o600 });
    const log = join(dir, "agy.log"), result = join(dir, "result.json"), helperLog = join(dir, "helpers.log"), bin = join(dir, "bin");
    if (helpers) {
      mkdirSync(bin);
      writeFileSync(join(bin, "jq"), FAKE_JQ, { mode: 0o755 });
      writeFileSync(join(bin, "mv"), FAKE_MV, { mode: 0o755 });
    }
    const run = spawnSync("sh", [join(EXAMPLE, "openrig-agy-launch"), "--agy-home", dir, "--agy", fake, "--key-file", key, ...extra], { encoding: "utf8",
      env: { PATH: helpers ? `${bin}:${process.env["PATH"]!}` : process.env["PATH"]!, HOME: dir, FAKE_LOG: log, HELPER_LOG: helperLog,
        OPENRIG_RUNTIME: "agy-plain", OPENRIG_LAUNCH_RESULT: result, OPENRIG_LAUNCH_ATTEMPT: "attempt-1" } });
    const calls = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { argv: string[]; key: string | null }) : [];
    const helperCalls = existsSync(helperLog) ? readFileSync(helperLog, "utf8").split("\n").filter(Boolean) : [];
    return { run, calls, helperCalls, record: existsSync(result) ? JSON.parse(readFileSync(result, "utf8")) as Record<string, unknown> : undefined };
  }

  it("gives agy the key in its environment only, and pins the model for the first turn and the terminal UI", () => {
    const { run, calls, record } = launch(["--model", "gemini-4-neon-high"]);
    expect(run.status).toBe(0);
    expect(calls).toEqual([
      { argv: ["--model", "gemini-4-neon-high", "-p", "Reply with exactly: ready", "--output-format", "json"], key: KEY },
      { argv: ["--model", "gemini-4-neon-high", "--conversation", "conv-1"], key: KEY },
    ]);
    expect(record).toMatchObject({ harness: "agy-plain", nativeRef: "conv-1" });
    expect(`${run.stdout}${run.stderr}`).not.toContain(KEY);
  });

  it("keeps the key out of the launcher's own helpers: the parse and the report's move get none, while agy gets it", () => {
    const { run, calls, helperCalls, record } = launch(["--model", "gemini-4-neon-high"], undefined, true);
    expect(run.status).toBe(0);
    expect(helperCalls).toEqual(["jq none", "mv none"]);
    expect(calls.map((call) => call.key)).toEqual([KEY, KEY]);
    expect(record).toMatchObject({ harness: "agy-plain", nativeRef: "conv-1" });
  });

  it("passes a model name with a space as one argument", () => {
    const { calls } = launch(["--model", "my model"]);
    expect(calls.map((call) => call.argv.slice(0, 2))).toEqual([["--model", "my model"], ["--model", "my model"]]);
  });

  it("starts nothing when the key file can't be read", () => {
    const { run, calls, record } = launch([], "/nonexistent/gemini-api-key");
    expect(run.status).toBe(2);
    expect(run.stderr).toMatch(/key file couldn't be read/);
    expect(calls).toEqual([]);
    expect(record).toBeUndefined();
  });
});
