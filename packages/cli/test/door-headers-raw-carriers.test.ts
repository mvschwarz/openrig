// #4637 follow-up: the three requests made outside DaemonClient (the kernel-ready wait, rig stream watch and the chat watch) carry
// OPENRIG_URL's door headers (OPENRIG_HEADERS_FILE) as every DaemonClient request does, follow no redirect with them, and say a
// door's redirect means its pass needs renewal. With no applicable file they are unchanged.
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { DaemonClient, DaemonConnectionError, DaemonResponseError, requestMayHaveArrived } from "../src/client.js";
import { waitForKernelReady, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import { chatroomCommand } from "../src/commands/chatroom.js";
import { streamCommand, type StreamDeps } from "../src/commands/stream.js";
import { daemonCommand } from "../src/commands/daemon.js";
import { startCommand } from "../src/commands/start.js";
import { broadcastCommand } from "../src/commands/broadcast.js";
import { runFleetRestart } from "../src/commands/seat-fleet-restart.js";
import { runRemoteHttpOp } from "../src/remote-host-ops.js";
import { runProgram } from "../src/cli-error.js";

let server: http.Server;
let base = "";
let redirect = false;
const EXPIRED_403 = { ok: false, why: "Sign in to this machine first." };
let forbidden: { body: unknown; summary?: boolean; status?: number; stall?: boolean; after?: () => void } | undefined;
// A 401 instead (the door refuses an invalid pass that way): marked by the door (empty, or with a JSON body), unmarked, the
// daemon's own bearer refusal, or another of the daemon's 401s (startup's, which replaces the bearer body with its own).
let refuse: "door" | "door-json" | "plain" | "daemon" | "startup" | undefined;
const DAEMON_401 = { error: "unauthorized", message: "Operator bearer auth failed: missing Authorization header", what_failed: "missing Authorization header",
  why_it_matters: "This route requires the daemon's configured operator bearer token.",
  what_to_do: "Send the daemon's configured OPENRIG_AUTH_BEARER_TOKEN with `Authorization: Bearer <token>`. This token applies only to routes that check it." };
const STARTUP_401 = { ok: false, code: "terminal_auth_unavailable", freshAllowed: false,
  message: "This TUI cannot authenticate to the selected daemon. Check the instance and its terminal-token access, then refresh. No seat was started." };
// The kernel's state for each status poll, by the pass it carried; unset answers ready.
let onKernelPoll: ((pass: string | undefined) => string | Record<string, unknown>) | undefined;
const seen: Array<{ path: string; pass: string | undefined }> = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const url = req.url ?? "";
    seen.push({ path: url, pass: req.headers["openrig-door-pass"] as string | undefined });
    if (forbidden && (url !== "/api/rigs/summary" || forbidden.summary)) {
      const reply = forbidden;
      res.writeHead(reply.status ?? 403, { "content-type": "application/json" });
      const body = typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body);
      if (reply.stall) res.write(body); else res.end(body);
      reply.after?.();
      return;
    }
    if (url === "/api/rigs/summary") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify([{ id: "rig-1", name: "my-rig", nodeCount: 1 }])); return; }
    const watched = url.startsWith("/api/kernel/status") || url.startsWith("/api/stream/sse") || url.includes("/chat/watch");
    if (watched && redirect) { res.writeHead(302, { location: "https://login.example/" }); res.end(); return; }
    if ((watched || url.startsWith("/api/door-test")) && refuse) {
      res.writeHead(401, { "content-type": "application/json", ...(refuse === "door" || refuse === "door-json" ? { "x-openrig-front-door": "closed" } : {}) });
      res.end(refuse === "daemon" ? JSON.stringify(DAEMON_401) : refuse === "startup" ? JSON.stringify(STARTUP_401)
        : refuse === "door-json" ? JSON.stringify({ error: "unauthorized" }) : ""); return;
    }
    if (url.startsWith("/api/kernel/status")) {
      const state = onKernelPoll ? onKernelPoll(req.headers["openrig-door-pass"] as string | undefined) : "ready";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(typeof state === "string" ? { kernel_state: state, variant: "v" } : state)); return;
    }
    if (url.startsWith("/api/stream/sse")) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ streamItemId: "s-1", tsEmitted: "2026-12-07T00:00:00.000Z", sourceSession: "a@r", body: "hi" })}\n\n`);
      return;
    }
    if (url.includes("/chat/watch")) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ id: "m-1", sender: "alice", kind: "message", body: "streamed", createdAt: "2026-12-07T00:00:00Z" })}\n\n`);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(() => { server.close(); });

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "door-raw-"));
  for (const key of ["OPENRIG_URL", "RIGGED_URL", "OPENRIG_HEADERS_FILE", "OPENRIG_SESSION_NAME", "RIGGED_SESSION_NAME"]) vi.stubEnv(key, undefined);
  vi.stubEnv("OPENRIG_HOME", path.join(root, "home")); fs.mkdirSync(path.join(root, "home"));
  vi.stubEnv("OPENRIG_TRANSPORT_LOCAL_USER_GUARD", "false");
  vi.stubEnv("OPENRIG_URL", base);
  seen.length = 0; redirect = false; refuse = undefined; onKernelPoll = undefined; forbidden = undefined;
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); process.exitCode = undefined; });

const door = () => { const file = path.join(root, "door.headers"); fs.writeFileSync(file, "Openrig-Door-Pass: p1\n", { mode: 0o600 }); vi.stubEnv("OPENRIG_HEADERS_FILE", file); };
// Status is probed through these deps (never the network): the daemon answers healthy at OPENRIG_URL.
const deps = (): StreamDeps => ({
  lifecycleDeps: { fetch: vi.fn(async () => ({ ok: true })), spawn: vi.fn() as never, kill: vi.fn(() => true), readFile: vi.fn(() => null),
    writeFile: vi.fn(), removeFile: vi.fn(), exists: vi.fn(() => false), mkdirp: vi.fn(), openForAppend: vi.fn(() => 3), isProcessAlive: vi.fn(() => true) } as LifecycleDeps,
  clientFactory: (url: string) => new DaemonClient(url),
});
async function run(cmd: Command, args: string[]): Promise<string[]> {
  const out: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { out.push(a.join(" ")); });
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => { out.push(a.join(" ")); });
  const prog = new Command(); prog.exitOverride(); prog.addCommand(cmd);
  await prog.parseAsync(["node", "rig", ...args]);
  return out;
}
const passOn = (prefix: string) => seen.filter((s) => s.path.includes(prefix)).map((s) => s.pass);

describe("the requests outside DaemonClient carry OPENRIG_URL's door headers", () => {
  it("the kernel wait, rig stream watch and the chat watch each send the pass", async () => {
    door();
    expect(await waitForKernelReady(base, 2_000, 20)).toMatchObject({ ok: true, kernelState: "ready" });
    await run(streamCommand(deps()), ["stream", "watch", "--json"]);
    expect(await run(chatroomCommand(deps()), ["chatroom", "watch", "my-rig"])).toContain("[alice] streamed");
    expect(passOn("/api/kernel/status")).toEqual(["p1"]);
    expect(passOn("/api/stream/sse")).toEqual(["p1"]);
    expect(passOn("/chat/watch")).toEqual(["p1"]);
  });

  it("a door's redirect isn't followed: the kernel wait stops at once and each watch says the pass may need renewal", async () => {
    door(); redirect = true;
    const started = Date.now();
    const kernel = await waitForKernelReady(base, 5_000, 20);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(kernel).toMatchObject({ ok: false });
    expect(kernel.entrance).toMatch(/^kernel status redirected \(HTTP 302\); not followed.*the pass in OPENRIG_HEADERS_FILE may need renewal$/);
    expect(passOn("/api/kernel/status")).toHaveLength(1);
    expect((await run(streamCommand(deps()), ["stream", "watch"])).join("\n")).toMatch(/Watch failed: redirected \(HTTP 302\).*may need renewal/);
    expect((await run(chatroomCommand(deps()), ["chatroom", "watch", "my-rig"])).join("\n")).toMatch(/Watch failed: redirected \(HTTP 302\).*may need renewal/);
    expect(seen.some((s) => s.path.includes("login"))).toBe(false);
  });

  // A sign-in door refuses an invalid pass with HTTP 401, not a redirect. Before this the kernel wait ran to its
  // deadline and blamed the kernel, and each watch said only "Watch failed (HTTP 401)".
  it("a door's 401 ends the kernel wait at once, and each watch names the door's refusal and the pass", async () => {
    door(); refuse = "door";
    const started = Date.now();
    const kernel = await waitForKernelReady(base, 5_000, 20);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(kernel).toMatchObject({ ok: false });
    expect(kernel.entrance).toBe("kernel status refused (HTTP 401) by the sign-in door in front of it; the pass in OPENRIG_HEADERS_FILE may need renewal");
    expect(passOn("/api/kernel/status")).toHaveLength(1);
    expect((await run(streamCommand(deps()), ["stream", "watch"])).join("\n")).toContain("Watch failed: refused (HTTP 401) by the sign-in door in front of it; the pass in OPENRIG_HEADERS_FILE may need renewal");
    expect((await run(chatroomCommand(deps()), ["chatroom", "watch", "my-rig"])).join("\n")).toContain("Watch failed: refused (HTTP 401) by the sign-in door in front of it");
  });

  // Those routes never answer 401 themselves, so even a daemon-shaped body there is no sign the daemon refused: both stay named.
  it("a 401 the door doesn't mark names both as possible on the kernel wait and the watches, whatever its body", async () => {
    door(); refuse = "plain";
    expect((await waitForKernelReady(base, 5_000, 20)).entrance).toBe("kernel status refused (HTTP 401), by the sign-in door in front of it or by the daemon behind it; if by the door, the pass in OPENRIG_HEADERS_FILE may need renewal");
    expect((await run(streamCommand(deps()), ["stream", "watch"])).join("\n")).toContain("by the sign-in door in front of it or by the daemon behind it");
    refuse = "daemon";
    expect((await run(chatroomCommand(deps()), ["chatroom", "watch", "my-rig"])).join("\n")).toContain("Watch failed: refused (HTTP 401), by the sign-in door in front of it or by the daemon behind it");
  });

  it("rig start through a door's 401 names the entrance and how to renew the pass, not a kernel deadline", async () => {
    door(); refuse = "door";
    const out = (await run(startCommand(deps()), ["start", "--all"])).join("\n");
    expect(out).toContain("couldn't read the kernel's state through OPENRIG_URL's entrance: kernel status refused (HTTP 401) by the sign-in door in front of it");
    expect(out).toContain("Fix: renew the pass in OPENRIG_HEADERS_FILE");
    expect(out).not.toContain("Kernel did not report ready before the deadline");
    expect(process.exitCode).toBe(1);
  });

  it("DaemonClient names a door's 401 as the door's, and hands the daemon's own 401 to its caller as before", async () => {
    door(); refuse = "door";
    await expect(new DaemonClient(base).get("/api/door-test")).rejects.toThrow(DaemonConnectionError);
    await expect(new DaemonClient(base).get("/api/door-test")).rejects.toThrow(`A request to the OpenRig daemon at ${base} was refused (HTTP 401) by the sign-in door in front of it`);
    refuse = "daemon";
    expect(await new DaemonClient(base).get("/api/door-test")).toMatchObject({ status: 401, data: { error: "unauthorized" } });
  });

  // The daemon writes other 401s than its bearer check's (startup's terminal-token refusal, activity's, the hosts'): a JSON body with
  // the daemon's error or code is evidence the daemon answered, so its reason reaches the caller, not a door-pass hint. The door's mark wins.
  it("through a door, another of the daemon's 401s reaches its caller unchanged; on a watch route an unmarked one still names both", async () => {
    door(); refuse = "startup";
    expect(await new DaemonClient(base).get("/api/door-test")).toMatchObject({ status: 401, data: { code: "terminal_auth_unavailable" } });
    expect((await run(streamCommand(deps()), ["stream", "watch"])).join("\n")).toContain("Watch failed: refused (HTTP 401), by the sign-in door in front of it or by the daemon behind it");
    refuse = "door-json";
    await expect(new DaemonClient(base).get("/api/door-test")).rejects.toThrow(`A request to the OpenRig daemon at ${base} was refused (HTTP 401) by the sign-in door in front of it`);
  });

  it("with no headers file a 401 changes nothing: the watch says its status, and DaemonClient returns the answer", async () => {
    refuse = "door";
    expect((await run(streamCommand(deps()), ["stream", "watch"])).join("\n")).toContain("Watch failed (HTTP 401)");
    expect((await waitForKernelReady(base, 300, 20)).entrance).toBeUndefined();
    // An empty 401 body reads as an unreadable answer, exactly as before.
    await expect(new DaemonClient(base).get("/api/door-test")).rejects.toBeInstanceOf(DaemonResponseError);
  });

  it("with no headers file nothing changes: no pass is sent", async () => {
    expect(await waitForKernelReady(base, 2_000, 20)).toMatchObject({ ok: true });
    await run(streamCommand(deps()), ["stream", "watch", "--json"]);
    await run(chatroomCommand(deps()), ["chatroom", "watch", "my-rig"]);
    expect(seen.filter((s) => s.pass !== undefined)).toEqual([]);
  });

  it("a headers file that can't be read ends the kernel wait with its reason, before any request goes without it", async () => {
    vi.stubEnv("OPENRIG_HEADERS_FILE", path.join(root, "missing"));
    const kernel = await waitForKernelReady(base, 2_000, 20);
    expect(kernel).toMatchObject({ ok: false });
    expect(kernel.entrance).toMatch(/OPENRIG_HEADERS_FILE/);
    expect(passOn("/api/kernel/status")).toEqual([]);
  });

  // The kernel wait reads the file for every poll, as DaemonClient does for every request: a pass renewed during the wait is the one
  // the next poll sends, and a file that stops being readable between polls ends the wait with its reason.
  it("a pass renewed during the kernel wait is sent on the next poll", async () => {
    door();
    const file = path.join(root, "door.headers");
    onKernelPoll = (pass) => {
      if (pass === "p1") { fs.writeFileSync(file, "Openrig-Door-Pass: p2\n", { mode: 0o600 }); return "starting"; }
      return pass === "p2" ? "ready" : "starting";
    };
    expect(await waitForKernelReady(base, 3_000, 20)).toMatchObject({ ok: true, kernelState: "ready" });
    expect(passOn("/api/kernel/status")).toEqual(["p1", "p2"]);
  });

  it("a headers file that becomes unreadable between polls ends the kernel wait with its reason", async () => {
    door();
    const file = path.join(root, "door.headers");
    onKernelPoll = () => { fs.rmSync(file, { force: true }); return "starting"; };
    const started = Date.now();
    const kernel = await waitForKernelReady(base, 3_000, 20);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(kernel).toMatchObject({ ok: false });
    expect(kernel.entrance).toMatch(/OPENRIG_HEADERS_FILE/);
    expect(passOn("/api/kernel/status")).toEqual(["p1"]);
  });

  // rig start waits on the kernel through OPENRIG_URL (its #4637 thread), so a door's redirect there names the entrance, not a deadline.
  it("rig start through a door that redirects names the entrance and how to renew the pass, not a kernel deadline", async () => {
    door(); redirect = true;
    const out = (await run(startCommand(deps()), ["start", "--all"])).join("\n");
    expect(out).toContain("couldn't read the kernel's state through OPENRIG_URL's entrance: kernel status redirected (HTTP 302)");
    expect(out).toContain("Fix: renew the pass in OPENRIG_HEADERS_FILE (or make the file readable)");
    expect(out).not.toContain("Kernel did not report ready before the deadline");
    expect(passOn("/api/kernel/status")).toEqual(["p1"]);
    expect(process.exitCode).toBe(1);
  });

  // A first poll that reads an existing kernel's restore in progress, then the entrance's redirect: the entrance decides, since
  // nothing after it says anything about the kernel. An ordinary restore in progress still goes on to the other rigs.
  it("rig start names the entrance even after a poll read a restore in progress, and doesn't go on to the other rigs", async () => {
    door();
    onKernelPoll = () => { redirect = true; return { kernel_state: "booting", variant: "v", existing_restore: "in_progress" }; };
    const out = (await run(startCommand(deps()), ["start", "--all"])).join("\n");
    expect(out).toContain("couldn't read the kernel's state through OPENRIG_URL's entrance: kernel status redirected (HTTP 302)");
    expect(out).not.toContain("still restoring");
    expect(out).not.toContain("Continuing with your other rigs.");
    expect(seen.some((s) => s.path.startsWith("/api/rigs"))).toBe(false);
    expect(passOn("/api/kernel/status")).toEqual(["p1", "p1"]);
    expect(process.exitCode).toBe(1);
  });

  it("an existing kernel's restore that finished without a ready kernel still reads as the restore's outcome (the control)", async () => {
    door();
    onKernelPoll = () => ({ kernel_state: "booting", variant: "v", existing_restore: "finished" });
    const out = (await run(startCommand(deps()), ["start", "--all"])).join("\n");
    expect(out).toContain("Kernel restore did not bring the kernel up");
    expect(out).toContain("Continuing with your other rigs.");
    expect(out).not.toContain("OPENRIG_URL's entrance");
  });
});

describe("a naturally expired sign-in pass (unmarked HTTP 403)", () => {
  it("ends the kernel wait on the first response with renewal advice", async () => {
    door(); forbidden = { body: EXPIRED_403 };
    const kernel = await waitForKernelReady(base, 400, 20);
    expect(kernel.entrance).toMatch(/HTTP 403.*sign-in door.*OPENRIG_HEADERS_FILE.*expired.*renew/i);
    expect(passOn("/api/kernel/status")).toEqual(["p1"]);
  });

  it("rig start reports the entrance, before a second kernel poll", async () => {
    door();
    // If the first 403 is missed, the next poll ends the old wait quickly with a distinct kernel failure.
    forbidden = { body: EXPIRED_403, after: () => {
      forbidden = undefined;
      onKernelPoll = () => ({ kernel_state: "bootstrap_failed", detail: "missed the first 403" });
    } };
    const out = (await run(startCommand(deps()), ["start", "--all"])).join("\n");
    expect(out).toMatch(/HTTP 403.*sign-in door.*OPENRIG_HEADERS_FILE.*expired/i);
    expect(out).toContain("Fix: renew the pass in OPENRIG_HEADERS_FILE");
    expect(out).not.toContain("missed the first 403");
    expect(passOn("/api/kernel/status")).toEqual(["p1"]);
    expect(process.exitCode).toBe(1);
  });

  it.each(["stream", "chatroom"])("%s watch names the door's expired pass", async (kind) => {
    door(); forbidden = { body: EXPIRED_403 };
    const command = kind === "stream" ? streamCommand(deps()) : chatroomCommand(deps());
    const args = kind === "stream" ? ["stream", "watch"] : ["chatroom", "watch", "my-rig"];
    const out = (await run(command, args)).join("\n");
    expect(out).toMatch(/Watch failed:.*HTTP 403.*sign-in door.*OPENRIG_HEADERS_FILE.*expired.*renew/i);
    expect(process.exitCode).toBe(1);
  });

  it("chat watch names the door when the initial rig lookup is refused", async () => {
    door(); forbidden = { body: EXPIRED_403, summary: true };
    const out = (await run(chatroomCommand(deps()), ["chatroom", "watch", "my-rig"])).join("\n");
    expect(out).toMatch(/HTTP 403.*sign-in door.*OPENRIG_HEADERS_FILE.*expired.*renew/i);
    expect(out).not.toContain("filter");
    expect(passOn("/chat/watch")).toEqual([]);
    expect(process.exitCode).toBe(1);
  });

  it.each([
    { body: { ok: false, why: "Different refusal." }, status: 403 },
    { body: { ok: true, why: EXPIRED_403.why }, status: 403 },
    { body: [EXPIRED_403], status: 403 },
    { body: "{broken", status: 403 },
    { body: EXPIRED_403, status: 500 },
  ])("unrelated or malformed refusal stays an HTTP failure: $body", async (reply) => {
    door(); forbidden = reply;
    const out = (await run(streamCommand(deps()), ["stream", "watch"])).join("\n");
    expect(out).toContain(`Watch failed (HTTP ${reply.status})`);
    expect(out).not.toMatch(/expired|renew|sign-in door/i);
  });

  it.each([403, 200])("chat reports a non-array rig lookup (HTTP %i) without calling filter", async (status) => {
    door(); forbidden = { body: { error: "unrelated" }, summary: true, status };
    const out = (await run(chatroomCommand(deps()), ["chatroom", "watch", "my-rig"])).join("\n");
    expect(out).toContain(`Cannot list rigs (HTTP ${status})`);
    expect(out).not.toMatch(/filter|expired|renew|sign-in door/i);
    expect(process.exitCode).toBe(1);
  });


  it.each(["stream", "chatroom"])("%s watch bounds an unfinished 403 body and doesn't classify its prefix", async (kind) => {
    door(); forbidden = { body: EXPIRED_403, stall: true };
    const started = Date.now();
    const command = kind === "stream" ? streamCommand(deps()) : chatroomCommand(deps());
    const args = kind === "stream" ? ["stream", "watch"] : ["chatroom", "watch", "my-rig"];
    const out = (await run(command, args)).join("\n");
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(out).toContain("Watch failed (HTTP 403)");
    expect(out).not.toMatch(/expired|renew|sign-in door/i);
    expect(process.exitCode).toBe(1);
  });

  it("an oversized 403 diagnostic stays generic, even with a matching prefix", async () => {
    door(); forbidden = { body: { ...EXPIRED_403, padding: "x".repeat(4_096) } };
    const out = (await run(streamCommand(deps()), ["stream", "watch"])).join("\n");
    expect(out).toContain("Watch failed (HTTP 403)");
    expect(out).not.toMatch(/expired|renew|sign-in door/i);
  });

  it("an unrelated 403 in the kernel wait is not reported as an expired pass", async () => {
    door(); forbidden = { body: { error: "forbidden" } };
    expect(await waitForKernelReady(base, 100, 20)).not.toHaveProperty("entrance");
  });

  it("daemon status reads the door body through its real HTTP probe", async () => {
    door(); forbidden = { body: EXPIRED_403 };
    const out = (await run(daemonCommand(), ["daemon", "status"])).join("\n");
    expect(out).toMatch(/UNVERIFIED.*HTTP 403.*OPENRIG_HEADERS_FILE.*expired/i);
    expect(out).toContain("Fix: renew the pass in OPENRIG_HEADERS_FILE");
    expect(out).not.toMatch(/restart|UNHEALTHY/i);
    expect(passOn("/healthz")).toEqual(["p1"]);
  });

  it("DaemonClient shares the exact-body classification and otherwise returns the original refusal", async () => {
    door(); forbidden = { body: EXPIRED_403 };
    await expect(new DaemonClient(base).get("/api/door-test")).rejects.toThrow(/HTTP 403.*OPENRIG_HEADERS_FILE.*expired.*renew/i);
    forbidden = { body: { error: "forbidden", why: "different" } };
    expect(await new DaemonClient(base).get("/api/door-test")).toMatchObject({ status: 403, data: forbidden.body });
  });

  it("without an applicable headers file the same 403 keeps its old meaning", async () => {
    forbidden = { body: EXPIRED_403 };
    expect(await new DaemonClient(base).get("/api/door-test")).toMatchObject({ status: 403, data: EXPIRED_403 });
    const out = (await run(streamCommand(deps()), ["stream", "watch"])).join("\n");
    expect(out).toContain("Watch failed (HTTP 403)");
    expect(out).not.toMatch(/expired|renew|sign-in door/i);
    const kernel = await waitForKernelReady(base, 100, 20);
    expect(kernel).not.toHaveProperty("entrance");
  });
});


// A complete expired-pass refusal is different from losing a response after a write.
describe("a received door 403 has a definite outcome", () => {
  async function runWithErrors(cmd: Command, args: string[]) {
    const out: string[] = []; const err: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { out.push(a.join(" ")); });
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => { err.push(a.join(" ")); });
    const program = new Command().addCommand(cmd);
    const status = await runProgram(program, ["node", "rig", ...args], {
      out: line => { out.push(line); }, err: line => { err.push(line); }, exit: vi.fn(),
    });
    return { out, err, status };
  }

  it.each(["get", "post", "getText"] as const)("%s keeps refusal separate from connection loss", async (method) => {
    door(); forbidden = { body: EXPIRED_403 };
    const client = new DaemonClient(base);
    const error = await (method === "post" ? client.post("/api/door-test", {}) : client[method]("/api/door-test"))
      .catch((error: unknown) => error);
    expect(error).not.toBeInstanceOf(DaemonConnectionError);
    expect(error).toMatchObject({ name: "DaemonHttpRefusalError", status: 403 });
    expect(requestMayHaveArrived(error)).toBe(false);
    expect((error as Error).message).toMatch(/HTTP 403.*sign-in door.*expired.*renew/);
    expect(passOn("/api/door-test")).toEqual(["p1"]);
  });

  it.each([false, true])("broadcast reports refusal, with renewal advice, json=%s", async (json) => {
    door(); forbidden = { body: EXPIRED_403 };
    const result = await runWithErrors(broadcastCommand(deps()), ["broadcast", "hello", ...(json ? ["--json"] : [])]);
    expect(result.status).toBe(1);
    const text = [...result.out, ...result.err].join("\n");
    expect(text).toMatch(/HTTP 403.*sign-in door.*expired.*renew/);
    expect(text).not.toMatch(/UNKNOWN|may still|unconfirmed|lost connection|retry the whole|outbox|daemon start/i);
    if (json) expect(JSON.parse(result.out[0]!)).toMatchObject({
      ok: false, error: { code: "daemon_http_refused", outcome: "not_delivered" },
    });
    else expect(text).toContain("before it reached the daemon");
    expect(passOn("/api/transport/broadcast")).toEqual(["p1"]);
  });

  it.each([false, true])("fleet apply does not reconcile a lost answer after a definite refusal, json=%s", async (json) => {
    door(); forbidden = { body: EXPIRED_403 };
    const command = new Command("fleet-check").option("--json").action(async () => {
      await runFleetRestart({ rig: ["fixture"], apply: "test-digest", reason: "test", json }, {
        client: new DaemonClient(base), caller: "test@fixture",
      });
    });
    const result = await runWithErrors(command, ["fleet-check", ...(json ? ["--json"] : [])]);
    expect(result.status).toBe(1);
    expect([...result.out, ...result.err].join("\n")).not.toMatch(/unknown|may have been accepted|answer was lost/i);
    expect(seen.map(row => row.path)).toEqual(["/api/seat/restart-fleet"]);
    if (json) expect(JSON.parse(result.out[0]!)).toMatchObject({
      ok: false, error: { code: "daemon_http_refused", outcome: "not_delivered" },
    });
  });

  it("remote request reports the permission refusal without an unknown-outcome flag", async () => {
    door(); forbidden = { body: EXPIRED_403 };
    const result = await runRemoteHttpOp("test-door", "POST", "/api/transport/broadcast", { text: "hello" }, {
      clientFactory: url => new DaemonClient(url),
      hostRegistryLoader: () => ({ ok: true, registry: { hosts: [{ id: "test-door", transport: "http", url: base }] } }),
    }, {});
    expect(result).toMatchObject({ ok: false, failedStep: "permission-gate" });
    expect(result).not.toHaveProperty("outcomeUnknown");
    expect(result.error).toMatch(/HTTP 403.*sign-in door.*expired.*renew/);
    expect(seen.map(row => row.path)).toEqual(["/api/transport/broadcast"]);
  });
});
