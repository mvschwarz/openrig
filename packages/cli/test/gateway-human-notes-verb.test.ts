// `rig gateway human notes show|set|undo`: a person's Needs you notes, through the daemon (so a change by anyone but the person tells
// them once). The verbs talk to a recording stub daemon over real HTTP.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import { allowFetchTarget } from "./fetch-guard.js";
import { createProgram } from "../src/index.js";
import { addHumanFragment } from "@openrig/daemon/gateway-human-registry";

describe("rig gateway human notes", () => {
  let home: string;
  let prevHome: string | undefined;
  let prevUrl: string | undefined;
  let server: Server;
  let requests: Array<{ method: string; url: string; body: Record<string, unknown> | null }>;
  let reply: { status: number; body: unknown };
  let logs: string[];
  let errors: string[];

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), "notes-verb-"));
    prevHome = process.env.OPENRIG_HOME; process.env.OPENRIG_HOME = home;
    expect(addHumanFragment({ entityId: "maya", class: "human", displayName: "Maya", address: "maya@external",
      prefs: { deliveryClass: "B" }, connectorBindings: [] }, home).ok).toBe(true);
    requests = [];
    reply = { status: 200, body: { ok: true, personId: "maya", text: "- Group routine build updates.\n", revision: "abc123", bytes: 31,
      last: { revision: "abc123", at: "2026-12-26T01:00:00.000Z", by: "operator-agent@kernel", kind: "distill", reason: "Routine updates: 5 of 5 acknowledged" }, history: [] } };
    server = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", () => {
        requests.push({ method: req.method!, url: req.url!, body: raw ? JSON.parse(raw) : null });
        res.writeHead(reply.status, { "content-type": "application/json" });
        res.end(JSON.stringify(reply.body));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    prevUrl = process.env.OPENRIG_URL; process.env.OPENRIG_URL = url;
    allowFetchTarget(url);
    vi.stubEnv("OPENRIG_SESSION_NAME", "");
    vi.stubEnv("RIGGED_SESSION_NAME", "");
    process.exitCode = undefined;
    logs = []; errors = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { logs.push(args.join(" ")); });
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { errors.push(args.join(" ")); });
  });

  afterEach(async () => {
    vi.restoreAllMocks(); vi.unstubAllEnvs();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (prevHome === undefined) delete process.env.OPENRIG_HOME; else process.env.OPENRIG_HOME = prevHome;
    if (prevUrl === undefined) delete process.env.OPENRIG_URL; else process.env.OPENRIG_URL = prevUrl;
    rmSync(home, { recursive: true, force: true });
    process.exitCode = undefined;
  });

  const run = async (...args: string[]) => {
    const p = createProgram(); p.exitOverride();
    await p.parseAsync(["node", "rig", "gateway", "human", ...args]);
  };

  it("show prints the notes, then who changed them last and why", async () => {
    await run("notes", "show", "maya");
    expect(requests).toEqual([{ method: "GET", url: "/api/gateway/human/maya/notes", body: null }]);
    expect(logs.join("\n")).toBe("- Group routine build updates.\n\n(last: distill by operator-agent@kernel at 2026-12-26T01:00:00.000Z: Routine updates: 5 of 5 acknowledged; revision abc123)");
  });

  it("set sends the file's text, the reason, the revision it was made from and any archive lines; the daemon decides whose edit it is", async () => {
    const file = join(home, "notes.md"), arch = join(home, "archive.md");
    writeFileSync(file, "- Bring Maya refunds over $500.\n"); writeFileSync(arch, "12-26: 3 refunds over $500 answered within a minute.");
    reply = { status: 200, body: { ok: true, entityId: "maya", changed: true, revision: "def456", previous: "abc123", kind: "distill", told: "qitem-1" } };
    await run("notes", "set", "maya", "--file", file, "--reason", "I'll bring you refunds over $500 at once.", "--expect", "abc123", "--archive-file", arch, "--actor", "operator-agent@kernel");
    expect(requests).toEqual([{ method: "PUT", url: "/api/gateway/human/maya/notes", body: { text: "- Bring Maya refunds over $500.\n",
      reason: "I'll bring you refunds over $500 at once.", expect: "abc123", archive: "12-26: 3 refunds over $500 answered within a minute.", actor: "operator-agent@kernel" } }]);
    expect(logs).toEqual(["maya notes: changed (revision def456, was abc123); maya was told (qitem-1)"]);
  });

  it("undo names the change it undoes; a refusal says why and fails", async () => {
    reply = { status: 409, body: { ok: false, error: "stale", message: "that change isn't the current one any more; read the notes again" } };
    await run("notes", "undo", "maya", "--of", "abc123", "--actor", "maya@external");
    expect(requests[0]).toEqual({ method: "POST", url: "/api/gateway/human/maya/notes/undo", body: { of: "abc123", actor: "maya@external" } });
    expect(errors).toEqual(["refused: that change isn't the current one any more; read the notes again"]);
    expect(process.exitCode).toBe(1);
  });

  it("--json prints the daemon's answer as it is", async () => {
    await run("notes", "show", "maya", "--json");
    expect(JSON.parse(logs[0]!)).toMatchObject({ personId: "maya", revision: "abc123" });
  });
});
