import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import http from "node:http";
import Database from "better-sqlite3";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import { sendCommand, type SendDeps } from "../src/commands/send.js";
import { DaemonClient, DaemonConnectionError, DaemonResponseError, DaemonTimeoutError } from "../src/client.js";
import { STATE_FILE, type LifecycleDeps, type DaemonState } from "../src/daemon-lifecycle.js";
import type { StatusDeps } from "../src/commands/status.js";
import { hasExpectedStagedText } from "../../daemon/src/domain/session-transport.js";
import { SEND_FROM_ANOTHER_HOST_ENV } from "../src/cross-host-executor.js";

function mockLifecycleDeps(): LifecycleDeps {
  return {
    spawn: vi.fn(() => ({ pid: 1, unref: vi.fn() }) as never),
    fetch: vi.fn(async () => ({ ok: true })),
    kill: vi.fn(() => true),
    readFile: vi.fn(() => null),
    writeFile: vi.fn(),
    removeFile: vi.fn(),
    exists: vi.fn(() => false),
    mkdirp: vi.fn(),
    openForAppend: vi.fn(() => 3),
    isProcessAlive: vi.fn(() => true),
  };
}

function captureLogs(fn: () => Promise<void>): Promise<{ logs: string[]; exitCode: number | undefined }> {
  return new Promise(async (resolve) => {
    const logs: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    const origExitCode = process.exitCode;
    process.exitCode = undefined;
    console.log = (...args: unknown[]) => logs.push(args.join(" "));
    console.error = (...args: unknown[]) => logs.push(args.join(" "));
    try { await fn(); } finally { console.log = origLog; console.error = origErr; }
    const exitCode = process.exitCode;
    process.exitCode = origExitCode;
    resolve({ logs, exitCode });
  });
}

// Channel-separated capture: proves WHICH stream a line went to. captureLogs
// merges stdout+stderr, so it cannot show that the --json envelope lands on
// stdout while the human prose lands on stderr (and neither leaks to the other).
function captureChannels(
  fn: () => Promise<void>,
): Promise<{ stdout: string[]; stderr: string[]; exitCode: number | undefined }> {
  return new Promise(async (resolve) => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    const origExitCode = process.exitCode;
    process.exitCode = undefined;
    console.log = (...args: unknown[]) => stdout.push(args.join(" "));
    console.error = (...args: unknown[]) => stderr.push(args.join(" "));
    try { await fn(); } finally { console.log = origLog; console.error = origErr; }
    const exitCode = process.exitCode;
    process.exitCode = origExitCode;
    resolve({ stdout, stderr, exitCode });
  });
}

function runningDeps(port: number, clientFactory?: StatusDeps["clientFactory"]): StatusDeps {
  return {
    lifecycleDeps: {
      ...mockLifecycleDeps(),
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => {
        if (p === STATE_FILE) return JSON.stringify({ pid: 123, port, db: "test.sqlite", startedAt: "2026-04-01T00:00:00Z" } as DaemonState);
        return null;
      }),
      fetch: vi.fn(async () => ({ ok: true })),
    },
    clientFactory: clientFactory ?? ((baseUrl) => new DaemonClient(baseUrl)),
  };
}

describe("Send CLI", () => {
  let server: http.Server;
  let port: number;
  let refusedUrl: string;
  let lastSendBody: Record<string, unknown> | null = null;
  let lastBroadcastBody: Record<string, unknown> | null = null;
  // Every /broadcast body in order, so a fan-out can be shown to make one request.
  let broadcastBodies: Array<Record<string, unknown>> = [];
  // S3 (OPR.0.5.4.6): every /send body in order, so the no-double-delivery
  // proof can count plain-text sends vs submit-path requests.
  let sendBodies: Array<Record<string, unknown>> = [];
  // The receiving daemon's participants projection (GET /api/gateway/participants), which a plain-shell send reads for its
  // default return route. Default: nobody registered. participantsGets counts the reads.
  const NOBODY = { status: 200, body: { ok: true, participants: [], default: { id: null, reason: "no person is registered" } } };
  let participantsReply: { status: number; body: unknown } = NOBODY;
  let participantsGets = 0;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const url = decodeURIComponent(req.url ?? "");
      let body = "";
      req.on("data", (chunk: Buffer) => { body += chunk; });
      req.on("end", () => {
        if (req.method === "GET" && url.startsWith("/api/gateway/participants")) {
          participantsGets++;
          res.writeHead(participantsReply.status, { "Content-Type": "application/json" });
          res.end(JSON.stringify(participantsReply.body));
          return;
        }
        if (req.method === "POST" && url === "/api/transport/broadcast") {
          const parsed = JSON.parse(body);
          lastBroadcastBody = parsed;
          broadcastBodies.push(parsed);
          const sessions: string[] = (parsed.sessions as string[] | undefined)
            ?? ["seat-a@my-rig", "seat-b@my-rig"]; // pod/rig/global resolve to a fixed pair
          if (parsed.text === "held-only") {
            // The daemon's shape for a held recipient: ok, outcome "retained", nothing typed; sent excludes it, retained counts it.
            const results = [
              { ok: true, sessionName: sessions[0], outcome: "delivered" },
              { ok: true, sessionName: sessions[1], outcome: "retained", sent: false, reason: "typing_guard_enabled", outboxIds: ["outbox-held-fanout"] },
            ];
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ total: 2, sent: 1, failed: 0, retained: 1, results }));
            return;
          }
          if (parsed.text === "compaction-notice") {
            const notice = (who: string) => ({ stage: "restoring", observed: "before_send", notice: `${who} was mid-restore (as recorded). This doesn't mean the restore has finished.` });
            const results = [
              { ok: true, sessionName: "a@r", managedCompaction: notice("a@r") },
              { ok: true, sessionName: "b@r" },
              { ok: false, sessionName: "c@r", error: "paste failed", managedCompaction: notice("c@r") },
              { ok: true, sessionName: "d@r", outcome: "retained", sent: false, managedCompaction: notice("d@r") },
            ];
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ total: 4, sent: 2, failed: 1, retained: 1, results }));
            return;
          }
          if (parsed.text === "partial") {
            const results = [
              { ok: true, sessionName: sessions[0] },
              { ok: false, sessionName: sessions[1], error: "target needs input" },
            ];
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ total: 2, sent: 1, failed: 1, results }));
            return;
          }
          const results = sessions.map((s) => ({ ok: true, sessionName: s }));
          res.writeHead(200, { "Content-Type": "application/json" });
          // S2 (OPR.0.5.4.3): an unattributed fan-out's response carries the
          // sign-it notice; the stub returns it when triggered so renderer
          // tests can assert it is SURFACED, not dropped.
          const warning = parsed.text === "warn-notice"
            ? "Delivered without sender identity: your recipient has no way of knowing who sent this. Follow up and sign it."
            : undefined;
          res.end(JSON.stringify({ total: results.length, sent: results.length, failed: 0, results, ...(warning ? { warning } : {}) }));
          return;
        }
        if (req.method === "POST" && url === "/api/transport/capture") {
          // S3 (OPR.0.5.4.6) fixtures: the pane EFFECT is the only truth about
          // consumption. staged-session leaves the sent text AT the prompt;
          // consumed-session shows it left the input box.
          const parsed = JSON.parse(body);
          const panes: Record<string, string> = {
            "staged-session": "❯ hello there\n  ⏵⏵ accept edits on (shift+tab to cycle)",
            "consumed-session": "· processing: hello there\n❯ \n  ⏵⏵ accept edits on (shift+tab to cycle)",
            // r2 F3 negative: a STALE pasted-text placeholder in SCROLLBACK with a
            // blank current prompt — history, never staged evidence.
            "stale-scroll-session": "[Pasted text #3 +12 lines]\nolder scrollback output\n❯ \n  ⏵⏵ accept edits on (shift+tab to cycle)",
            // round-2 F2 negative: a placeholder IN the current input region that
            // does NOT match this send's identity (+100 lines vs a 1-line payload)
            // — someone else's staged content; unverifiable, never this send.
            "unrelated-paste-session": "❯ [Pasted text #7 +100 lines]\n  ⏵⏵ accept edits on (shift+tab to cycle)",
            // One line break: Claude Code labels the paste with the singular `line` (#2429).
            "singular-paste-session": "❯ [Pasted text #7 +1 line]\n  ⏵⏵ accept edits on (shift+tab to cycle)",
            // #79: Codex 0.153 renders the composer prompt as `»`; the shared glyph set
            // must read it exactly like `❯`/`›`.
            "codex153-session": "» hello there\n  ⏵⏵ accept edits on (shift+tab to cycle)",
          };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, sessionName: parsed.session, content: panes[parsed.session as string] ?? "❯ " }));
          return;
        }
        if (req.method === "POST" && url === "/api/transport/send") {
          const parsed = JSON.parse(body);
          lastSendBody = parsed;
          sendBodies.push(parsed);
          if (parsed.session === "slow-session") {
            // A completed send can answer after the ordinary client's five-second deadline.
            setTimeout(() => {
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ ok: true, sessionName: parsed.session }));
            }, 6_000);
            return;
          }
          if (parsed.session === "lost-response-session") {
            // The message was accepted, but no response headers reach the caller.
            res.destroy();
            return;
          }
          if (parsed.session === "staged-session" || parsed.session === "consumed-session" || parsed.session === "stale-scroll-session" || parsed.session === "unrelated-paste-session" || parsed.session === "singular-paste-session" || parsed.session === "codex153-session") {
            // S3 RED fixture: the TRANSPORT believes it delivered (its verify
            // is measured-unreliable in exactly this direction) — the staged
            // truth is visible only by pane effect.
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true, sessionName: parsed.session, verified: true, outcome: "delivered" }));
            return;
          }
          if (parsed.session === "dev-impl@my-rig") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true, sessionName: "dev-impl@my-rig" }));
          } else if (parsed.session === "verified-session") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true, sessionName: "verified-session", verified: true, outcome: "delivered" }));
          } else if (parsed.session === "racy-session") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true, sessionName: "racy-session", verified: false, outcome: "rendered-unconfirmed" }));
          } else if (parsed.session === "dead-session") {
            res.writeHead(502, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, sessionName: "dead-session", reason: "submit_failed", outcome: "failed", error: "Text is visible in 'dead-session' but was not submitted (Enter failed)." }));
          } else if (parsed.session === "busy-session") {
            res.writeHead(409, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, sessionName: "busy-session", reason: "mid_work", error: "Target pane appears mid-task. Use force: true to send anyway." }));
          } else if (parsed.session === "restoring-seat" || parsed.session === "restoring-failed") {
            const managedCompaction = { stage: "restoring", observed: "before_send", notice: "restoring-seat was mid-restore (as recorded). This doesn't mean the restore has finished." };
            const failed = parsed.session === "restoring-failed";
            res.writeHead(failed ? 502 : 200, { "Content-Type": "application/json" });
            res.end(JSON.stringify(failed ? { ok: false, sessionName: parsed.session, error: "paste failed", managedCompaction }
              : { ok: true, sessionName: parsed.session, managedCompaction }));
          } else if (parsed.session === "limited-seat") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true, sessionName: "limited-seat", outcome: "delivered",
              usageLimit: { asOf: "2026-11-19T19:40:00.000Z", resetsAt: "2026-11-19T23:00:00.000Z", notice: "limited-seat was at its usage limit when this send started." } }));
          } else if (parsed.session === "request-seat") {
            const inputRequest = { observedAt: "2026-11-20T03:30:00.000Z", notice: "request-seat's main session made a permission or elicitation request (as recorded). That doesn't establish that a dialog is open." };
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true, sessionName: parsed.session, inputRequest }));
          } else if (parsed.session === "team-unrouted") {
            // The daemon's advisory for an unsigned send to one team seat, beside a submission it couldn't confirm.
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true, sessionName: "team-unrouted", verified: false, submission: "unconfirmed", warning: "This message carries no sender identity, so team-unrouted has no way of knowing who sent it, and it created no queue task and no return route, so team-unrouted can't send its questions back to this conversation. If you're handing team-unrouted work, record the same goal as a queue task, which also signs it: `rig queue create --destination team-unrouted --return-route auto --summary \"<the goal in a sentence>\" --body-file <file>`." }));
          } else if (parsed.session === "unknown-advisory") {
            // OPR.0.4.3.28 — unknown telemetry now PROCEEDS with a non-blocking advisory (warning).
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true, sessionName: "unknown-advisory", warning: "producer-link: daemon-ingest link DOWN — activity could not be determined (no_activity_signal); sent anyway (telemetry is advisory)." }));
          } else {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "not found" }));
          }
        } else {
          res.writeHead(404).end();
        }
      });
    });
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
    port = (server.address() as { port: number }).port;
    // Use an actual connection refusal: fetch blocks port1 before connecting,
    // without a cause code, so it cannot exercise the coded no-connect branch.
    const closed = http.createServer();
    await new Promise<void>((resolve) => { closed.listen(0, "127.0.0.1", resolve); });
    refusedUrl = `http://127.0.0.1:${(closed.address() as { port: number }).port}`;
    await new Promise<void>((resolve, reject) => { closed.close((err) => err ? reject(err) : resolve()); });
  });

  afterAll(() => { server.close(); });

  function makeCmd(deps: StatusDeps = runningDeps(port)): Command {
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(sendCommand(deps));
    return prog;
  }

  beforeEach(() => {
    lastSendBody = null;
    lastBroadcastBody = null;
    broadcastBodies = [];
    sendBodies = [];
    // P18: establish a RESOLVED seat for every test so dispatch renders the real sender; the
    // deliver-and-label test overrides it to empty to exercise the `<unknown sender>` fall-open.
    // (Hermetic-gate default is env-UNSET, so without this env-less delivery would render the unknown
    // marker.) Nested describes that stub their own envs re-run after this; the block afterEach restores.
    vi.stubEnv("OPENRIG_SESSION_NAME", "sender@my-rig");
    // A runner inside tmux would otherwise let the managed-pane fallback recover the runner's own seat.
    vi.stubEnv("TMUX_PANE", "");
    vi.stubEnv("RIGGED_SESSION_NAME", "");
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it.each([false, true].flatMap(remote => ["issued", "unrecorded", "missing-db"].map(record => ({ remote, record }))))(
    "direct send reads its origin's issued-conversation fact (%j)", async ({ remote, record }) => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "send-issued-"));
      const sender = "conversation-0123456789ab@kernel";
      vi.stubEnv("OPENRIG_HOME", home);
      vi.stubEnv("OPENRIG_SESSION_NAME", sender);
      try {
        if (record !== "missing-db") {
          const db = new Database(path.join(home, "openrig.sqlite"));
          try {
            db.exec("CREATE TABLE queue_items (return_route TEXT, return_route_basis TEXT)");
            if (record === "issued") db.prepare("INSERT INTO queue_items VALUES (?, ?)").run(sender, "issued-actor");
          } finally { db.close(); }
        }
        let posted: Record<string, unknown> | undefined;
        const post = vi.fn(async (_path: string, body: Record<string, unknown>) => {
          posted = body;
          return { status: 200, data: { ok: true, sessionName: "worker@rig" } };
        });
        const deps: SendDeps = { ...runningDeps(port), clientFactory: () => ({ post }) as unknown as DaemonClient,
          hostRegistryLoader: () => ({ ok: true, registry: { hosts: [{ id: "remote-fixture", transport: "http", url: "http://fixture.test:7433" }] } }) };
        const result = await captureChannels(() => makeCmd(deps).parseAsync([
          "node", "rig", "send", "worker@rig", "Please review this.", ...(remote ? ["--host", "remote-fixture"] : []),
        ]));
        expect(result.exitCode).toBeUndefined();
        expect(post).toHaveBeenCalledTimes(1);
        expect(posted?.exactText).toBe("Please review this.");
        const text = String(posted?.text);
        const label = text.split("\n")[0]!.slice("From: ".length);
        expect(label.startsWith(sender)).toBe(true);
        expect(text.split("\n").at(-1)).toBe(record === "issued"
          ? `↩ Reply if needed (the person's conversation reads it when it next looks): rig queue create --destination ${label} --summary "<one line>" --body "..." --verify`
          : `↩ Reply: rig send ${label} "..."`);
      } finally { fs.rmSync(home, { recursive: true, force: true }); }
    },
  );

  it("send prints success output", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello world"]);
    });
    expect(logs.join("\n")).toContain("Sent to dev-impl@my-rig");
  });

  // A recorded send reached no seat's terminal, so it exits 1 with or without --verify. Red before for verify false: it exited 0.
  it.each([false, true].flatMap((verify) => [{ json: false, remote: false, verify }, { json: true, remote: false, verify }, { json: false, remote: true, verify }, { json: true, remote: true, verify }]))("a recorded send never prints sent or probes delivery, and exits 1 (%j)", async ({ json, remote, verify }) => {
    const data = { ok: true, outcome: "recorded", persisted: true, sent: false, verified: false,
      outboxIds: ["outbox-fixture"], warning: "Message recorded in the sender outbox, not delivered.",
      destinationStatus: { status: "missing", message: "No live seat by this name." } };
    const post = vi.fn(async () => ({ status: 200, data }));
    const client = { post } as unknown as DaemonClient;
    const testDeps: SendDeps = { ...runningDeps(port), clientFactory: () => client,
      hostRegistryLoader: () => ({ ok: true, registry: { hosts: [{ id: "remote-fixture", transport: "http", url: "http://fixture.test:7433" }] } }) };
    const result = await captureChannels(() => makeCmd(testDeps).parseAsync([
      "node", "rig", "send", "reader@missing-rig", "keep work", ...(verify ? ["--verify"] : []), ...(json ? ["--json"] : []), ...(remote ? ["--host", "remote-fixture"] : []),
    ]));
    expect(result.exitCode).toBe(1);
    expect(post).toHaveBeenCalledTimes(1);
    expect(result.stdout.join("\n")).not.toContain("Sent to");
    if (json) { expect(result.stdout).toHaveLength(1); const encoded = JSON.parse(result.stdout[0]!); expect(remote ? encoded.result.data : encoded).toEqual(data); }
    else { expect(result.stdout.join("\n")).toContain("Recorded, not delivered"); expect(result.stderr.join("\n")).toContain("No live seat"); }
  });

  // The seat's own typing setting held the send ("Retained, not delivered"): saved for the seat, not delivered, so it exits 1,
  // as a recorded one does and as rig walk stops on it. Its saved record comes through as the daemon answered it, one request
  // is made and nothing is sent again; a message held only for a draft keeps its own words about being typed once the input
  // is clear. Red before: every path exited 0.
  const heldWords = {
    guard: "Held, not delivered. Retry the current request when the input is free; no saved callback or message is replayed automatically.",
    draft: "Held, not delivered yet: the input shows a draft. It's typed once the input is clear while draft-aware delivery stays on, after any earlier held message; nothing else is replayed.",
  };
  const remoteFixtureRegistry = () => ({ ok: true as const, registry: { hosts: [{ id: "remote-fixture", transport: "http" as const, url: "http://fixture.test:7433" }] } });
  it.each([false, true].flatMap((draft) => [false, true].flatMap((remote) => [false, true].map((json) => ({ draft, remote, json })))))(
    "a held send prints retained, not sent, keeps its saved record, makes one request and exits 1 (%j)", async ({ draft, remote, json }) => {
      const data = { ok: true, sessionName: "worker@rig", outcome: "retained", sent: false, verified: false,
        reason: draft ? "draft_input_busy" : "typing_guard_enabled", outboxIds: ["outbox-held-fixture"], warning: draft ? heldWords.draft : heldWords.guard };
      const post = vi.fn(async () => ({ status: 200, data }));
      const testDeps: SendDeps = { ...runningDeps(port), clientFactory: () => ({ post }) as unknown as DaemonClient, hostRegistryLoader: remoteFixtureRegistry };
      const result = await captureChannels(() => makeCmd(testDeps).parseAsync([
        "node", "rig", "send", "worker@rig", "please review", ...(json ? ["--json"] : []), ...(remote ? ["--host", "remote-fixture"] : []),
      ]));
      expect(result.exitCode).toBe(1);
      expect(post).toHaveBeenCalledTimes(1);
      const out = result.stdout.join("\n");
      expect(out).not.toContain("Sent to");
      if (json) {
        expect(result.stdout).toHaveLength(1);
        const encoded = JSON.parse(result.stdout[0]!);
        // outcome retained, sent false, its reason and outbox ids, unchanged; over --host the HTTP request itself succeeded.
        expect(remote ? encoded.result.data : encoded).toEqual(data);
        if (remote) expect(encoded.result.ok).toBe(true);
      } else {
        expect(out).toContain(remote ? `Retained for worker@rig; not delivered. ${data.warning}` : `Retained, not delivered to worker@rig. ${data.warning}`);
      }
    });

  // Control: a send typed into the seat still exits 0 on the same paths.
  it.each([false, true].flatMap((remote) => [false, true].map((json) => ({ remote, json }))))("a delivered send still exits 0 (%j)", async ({ remote, json }) => {
    const data = { ok: true, sessionName: "worker@rig", outcome: "delivered" };
    const post = vi.fn(async () => ({ status: 200, data }));
    const testDeps: SendDeps = { ...runningDeps(port), clientFactory: () => ({ post }) as unknown as DaemonClient, hostRegistryLoader: remoteFixtureRegistry };
    const result = await captureChannels(() => makeCmd(testDeps).parseAsync([
      "node", "rig", "send", "worker@rig", "please review", ...(json ? ["--json"] : []), ...(remote ? ["--host", "remote-fixture"] : []),
    ]));
    expect(result.exitCode ?? 0).toBe(0);
    expect(post).toHaveBeenCalledTimes(1);
    if (json) { const encoded = JSON.parse(result.stdout[0]!); expect(remote ? encoded.result.data : encoded).toEqual(data); }
    else expect(result.stdout.join("\n")).toContain("Sent to worker@rig");
  });

  it("a --host text send prints the remote seat's usage-limit notice, as a local send does", async () => {
    const seat = ["limited", "remote-rig"].join("@");
    const notice = "The seat was at its usage limit when this send started (OpenRig recorded it at 2026-11-19T19:40:00.000Z; it resets at 2026-11-19T23:00:00.000Z). The message reached its input, or may have; the agent isn't expected to read it before then.";
    const post = vi.fn(async () => ({ status: 200, data: { ok: true, sessionName: seat, outcome: "delivered",
      usageLimit: { asOf: "2026-11-19T19:40:00.000Z", resetsAt: "2026-11-19T23:00:00.000Z", notice } } }));
    const testDeps: SendDeps = { ...runningDeps(port), clientFactory: () => ({ post }) as unknown as DaemonClient,
      hostRegistryLoader: () => ({ ok: true, registry: { hosts: [{ id: "remote-fixture", transport: "http", url: "http://fixture.test:7433" }] } }) };
    const result = await captureChannels(() => makeCmd(testDeps).parseAsync(["node", "rig", "send", seat, "hello", "--host", "remote-fixture"]));
    expect(result.stdout.join("\n")).toContain(`Sent to ${seat}`);
    expect(result.stdout).toContain(`Notice: ${notice}`);
  });

  it.each([
    { submission: "unconfirmed", first: "Typed into dev-impl@my-rig, unconfirmed: OpenRig couldn't confirm the agent took it." },
    { submission: "reported", first: "Sent to dev-impl@my-rig" },
  ])("#14: a typed message whose daemon confirmation reads $submission prints that first, keeps the reason, and exits 0", async ({ submission, first }) => {
    const warning = submission === "unconfirmed"
      ? "OpenRig couldn't confirm 'dev-impl@my-rig' took this message: the message is still in its input box, unsent, after OpenRig pressed Enter on it 3 times. See it with: rig capture dev-impl@my-rig."
      : undefined;
    const post = vi.fn(async (path: string) => path === "/api/transport/send"
      ? { status: 200, data: { ok: true, sessionName: "dev-impl@my-rig", submission, verified: submission === "reported",
        outcome: submission === "reported" ? "delivered" : "rendered-unconfirmed", ...(warning ? { warning } : {}) } }
      : { status: 404, data: {} });
    const testDeps: SendDeps = { ...runningDeps(port), clientFactory: () => ({ post }) as unknown as DaemonClient };
    const result = await captureChannels(() => makeCmd(testDeps).parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello"]));
    expect(result.stdout[0]).toBe(first);
    if (warning) {
      expect(result.stdout.join("\n")).not.toContain("Sent to");
      expect(result.stdout).toContain(`Advisory: ${warning}`);
    }
    expect(result.exitCode ?? 0).toBe(0);
  });

  it("a --host text send that fails with the usage-limit record (HTTP 502) prints the notice beside the failure", async () => {
    const seat = ["limited", "remote-rig"].join("@");
    const notice = "The seat was at its usage limit when this send started (OpenRig recorded it at 2026-11-19T19:40:00.000Z; it resets at 2026-11-19T23:00:00.000Z). The message reached its input, or may have; the agent isn't expected to read it before then.";
    const post = vi.fn(async () => ({ status: 502, data: { ok: false, sessionName: seat, error: "delivery uncertain: the paste may not have landed",
      usageLimit: { asOf: "2026-11-19T19:40:00.000Z", resetsAt: "2026-11-19T23:00:00.000Z", notice } } }));
    const testDeps: SendDeps = { ...runningDeps(port), clientFactory: () => ({ post }) as unknown as DaemonClient,
      hostRegistryLoader: () => ({ ok: true, registry: { hosts: [{ id: "remote-fixture", transport: "http", url: "http://fixture.test:7433" }] } }) };
    const result = await captureChannels(() => makeCmd(testDeps).parseAsync(["node", "rig", "send", seat, "hello", "--host", "remote-fixture"]));
    expect(result.stdout.join("\n")).not.toContain("Sent to");
    expect(result.stderr).toContain(`Notice: ${notice}`);
  });

  it.each([false, true])("native pending and unknown receipts bypass every pane check and remedial Enter (json=%s)", async json => {
    for (const unknown of [false, true]) {
      const posts: Array<{ path: string; body: Record<string, unknown> }> = [];
      const receipt = { version: 1, requestId: "native-id", stage: unknown ? "completed" : "pending", ...(unknown ? { result: { completion: "unknown", submissionUnknown: true } } : {}) };
      const client = { post: async (path: string, body: Record<string, unknown>) => {
        posts.push({ path, body });
        return path === "/api/transport/capture" ? { status: 200, data: { content: "❯ make test" } }
          : { status: 200, data: { ok: true, sessionName: "native@r", verified: false, runnerReceipt: receipt } };
      } } as unknown as DaemonClient;
      const result = await captureLogs(() => makeCmd({ ...runningDeps(port), clientFactory: () => client }).parseAsync([
        "node", "rig", "send", "native@r", "make test", "--verify", ...(json ? ["--json"] : []),
      ]));
      expect(posts.filter(post => post.path === "/api/transport/capture" || post.body["submitOnly"])).toEqual([]);
      expect(result.logs.join("\n")).not.toContain("Sent to");
      if (json) expect(JSON.parse(result.logs.find(line => line.startsWith("{"))!)).toMatchObject({ runnerReceipt: receipt, verified: false });
      else expect(result.logs.join("\n")).toContain("Native input receipt");
      expect(result.exitCode).toBe(unknown ? 1 : undefined);
    }
  });
  it("fanout JSON does not promote pending native custody into a sent count under --verify", async () => {
    const client = { post: async (path: string) => path === "/api/transport/capture"
      ? { status: 200, data: { content: "no staged input" } }
      : { status: 200, data: { total: 1, sent: 0, failed: 0, pendingNative: 1,
        results: [{ ok: true, sessionName: "native@r", runnerReceipt: { requestId: "pending", stage: "pending" } }] } } } as unknown as DaemonClient;
    const result = await captureLogs(() => makeCmd({ ...runningDeps(port), clientFactory: () => client }).parseAsync([
      "node", "rig", "send", "--to", "native@r", "make test", "--verify", "--json",
    ]));
    expect(JSON.parse(result.logs[0]!).sent).toBe(0);
  });

  it.each([[false, false], [true, false], [false, true], [true, true]])("fanout keeps native custody out of pane verification and sent counts (json=%s, verify=%s)", async (json, verify) => {
    for (const stage of ["pending", "offered", "accepted", "submitted", "completed", "rejected", "unknown", "reconciled", "erased"]) {
      const unknown = ["unknown", "reconciled", "erased"].includes(stage);
      const submitted = ["submitted", "completed"].includes(stage);
      const receipt = { requestId: "native-fanout", stage: unknown ? "completed" : stage,
        ...(stage === "unknown" ? { result: { submissionUnknown: true } } : {}),
        ...(stage === "reconciled" ? { reconciliation: "receiver_state_lost" } : {}), ...(stage === "erased" ? { erasedAt: "2026-11-16" } : {}) };
      const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
      const client = { post: async (path: string, body: Record<string, unknown>) => {
        calls.push({ path, body });
        if (path === "/api/transport/capture") return { status: 200, data: { content: "❯ make test" } };
        if (body.submitOnly) return { status: 409, data: { sent: false } };
        return { status: 200, data: { total: 1, sent: submitted ? 1 : 0, failed: stage === "rejected" ? 1 : 0,
          ...(unknown ? { indeterminateNative: 1 } : submitted || stage === "rejected" ? {} : { pendingNative: 1 }),
          results: [{ ok: stage !== "rejected", sessionName: "native@r", ...(submitted ? { sent: true } : {}), runnerReceipt: receipt }] } };
      } } as unknown as DaemonClient;
      const result = await captureLogs(() => makeCmd({ ...runningDeps(port), clientFactory: () => client }).parseAsync([
        "node", "rig", "send", "--to", "native@r", "make test", ...(verify ? ["--verify"] : []), ...(json ? ["--json"] : []),
      ]));
      expect(calls.map(call => call.path)).toEqual(["/api/transport/broadcast"]);
      if (json) {
        const encoded = JSON.parse(result.logs[0]!);
        expect(encoded.sent).toBe(submitted ? 1 : 0);
        expect(encoded.results[0]).toMatchObject({ runnerReceipt: receipt });
        expect(encoded.effectChecks).toEqual(verify ? [] : undefined);
      } else {
        expect(result.logs.join("\n")).not.toContain(": sent");
        expect(result.logs.join("\n")).toContain("request native-fanout");
        if (!submitted) expect(result.logs.join("\n")).toContain("0/1 delivered");
      }
      expect(result.exitCode).toBe(unknown || stage === "rejected" ? 1 : undefined);
    }
  });

  it.each([false, true])("mixed fanout verifies only the typed recipient and counts its submission (json=%s)", async json => {
    const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
    const client = { post: async (path: string, body: Record<string, unknown>) => {
      calls.push({ path, body });
      return path === "/api/transport/capture" ? { status: 200, data: { content: "no staged input" } }
        : { status: 200, data: { total: 2, sent: 1, failed: 0, pendingNative: 1, results: [
          { ok: true, sessionName: "native@r", runnerReceipt: { requestId: "pending", stage: "accepted" } },
          { ok: true, sessionName: "typed@r" },
        ] } };
    } } as unknown as DaemonClient;
    const result = await captureLogs(() => makeCmd({ ...runningDeps(port), clientFactory: () => client }).parseAsync([
      "node", "rig", "send", "--to", "native@r,typed@r", "make test", "--verify", ...(json ? ["--json"] : []),
    ]));
    expect(calls.filter(call => call.path !== "/api/transport/broadcast").map(call => call.body.session)).toEqual(["typed@r"]);
    expect(calls.some(call => call.body.submitOnly)).toBe(false);
    if (json) expect(JSON.parse(result.logs[0]!)).toMatchObject({ sent: 1, pendingNative: 1, effectChecks: [{ sessionName: "typed@r" }] });
    else {
      expect(result.logs.join("\n")).toContain("request pending");
      expect(result.logs.join("\n")).toContain("typed@r: sent");
      expect(result.logs.join("\n")).toContain("1/2 delivered; 1 native pending");
    }
    expect(result.exitCode).toBeUndefined();
  });

  it("a terminal seat: sends exactText beside the envelope, prints the note, and --verify checks the exact text", async () => {
    const posts: Array<{ path: string; body: Record<string, unknown> }> = [];
    let captures = 0;
    const client = {
      post: async (path: string, body: Record<string, unknown>) => {
        posts.push({ path, body });
        if (path === "/api/transport/capture") {
          captures += 1;
          return { status: 200, data: { ok: true, content: captures === 1 ? "❯ make test" : "❯ " } };
        }
        if (body["submitOnly"]) return { status: 200, data: { ok: true, submitOnly: true } };
        return { status: 200, data: { ok: true, sessionName: "infra-ui@term-rig", verified: true, outcome: "delivered", envelopeOmitted: true } };
      },
    } as unknown as DaemonClient;

    const { logs } = await captureLogs(async () => {
      await makeCmd({ ...runningDeps(port), clientFactory: () => client }).parseAsync([
        "node", "rig", "send", "infra-ui@term-rig", "make test", "--verify",
      ]);
    });

    const sends = posts.filter((p) => p.path === "/api/transport/send");
    // An older daemon ignores exactText and still types the enveloped text.
    expect(sends[0]!.body["text"]).toContain("From: sender@my-rig");
    expect(sends[0]!.body["exactText"]).toBe("make test");
    // The staged check and its one guarded Enter look for what the terminal seat was given.
    const submit = sends.find((p) => p.body["submitOnly"]);
    expect(submit?.body["expectedStagedText"]).toBe("make test");
    const output = logs.join("\n");
    expect(output).toContain("Sent to infra-ui@term-rig");
    expect(output).toContain("Note: sent as exact text, without the From/To envelope, because infra-ui@term-rig is a terminal seat.");
  });

  it.each([
    { json: false, missingPrompt: false }, { json: true, missingPrompt: false },
    { json: false, missingPrompt: true }, { json: true, missingPrompt: true },
  ])("keeps the send unresolved when the post-submit capture is unusable ($json, $missingPrompt)", async ({ json, missingPrompt }) => {
    let captures = 0, submits = 0;
    const client = {
      post: async (path: string, body: Record<string, unknown>) => {
        if (path === "/api/transport/capture") {
          captures++;
          return captures === 1 ? { status: 200, data: { content: "❯ make test" } }
            : missingPrompt ? { status: 200, data: { content: "redrawing" } }
              : { status: 503, data: { error: "capture unavailable" } };
        }
        if (body["submitOnly"]) { submits++; return { status: 200, data: { ok: true } }; }
        return { status: 200, data: { ok: true, sessionName: "infra-ui@term-rig", verified: true, outcome: "delivered", envelopeOmitted: true } };
      },
    } as unknown as DaemonClient;
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd({ ...runningDeps(port), clientFactory: () => client }).parseAsync([
        "node", "rig", "send", "infra-ui@term-rig", "make test", "--verify", ...(json ? ["--json"] : []),
      ]);
    });
    expect(submits).toBe(1);
    if (json) {
      const result = JSON.parse(logs.find(line => line.trim().startsWith("{")) ?? "{}");
      expect(result).toMatchObject({ verified: false, outcome: "submission-unconfirmed", effectCheck: { state: "staged", remedy: "submit-unconfirmed" } });
    } else {
      expect(logs.join("\n")).toContain("submission unconfirmed");
      expect(logs.join("\n")).not.toContain("staged text left the prompt");
    }
    expect(exitCode).toBe(1);
  });

  it.each([false, true])("reports a lost guarded Enter response as unconfirmed (json: %s)", async json => {
    let captures = 0, submits = 0;
    const client = {
      post: async (path: string, body: Record<string, unknown>) => {
        if (path === "/api/transport/capture") { captures++; return { status: 200, data: { content: "❯ make test" } }; }
        if (body["submitOnly"]) { submits++; throw new Error("Enter response lost"); }
        return { status: 200, data: { ok: true, sessionName: "infra-ui@term-rig", verified: true, outcome: "delivered", envelopeOmitted: true } };
      },
    } as unknown as DaemonClient;
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd({ ...runningDeps(port), clientFactory: () => client }).parseAsync([
        "node", "rig", "send", "infra-ui@term-rig", "make test", "--verify", ...(json ? ["--json"] : []),
      ]);
    });
    expect(submits).toBe(1);
    expect(captures).toBe(1);
    expect(exitCode).toBe(1);
    if (json) {
      const result = JSON.parse(logs.find(line => line.trim().startsWith("{")) ?? "{}");
      expect(result).toMatchObject({ verified: false, outcome: "submission-unconfirmed", effectCheck: { remedy: "submit-unconfirmed" } });
    } else expect(logs.join("\n")).toContain("submission unconfirmed");
  });

  it.each([false, true])("reports a failed guarded Enter after attempted input as unconfirmed (json: %s)", async json => {
    let submits = 0;
    const client = {
      post: async (path: string, body: Record<string, unknown>) => {
        if (path === "/api/transport/capture") return { status: 200, data: { content: "❯ make test" } };
        if (body["submitOnly"]) { submits++; return { status: 500, data: { ok: false, reason: "submit_failed", inputPhase: "attempted", error: "submission unconfirmed" } }; }
        return { status: 200, data: { ok: true, sessionName: "infra-ui@term-rig", verified: true, outcome: "delivered", envelopeOmitted: true } };
      },
    } as unknown as DaemonClient;
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd({ ...runningDeps(port), clientFactory: () => client }).parseAsync([
        "node", "rig", "send", "infra-ui@term-rig", "make test", "--verify", ...(json ? ["--json"] : []),
      ]);
    });
    expect(submits).toBe(1);
    expect(exitCode).toBe(1);
    if (json) {
      const result = JSON.parse(logs.find(line => line.trim().startsWith("{")) ?? "{}");
      expect(result).toMatchObject({ verified: false, outcome: "submission-unconfirmed", effectCheck: { remedy: "submit-unconfirmed" } });
    } else expect(logs.join("\n")).toContain("submission unconfirmed");
  });

  it.each([
    [{ reason: "submit_failed", error: "older daemon" }, "submit-unconfirmed"],
    [{ reason: "staged_mismatch", sent: false, inputPhase: "not_reached", error: "changed" }, "submit-refused"],
  ] as const)("classifies guarded Enter failure %j as %s", async (failure, remedy) => {
    const client = {
      post: async (path: string, body: Record<string, unknown>) => {
        if (path === "/api/transport/capture") return { status: 200, data: { content: "❯ make test" } };
        if (body["submitOnly"]) return { status: 500, data: { ok: false, ...failure } };
        return { status: 200, data: { ok: true, sessionName: "infra-ui@term-rig", verified: true, outcome: "delivered", envelopeOmitted: true } };
      },
    } as unknown as DaemonClient;
    const { logs } = await captureLogs(async () => {
      await makeCmd({ ...runningDeps(port), clientFactory: () => client }).parseAsync([
        "node", "rig", "send", "infra-ui@term-rig", "make test", "--verify", "--json",
      ]);
    });
    const result = JSON.parse(logs.find(line => line.trim().startsWith("{")) ?? "{}");
    expect(result.effectCheck.remedy).toBe(remedy);
    expect(result.outcome).toBe("submission-unconfirmed");
  });

  it("does not claim the earlier staged text is still unconsumed after a refused Enter", async () => {
    const client = {
      post: async (path: string, body: Record<string, unknown>) => {
        if (path === "/api/transport/capture") return { status: 200, data: { content: "❯ make test" } };
        if (body["submitOnly"]) return { status: 409, data: { ok: false, reason: "staged_mismatch", inputPhase: "not_reached", sent: false, error: "changed" } };
        return { status: 200, data: { ok: true, sessionName: "infra-ui@term-rig", verified: true, outcome: "delivered", envelopeOmitted: true } };
      },
    } as unknown as DaemonClient;
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd({ ...runningDeps(port), clientFactory: () => client }).parseAsync([
        "node", "rig", "send", "infra-ui@term-rig", "make test", "--verify",
      ]);
    });
    expect(exitCode).toBe(1);
    // Was "the guarded Enter was refused": that refusal is of the extra Enter only, so the line now leads with what it
    // means for the message (unconfirmed, may have arrived) and never with "refused".
    expect(logs.join("\n")).toContain("Delivery: unconfirmed — the message may have arrived; don't send it again.");
    expect(logs.join("\n")).not.toContain("refused");
    expect(logs.join("\n")).not.toContain("typed, never submitted");
  });

  // The daemon's own answer to a guarded Enter whose text it can't find on the screen (session-transport.ts, submitOnly:
  // `staged_mismatch`, HTTP 409 from the send route), as it reaches the CLI.
  const stagedMismatch = (sessionName: string) => ({ status: 409, data: { ok: false, sessionName, reason: "staged_mismatch",
    error: `submitOnly refused: the pane of '${sessionName}' does not show the expected staged text — pressing Enter here could drive something else entirely. Nothing was submitted.` } });
  const claudeBox = (input: string) => [
    "✶ Marinating… ", "", "─".repeat(80), `❯\u00a0${input}`, "─".repeat(80), "  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt",
  ].join("\n");

  it.each([false, true])("a send the agent reported taking gets no screen check and no extra Enter under --verify, and exits 0 (json: %s)", async json => {
    const session = "dev-impl@my-rig";
    const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
    const client = {
      post: async (path: string, body: Record<string, unknown>) => {
        requests.push({ path, body });
        // Before: the CLI read this box as staged, pressed its extra Enter, and got the daemon's refusal (exit 1).
        if (path === "/api/transport/capture") return { status: 200, data: { ok: true, sessionName: session, content: claudeBox("make test") } };
        if (body["submitOnly"]) return stagedMismatch(session);
        return { status: 200, data: { ok: true, sessionName: session, submission: "reported", verified: true, outcome: "delivered" } };
      },
    } as unknown as DaemonClient;
    const { logs, exitCode } = await captureLogs(() => makeCmd({ ...runningDeps(port), clientFactory: () => client }).parseAsync([
      "node", "rig", "send", session, "make test", "--verify", ...(json ? ["--json"] : []),
    ]));
    expect(requests.map((request) => request.path)).toEqual(["/api/transport/send"]);
    expect(requests.some((request) => request.body["submitOnly"])).toBe(false);
    expect(exitCode).toBeUndefined();
    expect(logs.join("\n")).not.toContain("refused");
    if (json) {
      expect(JSON.parse(logs.find(line => line.trim().startsWith("{")) ?? "{}")).toMatchObject({
        submission: "reported", verified: true, outcome: "delivered", effectCheck: { checked: true, state: "agent-reported" },
      });
    } else {
      expect(logs).toContain(`Sent to ${session}`);
      expect(logs).toContain("Verified: yes");
      // The agent's report settled it, not a screen check: the Delivery line says so, never "render confirmed".
      expect(logs).toContain("Delivery: delivered (the agent reported taking it)");
      expect(logs.join("\n")).not.toContain("render confirmed");
      expect(logs).toContain(`Note: ${session} reported that it took the message, so --verify skipped its own screen check and extra Enter.`);
    }
  });

  it.each([false, true])("fan-out --verify gives a recipient that reported taking the message no screen check and no extra Enter (json: %s)", async json => {
    const captured: string[] = [];
    let submits = 0;
    const client = {
      post: async (route: string, body: Record<string, unknown>) => {
        if (route === "/api/transport/broadcast") return { status: 200, data: { total: 2, sent: 2, failed: 0, results: [
          { sessionName: "worker@test", ok: true, submission: "reported", verified: true, outcome: "delivered" },
          { sessionName: "sibling@test", ok: true },
        ] } };
        if (route === "/api/transport/capture") {
          captured.push(String(body["session"]));
          return { status: 200, data: { ok: true, content: body["session"] === "worker@test" ? claudeBox("make test") : claudeBox("") } };
        }
        if (body["submitOnly"]) { submits++; return stagedMismatch(String(body["session"])); }
        throw new Error("unexpected request");
      },
    } as unknown as DaemonClient;
    const { logs, exitCode } = await captureLogs(() => makeCmd({ ...runningDeps(port), clientFactory: () => client }).parseAsync([
      "node", "rig", "send", "--to", "worker@test,sibling@test", "make test", "--verify", ...(json ? ["--json"] : []),
    ]));
    expect(captured).toEqual(["sibling@test"]);
    expect(submits).toBe(0);
    expect(exitCode).toBeUndefined();
    if (json) {
      expect(JSON.parse(logs.find(line => line.trim().startsWith("{")) ?? "{}")).toMatchObject({
        sent: 2, failed: 0, effectChecks: [{ sessionName: "worker@test", effect: { checked: true, state: "agent-reported" } }, { sessionName: "sibling@test", effect: { state: "no-staged-residual" } }],
      });
    } else {
      expect(logs).toContain("worker@test: sent");
      // The reporting recipient gets the same note a single send prints; the screen-checked one gets none.
      expect(logs).toContain("Note: worker@test reported that it took the message, so --verify skipped its own screen check and extra Enter.");
      expect(logs.join("\n")).not.toContain("Note: sibling@test reported");
      expect(logs).toContain("2/2 delivered");
    }
  });

  // Under transport.verify_input_box the daemon can report Claude's submission and still say verified: false
  // (session-transport.ts: that setting's own rule decides). The report doesn't overrule the negative: the staged check
  // and its one guarded Enter still run, and the send stays unconfirmed (exit 1).
  it.each([false, true])("a reported send the daemon's own check still calls unverified keeps the staged check and stays unconfirmed (json: %s)", async json => {
    const session = "dev-impl@my-rig";
    let submits = 0;
    const requests: string[] = [];
    const client = {
      post: async (path: string, body: Record<string, unknown>) => {
        requests.push(path);
        if (path === "/api/transport/capture") return { status: 200, data: { ok: true, sessionName: session, content: claudeBox("make test") } };
        if (body["submitOnly"]) { submits++; return stagedMismatch(session); }
        return { status: 200, data: { ok: true, sessionName: session, submission: "reported", verified: false, outcome: "rendered-unconfirmed" } };
      },
    } as unknown as DaemonClient;
    const { logs, exitCode } = await captureLogs(() => makeCmd({ ...runningDeps(port), clientFactory: () => client }).parseAsync([
      "node", "rig", "send", session, "make test", "--verify", ...(json ? ["--json"] : []),
    ]));
    expect(requests).toContain("/api/transport/capture");
    expect(submits).toBe(1);
    expect(exitCode).toBe(1);
    if (json) {
      const out = JSON.parse(logs.find(line => line.trim().startsWith("{")) ?? "{}");
      expect(out).toMatchObject({ submission: "reported", verified: false, effectCheck: { checked: true, state: "staged", remedy: "submit-refused", reason: "staged_mismatch" } });
      expect(out.outcome).not.toBe("delivered");
      expect(out.effectCheck.state).not.toBe("agent-reported");
    } else {
      expect(logs.join("\n")).toContain("Delivery: unconfirmed");
      expect(logs).not.toContain("Verified: yes");
    }
  });

  it.each([false, true])("fan-out --verify: a recipient reported but unverified by the daemon's own check keeps the staged check and isn't counted delivered (json: %s)", async json => {
    const captured: string[] = [];
    let submits = 0;
    const client = {
      post: async (route: string, body: Record<string, unknown>) => {
        if (route === "/api/transport/broadcast") return { status: 200, data: { total: 2, sent: 2, failed: 0, results: [
          { sessionName: "worker@test", ok: true, submission: "reported", verified: false, outcome: "rendered-unconfirmed" },
          { sessionName: "sibling@test", ok: true },
        ] } };
        if (route === "/api/transport/capture") {
          captured.push(String(body["session"]));
          return { status: 200, data: { ok: true, content: body["session"] === "worker@test" ? claudeBox("make test") : claudeBox("") } };
        }
        if (body["submitOnly"]) { submits++; return stagedMismatch(String(body["session"])); }
        throw new Error("unexpected request");
      },
    } as unknown as DaemonClient;
    const { logs, exitCode } = await captureLogs(() => makeCmd({ ...runningDeps(port), clientFactory: () => client }).parseAsync([
      "node", "rig", "send", "--to", "worker@test,sibling@test", "make test", "--verify", ...(json ? ["--json"] : []),
    ]));
    expect(captured).toEqual(["worker@test", "sibling@test"]);
    expect(submits).toBe(1);
    expect(exitCode).toBe(1);
    if (json) {
      const out = JSON.parse(logs.find(line => line.trim().startsWith("{")) ?? "{}");
      expect(out).toMatchObject({ sent: 1, failed: 1 });
      expect(out.effectChecks[0]).toMatchObject({ sessionName: "worker@test", effect: { checked: true, state: "staged" } });
    } else {
      expect(logs.join("\n")).not.toContain("2/2 delivered");
    }
  });

  it.each([false, true])("a guarded Enter the daemon refuses, on a send it couldn't confirm, reads unconfirmed and may have arrived, never refused (json: %s)", async json => {
    const session = "dev-impl@my-rig";
    let submits = 0;
    const warning = `OpenRig couldn't confirm '${session}' took this message: the message is still in its input box, unsent, after OpenRig pressed Enter on it 3 times. The next message OpenRig types to this seat submits it first; or press Enter in that pane. See it with: rig capture ${session}.`;
    const client = {
      post: async (path: string, body: Record<string, unknown>) => {
        if (path === "/api/transport/capture") return { status: 200, data: { ok: true, sessionName: session, content: claudeBox("make test") } };
        if (body["submitOnly"]) { submits++; return stagedMismatch(session); }
        return { status: 200, data: { ok: true, sessionName: session, submission: "unconfirmed", verified: false, outcome: "rendered-unconfirmed", warning } };
      },
    } as unknown as DaemonClient;
    const { logs, exitCode } = await captureLogs(() => makeCmd({ ...runningDeps(port), clientFactory: () => client }).parseAsync([
      "node", "rig", "send", session, "make test", "--verify", ...(json ? ["--json"] : []),
    ]));
    expect(submits).toBe(1);
    // Unconfirmed keeps its documented exit 1 (--verify's help: "Exit 1 can mean unconfirmed, not failed").
    expect(exitCode).toBe(1);
    if (json) {
      expect(JSON.parse(logs.find(line => line.trim().startsWith("{")) ?? "{}")).toMatchObject({
        submission: "unconfirmed", verified: false, outcome: "submission-unconfirmed",
        effectCheck: { checked: true, state: "staged", remedy: "submit-refused", reason: "staged_mismatch" },
      });
    } else {
      expect(logs).toContain(`Delivery: unconfirmed — the message may have arrived; don't send it again. OpenRig pressed no extra Enter, because when it looked again it couldn't find the message in the input box. Check with: rig capture ${session}`);
      expect(logs.join("\n")).not.toMatch(/refused|Nothing was submitted/);
    }
  });

  // Any other refusal of the extra Enter (here the daemon's runtime check, session-transport.ts: "Refused: …. No text was sent.") names
  // only its reason: the daemon's "No text was sent" is about that extra Enter, and beside "may have arrived" it reads as a failed send.
  it.each([false, true])("a guarded Enter refused for another reason names only the reason, never the daemon's 'No text was sent' (json: %s)", async json => {
    const session = "dev-impl@my-rig";
    let submits = 0;
    const client = {
      post: async (path: string, body: Record<string, unknown>) => {
        if (path === "/api/transport/capture") return { status: 200, data: { ok: true, sessionName: session, content: claudeBox("make test") } };
        if (body["submitOnly"]) {
          submits++;
          return { status: 409, data: { ok: false, sessionName: session, sent: false, inputPhase: "not_reached", reason: "target_runtime_not_running",
            error: "Refused: the bound pane shows a shell, not the seat's agent. No text was sent." } };
        }
        return { status: 200, data: { ok: true, sessionName: session, submission: "unconfirmed", verified: false, outcome: "rendered-unconfirmed" } };
      },
    } as unknown as DaemonClient;
    const { logs, exitCode } = await captureLogs(() => makeCmd({ ...runningDeps(port), clientFactory: () => client }).parseAsync([
      "node", "rig", "send", session, "make test", "--verify", ...(json ? ["--json"] : []),
    ]));
    expect(submits).toBe(1);
    expect(exitCode).toBe(1);
    if (json) {
      expect(JSON.parse(logs.find(line => line.trim().startsWith("{")) ?? "{}")).toMatchObject({
        outcome: "submission-unconfirmed",
        effectCheck: { checked: true, state: "staged", remedy: "submit-refused", reason: "target_runtime_not_running" },
      });
    } else {
      expect(logs).toContain(`Delivery: unconfirmed — the message may have arrived; don't send it again. OpenRig pressed no extra Enter: the daemon refused that extra Enter (target_runtime_not_running). Check with: rig capture ${session}`);
      expect(logs.join("\n")).not.toMatch(/No text was sent|Nothing was submitted/);
    }
  });

  // The CLI's staged check (detectStagedAtPrompt: the last prompt row to the bottom of the screen) and the daemon's check
  // before its guarded Enter (hasExpectedStagedText: inside the input box, up to its closing rule) read the same real
  // screens. The first row is the shape suspected of splitting them; they agree there, because the empty box's own `❯`
  // row is the last prompt row for both. The other two split them with no race: the CLI asks for an Enter the daemon
  // won't press, and the line that follows must say unconfirmed, not refused.
  describe("the CLI's staged check and the daemon's guarded-Enter check on real Claude Code 2.1.296 screens", () => {
    const frames = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../daemon/test/fixtures/input-box/claude-code-2.1.296");
    const frame = (name: string) => fs.readFileSync(path.join(frames, `${name}.txt`), "utf8");
    it.each([
      // History `❯ Reply with the single word OK.`, then an empty framed box: the message was taken.
      { shape: "an empty framed box with the sent text in history just above it", name: "after-enter-15s.J",
        payload: "Reply with the single word OK.", cliAsks: false },
      // The same running frame's footer reads "(shift+tab to cycle)", which holds "hi": the CLI reads past the box's
      // closing rule, the daemon stops at it. (The frame's history holds another message; only the footer matters here.)
      { shape: "an empty framed box whose footer holds the sent text", name: "after-enter-0.4s.J", payload: "hi", cliAsks: true },
      // Claude draws a seven-line From/To message as `[Pasted text #1 +6 lines]`. The CLI ties the label to the message
      // by its line count; the daemon needs 48 or more characters of the message's own text beside the label.
      { shape: "the From/To message collapsed to Claude's paste label", name: "staged-envelope-collapsed.J",
        payload: "Queue handoff: qitem-coordination-0123456789abcdef01234567 - check your queue.", cliAsks: true },
    ])("$shape", async ({ name, payload, cliAsks }) => {
      const session = "dev-impl@sample-rig";
      const pane = frame(name);
      let typed = "";
      const asked: Array<Record<string, unknown>> = [];
      const client = {
        post: async (route: string, body: Record<string, unknown>) => {
          if (route === "/api/transport/capture") return { status: 200, data: { ok: true, sessionName: session, content: pane } };
          if (body["submitOnly"]) {
            asked.push(body);
            // The daemon's own check before its guarded Enter, on the same screen.
            return hasExpectedStagedText(pane, String(body["expectedStagedText"]), "claude-code")
              ? { status: 200, data: { ok: true, sessionName: session, outcome: "rendered-unconfirmed", submitOnly: true } } : stagedMismatch(session);
          }
          typed = String(body["text"]);
          return { status: 200, data: { ok: true, sessionName: session, submission: "unconfirmed", verified: false, outcome: "rendered-unconfirmed" } };
        },
      } as unknown as DaemonClient;
      const { logs, exitCode } = await captureLogs(() => makeCmd({ ...runningDeps(port), clientFactory: () => client }).parseAsync([
        "node", "rig", "send", session, payload, "--verify",
      ]));
      // The daemon never reads this message as staged on these screens; the CLI does on the last two.
      expect(hasExpectedStagedText(pane, typed, "claude-code")).toBe(false);
      expect(asked).toHaveLength(cliAsks ? 1 : 0);
      const output = logs.join("\n");
      if (cliAsks) {
        expect(asked[0]!["expectedStagedText"]).toBe(typed);
        expect(logs).toContain(`Delivery: unconfirmed — the message may have arrived; don't send it again. OpenRig pressed no extra Enter, because when it looked again it couldn't find the message in the input box. Check with: rig capture ${session}`);
        expect(output).not.toMatch(/refused|Nothing was submitted/);
        expect(exitCode).toBe(1);
      } else {
        expect(output).not.toContain("Delivery: unconfirmed");
        expect(exitCode).toBeUndefined();
      }
    });

    // Both checks agree the message is still in the box: the daemon presses the one Enter the CLI asks for. Tightening
    // either check later can't silently turn every stuck message into "unconfirmed" with no rescue.
    it("a message both checks read as still in the box gets the one guarded Enter, and the box clears", async () => {
      const session = "dev-impl@sample-rig", payload = "Reply with the single word OK.";
      const staged = frame("submit-staged.J"), cleared = frame("after-enter-15s.J");
      let pressed = false;
      const asked: Array<Record<string, unknown>> = [];
      const client = {
        post: async (route: string, body: Record<string, unknown>) => {
          if (route === "/api/transport/capture") return { status: 200, data: { ok: true, sessionName: session, content: pressed ? cleared : staged } };
          if (body["submitOnly"]) {
            asked.push(body);
            if (!hasExpectedStagedText(staged, String(body["expectedStagedText"]), "claude-code")) return stagedMismatch(session);
            pressed = true;
            return { status: 200, data: { ok: true, sessionName: session, outcome: "rendered-unconfirmed", submitOnly: true } };
          }
          return { status: 200, data: { ok: true, sessionName: session, submission: "unconfirmed", verified: false, outcome: "rendered-unconfirmed", envelopeOmitted: true } };
        },
      } as unknown as DaemonClient;
      const { logs, exitCode } = await captureLogs(() => makeCmd({ ...runningDeps(port), clientFactory: () => client }).parseAsync([
        "node", "rig", "send", session, payload, "--raw", "--verify",
      ]));
      expect(hasExpectedStagedText(staged, payload, "claude-code")).toBe(true);
      expect(asked).toHaveLength(1);
      expect(pressed).toBe(true);
      expect(logs).toContain("Remedy: one guarded Enter submitted — the staged text left the prompt.");
      expect(logs.join("\n")).not.toContain("Delivery: unconfirmed");
      expect(exitCode).toBeUndefined();
    });
  });

  it.each([false, true])("fan-out distinguishes an unconfirmed submission from a reported one (verify: %s)", async verify => {
    const client = {
      post: vi.fn(async (route: string) => {
        if (route === "/api/transport/broadcast") return { status: 200, data: {
          total: 2, sent: 2, failed: 0, results: [
            { sessionName: "worker@test", ok: true, submission: "reported" },
            { sessionName: "sibling@test", ok: true, submission: "unconfirmed", envelopeOmitted: true },
          ],
        } };
        if (route === "/api/transport/capture") return { status: 500, data: { error: "capture unavailable" } };
        throw new Error("unexpected request");
      }),
    } as unknown as DaemonClient;
    const { logs, exitCode } = await captureLogs(() => makeCmd({ ...runningDeps(port), clientFactory: () => client })
      .parseAsync(["node", "rig", "send", "--to", "worker@test,sibling@test", "hello", ...(verify ? ["--verify"] : [])]));
    expect(logs.join("\n")).toContain("worker@test: sent");
    const uncheckedDetail = verify ? " (effect UNCHECKED: capture unavailable — transport verdict only)" : "";
    expect(logs).toContain("Typed into sibling@test, unconfirmed: OpenRig couldn't confirm the agent took it." + uncheckedDetail);
    expect(logs).toContain("Note: sent as exact text, without the From/To envelope, because sibling@test is a terminal seat.");
    expect(logs.join("\n")).not.toContain("sibling@test: sent");
    expect(logs).toContain("1/2 delivered, 1 submission-unconfirmed");
    expect(exitCode ?? 0).toBe(0);
  });

  it("fan-out text output keeps each recipient's own advisory, such as unreadable input", async () => {
    const unreadable = "Input could not be read and was not cleared; this send may join or submit existing text.";
    const client = {
      post: async (path: string) => {
        if (path === "/api/transport/broadcast") return { status: 200, data: {
          total: 2, sent: 2, failed: 0, results: [
            { sessionName: "worker@test", ok: true, existingInput: { classification: "unreadable", fullContentsVisible: false }, warning: unreadable },
            { sessionName: "sibling@test", ok: true, existingInput: { classification: "unreadable", fullContentsVisible: false }, warning: `${unreadable} No trailing Enter.` },
          ],
        } };
        throw new Error("unexpected request");
      },
    } as unknown as DaemonClient;
    const { logs } = await captureLogs(async () => {
      await makeCmd({ ...runningDeps(port), clientFactory: () => client }).parseAsync([
        "node", "rig", "send", "--to", "worker@test,sibling@test", "1", "--dangerously-interact", "--reason", "fixture",
      ]);
    });
    const output = logs.join("\n");
    expect(output).toContain(`worker@test: Advisory: ${unreadable}`);
    expect(output).toContain(`sibling@test: Advisory: ${unreadable} No trailing Enter.`);
    expect(output).toContain("worker@test: Existing input: unreadable");
    expect(output).toContain("2/2 delivered");
  });

  it("reports a fan-out refusal as unconfirmed alongside a successful recipient", async () => {
    let submits = 0;
    const client = {
      post: async (path: string, body: Record<string, unknown>) => {
        if (path === "/api/transport/broadcast") return { status: 200, data: {
          total: 2, sent: 2, failed: 0, results: [
            { sessionName: "seat-a@rig", ok: true, outcome: "delivered" },
            { sessionName: "seat-b@rig", ok: true, outcome: "delivered" },
          ],
        } };
        if (path === "/api/transport/capture") return { status: 200, data: {
          content: body["session"] === "seat-a@rig" ? "❯ make test" : "❯ ",
        } };
        if (body["submitOnly"]) {
          submits++;
          return { status: 409, data: { ok: false, reason: "staged_mismatch", inputPhase: "not_reached", sent: false, error: "pane changed" } };
        }
        throw new Error("unexpected request");
      },
    } as unknown as DaemonClient;
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd({ ...runningDeps(port), clientFactory: () => client }).parseAsync([
        "node", "rig", "send", "--to", "seat-a@rig,seat-b@rig", "make test", "--verify",
      ]);
    });
    const output = logs.join("\n");
    // Was "guarded Enter was refused (pane changed)": the fan-out line is the single send's, which now says what the
    // refused extra Enter means for the message.
    expect(output).toContain("seat-a@rig: Delivery: unconfirmed — the message may have arrived; don't send it again. OpenRig pressed no extra Enter, because when it looked again it couldn't find the message in the input box. Check with: rig capture seat-a@rig");
    expect(output).not.toContain("refused");
    expect(output).not.toContain("staged, not consumed");
    expect(output).toContain("seat-b@rig: sent");
    expect(output).toContain("1/2 delivered, 1 submission-unconfirmed");
    expect(submits).toBe(1);
    expect(exitCode).toBe(1);
  });

  it("reports an unconfirmed post-submit recheck per recipient in fan-out JSON", async () => {
    let captures = 0, submits = 0;
    const client = {
      post: async (path: string, body: Record<string, unknown>) => {
        if (path === "/api/transport/broadcast") return { status: 200, data: {
          total: 1, sent: 1, failed: 0, results: [{ sessionName: "infra-ui@term-rig", ok: true, verified: true, outcome: "delivered" }],
        } };
        if (path === "/api/transport/capture") {
          captures++;
          return captures === 1 ? { status: 200, data: { content: "❯ make test" } }
            : { status: 503, data: { error: "capture unavailable" } };
        }
        if (body["submitOnly"]) { submits++; return { status: 200, data: { ok: true } }; }
        throw new Error("unexpected request");
      },
    } as unknown as DaemonClient;
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd({ ...runningDeps(port), clientFactory: () => client }).parseAsync([
        "node", "rig", "send", "--to", "infra-ui@term-rig", "make test", "--verify", "--json",
      ]);
    });
    const result = JSON.parse(logs.find(line => line.trim().startsWith("{")) ?? "{}");
    expect(submits).toBe(1);
    expect(result).toMatchObject({ sent: 0, failed: 1, results: [{ ok: false, verified: false, outcome: "submission-unconfirmed" }] });
    expect(exitCode).toBe(1);
  });

  it("--raw sends no exactText", async () => {
    await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "/help", "--raw"]);
    });
    expect(lastSendBody!["text"]).toBe("/help");
    expect(lastSendBody!["exactText"]).toBeUndefined();
  });

  it.each(["", "  \t\n"])("refuses an empty or whitespace-only direct message before transport", async (message) => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", message]);
    });
    const output = logs.join("\n");
    expect(exitCode).toBe(1);
    expect(lastSendBody).toBeNull();
    expect(output).toMatch(/empty or whitespace-only/i);
    expect(output).toMatch(/backtick|\$\(\)/i);
    expect(output).toMatch(/--body-file|stdin/i);
    expect(output).not.toContain("UNCONFIRMED");
  });

  it("refuses an empty resolved context before send transport", async () => {
    const posts: unknown[] = [];
    const client = {
      get: async () => ({ status: 200, data: { ref: "packs/empty", text: " \n\t", bytes: 3, missingFiles: [] } }),
      post: async (_path: string, body: unknown) => { posts.push(body); return { status: 200, data: {} }; },
    } as unknown as DaemonClient;
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd({ ...runningDeps(port), clientFactory: () => client }).parseAsync([
        "node", "rig", "send", "dev-impl@my-rig", "--context", "packs/empty",
      ]);
    });
    expect(exitCode).toBe(1);
    expect(posts).toEqual([]);
    expect(logs.join("\n")).toMatch(/empty or whitespace-only/i);
  });

  // P18 DELIVER-AND-LABEL (deletion atom): an env-less send — no --from (deprecated + ignored) AND no
  // resolvable OPENRIG_SESSION_NAME/RIGGED_SESSION_NAME — now DELIVERS, carrying an HONEST `<unknown sender>`
  // label rather than refusing. The reset's north star: deleting a refusal must not manufacture a laundering
  // path, so an unattributable send is DISPATCHED with a truthful marker and a NULL actorSession — never a
  // forged actor. This REVERSES A1's seat-boundary refusal; the daemon half already delivers-and-labels the
  // header-absent write (no downstream 401), so the marker reaches the pane instead of being refused.
  it("P18: an env-less send DELIVERS with an honest `<unknown sender>` label — dispatched, actorSession null", async () => {
    vi.stubEnv("OPENRIG_SESSION_NAME", ""); // override the block seat-stub → unresolvable
    vi.stubEnv("RIGGED_SESSION_NAME", "");
    const { exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello world"]);
    });
    expect(exitCode).toBeFalsy(); // DELIVERED, not refused
    expect(lastSendBody).not.toBeNull(); // dispatch reached the wire
    // Honest label on the rendered envelope; NO forged actor identity on the record.
    expect((lastSendBody as Record<string, unknown>).text).toContain("From: <unknown sender>");
    expect((lastSendBody as Record<string, unknown>).actorSession).toBeNull();
  });

  // A plain-shell send names the receiving daemon's default person as its default return route: in the envelope's reply line
  // and in the request, never as the sender (From stays the unknown marker, actorSession stays null). The person comes from
  // that daemon's participants list, never from this shell's own OpenRig home (OPENRIG_URL can name another home's daemon).
  // A seat's send, --raw and a relayed send don't look one up. With none, the send still delivers, and both the reply line
  // and the request say why.
  describe("a plain-shell send's default return route", () => {
    const person = (id: string) => `entityId: ${id}\nclass: human\ndisplayName: ${id}\naddress: ${id}@external\nprefs:\n  deliveryClass: B\n`;
    const dirs: string[] = [];
    // This shell's own OpenRig home: a person the receiving daemon doesn't have, so reading it would be visible.
    function home(people: string[]): void {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "send-default-route-"));
      fs.mkdirSync(path.join(dir, "gateway", "humans"), { recursive: true });
      for (const id of people) fs.writeFileSync(path.join(dir, "gateway", "humans", `${id}.yaml`), person(id));
      vi.stubEnv("OPENRIG_HOME", dir);
      dirs.push(dir);
    }
    const daemonHas = (people: string[], def: { id: string | null; reason?: string; source?: string }) => {
      participantsReply = { status: 200, body: { ok: true, default: def,
        participants: people.map((id) => ({ id, address: `${id}@external`, kind: "person", default: id === def.id })) } };
    };
    const send = async (...args: string[]) => {
      const out = await captureLogs(async () => { await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "Build the login page", ...args]); });
      return { ...out, body: lastSendBody as Record<string, unknown>, text: String((lastSendBody as Record<string, unknown>).text) };
    };
    const tail = "rig gateway human list --json lists who's registered; rig gateway human add registers a person, and rig gateway default <id> chooses the default.";
    beforeEach(() => { participantsReply = NOBODY; participantsGets = 0; home(["ada"]); });
    afterEach(() => { participantsReply = NOBODY; for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

    it("names the receiving daemon's default person, not one from this shell's own home, and keeps the sender unknown", async () => {
      vi.stubEnv("OPENRIG_SESSION_NAME", "");
      daemonHas(["bob", "cy"], { id: "bob", source: "chosen" });
      const { exitCode, body, text } = await send();
      expect(exitCode).toBeFalsy();
      expect(participantsGets).toBe(1);
      expect(body.actorSession).toBeNull();
      expect(body.defaultReturnRoute).toBe("bob@external");
      expect(body.noDefaultReturnRoute).toBeUndefined();
      expect(text.split("\n")[0]).toBe("From: <unknown sender>");
      expect(text.split("\n").at(-1)).toContain("Its default return route is bob@external, this machine's default person.");
      expect(text).toContain("rig queue create --destination bob@external --human-intent decision");
      expect(text).not.toContain("ada@external");
      expect(text).not.toContain("rig send <unknown sender>");
    });

    it("looks none up from a seat, with --raw, or for a send relayed from another host", async () => {
      daemonHas(["bob"], { id: "bob", source: "only-person" });
      const seat = await send();
      expect(seat.body.defaultReturnRoute).toBeUndefined();
      expect(seat.body.noDefaultReturnRoute).toBeUndefined();
      expect(seat.text).not.toContain("bob@external");
      vi.stubEnv("OPENRIG_SESSION_NAME", "");
      const raw = await send("--raw");
      expect(raw.body.defaultReturnRoute).toBeUndefined();
      expect(raw.body.text).toBe("Build the login page");
      // Relayed from another host over SSH: the receiving machine's person isn't who sent it.
      vi.stubEnv(SEND_FROM_ANOTHER_HOST_ENV, "1");
      const relayed = await send();
      expect(relayed.body.defaultReturnRoute).toBeUndefined();
      expect(relayed.body.noDefaultReturnRoute).toBeUndefined();
      expect(relayed.text).not.toContain("bob@external");
      expect(participantsGets).toBe(0);
    });

    it("still delivers when the receiving daemon has nobody registered, and the reply line says why and how to choose one", async () => {
      vi.stubEnv("OPENRIG_SESSION_NAME", "");
      const { exitCode, body, text } = await send();
      expect(exitCode).toBeFalsy();
      expect(body.defaultReturnRoute).toBeUndefined();
      expect(body.noDefaultReturnRoute).toBe("no person is registered");
      expect(text.split("\n").at(-1)).toBe(`↩ Sent from a plain shell, so there's no sender to reply to. No return route is attached: no person is registered. ${tail}`);
      expect(text).not.toContain("ada@external");
    });

    it("with several people and no default, says that, never that nobody is registered", async () => {
      vi.stubEnv("OPENRIG_SESSION_NAME", "");
      const reason = "several people are registered and none is the default; choose one with `rig gateway default <id>`";
      daemonHas(["bob", "cy"], { id: null, reason });
      const { exitCode, body, text } = await send();
      expect(exitCode).toBeFalsy();
      expect(body.noDefaultReturnRoute).toBe(reason);
      expect(text.split("\n").at(-1)).toBe(`↩ Sent from a plain shell, so there's no sender to reply to. No return route is attached: ${reason}. ${tail}`);
      expect(text).not.toContain("no person is registered");
    });

    it("attaches no route when the receiving daemon's lookup fails, says why, and still delivers", async () => {
      vi.stubEnv("OPENRIG_SESSION_NAME", "");
      participantsReply = { status: 503, body: { error: "human_registry_unavailable", message: "the people folder can't be read" } };
      const { exitCode, body, text } = await send();
      expect(exitCode).toBeFalsy();
      expect(body.defaultReturnRoute).toBeUndefined();
      expect(body.noDefaultReturnRoute).toBe("the receiving daemon's person lookup failed (the people folder can't be read)");
      expect(text.split("\n").at(-1)).toBe(`↩ Sent from a plain shell, so there's no sender to reply to. No return route is attached: the receiving daemon's person lookup failed (the people folder can't be read). ${tail}`);
      expect(text).not.toContain("ada@external");
      expect(text).not.toContain("no person is registered");
    });
  });

  it("P18: a resolvable seat SENDS with its attributed identity — actorSession derived from the seat env, never forged", async () => {
    vi.stubEnv("OPENRIG_SESSION_NAME", "driver@my-rig");
    vi.stubEnv("RIGGED_SESSION_NAME", "");
    const { exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello world"]);
    });
    expect(exitCode).toBeFalsy(); // sent (not refused)
    expect(lastSendBody).not.toBeNull(); // dispatch reached the wire
    expect((lastSendBody as Record<string, unknown>)["actorSession"]).toBe("driver@my-rig");
  });

  // P18 CANONICITY GUARD (rework of the A1 negative control). Two intents, split so the one that still
  // holds cannot ride on the one that no longer does:
  //   SURVIVES — NO SCATTERED FALLBACKS: the `<unknown sender>` literal is DEFINED only at its legitimate
  //     twin sites; a THIRD definition ANYWHERE in src is exactly the drift a lockstep comment cannot catch.
  //   DIES — "exactly ONCE because A1 deleted the CLI fallbacks": P18 (deletion atom) REVERSES A1. An
  //     env-less send now DELIVERS carrying the honest `<unknown sender>` marker (the daemon half delivers-
  //     and-labels the header-absent write), so the CLI RE-GAINS a SINGLE origin — sender-identity.ts,
  //     IMPORTED by send.ts + broadcast.ts (never re-declared). The literal now lives at EXACTLY TWO
  //     byte-identical twin sites: the CLI envelope origin and the daemon's pane-envelope.ts.
  // Asserted as EXACT SET MEMBERSHIP with BOTH twins NAMED — NOT a count/upper bound. A 3rd file fails BY
  // NAME (the offender is printed), and a MISSING twin fails too. cwd-INDEPENDENT: repoRoot is derived from
  // THIS file's own location (walk up to the packages root), never process.cwd() — so the guard is correct
  // whether vitest runs from packages/cli or the repo root.
  it("P18 canonicity: '<unknown sender>' is DEFINED at EXACTLY the two named twin sites — a third fails BY NAME", () => {
    const findRepoRoot = (start: string): string => {
      let dir = start;
      for (let i = 0; i < 25; i++) {
        if (
          fs.existsSync(path.join(dir, "packages", "cli", "src")) &&
          fs.existsSync(path.join(dir, "packages", "daemon", "src"))
        ) return dir;
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
      throw new Error(`repo root (with packages/cli/src + packages/daemon/src) not found upward from ${start}`);
    };
    const repoRoot = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));
    const packagesDir = path.join(repoRoot, "packages");
    const LITERAL = '"<unknown sender>"'; // the double-quoted string-literal token (a definition, not prose)

    // The two legitimate twin definition sites, NAMED (byte-identical envelope twins):
    const EXPECTED_TWINS = [
      "packages/cli/src/sender-identity.ts",       // the SOLE CLI origin — send.ts + broadcast.ts IMPORT it
      "packages/daemon/src/lib/pane-envelope.ts",  // the daemon origin — wrapPaneEnvelope + non-refusable nudge
    ].sort();

    const srcFiles: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "test") continue;
          walk(full);
        } else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts") && full.includes(`${path.sep}src${path.sep}`)) {
          srcFiles.push(full);
        }
      }
    };
    for (const pkg of fs.readdirSync(packagesDir)) {
      const srcDir = path.join(packagesDir, pkg, "src");
      if (fs.existsSync(srcDir)) walk(srcDir);
    }

    const hits: string[] = [];
    for (const file of srcFiles) {
      const rel = path.relative(repoRoot, file).split(path.sep).join("/"); // normalized, forward-slash
      const lines = fs.readFileSync(file, "utf8").split("\n");
      lines.forEach((line, i) => {
        const trimmed = line.trim();
        // Skip comment lines (line comments, JSDoc/block-comment bodies) — prose mentions don't count.
        if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) return;
        if (line.includes(LITERAL)) hits.push(`${rel}:${i + 1}`);
      });
    }

    // (1) EXACT SET of files that DEFINE the literal — a 3rd file (or a missing twin) fails BY NAME.
    const filesWithDef = [...new Set(hits.map((h) => h.slice(0, h.lastIndexOf(":"))))].sort();
    expect(
      filesWithDef,
      `expected '<unknown sender>' DEFINED at EXACTLY: ${EXPECTED_TWINS.join(", ")} — found definitions: ${hits.join(", ") || "(none)"}`,
    ).toEqual(EXPECTED_TWINS);

    // (2) exactly ONE definition PER TWIN (not two literals hiding in one named file).
    for (const twin of EXPECTED_TWINS) {
      const perTwin = hits.filter((h) => h.startsWith(`${twin}:`));
      expect(perTwin.length, `expected exactly ONE definition in ${twin}, found ${perTwin.length}: ${perTwin.join(", ")}`).toBe(1);
    }
  });

  it("send with 409 mid-work prints error and exits non-zero", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "busy-session", "hello"]);
    });
    expect(logs.join("\n")).toContain("mid-task");
    expect(logs.join("\n")).not.toContain("UNCONFIRMED");
    expect(exitCode).toBe(1);
  });

  it.each([false, true])("waits for a slow successful send without repeating it (json=%s)", { timeout: 15_000 }, async (json) => {
    const { stdout, stderr, exitCode } = await captureChannels(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "slow-session", "hello", ...(json ? ["--json"] : [])]);
    });
    expect(sendBodies).toHaveLength(1);
    expect(exitCode).toBeUndefined();
    expect(stderr).toEqual([]);
    if (json) expect(JSON.parse(stdout[0])).toMatchObject({ ok: true, sessionName: "slow-session" });
    else expect(stdout).toContain("Sent to slow-session");
  });

  it("gives a local fan-out the send response budget", async () => {
    const post = vi.fn().mockResolvedValue({ status: 200, data: { total: 1, sent: 1, failed: 0, results: [] } });
    await captureLogs(() => makeCmd(runningDeps(port, () => ({ post } as unknown as DaemonClient)))
      .parseAsync(["node", "rig", "send", "--to", "a@r", "hello"]).then(() => {}));
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][2]).toMatchObject({ timeoutMs: 60_000 });
  });

  it.each([false, true])("losing the response after acceptance is unconfirmed (json=%s), with no resend", async (json) => {
    const { stdout, stderr, exitCode } = await captureChannels(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "lost-response-session", "hello", ...(json ? ["--json"] : [])]);
    });
    expect(exitCode).toBe(1);
    expect(sendBodies).toHaveLength(1);
    expect(sendBodies[0]).toMatchObject({ session: "lost-response-session", exactText: "hello" });
    const output = json ? JSON.parse(stdout[0]).error : { consequence: stderr[1], action: stderr[2] };
    expect(output.consequence).toContain("Delivery UNCONFIRMED");
    expect(output.action).toContain("duplicate");
    expect(output.action).toContain("off-screen");
    expect(output.action).toContain("does not prove non-delivery");
    expect([...stdout, ...stderr].join("\n")).not.toMatch(/was not sent|Sent to/);
    if (json) { expect(stdout).toHaveLength(1); expect(stderr).toEqual([]); }
    else expect(stdout).toEqual([]);
  });

  describe.each([false, true])("uncertain local connection errors (fan-out=%s)", (fanOut) => {
    it.each([
      ["timeout", () => new DaemonTimeoutError("Request timed out after 5000ms")],
      ["reset", () => new DaemonConnectionError("fetch failed", "ECONNRESET")],
      ["unknown cause", () => new DaemonConnectionError("fetch failed")],
    ] as const)("%s reports uncertainty in human and JSON output without retry", async (_name, failure) => {
      for (const json of [false, true]) {
        const post = vi.fn().mockRejectedValue(failure());
        const deps = runningDeps(port, () => ({ post } as unknown as DaemonClient));
        const args = fanOut ? ["--to", "dev-impl@my-rig", "hello"] : ["dev-impl@my-rig", "hello"];
        const { stdout, stderr, exitCode } = await captureChannels(async () => {
          await makeCmd(deps).parseAsync(["node", "rig", "send", ...args, ...(json ? ["--json"] : [])]);
        });
        expect(exitCode).toBe(1);
        expect(post).toHaveBeenCalledTimes(1);
        expect(post.mock.calls[0]?.[0]).toBe(fanOut ? "/api/transport/broadcast" : "/api/transport/send");
        const output = json ? JSON.parse(stdout[0]).error : { consequence: stderr[1], action: stderr[2] };
        expect(output.consequence).toContain("Delivery UNCONFIRMED");
        expect(output.action).toContain("duplicate");
        expect([...stdout, ...stderr].join("\n")).not.toMatch(/was not sent|Sent to/);
        if (json) { expect(stdout).toHaveLength(1); expect(stderr).toEqual([]); }
        else expect(stdout).toEqual([]);
      }
    });
  });

  // OPR.0.4.3.28 correction — an unknown-telemetry send PROCEEDS and PRINTS the advisory on
  // human output (not only in --json).
  it("prints the input-request notice beside the send's own result", async () => {
    const sent = await captureLogs(async () => { await makeCmd().parseAsync(["node", "rig", "send", "request-seat", "hello"]); });
    expect(sent.logs.join("\n")).toContain("Sent to request-seat\nNotice: request-seat's main session made a permission or elicitation request (as recorded). That doesn't establish that a dialog is open.");
  });

  it("prints the managed compaction notice beside the send's own result, sent or failed", async () => {
    const sent = await captureLogs(async () => { await makeCmd().parseAsync(["node", "rig", "send", "restoring-seat", "hello"]); });
    expect(sent.logs.join("\n")).toContain("Sent to restoring-seat\nNotice: restoring-seat was mid-restore (as recorded). This doesn't mean the restore has finished.");
    const failed = await captureLogs(async () => { await makeCmd().parseAsync(["node", "rig", "send", "restoring-failed", "hello"]); });
    expect(failed.logs.join("\n")).toContain("paste failed");
    expect(failed.logs.join("\n")).toContain("Notice: restoring-seat was mid-restore");
    expect(failed.logs.join("\n")).not.toContain("Sent to");
    expect(failed.exitCode).toBe(2);
  });

  it("prints the usage-limit record beside a delivered send's own result", async () => {
    const sent = await captureLogs(async () => { await makeCmd().parseAsync(["node", "rig", "send", "limited-seat", "hello"]); });
    expect(sent.logs.join("\n")).toContain("Sent to limited-seat\nNotice: limited-seat was at its usage limit when this send started.");
    expect(sent.exitCode ?? 0).toBe(0);
  });

  it("prints the Advisory on an unknown-proceed send (human output)", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "unknown-advisory", "hello"]);
    });
    const output = logs.join("\n");
    expect(output).toContain("Sent to unknown-advisory");
    expect(output).toContain("Advisory:");
    expect(output).toContain("daemon-ingest link DOWN");
    expect(exitCode).toBeUndefined();
  });

  it("shows the no-route advisory as the daemon gave it, and keeps the unconfirmed submission as it is", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "team-unrouted", "Build the login page"]);
    });
    const output = logs.join("\n");
    expect(output).toContain("Typed into team-unrouted, unconfirmed");
    expect(output).not.toContain("Sent to team-unrouted");
    expect(output).toContain("Advisory: This message carries no sender identity");
    expect(output).toContain("rig queue create --destination team-unrouted --return-route auto");
    expect(exitCode).toBeUndefined();
    const json = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "team-unrouted", "Build the login page", "--json"]);
    });
    const parsed = JSON.parse(json.logs.join("\n"));
    expect(parsed.submission).toBe("unconfirmed");
    expect(parsed.warning).toContain("--return-route auto");
  });

  it("carries the advisory as `warning` in --json output", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "unknown-advisory", "hello", "--json"]);
    });
    const parsed = JSON.parse(logs.join("\n"));
    expect(parsed.warning).toContain("daemon-ingest link DOWN");
  });

  // OPR.99.0.6.3 — honest delivery-outcome vocabulary; legacy Verified: line preserved.
  it("verify confirmed prints Delivery: delivered AND the legacy Verified: yes", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "verified-session", "hello", "--verify"]);
    });
    const output = logs.join("\n");
    expect(output).toContain("Sent to verified-session");
    expect(output).toContain("Verified: yes");
    expect(output).toContain("Delivery: delivered");
  });

  it("verify redraw-race prints Delivery: rendered-unconfirmed (landed, with capture guidance) AND legacy Verified: no", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "racy-session", "hello", "--verify"]);
    });
    const output = logs.join("\n");
    expect(output).toContain("Sent to racy-session");
    expect(output).toContain("Verified: no");
    expect(output).toContain("Delivery: rendered-unconfirmed");
    expect(output).toContain("landed");
    expect(output).toContain("rig capture racy-session");
    // The middle is NOT dressed as failure: exit stays clean.
    expect(exitCode).toBeUndefined();
  });

  it("verify genuine transport failure stays an error path, distinct from the middle (discriminator)", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "dead-session", "hello", "--verify"]);
    });
    const output = logs.join("\n");
    // HTTP 502 -> error branch; no success lines, exit non-zero.
    expect(output).not.toContain("Sent to dead-session");
    expect(output).not.toContain("Delivery: rendered-unconfirmed");
    expect(output).toContain("not submitted");
    expect(exitCode).toBe(2);
  });

  it("verify --json passes the additive outcome field through", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "racy-session", "hello", "--verify", "--json"]);
    });
    const parsed = JSON.parse(logs.join("\n"));
    expect(parsed.verified).toBe(false);
    expect(parsed.outcome).toBe("rendered-unconfirmed");
  });

  it("send --json prints raw JSON", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello", "--json"]);
    });
    const parsed = JSON.parse(logs.join("\n"));
    expect(parsed.ok).toBe(true);
    expect(parsed.sessionName).toBe("dev-impl@my-rig");
  });

  it("send --wait-for-idle posts waitForIdleMs and extends request timeout", async () => {
    const postFn = vi.fn(async () => ({
      status: 200,
      data: { ok: true, sessionName: "dev-impl@my-rig" },
    }));
    const deps = runningDeps(port, () => ({ post: postFn } as unknown as DaemonClient));
    const { logs } = await captureLogs(async () => {
      await makeCmd(deps).parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello", "--wait-for-idle", "30", "--json"]);
    });
    const parsed = JSON.parse(logs.join("\n"));
    expect(parsed.ok).toBe(true);
    expect(postFn).toHaveBeenCalledWith(
      "/api/transport/send",
      expect.objectContaining({
        session: "dev-impl@my-rig",
        text: expect.stringContaining("hello"),
        waitForIdleMs: 30000,
      }),
      { timeoutMs: 90000 },
    );
    const sentText = postFn.mock.calls[0]?.[1] as { text: string } | undefined;
    expect(sentText?.text).toContain("To: dev-impl@my-rig");
    expect(sentText?.text).toContain("---\nhello\n---");
    expect(sentText?.text).toContain('↩ Reply: rig send');
  });

  // Node's fetch gives up on a response that hasn't started within 300 s, and a waiting send answers only when its wait
  // ends. A longer wait is still one request, so the daemon keeps one deadline and one binding to the seat's occupant.
  it("send --wait-for-idle over 300 s whose answer is cut off after the headers never reads as not sent", async () => {
    let sends = 0;
    const cut = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        if (req.method !== "POST" || req.url !== "/api/transport/send") { res.writeHead(404).end(); return; }
        // The daemon delivered and answered, then the connection dropped partway through the body.
        sends += 1;
        res.writeHead(200, { "Content-Type": "application/json", "Content-Length": "64" });
        res.write('{"ok":true,"sent":tr');
        setTimeout(() => res.socket?.destroy(), 20);
      });
    });
    await new Promise<void>((resolve) => { cut.listen(0, "127.0.0.1", resolve); });
    try {
      let thrown: unknown;
      const { logs } = await captureLogs(async () => {
        await makeCmd(runningDeps((cut.address() as { port: number }).port))
          .parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello", "--wait-for-idle", "400"]).catch((err: unknown) => { thrown = err; });
      });
      expect(sends).toBe(1);
      expect(thrown).toBeInstanceOf(DaemonResponseError);
      expect((thrown as DaemonResponseError).status).toBe(200);
      expect(logs.join("\n")).not.toContain("The message was not sent.");
    } finally {
      cut.closeAllConnections();
      cut.close();
    }
  });

  it("send --wait-for-idle longer than 300 s is one request carrying the whole wait, and the daemon's answer as it came", async () => {
    const postFn = vi.fn().mockResolvedValueOnce({ status: 409, data: { ok: false, sessionName: "dev-impl@my-rig", reason: "wait_for_idle_timeout",
      sent: false, waitedMs: 600000, error: "Target was still busy (running) when the 600000ms wait ended (8 checks). No text was sent." } });
    const deps = runningDeps(port, () => ({ post: postFn } as unknown as DaemonClient));
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd(deps).parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello", "--wait-for-idle", "600"]);
    });
    expect(postFn.mock.calls.map((call) => [(call[1] as { waitForIdleMs: number }).waitForIdleMs, call[2]])).toEqual([[600000, { timeoutMs: 660000 }]]);
    expect(logs.join("\n")).toContain("when the 600000ms wait ended (8 checks). No text was sent.");
    expect(logs.join("\n")).not.toMatch(/did not respond|consecutive/i);
    expect(exitCode).toBe(1);
  });

  it("send without wait-for-idle uses the 60 s response budget", async () => {
    const postFn = vi.fn(async () => ({
      status: 200,
      data: { ok: true, sessionName: "dev-impl@my-rig" },
    }));
    const deps = runningDeps(port, () => ({ post: postFn } as unknown as DaemonClient));
    await captureLogs(async () => {
      await makeCmd(deps).parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello"]);
    });
    expect(postFn.mock.calls[0]?.[2]).toEqual({ timeoutMs: 60_000 });
  });

  // Slice-03 Atom 6b — --context delivery flag.
  it("send --context resolves a ref to its whole content and sends it (single-seat local)", async () => {
    const posts: Array<{ path: string; body: Record<string, unknown> }> = [];
    const gets: string[] = [];
    const client = {
      get: async (path: string) => { gets.push(path); return { status: 200, data: { ref: "packs/brief", text: "BRIEF-CONTENT", bytes: 13, missingFiles: [] } }; },
      post: async (path: string, body: unknown) => { posts.push({ path, body: body as Record<string, unknown> }); return { status: 200, data: { ok: true, sessionName: "dev@rig" } }; },
    } as unknown as DaemonClient;
    const { exitCode } = await captureChannels(async () => {
      await makeCmd(runningDeps(port, () => client)).parseAsync(["node", "rig", "send", "dev@rig", "--context", "packs/brief", "--raw"]);
    });
    expect(exitCode).toBeUndefined();
    expect(gets.some((g) => g.includes("/api/context-packs/library/by-ref/pieces?ref=") && g.includes(encodeURIComponent("packs/brief")))).toBe(true);
    expect(posts).toHaveLength(1);
    expect(posts[0]!.body["session"]).toBe("dev@rig");
    expect(posts[0]!.body["text"]).toBe("BRIEF-CONTENT"); // --raw → no From/To envelope
  });

  it("send --context ABORTS (no send) when the pack has a missing/unreadable member", async () => {
    const posts: unknown[] = [];
    const client = {
      get: async () => ({ status: 200, data: { ref: "packs/broken", text: "X", bytes: 1, missingFiles: [{ path: "gone.md" }] } }),
      post: async (_p: string, b: unknown) => { posts.push(b); return { status: 200, data: {} }; },
    } as unknown as DaemonClient;
    const { stderr, exitCode } = await captureChannels(async () => {
      await makeCmd(runningDeps(port, () => client)).parseAsync(["node", "rig", "send", "dev@rig", "--context", "packs/broken", "--raw"]);
    });
    expect(exitCode).toBe(1);
    expect(posts).toEqual([]); // no partial context ever sent
    expect(stderr.join("\n")).toMatch(/gone\.md/);
  });

  it("send rejects invalid wait-for-idle values before contacting daemon", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello", "--wait-for-idle", "0"]);
    });
    expect(logs.join("\n")).toContain("positive number");
    expect(exitCode).toBe(1);
    expect(lastSendBody).toBeNull();
  });

  it("send rejects wait-for-idle with force before contacting daemon", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello", "--wait-for-idle", "30", "--force"]);
    });
    expect(logs.join("\n")).toContain("cannot be combined");
    expect(exitCode).toBe(1);
    expect(lastSendBody).toBeNull();
  });

  // OPR.0.4.1.10 — --raw sends exact text with NO messaging envelope (still guarded server-side).
  it("send --raw posts the exact text without the From/To envelope", async () => {
    await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "/compact", "--raw"]);
    });
    expect(lastSendBody?.text).toBe("/compact");
    expect(String(lastSendBody?.text)).not.toContain("To: dev-impl@my-rig");
    expect(String(lastSendBody?.text)).not.toContain("↩ Reply");
  });

  it("default send (no --raw) wraps the From/To messaging envelope", async () => {
    await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello"]);
    });
    expect(String(lastSendBody?.text)).toContain("To: dev-impl@my-rig");
    expect(String(lastSendBody?.text)).toContain("---\nhello\n---");
  });

  // P21 I4 (specimen-5 security fix, REVERSES ba41fea2): --from is DEPRECATED + IGNORED. The rendered
  // From: and the actorSession DERIVE from the transport identity ($OPENRIG_SESSION_NAME, stamped as
  // X-OpenRig-Session), NEVER a caller-supplied --from string (the forgeable "From: pm-lead" surface the
  // live incident acted upon). A forged --from must not appear anywhere in the outbound envelope.
  it("send --from <origin> is IGNORED — From:/actor derive from the ambient transport identity, not --from", async () => {
    vi.stubEnv("OPENRIG_SESSION_NAME", "seat@my-rig");
    vi.stubEnv("RIGGED_SESSION_NAME", "");
    try {
      await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello", "--from", "orch-lead@rig-a"]);
      });
      expect(String(lastSendBody?.text)).toContain("From: seat@my-rig");
      expect(String(lastSendBody?.text)).not.toContain("orch-lead@rig-a"); // the forged origin never renders
      expect(lastSendBody?.actorSession).toBe("seat@my-rig");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("send --urgent marks the message urgent; without it nothing is marked", async () => {
    await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "the build is red", "--urgent"]);
    });
    expect(lastSendBody?.urgent).toBe(true);
    await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "routine"]);
    });
    expect("urgent" in (lastSendBody ?? {})).toBe(false);
  });

  it("send --urgent --dangerously-interact posts the exact answer with both marks; the daemon keeps the label out of the keys", async () => {
    await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "1", "--dangerously-interact", "--reason", "pick 1", "--urgent"]);
    });
    expect(lastSendBody).toMatchObject({ text: "1", dangerouslyInteract: true, urgent: true });
  });

  it("send --dangerously-interact --reason posts the override fields with raw (exact) text", async () => {
    await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "1", "--dangerously-interact", "--reason", "unblock stuck prompt"]);
    });
    expect(lastSendBody?.dangerouslyInteract).toBe(true);
    expect(lastSendBody?.reason).toBe("unblock stuck prompt");
    expect(lastSendBody?.text).toBe("1"); // implies --raw: no envelope
    expect("actorSession" in (lastSendBody ?? {})).toBe(true);
  });

  it("explicit unchecked interaction is forwarded, and cannot be used as an ordinary send", async () => {
    const args = ["node", "rig", "send", "dev-impl@my-rig", "1", "--type-without-checking"];
    expect((await captureLogs(() => makeCmd().parseAsync(args).then(() => {}))).exitCode).toBe(1);
    expect(lastSendBody).toBeNull();
    await captureLogs(() => makeCmd().parseAsync([...args, "--dangerously-interact", "--reason", "deliberate input"]).then(() => {}));
    expect(lastSendBody).toMatchObject({ dangerouslyInteract: true, typeWithoutChecking: true, text: "1" });
  });

  it("shows typed input separately from suggestions to the caller, escaping control bytes", async () => {
    const existingInput = { classification: "typed_or_pasted", rows: ["私の下書き😀\n\u001b[31m"], suggestionRows: ["suggested next"],
      cursor: { x: 3, y: 2, width: 120, height: 40 }, fullContentsVisible: false };
    const post = vi.fn(async () => ({ status: 409, data: { ok: false, existingInput, error: "Nothing typed. Deliberately clear, then retry." } }));
    const result = await captureChannels(() => makeCmd(runningDeps(port, () => ({ post } as unknown as DaemonClient)))
      .parseAsync(["node", "rig", "send", "dev-impl@my-rig", "1", "--dangerously-interact", "--reason", "inspect"]).then(() => {}));
    expect(result.exitCode).toBe(1);
    expect(result.stderr.join("\n")).toContain("typed or pasted; author unknown");
    expect(result.stderr.join("\n")).toContain(JSON.stringify(existingInput.rows));
    expect(result.stderr.join("\n")).toContain("Suggestion rows (display only)");
    expect(result.stderr.join("\n")).not.toContain("\u001b");
    expect(post).toHaveBeenCalledTimes(1); // No retry and no capture text sent back to the seat.
    expect(JSON.stringify(post.mock.calls)).not.toContain("suggested next");
  });

  it("send --dangerously-interact without --reason is rejected before contacting the daemon", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "1", "--dangerously-interact"]);
    });
    expect(logs.join("\n")).toContain("requires --reason");
    expect(exitCode).toBe(1);
    expect(lastSendBody).toBeNull();
  });

  it("send --dangerously-interact + --wait-for-idle is rejected before contacting the daemon", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "1", "--dangerously-interact", "--reason", "x", "--wait-for-idle", "30"]);
    });
    expect(logs.join("\n")).toContain("cannot be combined with --wait-for-idle");
    expect(exitCode).toBe(1);
    expect(lastSendBody).toBeNull();
  });

  // OPR.0.4.1.10 — cross-host argv must forward the new flags so the remote rig applies the same guard.
  it("send --host forwards --raw/--dangerously-interact/--reason in the reconstructed remote argv", async () => {
    let captured: readonly string[] | null = null;
    const deps: SendDeps = {
      ...runningDeps(port),
      hostRegistryLoader: () => ({ ok: true, registry: { hosts: [{ id: "vm-test", transport: "ssh", target: "vm.local" }] } }),
      crossHostRun: async (_host, argv) => { captured = argv; return { ok: true, stdout: "remote ok", stderr: "" }; },
    };
    await captureLogs(async () => {
      await makeCmd(deps).parseAsync(["node", "rig", "send", "dev-impl@my-rig", "1", "--host", "vm-test", "--raw", "--dangerously-interact", "--type-without-checking", "--reason", "why now"]);
    });
    expect(captured).not.toBeNull();
    const argv = captured as unknown as string[];
    expect(argv).toContain("--raw");
    expect(argv).toContain("--dangerously-interact");
    expect(argv).toContain("--type-without-checking");
    const ri = argv.indexOf("--reason");
    expect(ri).toBeGreaterThan(-1);
    expect(argv[ri + 1]).toBe("why now");
  });


  // Over SSH the remote `rig send` makes the request, and its receipt is printed back on this host: it's told so.
  it("send --host over ssh asks the remote rig send to say the send came from another host", async () => {
    let options: { fromAnotherHost?: boolean } | undefined;
    const deps: SendDeps = {
      ...runningDeps(port),
      hostRegistryLoader: () => ({ ok: true, registry: { hosts: [{ id: "vm-test", transport: "ssh", target: "vm.local" }] } }),
      crossHostRun: async (_host, _argv, opts) => { options = opts; return { ok: true, stdout: "remote ok", stderr: "" }; },
    };
    await captureLogs(async () => {
      await makeCmd(deps).parseAsync(["node", "rig", "send", "dev-impl@my-rig", "Build the login page", "--host", "vm-test"]);
    });
    expect(options?.fromAnotherHost).toBe(true);
  });

  it("a send run with OPENRIG_SEND_FROM_ANOTHER_HOST=1 says so in its request; without it, the request is as before", async () => {
    try {
      vi.stubEnv("OPENRIG_SEND_FROM_ANOTHER_HOST", "1");
      await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "send", "team-unrouted", "Build the login page"]);
      });
      expect(lastSendBody?.["fromAnotherHost"]).toBe(true);
      vi.stubEnv("OPENRIG_SEND_FROM_ANOTHER_HOST", "");
      lastSendBody = null;
      await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "send", "team-unrouted", "Build the login page"]);
      });
      expect(lastSendBody).not.toBeNull();
      expect(lastSendBody).not.toHaveProperty("fromAnotherHost");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("send --host over ssh forwards --urgent, so the remote seat's level sees the mark", async () => {
    let captured: readonly string[] | null = null;
    const deps: SendDeps = {
      ...runningDeps(port),
      hostRegistryLoader: () => ({ ok: true, registry: { hosts: [{ id: "vm-test", transport: "ssh", target: "vm.local" }] } }),
      crossHostRun: async (_host, argv) => { captured = argv; return { ok: true, stdout: "remote ok", stderr: "" }; },
    };
    await captureLogs(async () => {
      await makeCmd(deps).parseAsync(["node", "rig", "send", "dev-impl@my-rig", "the build is red", "--host", "vm-test", "--urgent"]);
    });
    expect(captured).toContain("--urgent");
  });

  it.each(["\r", "\x1b", "\t", " "])("preserves an explicit interaction byte in SSH argv (%#)", async answer => {
    let captured: readonly string[] = [];
    const deps: SendDeps = { ...runningDeps(port),
      hostRegistryLoader: () => ({ ok: true, registry: { hosts: [{ id: "vm-test", transport: "ssh", target: "vm.local" }] } }),
      crossHostRun: async (_host, argv) => { captured = argv; return { ok: true, stdout: "remote ok", stderr: "" }; } };
    const result = await captureLogs(async () => {
      await makeCmd(deps).parseAsync(["node", "rig", "send", "dev-impl@my-rig", answer,
        "--host", "vm-test", "--dangerously-interact", "--reason", "explicit key"]);
    });
    expect(result.exitCode).toBeFalsy();
    expect(captured.slice(0, 2)).toEqual(["rig", "send"]);
    expect(captured.slice(-3)).toEqual(["--", "dev-impl@my-rig", answer]);
    expect(captured).toContain("--dangerously-interact");
    expect(captured[captured.indexOf("--reason") + 1]).toBe("explicit key");
  });

  it.each(["\r", "\t", " "])("--raw alone retains whitespace refusal (%#)", async answer => {
    const result = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", answer, "--raw"]);
    });
    expect(result.exitCode).toBe(1);
    expect(lastSendBody).toBeNull();
  });

  // Slice-03 Atom 6b QA fix — the agent@rig@host SUGAR host folds in AFTER the
  // early --context guard, so --context must be re-rejected after the fold: it
  // must NEVER reach the cross-host argv (which would ship literal null with no
  // message, or silently drop the context with one). Both forms pinned.
  it("send --context rejects the agent@rig@host sugar cross-host form (NO message) — never reaches remote argv", async () => {
    let captured: readonly string[] | null = null;
    const deps: SendDeps = {
      ...runningDeps(port),
      hostRegistryLoader: () => ({ ok: true, registry: { hosts: [{ id: "vm-test", transport: "ssh", target: "vm.local" }] } }),
      crossHostRun: async (_host, argv) => { captured = argv; return { ok: true, stdout: "", stderr: "" }; },
    };
    const { stderr, exitCode } = await captureChannels(async () => {
      await makeCmd(deps).parseAsync(["node", "rig", "send", "dev-impl@my-rig@vm-test", "--context", "packs/x"]);
    });
    expect(exitCode).toBe(1);
    expect(captured).toBeNull(); // never reached cross-host → no null shipped
    expect(stderr.join("\n")).toMatch(/--host|agent@rig@host/);
  });

  it("send --context rejects the sugar cross-host form (WITH message) — context not silently dropped", async () => {
    let captured: readonly string[] | null = null;
    const deps: SendDeps = {
      ...runningDeps(port),
      hostRegistryLoader: () => ({ ok: true, registry: { hosts: [{ id: "vm-test", transport: "ssh", target: "vm.local" }] } }),
      crossHostRun: async (_host, argv) => { captured = argv; return { ok: true, stdout: "", stderr: "" }; },
    };
    const { exitCode } = await captureChannels(async () => {
      await makeCmd(deps).parseAsync(["node", "rig", "send", "dev-impl@my-rig@vm-test", "msg", "--context", "packs/x"]);
    });
    expect(exitCode).toBe(1);
    expect(captured).toBeNull(); // rejected before cross-host → context never dropped
  });

  // OPR.0.4.3.30 — `rig send` fan-out targeting (--to / --pod / --rig).
  it("send --to a,b fans out to /broadcast with a sessions list and prints per-recipient summary", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "--to", "dev-impl@my-rig,dev-qa@my-rig", "hello team"]);
    });
    expect(lastSendBody).toBeNull(); // NOT the single-seat path
    expect(lastBroadcastBody?.sessions).toEqual(["dev-impl@my-rig", "dev-qa@my-rig"]);
    expect(lastBroadcastBody?.text).toBe("hello team"); // bare — daemon wraps per recipient
    const output = logs.join("\n");
    expect(output).toContain("dev-impl@my-rig: sent");
    expect(output).toContain("dev-qa@my-rig: sent");
    expect(output).toContain("2/2 delivered");
    expect(exitCode).toBeUndefined();
  });

  it("send fan-out refuses whitespace-only content before broadcast transport", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "--to", "dev-impl@my-rig", " \t"]);
    });
    expect(exitCode).toBe(1);
    expect(lastBroadcastBody).toBeNull();
    expect(logs.join("\n")).toMatch(/empty or whitespace-only/i);
  });

  it("send --to accepts repetition (--to a --to b) and sets the daemon-side envelopeSender", async () => {
    await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "--to", "dev-impl@my-rig", "--to", "dev-qa@my-rig", "hi"]);
    });
    expect(lastBroadcastBody?.sessions).toEqual(["dev-impl@my-rig", "dev-qa@my-rig"]);
    // Non-raw fan-out: the daemon wraps per recipient, so the CLI passes a sender + BARE text.
    expect(typeof lastBroadcastBody?.envelopeSender).toBe("string");
    expect(String(lastBroadcastBody?.text)).not.toContain("To:");
  });

  it("send --pod posts a pod target to /broadcast", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "--pod", "dev", "pod message"]);
    });
    expect(lastBroadcastBody?.pod).toBe("dev");
    expect(lastBroadcastBody?.text).toBe("pod message");
    expect(logs.join("\n")).toContain("2/2 delivered");
  });

  it("send --rig posts a rig target to /broadcast", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "--rig", "my-rig", "rig message"]);
    });
    expect(lastBroadcastBody?.rig).toBe("my-rig");
    expect(logs.join("\n")).toContain("2/2 delivered");
  });

  it("fan-out with one recipient failing prints which failed, the summary, and exits nonzero", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "--to", "seat-a@my-rig,seat-b@my-rig", "partial"]);
    });
    const output = logs.join("\n");
    expect(output).toContain("seat-a@my-rig: sent");
    expect(output).toContain("seat-b@my-rig: FAILED — target needs input");
    expect(output).toContain("1/2 delivered");
    expect(exitCode).toBe(1);
  });

  // ── S3 (OPR.0.5.4.6) — delivery honesty: "sent" must mean CONSUMED, never
  // merely typed. RED-first proof assets at proof-item altitude (the lock may
  // refine wording; the OUTCOMES asserted here are the locked contract):
  // staged-vs-consumed is discriminated by PANE EFFECT (the walk pattern
  // generalized), the staged report names its evidence, and the remedy is the
  // single submit path — never a blind re-send.
  describe("S3 — delivery honesty (OPR.0.5.4.6): staged-vs-consumed by pane effect", () => {
    it("PROOF-1: a send whose text sits AT the prompt is reported STAGED — by pane effect, not the transport's verified:true", async () => {
      const { logs } = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "send", "staged-session", "hello there", "--verify"]);
      });
      const output = logs.join("\n");
      // RED at current bytes: the transport's false "delivered" is echoed as
      // "Verified: yes" and no staged report exists.
      expect(output).toMatch(/staged/i);
      expect(output).toMatch(/not (yet )?consumed|not submitted|still at the prompt/i);
    });

    it("PROOF-1b: a `»` Codex 0.153 prompt is staged evidence through the shared glyph set", async () => {
      const { logs } = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "send", "codex153-session", "hello there", "--verify"]);
      });
      const output = logs.join("\n");
      expect(output).toMatch(/staged/i);
    });

    it("PROOF-2: a genuinely consumed send verifies positively and is NEVER reported staged", async () => {
      const { logs } = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "send", "consumed-session", "hello there", "--verify"]);
      });
      const output = logs.join("\n");
      expect(output).not.toMatch(/staged/i);
      expect(output).toContain("Verified: yes");
    });

    it("PROOF-3: the staged remedy is the single submit path — exactly one plain-text send, no blind re-send suggested or performed", async () => {
      const { logs } = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "send", "staged-session", "hello there", "--verify"]);
      });
      const output = logs.join("\n");
      // exactly ONE plain-text delivery of these bytes ever hits the wire
      // (the non-raw send envelopes the payload, so match by containment; the
      // submit-path request carries NO text at all)
      const plainSends = sendBodies.filter((b) => !b["submitOnly"] && String(b["text"] ?? "").includes("hello there"));
      expect(plainSends).toHaveLength(1);
      const submits = sendBodies.filter((b) => b["submitOnly"]);
      expect(submits.length).toBeLessThanOrEqual(1); // one guarded Enter, never more
      for (const s of submits) expect(s["text"] ?? "").toBeFalsy(); // the submit path types nothing
      // the report points at the submit path, never a re-send
      expect(output).toMatch(/submit|Enter/i);
      expect(output).not.toMatch(/re-?send|send again/i);
    });

    // Only the CLI's request is checked here: with a lone counted label on screen, the real daemon answers staged_mismatch
    // and presses nothing, as for `+N lines`.
    it("requests one guarded Enter for the singular [Pasted text #N +1 line] label of its own two-line message (#2429)", async () => {
      await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "send", "singular-paste-session", "first line\nsecond line", "--raw", "--verify"]);
      });
      expect(sendBodies.filter((b) => b["submitOnly"])).toHaveLength(1);
      expect(sendBodies.filter((b) => !b["submitOnly"])).toHaveLength(1);
    });

    // ── Wave-1 fix round 1 (r2 BLOCKING row 91b29490) ──
    it("F3: a stale pasted-text placeholder in SCROLLBACK is NOT staged evidence — no staged report, no guarded submit fired", async () => {
      const { logs } = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "send", "stale-scroll-session", "hello there", "--verify"]);
      });
      const output = logs.join("\n");
      expect(output).not.toMatch(/staged/i);
      // and the submit path must never fire on history
      expect(sendBodies.filter((b) => b["submitOnly"])).toHaveLength(0);
      expect(output).toContain("Verified: yes"); // the transport verdict stands
    });

    it("F2: --json with --verify carries the effect classification in the envelope (staged case)", async () => {
      const { logs, exitCode } = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "send", "staged-session", "hello there", "--verify", "--json"]);
      });
      const envelope = JSON.parse(logs.find((l) => l.trim().startsWith("{")) ?? "{}") as Record<string, unknown>;
      const effect = envelope["effectCheck"] as Record<string, unknown> | undefined;
      expect(effect).toBeDefined();
      expect(effect!["state"]).toBe("staged");
      expect(exitCode).toBe(1); // staged-not-cleared is not a silent success in JSON either
    });

    it("F2: fan-out with --verify reports per-recipient effect — staged named, consumed never claimed staged", async () => {
      const { logs } = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "send", "--to", "staged-session,consumed-session", "hello there", "--verify"]);
      });
      // Strip the seat NAMES before matching, so "staged-session: sent" can
      // never satisfy the staged-effect assertion by its name alone (the
      // pre-fix strawman this test's first RED run caught).
      const scrub = (l: string) => l.replace(/staged-session|consumed-session/g, "SEAT");
      const lines = logs.join("\n").split("\n");
      const stagedEffectLines = lines.filter((l) => l.includes("staged-session") && /staged/i.test(scrub(l)));
      expect(stagedEffectLines.length).toBeGreaterThan(0); // RED pre-fix: no effect line exists
      const consumedEffectClaims = lines.filter((l) => l.includes("consumed-session") && /staged/i.test(scrub(l)));
      expect(consumedEffectClaims).toHaveLength(0);
    });

    // ── Wave-1 fix round 2 (r2 BLOCKING row b5ad5131; desk refinement: ONE
    // verdict per recipient, identity BEFORE placeholder attribution) ──
    it("R2-F1 human: a staged-unresolved recipient gets NO sent line and is NOT counted delivered — one verdict only", async () => {
      const { logs, exitCode } = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "send", "--to", "staged-session,consumed-session", "hello there", "--verify"]);
      });
      const lines = logs.join("\n").split("\n");
      // the false lines must be ABSENT (desk-binding): no unqualified sent, no delivered count including it
      expect(lines.some((l) => /^staged-session: sent\b/.test(l))).toBe(false);
      expect(lines.join("\n")).toContain("1/2 delivered");
      expect(lines.join("\n")).not.toContain("2/2 delivered");
      // and exactly one verdict line for the staged recipient
      expect(lines.filter((l) => l.startsWith("staged-session:"))).toHaveLength(1);
      expect(exitCode).toBe(1);
    });

    it("R2-F1 json: the same recipient can never be simultaneously delivered and staged-not-consumed in the envelope", async () => {
      const { logs } = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "send", "--to", "staged-session,consumed-session", "hello there", "--verify", "--json"]);
      });
      const envelope = JSON.parse(logs.find((l) => l.trim().startsWith("{")) ?? "{}") as Record<string, unknown>;
      const results = (envelope["results"] as Array<Record<string, unknown>>) ?? [];
      const stagedRow = results.find((r) => r["sessionName"] === "staged-session");
      expect(stagedRow).toBeDefined();
      // ONE verdict: the staged-unresolved row is not a delivery claim
      expect(stagedRow!["ok"]).toBe(false);
      expect(stagedRow!["outcome"]).toBe("staged-not-consumed");
      expect(stagedRow!["verified"]).not.toBe(true);
      // Round-3 (r2 row 00fb3a68): the AGGREGATE is derived from the classified
      // encoded outcomes — a staged-unresolved recipient is never counted sent.
      expect(envelope["sent"]).toBe(1); // RED at 57b69e405: raw transport sent:2
      expect(envelope["failed"]).toBe(1);
    });

    it("R2-F1 json single-send: a staged-unresolved envelope carries no delivered claim beside the staged effect", async () => {
      const { logs } = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "send", "staged-session", "hello there", "--verify", "--json"]);
      });
      const envelope = JSON.parse(logs.find((l) => l.trim().startsWith("{")) ?? "{}") as Record<string, unknown>;
      expect((envelope["effectCheck"] as Record<string, unknown>)["state"]).toBe("staged");
      expect(envelope["verified"]).not.toBe(true);
      expect(envelope["outcome"]).toBe("staged-not-consumed");
    });

    it("R2-F2: an unrelated size-mismatched placeholder is UNVERIFIABLE — never staged-as-this-send, never a guarded submit", async () => {
      const { logs } = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "send", "unrelated-paste-session", "hello there", "--verify"]);
      });
      const output = logs.join("\n");
      expect(output).not.toMatch(/staged, not consumed/i); // no staged-as-this-send claim
      expect(sendBodies.filter((b) => b["submitOnly"])).toHaveLength(0); // the submit path never fires on foreign content
      expect(output).toMatch(/unverifiable|not .{0,20}this send|does not match this send/i);
      expect(output).toContain("Verified: yes"); // the transport verdict stands, honestly qualified
    });
  });

  it("fan-out prints each recipient's compaction notice under that recipient's line; exit code unchanged", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "--to", "a@r,b@r,c@r,d@r", "compaction-notice"]);
    });
    const output = logs.join("\n");
    expect(output).toContain("a@r: sent\nNotice: a@r was mid-restore (as recorded). This doesn't mean the restore has finished.\nb@r: sent\n");
    expect(output).toContain("c@r: FAILED — paste failed\nNotice: c@r was mid-restore");
    expect(output).toContain("d@r: retained, not delivered; inspect with rig seat held-messages\nNotice: d@r was mid-restore");
    expect(output).toContain("2/4 delivered, 1 held");
    expect(output.match(/^Notice: /gm)).toHaveLength(3); // none for b@r
    expect(exitCode).toBe(1); // a failed recipient, as before
  });

  // One held recipient makes a send to several seats exit 1, as a held single send does. It's counted as held, not as delivered
  // or failed, the delivered recipient's send stands, and nothing is sent again (one request). Red before: exit 0.
  it.each([false, true])("a fan-out with a held recipient counts it as held and exits 1; a fully delivered one exits 0 (json=%s)", async (json) => {
    const held = await captureChannels(() => makeCmd().parseAsync(["node", "rig", "send", "--to", "a@r,b@r", "held-only", ...(json ? ["--json"] : [])]));
    expect(held.exitCode).toBe(1);
    expect(broadcastBodies).toHaveLength(1);
    expect(sendBodies).toHaveLength(0);
    if (json) {
      expect(JSON.parse(held.stdout[0]!)).toMatchObject({ total: 2, sent: 1, failed: 0, retained: 1,
        results: [{ sessionName: "a@r", ok: true, outcome: "delivered" }, { sessionName: "b@r", ok: true, outcome: "retained", sent: false, reason: "typing_guard_enabled", outboxIds: ["outbox-held-fanout"] }] });
    } else {
      expect(held.stdout).toEqual(["a@r: sent", "b@r: retained, not delivered; inspect with rig seat held-messages", "1/2 delivered, 1 held"]);
    }
    // Control: every recipient delivered still exits 0.
    const delivered = await captureChannels(() => makeCmd().parseAsync(["node", "rig", "send", "--to", "a@r,b@r", "hello both", ...(json ? ["--json"] : [])]));
    expect(delivered.exitCode ?? 0).toBe(0);
  });

  // S2 (OPR.0.5.4.3): the fan-out renderer must SURFACE an additive warning —
  // an env-less operator sees the notice, never "sent" lines alone.
  it("fan-out renderer surfaces the unknown-sender notice from the response warning", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "--to", "dev-impl@my-rig,dev-qa@my-rig", "warn-notice"]);
    });
    const output = logs.join("\n");
    expect(output).toContain("dev-impl@my-rig: sent");
    expect(output).toContain("Advisory:");
    expect(output).toMatch(/no way of knowing who sent/i);
    expect(output).toMatch(/sign/i);
  });

  it("fan-out --raw sends bare exact text with NO envelopeSender (no per-recipient wrap)", async () => {
    await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "--to", "dev-impl@my-rig,dev-qa@my-rig", "/compact", "--raw"]);
    });
    expect(lastBroadcastBody?.text).toBe("/compact");
    expect("envelopeSender" in (lastBroadcastBody ?? {})).toBe(false);
  });

  it("fan-out --dangerously-interact --reason plumbs the danger fields (bare text, no envelope)", async () => {
    await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "--to", "dev-impl@my-rig,dev-qa@my-rig", "1", "--dangerously-interact", "--type-without-checking", "--reason", "drive stuck prompts"]);
    });
    expect(lastBroadcastBody?.dangerouslyInteract).toBe(true);
    expect(lastBroadcastBody?.typeWithoutChecking).toBe(true);
    expect(lastBroadcastBody?.reason).toBe("drive stuck prompts");
    expect(lastBroadcastBody?.text).toBe("1");
    expect("envelopeSender" in (lastBroadcastBody ?? {})).toBe(false);
  });

  it("rejects combining a bare seat with a fan-out flag", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello", "--pod", "dev"]);
    });
    expect(logs.join("\n")).toContain("cannot be combined with --to/--pod/--rig");
    expect(exitCode).toBe(1);
    expect(lastBroadcastBody).toBeNull();
    expect(lastSendBody).toBeNull();
  });

  it("rejects more than one fan-out mode at once", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "--pod", "dev", "--rig", "my-rig", "hello"]);
    });
    expect(logs.join("\n")).toContain("exactly ONE target");
    expect(exitCode).toBe(1);
    expect(lastBroadcastBody).toBeNull();
  });

  it("rejects --wait-for-idle with a multi/pod/rig target", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "--rig", "my-rig", "hello", "--wait-for-idle", "30"]);
    });
    expect(logs.join("\n")).toContain("not supported with a multi/pod/rig target");
    expect(exitCode).toBe(1);
    expect(lastBroadcastBody).toBeNull();
  });

  it("single-seat send is UNCHANGED — still posts to /send, byte-identical envelope, no /broadcast", async () => {
    await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello"]);
    });
    expect(lastBroadcastBody).toBeNull();
    expect(lastSendBody?.session).toBe("dev-impl@my-rig");
    expect(String(lastSendBody?.text)).toContain("To: dev-impl@my-rig");
  });

  it("send --help includes rediscovery examples + the new guard flags", () => {
    const cmd = sendCommand(runningDeps(port));
    const helpText = cmd.helpInformation();
    expect(helpText).toContain("--verify");
    expect(helpText).toContain("--force");
    expect(helpText).toContain("--wait-for-idle");
    expect(helpText).toContain("--raw");
    expect(helpText).toContain("--dangerously-interact");
    expect(helpText).toContain("pane only");
    expect(helpText).toContain("dev-impl@my-rig");
  });

  // OPR.0.4.3.28 B1 code-review fix — the help text must reflect the corrected
  // proceed-with-advisory behavior, NOT the obsolete fail-closed-on-unknown contract
  // (which would keep steering operators toward the deprecated --dangerously-interact bridge).
  // The narrative contract lives in addHelpText("after"), which helpInformation() omits —
  // capture the FULL `--help` render via configureOutput + exitOverride.
  it("send --help documents proceed-with-advisory on unknown telemetry, not fail-closed", () => {
    const cmd = sendCommand(runningDeps(port));
    let helpText = "";
    cmd.configureOutput({ writeOut: (s) => { helpText += s; }, writeErr: (s) => { helpText += s; } });
    cmd.exitOverride();
    try { cmd.parse(["node", "send", "--help"]); } catch { /* exitOverride throws on --help */ }
    expect(helpText.toLowerCase()).not.toContain("fails closed");
    expect(helpText).toContain("advisory");
    expect(helpText).toMatch(/PROCEEDS with an\s+advisory/); // \s+ tolerates the help line-wrap
    // The positive-picker refusal contract is still documented.
    expect(helpText.toLowerCase()).toContain("refused");
  });

  // Red before: the help didn't say what the exit status means, and a script reading exit 0 took "Recorded, not delivered"
  // for a delivery; nor did it say a direct --host send is outside this machine's typing_off list for that host.
  // Red before held sends exited 1: the help put a held send ("Retained, not delivered") under exit 0, and didn't say a
  // nonzero exit is not blanket permission to resend.
  it("send --help says what each exit status means, and that a direct --host send isn't covered by typing_off", () => {
    const cmd = sendCommand(runningDeps(port));
    let helpText = "";
    cmd.configureOutput({ writeOut: (s) => { helpText += s; }, writeErr: (s) => { helpText += s; } });
    cmd.exitOverride();
    try { cmd.parse(["node", "send", "--help"]); } catch { /* exitOverride throws on --help */ }
    const text = helpText.replace(/\s+/g, " ");
    expect(text).toContain("Exit status: 0 The message was typed into the seat, including \"Typed into <seat>, unconfirmed\". Or it was kept as a queue row, not typed: exit 0, including with --verify, which has nothing typed to check. 1 It was refused.");
    expect(text).toContain("An exit status never means the agent read the message.");
    expect(text).toContain("1 It was refused. Or it reached no seat's terminal and was kept only in the outbox (\"Recorded, not delivered\"; the Destination status line says why: no seat or rig by that name, an archived rig, a hosted member, a conversation that reads the queue, or a status that couldn't be read).");
    expect(text).toContain("Or the seat's own typing setting held it (\"Retained, not delivered\"): it's saved with its reason and outbox ids, and rig seat held-messages lists it.");
    expect(text).toContain("With --to, --pod or --rig, one held or failed recipient makes the command exit 1; the summary counts held ones apart (\"1/2 delivered, 1 held\"), and the other recipients' sends stand.");
    // A daemon that can't be reached exits 1, not 2, and a lost answer may have delivered.
    expect(text).toContain("Or a daemon couldn't be reached, or its answer was lost: a lost answer may still have delivered the message, so check with rig capture before resending.");
    expect(text).toContain("2 This machine's daemon answered with a server error (HTTP 5xx). A native receipt's server error, a --json fan-out's and a --host send's exit 1.");
    expect(text).toContain("Exit 0 alone doesn't prove the agent took the message: it doesn't tell \"Sent to <seat>\" from \"Typed into <seat>, unconfirmed\". Read the printed result, or the JSON outcome.");
    expect(text).toContain("A nonzero exit is not blanket permission to resend: a lost response may have delivered, and a retained draft-only attempt may still have recovery pending. Inspect the recorded outcome before deciding what to do.");
    expect(text).toContain("a typing_off list this machine keeps for that host (rig host edit --typing-off) doesn't apply to it");
    // A send kept while its seat wakes, or after its wake fails, exits 1 like any retained send, and says it isn't delivered.
    expect(text).toContain("A message kept while the seat wakes, or after its wake fails, also exits 1. It is saved for later delivery, but this attempt has not delivered it. A failed wake may need recovery.");
    expect(text).toContain("Do not resend just because of the exit status: read the returned reason and inspect the original held message (rig seat held-messages <seat>). In --json, ok: true means the request was accepted; outcome: retained and sent: false mean it has not been delivered.");
  });

  // -------------------------------------------------------------------------
  // qitem-c113bd41 — local-send honesty: the ACTUAL transport is
  // authoritative. Preflight (getDaemonStatus) may inform target fallback but
  // never refuses a send by itself: a busy/wedged daemon (probe timeout or
  // running/unhealthy) must still receive the POST/broadcast; a REAL down
  // fails honestly from the actual connection error, naming the target —
  // never the bare preflight restart line. Guard matrix: single + fan-out;
  // stopped + running/unhealthy; OPENRIG_URL/RIGGED_URL custom ports +
  // precedence; honest failure; cross-host untouched (pinned in the
  // cross-host suites).
  // -------------------------------------------------------------------------

  describe("qitem-c113bd41 — transport-authoritative local send (RED vs preflight refusal)", () => {
    afterEach(() => { vi.unstubAllEnvs(); });

    /** lifecycleDeps whose PROBE always fails (instant, injected sleep) and
     *  which carries NO daemon state — the env-URL/stopped shape. */
    function probeFailNoStateDeps(clientFactory: StatusDeps["clientFactory"]): StatusDeps {
      return {
        lifecycleDeps: {
          ...mockLifecycleDeps(),
          exists: vi.fn(() => false),
          readFile: vi.fn(() => null),
          fetch: vi.fn(async () => { throw new Error("probe timed out"); }),
          sleep: async () => {},
        } as LifecycleDeps,
        clientFactory,
      };
    }

    /** ff13bcdf finding 2 — stub every daemon host/port alias empty so the
     *  configured-target discriminators read the config FILE, not whatever
     *  the surrounding managed seat happens to export. Paired with the
     *  block's afterEach(vi.unstubAllEnvs) for restore. */
    function scrubDaemonHostPortAliases(): void {
      vi.stubEnv("OPENRIG_HOST", "");
      vi.stubEnv("OPENRIG_PORT", "");
      vi.stubEnv("RIGGED_HOST", "");
      vi.stubEnv("RIGGED_PORT", "");
    }

    /** ff13bcdf finding 1 — deps whose lifecycle probe is COUNTABLE. The
     *  probe throws so any accidental call is also visibly useless work.  */
    function probeCountingDeps(clientFactory: StatusDeps["clientFactory"]): {
      deps: StatusDeps; probeCalls: () => number; probeUrls: () => string[];
    } {
      const fetchSpy = vi.fn(async (): Promise<{ ok: boolean }> => { throw new Error("probe should not be needed"); });
      return {
        deps: {
          lifecycleDeps: {
            ...mockLifecycleDeps(),
            exists: vi.fn(() => false),
            readFile: vi.fn(() => null),
            fetch: fetchSpy,
            sleep: async () => {},
          } as LifecycleDeps,
          clientFactory,
        },
        probeCalls: () => fetchSpy.mock.calls.length,
        // 51-09 incr-3 (R8 supersession): the URLs let R8 discriminate the ONE allowed
        // fetch as the self-id /healthz GET by path, not merely by count.
        probeUrls: () => fetchSpy.mock.calls.map((c) => String(c[0])),
      };
    }

    function recordingRealClient(): { factory: StatusDeps["clientFactory"]; seen: () => string | null } {
      let seenUrl: string | null = null;
      return {
        factory: (baseUrl: string) => { seenUrl = baseUrl; return new DaemonClient(baseUrl); },
        seen: () => seenUrl,
      };
    }

    it("R1 RED: single-seat + OPENRIG_URL custom port + probe-stopped -> actual POST lands, exact env target passed to clientFactory", async () => {
      vi.stubEnv("OPENRIG_URL", `http://127.0.0.1:${port}`);
      vi.stubEnv("RIGGED_URL", "");
      lastSendBody = null;
      const rc = recordingRealClient();
      const { logs } = await captureLogs(async () => {
        await makeCmd(probeFailNoStateDeps(rc.factory)).parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello"]);
      });
      expect(logs.join("\n")).toContain("Sent to dev-impl@my-rig");
      expect(rc.seen()).toBe(`http://127.0.0.1:${port}`);
      expect(String(lastSendBody?.text)).toContain("To: dev-impl@my-rig");
    });

    it("single-seat send with a trailing-slash OPENRIG_URL reaches <url>/api/..., not <url>//api/...", async () => {
      vi.stubEnv("OPENRIG_URL", `http://127.0.0.1:${port}/`);
      vi.stubEnv("RIGGED_URL", "");
      lastSendBody = null;
      const rc = recordingRealClient();
      const { logs } = await captureLogs(async () => {
        await makeCmd(probeFailNoStateDeps(rc.factory)).parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello"]);
      });
      expect(logs.join("\n")).toContain("Sent to dev-impl@my-rig");
      expect(rc.seen()).toBe(`http://127.0.0.1:${port}`);
      expect(String(lastSendBody?.text)).toContain("To: dev-impl@my-rig");
    });

    it("R2 RED: fan-out --to + OPENRIG_URL + probe-stopped -> actual /broadcast lands with per-recipient results", async () => {
      vi.stubEnv("OPENRIG_URL", `http://127.0.0.1:${port}`);
      vi.stubEnv("RIGGED_URL", "");
      lastBroadcastBody = null;
      const rc = recordingRealClient();
      const { logs } = await captureLogs(async () => {
        await makeCmd(probeFailNoStateDeps(rc.factory)).parseAsync(["node", "rig", "send", "--to", "dev-impl@my-rig,dev-qa@my-rig", "hi team"]);
      });
      expect(lastBroadcastBody).not.toBeNull();
      expect(logs.join("\n")).toContain("dev-impl@my-rig");
      expect(rc.seen()).toBe(`http://127.0.0.1:${port}`);
    });

    it("R3 RED: legacy RIGGED_URL custom port honored when OPENRIG_URL unset (probe-stopped)", async () => {
      vi.stubEnv("OPENRIG_URL", "");
      vi.stubEnv("RIGGED_URL", `http://127.0.0.1:${port}`);
      const rc = recordingRealClient();
      const { logs } = await captureLogs(async () => {
        await makeCmd(probeFailNoStateDeps(rc.factory)).parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello"]);
      });
      expect(logs.join("\n")).toContain("Sent to dev-impl@my-rig");
      expect(rc.seen()).toBe(`http://127.0.0.1:${port}`);
    });

    it("R4 RED: precedence — OPENRIG_URL wins over RIGGED_URL on the transport-authoritative path", async () => {
      vi.stubEnv("OPENRIG_URL", `http://127.0.0.1:${port}`);
      vi.stubEnv("RIGGED_URL", "http://127.0.0.1:59999");
      const rc = recordingRealClient();
      const { logs } = await captureLogs(async () => {
        await makeCmd(probeFailNoStateDeps(rc.factory)).parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello"]);
      });
      expect(rc.seen()).toBe(`http://127.0.0.1:${port}`);
      expect(logs.join("\n")).toContain("Sent to dev-impl@my-rig");
    });

    it("R5 RED: RUNNING-but-UNHEALTHY (event-loop-starved healthz body) must still send (single-seat + fan-out)", async () => {
      vi.stubEnv("OPENRIG_URL", `http://127.0.0.1:${port}`);
      vi.stubEnv("RIGGED_URL", "");
      const unhealthyProbeDeps = (clientFactory: StatusDeps["clientFactory"]): StatusDeps => ({
        lifecycleDeps: {
          ...mockLifecycleDeps(),
          fetch: vi.fn(async () => ({
            ok: true,
            json: async () => ({ eventLoop: { healthy: false, lagMeanMs: 9000, lagP99Ms: 9000, utilization: 1, lastTickAgeMs: 9000 } }),
          })),
          sleep: async () => {},
        } as LifecycleDeps,
        clientFactory,
      });
      const rc = recordingRealClient();
      const { logs } = await captureLogs(async () => {
        await makeCmd(unhealthyProbeDeps(rc.factory)).parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello"]);
      });
      expect(logs.join("\n")).toContain("Sent to dev-impl@my-rig");
      const rc2 = recordingRealClient();
      lastBroadcastBody = null;
      await captureLogs(async () => {
        await makeCmd(unhealthyProbeDeps(rc2.factory)).parseAsync(["node", "rig", "send", "--to", "dev-impl@my-rig,dev-qa@my-rig", "hi"]);
      });
      expect(lastBroadcastBody).not.toBeNull();
    });

    const rcHolder = { seenUrl: null as string | null, factory: ((baseUrl: string) => { rcHolder.seenUrl = baseUrl; return new DaemonClient(baseUrl); }) as StatusDeps["clientFactory"], seen: () => rcHolder.seenUrl };

    it("R6 RED: NO env + live-pid state file (custom port) + healthz probe failing -> POST attempted against the state-derived target", async () => {
      vi.stubEnv("OPENRIG_URL", "");
      vi.stubEnv("RIGGED_URL", "");
      const deps: StatusDeps = {
        lifecycleDeps: {
          ...mockLifecycleDeps(),
          exists: vi.fn((p: string) => p === STATE_FILE),
          readFile: vi.fn((p: string) => p === STATE_FILE
            ? JSON.stringify({ pid: 123, port, db: "test.sqlite", startedAt: "2026-04-01T00:00:00Z" } as DaemonState)
            : null),
          fetch: vi.fn(async () => { throw new Error("healthz timed out"); }),
          sleep: async () => {},
          isProcessAlive: vi.fn(() => true),
        } as LifecycleDeps,
        clientFactory: rcHolder.factory,
      };
      const { logs } = await captureLogs(async () => {
        await makeCmd(deps).parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello"]);
      });
      expect(logs.join("\n")).toContain("Sent to dev-impl@my-rig");
      expect(rcHolder.seen()).toBe(`http://127.0.0.1:${port}`);
    });

    it("R6b RED: NO env + NO daemon state + probe-stopped -> POST attempted against the configured DEFAULT target (injected client succeeds)", async () => {
      vi.stubEnv("OPENRIG_URL", "");
      vi.stubEnv("RIGGED_URL", "");
      // ff13bcdf finding 2 — ConfigStore maps these aliases to
      // daemon.host/daemon.port with env winning over file (config-store.ts
      // :343,349). A managed seat carries ambient OPENRIG_PORT, so without
      // this scrub the test measures the AMBIENT ENVIRONMENT, not the
      // contract. Restored by the block's afterEach(vi.unstubAllEnvs).
      scrubDaemonHostPortAliases();
      // Config isolation without touching disk: a nonexistent home means no
      // daemon config, so the configured target resolves to the default.
      vi.stubEnv("OPENRIG_HOME", "/nonexistent/send-r6b-home");
      let seenUrl: string | null = null;
      const postFn = vi.fn(async () => ({ status: 200, data: { ok: true, sessionName: "dev-impl@my-rig" } }));
      const stubFactory = ((baseUrl: string) => { seenUrl = baseUrl; return { post: postFn } as unknown as DaemonClient; }) as StatusDeps["clientFactory"];
      const { logs } = await captureLogs(async () => {
        await makeCmd(probeFailNoStateDeps(stubFactory)).parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello"]);
      });
      expect(logs.join("\n")).toContain("Sent to dev-impl@my-rig");
      expect(seenUrl).toBe("http://127.0.0.1:7433");
      expect(postFn).toHaveBeenCalledTimes(1);
    });

    it("R6c RED: NO env + NO state + probe-stopped + ConfigStore CUSTOM daemon host/port -> POST attempted against the CONFIGURED-FILE target exactly (no hardcoded default)", async () => {
      vi.stubEnv("OPENRIG_URL", "");
      vi.stubEnv("RIGGED_URL", "");
      // ff13bcdf finding 2 — without this scrub an ambient OPENRIG_PORT
      // (e.g. 7433 in a managed seat) overrides the config FILE's 7599 via
      // ConfigStore env-over-file precedence, and this test silently asserts
      // 127.0.0.9:7433 — the exact leak R2 observed.
      scrubDaemonHostPortAliases();
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "send-r6c-home-"));
      try {
        fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ daemon: { host: "127.0.0.9", port: 7599 } }));
        vi.stubEnv("OPENRIG_HOME", home);
        let seenUrl: string | null = null;
        const postFn = vi.fn(async () => ({ status: 200, data: { ok: true, sessionName: "dev-impl@my-rig" } }));
        const stubFactory = ((baseUrl: string) => { seenUrl = baseUrl; return { post: postFn } as unknown as DaemonClient; }) as StatusDeps["clientFactory"];
        const { logs } = await captureLogs(async () => {
          await makeCmd(probeFailNoStateDeps(stubFactory)).parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello"]);
        });
        expect(logs.join("\n")).toContain("Sent to dev-impl@my-rig");
        // The configured file target, byte-exact — a literal-default fallback
        // (http://127.0.0.1:7433) is a contract violation here.
        expect(seenUrl).toBe("http://127.0.0.9:7599");
        expect(postFn).toHaveBeenCalledTimes(1);
      } finally {
        // Exception-safe: a failing assertion must not leave temp state.
        fs.rmSync(home, { recursive: true, force: true });
      }
    });

    it("R7 RED: REAL down fails honestly — actual connection error names the target; the bare preflight restart line never appears", async () => {
      vi.stubEnv("OPENRIG_TRANSPORT_RETRY_ENABLED", "false");
      vi.stubEnv("OPENRIG_URL", refusedUrl);
      vi.stubEnv("RIGGED_URL", "");
      const rc = recordingRealClient();
      const { logs, exitCode } = await captureLogs(async () => {
        await makeCmd(probeFailNoStateDeps(rc.factory)).parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello"]);
      });
      const out = logs.join("\n");
      expect(exitCode).toBe(1);
      // The ACTUAL transport failure must be surfaced — the DaemonClient's
      // own connection-error prefix, naming the configured target — not a
      // preflight-derived guess. (Also covers 1b45cf21's explicit/custom
      // target-preservation pin: the resolved target survives verbatim into
      // the fact line rather than being flattened into a generic message.)
      expect(out).toContain(`Cannot connect to the OpenRig daemon at ${refusedUrl}:`);
      expect(out).not.toContain("Daemon not running. Start it with: rig daemon start");
      // 1b45cf21 — a real transport failure must also carry the repo's
      // fact/consequence/action remediation. The fact line above is the
      // actual cause; these are the consequence and the action.
      expect(out).toContain("The message was not sent.");
      expect(out).toContain("Inspect the configured target with 'rig status'; a failed health probe does not prove the daemon is stopped.");
      expect(out).toContain("If the target is wrong, check OPENRIG_URL / RIGGED_URL or daemon.host + daemon.port.");
      expect(out).toContain("If the daemon is confirmed stopped, run 'rig daemon start'.");
      // ABSENCE PIN: remediation must never assert daemon STATE derived from
      // the failed send or an advisory probe. A connection failure proves the
      // target was unreachable — not why.
      expect(out).not.toContain("Daemon not running");
      expect(out).not.toContain("unhealthy");
    });

    // HISTORY (ff13bcdf finding 3): this test entered the suite as a GREEN
    // characterization — the fan-out catch already behaved correctly, R7 just
    // never asserted it, so it pinned existing behavior with no manufactured
    // failure.
    // NOW (1b45cf21): it is a deliberate RED. This lane requires fan-out to
    // carry the same fact/consequence/action remediation as single-seat, which
    // does not exist yet, so the remediation assertions below fail by design
    // until the helper lands. Retitled accordingly — a test labelled
    // "characterization" while it is an intentional RED is exactly the kind of
    // stale label this slice keeps finding elsewhere.
    it("R7b RED: fan-out REAL down fails honestly too — target-specific connection error, exit 1, no restart line, and the same remediation as single-seat", async () => {
      vi.stubEnv("OPENRIG_TRANSPORT_RETRY_ENABLED", "false");
      vi.stubEnv("OPENRIG_URL", refusedUrl);
      vi.stubEnv("RIGGED_URL", "");
      const rc = recordingRealClient();
      const { logs, exitCode } = await captureLogs(async () => {
        // NOTE: with --to the FIRST positional IS the message (a bare seat
        // name alongside --to is rejected) — getting this wrong yields a
        // false RED rather than exercising the fan-out catch.
        await makeCmd(probeFailNoStateDeps(rc.factory)).parseAsync(["node", "rig", "send", "--to", "dev-impl@my-rig", "hello"]);
      });
      const out = logs.join("\n");
      expect(exitCode).toBe(1);
      expect(out).toContain(`Cannot connect to the OpenRig daemon at ${refusedUrl}:`);
      expect(out).not.toContain("Daemon not running. Start it with: rig daemon start");
      // 1b45cf21 — SYMMETRY PIN. Fan-out must carry byte-identical
      // remediation to single-seat; divergence between the two paths is the
      // regression this asserts against.
      expect(out).toContain("The message was not sent.");
      expect(out).toContain("Inspect the configured target with 'rig status'; a failed health probe does not prove the daemon is stopped.");
      expect(out).toContain("If the target is wrong, check OPENRIG_URL / RIGGED_URL or daemon.host + daemon.port.");
      expect(out).toContain("If the daemon is confirmed stopped, run 'rig daemon start'.");
      expect(out).not.toContain("Daemon not running");
      expect(out).not.toContain("unhealthy");
    });

    // send-json-error-envelope-gap follow-up: on the --json path a real
    // transport failure must hand the agent a PARSEABLE record, not empty
    // stdout + human prose on stderr. Mirrors printDaemonNotRunning's
    // {error:{fact,consequence,action}} envelope. Channel-separated so the
    // discriminator is unambiguous: stdout carries exactly one JSON record and
    // stderr is empty (and the human path is the mirror image).
    it("R7c RED: single-seat --json transport failure emits exactly one parseable stdout JSON envelope, empty stderr, exit 1", async () => {
      vi.stubEnv("OPENRIG_TRANSPORT_RETRY_ENABLED", "false");
      vi.stubEnv("OPENRIG_URL", refusedUrl);
      vi.stubEnv("RIGGED_URL", "");
      const rc = recordingRealClient();
      const { stdout, stderr, exitCode } = await captureChannels(async () => {
        await makeCmd(probeFailNoStateDeps(rc.factory)).parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello", "--json"]);
      });
      expect(exitCode).toBe(1);
      // exactly one stdout record, parseable, exact structured envelope shape
      // (no top-level ok, no discrete target field — just error:{f,c,a}).
      expect(stdout).toHaveLength(1);
      expect(JSON.parse(stdout[0])).toEqual({
        error: {
          fact: expect.stringContaining(`Cannot connect to the OpenRig daemon at ${refusedUrl}:`),
          consequence: "The message was not sent.",
          action: expect.stringContaining("Inspect the configured target with 'rig status'; a failed health probe does not prove the daemon is stopped."),
        },
      });
      // the --json path must NOT leak human prose onto stderr
      expect(stderr).toEqual([]);
    });

    it("R7d RED: fan-out --json transport failure emits exactly one parseable stdout JSON envelope, empty stderr, exit 1", async () => {
      vi.stubEnv("OPENRIG_TRANSPORT_RETRY_ENABLED", "false");
      vi.stubEnv("OPENRIG_URL", refusedUrl);
      vi.stubEnv("RIGGED_URL", "");
      const rc = recordingRealClient();
      const { stdout, stderr, exitCode } = await captureChannels(async () => {
        // with --to the FIRST positional IS the message (bare seat + --to is rejected)
        await makeCmd(probeFailNoStateDeps(rc.factory)).parseAsync(["node", "rig", "send", "--to", "dev-impl@my-rig", "hello", "--json"]);
      });
      expect(exitCode).toBe(1);
      expect(stdout).toHaveLength(1);
      expect(JSON.parse(stdout[0])).toEqual({
        error: {
          fact: expect.stringContaining(`Cannot connect to the OpenRig daemon at ${refusedUrl}:`),
          consequence: "The message was not sent.",
          action: expect.stringContaining("Inspect the configured target with 'rig status'; a failed health probe does not prove the daemon is stopped."),
        },
      });
      expect(stderr).toEqual([]);
    });

    it("R7e: single-seat HUMAN transport failure keeps stdout empty (mirror of R7c) — the 3 remediation lines are stderr-only, exit 1", async () => {
      vi.stubEnv("OPENRIG_TRANSPORT_RETRY_ENABLED", "false");
      vi.stubEnv("OPENRIG_URL", refusedUrl);
      vi.stubEnv("RIGGED_URL", "");
      const rc = recordingRealClient();
      const { stdout, stderr, exitCode } = await captureChannels(async () => {
        await makeCmd(probeFailNoStateDeps(rc.factory)).parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello"]);
      });
      expect(exitCode).toBe(1);
      expect(stdout).toEqual([]); // human path must never write to stdout
      const err = stderr.join("\n");
      expect(err).toContain(`Cannot connect to the OpenRig daemon at ${refusedUrl}:`);
      expect(err).toContain("The message was not sent.");
      expect(err).toContain("Inspect the configured target with 'rig status'; a failed health probe does not prove the daemon is stopped.");
    });

    it.each(["human", "json"])("keeps the final %s send failure separate from retry diagnostics", async (mode) => {
      vi.stubEnv("OPENRIG_URL", refusedUrl);
      vi.stubEnv("RIGGED_URL", "");
      vi.stubEnv("OPENRIG_TRANSPORT_RETRY_ENABLED", "true");
      vi.stubEnv("OPENRIG_TRANSPORT_RETRY_BASE_MS", "2");
      vi.stubEnv("OPENRIG_TRANSPORT_RETRY_CAP_MS", "2");
      vi.stubEnv("OPENRIG_TRANSPORT_RETRY_ATTEMPTS", "2");
      const argv = ["node", "rig", "send", "dev-impl@my-rig", "hello"];
      if (mode === "json") argv.push("--json");
      const stdoutWrite = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      const stderrWrite = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

      try {
        const { stdout, stderr, exitCode } = await captureChannels(async () => {
          await makeCmd(probeFailNoStateDeps(recordingRealClient().factory)).parseAsync(argv);
        });

        expect(exitCode).toBe(1);
        expect(stdoutWrite).not.toHaveBeenCalled();
        expect(stderrWrite.mock.calls.map(([chunk]) => chunk)).toEqual([
          expect.stringMatching(/^\[openrig\] Daemon request retry: attempt 2\/2, waiting [01]ms\.\n$/),
          expect.stringMatching(/^\[openrig\] Gave up after 2 attempts over \d+(?:\.\d+)?s; the last error follows\.\n$/),
        ]);
        const fact = expect.stringContaining(`Cannot connect to the OpenRig daemon at ${refusedUrl}:`);
        const consequence = "The message was not sent.";
        const action = "Inspect the configured target with 'rig status'; a failed health probe does not prove the daemon is stopped. " +
          "If the target is wrong, check OPENRIG_URL / RIGGED_URL or daemon.host + daemon.port. " +
          "If the daemon is confirmed stopped, run 'rig daemon start'.";
        if (mode === "json") {
          expect(stdout).toHaveLength(1);
          expect(JSON.parse(stdout[0])).toEqual({ error: { fact, consequence, action } });
          expect(stderr).toEqual([]);
        } else {
          expect(stdout).toEqual([]);
          expect(stderr).toEqual([fact, `  ${consequence}`, `  ${action}`]);
        }
      } finally {
        stdoutWrite.mockRestore();
        stderrWrite.mockRestore();
      }
    });

    it("R7f: fan-out HUMAN transport failure keeps stdout empty (mirror of R7d) — stderr-only remediation, exit 1", async () => {
      vi.stubEnv("OPENRIG_TRANSPORT_RETRY_ENABLED", "false");
      vi.stubEnv("OPENRIG_URL", refusedUrl);
      vi.stubEnv("RIGGED_URL", "");
      const rc = recordingRealClient();
      const { stdout, stderr, exitCode } = await captureChannels(async () => {
        await makeCmd(probeFailNoStateDeps(rc.factory)).parseAsync(["node", "rig", "send", "--to", "dev-impl@my-rig", "hello"]);
      });
      expect(exitCode).toBe(1);
      expect(stdout).toEqual([]);
      const err = stderr.join("\n");
      expect(err).toContain(`Cannot connect to the OpenRig daemon at ${refusedUrl}:`);
      expect(err).toContain("The message was not sent.");
    });

    // ff13bcdf finding 1 — the load-bearing latency discriminator. An
    // explicit URL alias ALREADY determines the target, so the advisory
    // probe is pure cost on the incident path (818ms failing / ~2.05s
    // timeout-shaped). A latency claim without a call-count assertion is
    // unfalsifiable, so these assert the probe count directly.
    // RED on this parent: getDaemonStatus takes the openrigUrl branch and
    // burns STATUS_PROBE_MAX_ATTEMPTS (5) fetches before the resolver reads
    // the same alias. The POST assertions pass today; ONLY the count fails.
    it("R8: explicit OPENRIG_URL (single-seat) -> exact target POSTed + EXACTLY ONE self-id /healthz GET, no status-probe burn", async () => {
      vi.stubEnv("OPENRIG_URL", `http://127.0.0.1:${port}`);
      vi.stubEnv("RIGGED_URL", "");
      lastSendBody = null;
      const rc = recordingRealClient();
      const { deps, probeCalls, probeUrls } = probeCountingDeps(rc.factory);
      const { logs } = await captureLogs(async () => {
        await makeCmd(deps).parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello"]);
      });
      expect(logs.join("\n")).toContain("Sent to dev-impl@my-rig");
      expect(rc.seen()).toBe(`http://127.0.0.1:${port}`);
      expect(lastSendBody).not.toBeNull();
      // SUPERSEDED 2026-08-06 (merge-desk sanction + the arch/planner 1-GET trade-off ruling,
      // 51-09 incr-3): ff13bcdf's zero-probe guarantee targeted the EXPENSIVE 5-attempt
      // STATUS-PROBE BURN, not a single bounded self-id read. A single-seat send now renders
      // the From: origin triple CLI-side, which needs the daemon self-id via ONE best-effort
      // loopback /healthz GET (rider-b one-source; C1 fail-open; CEILING = 1, NO retry —
      // fetchSelfHostId is a single fetchDaemonProbe that fails open to undefined). This pin
      // discriminates MECHANICALLY, so it STILL catches the burn it was born for AND catches a
      // SECOND self-id GET or a retry sneaking in:
      expect(probeCalls()).toBe(1); // ceiling: exactly ONE attempt — never the 5-attempt burn, never a retry
      expect(String(probeUrls()[0] ?? "")).toContain("/healthz"); // the one allowed call IS the self-id GET (path, not just count)
    });

    it("R8b RED: explicit OPENRIG_URL (fan-out) -> exact target broadcast and ZERO lifecycle probe calls", async () => {
      vi.stubEnv("OPENRIG_URL", `http://127.0.0.1:${port}`);
      vi.stubEnv("RIGGED_URL", "");
      lastBroadcastBody = null;
      const rc = recordingRealClient();
      const { deps, probeCalls } = probeCountingDeps(rc.factory);
      await captureLogs(async () => {
        await makeCmd(deps).parseAsync(["node", "rig", "send", "--to", "dev-impl@my-rig,dev-qa@my-rig", "hi team"]);
      });
      expect(lastBroadcastBody).not.toBeNull();
      expect(rc.seen()).toBe(`http://127.0.0.1:${port}`);
      expect(probeCalls()).toBe(0);
    });
  });

  // -------------------------------------------------------------------------
  // ba41fea2 — fan-out provenance. `--from` is a GLOBAL option and reaches the
  // action's opts, but runFanOutSend's local params type omits it, so the
  // fan-out path resolves AMBIENT identity and writes that into both
  // actorSession (audit attribution) and envelopeSender (what each recipient
  // sees). An explicit operator instruction is silently dropped — the sibling
  // paths (single-seat, cross-host ssh, cross-host http) all honor it.
  //
  // NOTE ON CLEANUP: these tests deliberately sit OUTSIDE the
  // qitem-c113bd41 describe block above, so its afterEach(vi.unstubAllEnvs)
  // does NOT cover them. Each test restores its own env in a local
  // try/finally — an un-restored vi.stubEnv would leak into every later test
  // in this file (the same ambient-env class ff13bcdf finding 2 fixed).
  // -------------------------------------------------------------------------
  describe("P21 I4 — fan-out IGNORES --from; identity derives from the transport (reverses ba41fea2)", () => {
    it("--from is IGNORED in fan-out — BOTH envelopeSender and actorSession name the ambient transport identity, never the forged --from origin", async () => {
      vi.stubEnv("OPENRIG_URL", `http://127.0.0.1:${port}`);
      vi.stubEnv("RIGGED_URL", "");
      // Ambient identity is STUBBED, never inherited from the surrounding
      // managed seat — otherwise the discriminator would silently compare
      // against whatever the runner happens to export.
      vi.stubEnv("OPENRIG_SESSION_NAME", "ambient-relay@my-rig");
      vi.stubEnv("RIGGED_SESSION_NAME", "");
      try {
        lastBroadcastBody = null;
        await captureLogs(async () => {
          await makeCmd().parseAsync([
            "node", "rig", "send", "--from", "origin@my-rig",
            "--to", "dev-impl@my-rig,dev-qa@my-rig", "hi team",
          ]);
        });
        expect(lastBroadcastBody).not.toBeNull();
        // P21 I4: --from ("origin@my-rig") is the forgeable surface — it is IGNORED. Both attribution
        // fields resolve to the ambient transport identity; the daemon then re-derives them from the
        // X-OpenRig-Session header regardless, so a forged --from can never name the From:.
        expect(lastBroadcastBody?.actorSession).toBe("ambient-relay@my-rig");
        expect(lastBroadcastBody?.envelopeSender).toBe("ambient-relay@my-rig");
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("F2 GREEN-characterization: with NO --from, fan-out still falls back to ambient identity (the flag is additive, not a behavior change)", async () => {
      vi.stubEnv("OPENRIG_URL", `http://127.0.0.1:${port}`);
      vi.stubEnv("RIGGED_URL", "");
      vi.stubEnv("OPENRIG_SESSION_NAME", "ambient-relay@my-rig");
      vi.stubEnv("RIGGED_SESSION_NAME", "");
      try {
        lastBroadcastBody = null;
        await captureLogs(async () => {
          await makeCmd().parseAsync([
            "node", "rig", "send", "--to", "dev-impl@my-rig,dev-qa@my-rig", "hi team",
          ]);
        });
        expect(lastBroadcastBody).not.toBeNull();
        expect(lastBroadcastBody?.actorSession).toBe("ambient-relay@my-rig");
        expect(lastBroadcastBody?.envelopeSender).toBe("ambient-relay@my-rig");
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

});
