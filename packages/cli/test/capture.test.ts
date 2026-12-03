import { listenOwnedHttpFixture } from "./helpers/owned-http-fixture.js";
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import http from "node:http";
import { Command } from "commander";
import { captureCommand } from "../src/commands/capture.js";
import { DaemonClient } from "../src/client.js";
import { STATE_FILE, type LifecycleDeps, type DaemonState } from "../src/daemon-lifecycle.js";
import type { StatusDeps } from "../src/commands/status.js";

function mockLifecycleDeps(): LifecycleDeps {
  return { spawn: vi.fn(() => ({ pid: 1, unref: vi.fn() }) as never), fetch: vi.fn(async () => ({ ok: true })), kill: vi.fn(() => true), readFile: vi.fn(() => null), writeFile: vi.fn(), removeFile: vi.fn(), exists: vi.fn(() => false), mkdirp: vi.fn(), openForAppend: vi.fn(() => 3), isProcessAlive: vi.fn(() => true) };
}
async function captureLogs(fn: () => Promise<void>): Promise<{ logs: string[]; exitCode: number | undefined }> {
  const logs: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  const origExitCode = process.exitCode;
  process.exitCode = undefined;
  console.log = (...args: unknown[]) => logs.push(args.join(" "));
  console.error = (...args: unknown[]) => logs.push(args.join(" "));
  try {
    await fn();
    const exitCode = process.exitCode;
    return { logs, exitCode };
  } finally {
    console.log = origLog;
    console.error = origErr;
    process.exitCode = origExitCode;
  }
}
function runningDeps(port: number): StatusDeps {
  return { lifecycleDeps: { ...mockLifecycleDeps(), exists: vi.fn((p: string) => p === STATE_FILE), readFile: vi.fn((p: string) => { if (p === STATE_FILE) return JSON.stringify({ pid: 123, port, db: "test.sqlite", startedAt: "2026-04-01T00:00:00Z" } as DaemonState); return null; }), fetch: vi.fn(async () => ({ ok: true })) }, clientFactory: (baseUrl) => new DaemonClient(baseUrl) };
}

// A 21-row pane full of output, captured with 5 history lines: 26 lines, as measured on tmux.
const TALL = Array.from({ length: 26 }, (_, i) => `row${i + 1}`).join("\n") + "\n";
// A short shell pane: 7 lines of output, then the 14 empty rows below the prompt.
const SHORT = ["$ for i in 1 2 3 4 5", "line1", "line2", "line3", "line4", "line5", "$"].join("\n") + "\n" + "\n".repeat(14);
// A busy Claude seat: the activity indicator sits above the input box, a few rows from the bottom.
const BUSY_CLAUDE = ["● Reading the queue row", "", "✻ Waddling… (12s · ↓ 1.2k tokens · esc to interrupt)", "", "╭──────────────────╮", "│ >                │", "╰──────────────────╯", "  ? for shortcuts"].join("\n") + "\n";
const PANES: Record<string, string> = { "tall@my-rig": TALL, "short@my-rig": SHORT, "busy@my-rig": BUSY_CLAUDE, "ghost@my-rig": "pane text\n", "empty@my-rig": "pane text\n", "small@my-rig": "Do you want to\n" };
// What the daemon adds when the captured screen is at a prompt in a pane smaller than 80x24.
const SMALL_PANE_HINT = "pane 18x12 is smaller than 80x24, so the prompt may be cut off; read it at a readable size with rig capture small@my-rig --readable";
const PROMPT_PANES: Record<string, unknown> = { "small@my-rig": { width: 18, height: 12, hint: SMALL_PANE_HINT } };
// What the daemon adds for a Claude Code or Codex seat: the input box as the cursor and styling read it.
const GHOST_HINT = "The input box shows \"/compact\", likely a Claude Code suggestion (cursor at the input's start; text drawn faint), not something the person typed: it isn't their intent, a draft or a staged command.";
const INPUT_BOXES: Record<string, unknown> = {
  "ghost@my-rig": { status: "likely-suggestion", confidence: "high", cursor: { x: 2, y: 37, width: 120, height: 40 }, input: { startRow: 37, startCol: 2, endRow: 37, endCol: 10, text: "/compact" }, suggestion: { startRow: 37, startCol: 2, endRow: 37, endCol: 10, text: "/compact" }, evidence: ["cursor at the input's start", "text drawn faint"], hint: GHOST_HINT },
  "empty@my-rig": { status: "empty", confidence: "high", cursor: { x: 2, y: 37, width: 120, height: 40 }, input: null, suggestion: null, evidence: ["no text in the input box"], hint: "The input box is empty." },
};
const requests: Array<Record<string, unknown>> = [];

describe("Capture CLI", () => {
  let server: http.Server;
  let port: number;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk: Buffer) => { body += chunk; });
      req.on("end", () => {
        if (req.method === "POST" && req.url === "/api/transport/capture") {
          const parsed = JSON.parse(body);
          requests.push(parsed);
          if (parsed.session && PANES[parsed.session] !== undefined) {
            // What `capture-pane -S -N` returns: the history lines asked for, plus the whole visible pane.
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true, sessionName: parsed.session, content: PANES[parsed.session], lines: parsed.lines, ...(INPUT_BOXES[parsed.session] ? { inputBox: INPUT_BOXES[parsed.session] } : {}), ...(PROMPT_PANES[parsed.session] ? { promptPane: PROMPT_PANES[parsed.session] } : {}) }));
          } else if (parsed.session) {
            res.writeHead(200, { "Content-Type": "application/json" });
            // --readable: the daemon says the size it read at, or why it left the window as it was.
            const readable = parsed.readable ? (parsed.session === "pinned@my-rig"
              ? { resized: false, reason: "the window's size is pinned (its window-size is manual)" }
              : { resized: true, ...parsed.readable, release: parsed.session === "kept@my-rig" ? "kept-by-another-holder" : "given-back",
                ...(parsed.session === "sizeback@my-rig" ? { sizeBack: "putting its size back failed: busy" } : {}) }) : undefined;
            res.end(JSON.stringify({ ok: true, sessionName: parsed.session, content: "line1\nline2\n", lines: 20, ...(readable ? { readable } : {}) }));
          } else if (parsed.rig) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ results: [
              { ok: true, sessionName: "dev-impl@my-rig", content: parsed.rig === "tall" ? TALL : "impl output", lines: parsed.lines },
              parsed.rig === "partial" ? { ok: false, sessionName: "dev-qa@my-rig", error: "external CLI capture is not available" } :
              { ok: true, sessionName: "dev-qa@my-rig", content: "qa output", lines: 20 },
            ]}));
          } else {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "missing target" }));
          }
        } else { res.writeHead(404).end(); }
      });
    });
    await listenOwnedHttpFixture(server, {});
    port = (server.address() as { port: number }).port;
  });

  afterAll(() => { server.close(); });

  function makeCmd(): Command {
    const prog = new Command(); prog.exitOverride();
    prog.addCommand(captureCommand(runningDeps(port)));
    return prog;
  }

  it("prints a JSON error on stdout when --json is used with a stopped daemon", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const originalExitCode = process.exitCode;
    const clientFactory = vi.fn();
    try {
      process.exitCode = undefined;
      await captureCommand({
        lifecycleDeps: { ...mockLifecycleDeps(), fetch: vi.fn(async () => { throw new Error("connection refused"); }) },
        clientFactory,
      }).parseAsync(["dev-impl@my-rig", "--json"], { from: "user" });
      expect(process.exitCode).toBe(1);
      expect(clientFactory).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledTimes(1);
      expect(JSON.parse(log.mock.calls[0]![0])).toMatchObject({
        error: { fact: expect.any(String), consequence: expect.any(String), action: expect.any(String) },
      });
      expect(error).not.toHaveBeenCalled();
    } finally {
      process.exitCode = originalExitCode;
      log.mockRestore();
      error.mockRestore();
    }
  });

  it("capture prints pane content", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "capture", "dev-impl@my-rig"]);
    });
    expect(logs.join("\n")).toContain("line1");
  });

  it("capture --rig prints multi-session results with headers", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "capture", "--rig", "my-rig"]);
    });
    const output = logs.join("\n");
    expect(output).toContain("--- dev-impl@my-rig ---");
    expect(output).toContain("impl output");
    expect(output).toContain("--- dev-qa@my-rig ---");
  });

  it.each([false, true])("preserves successful rig capture status when an external CLI cannot be captured %j", async (json) => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "capture", "--rig", "partial", ...(json ? ["--json"] : [])]);
    });
    expect(logs.join("\n")).toContain("impl output");
    expect(logs.join("\n")).toContain("external CLI capture is not available");
    expect(exitCode).toBeUndefined();
  });

  it("capture --json prints raw JSON", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "capture", "dev-impl@my-rig", "--json"]);
    });
    const parsed = JSON.parse(logs.join("\n"));
    expect(parsed.ok).toBe(true);
    expect(parsed.content).toContain("line1");
  });

  describe("the input box note: a likely harness suggestion is named on stderr, the pane text is unchanged", () => {
    async function run(argv: string[]): Promise<{ out: string[]; err: string[] }> {
      const out: string[] = []; const err: string[] = [];
      const origLog = console.log; const origErr = console.error;
      console.log = (...args: unknown[]) => out.push(args.join(" ")); console.error = (...args: unknown[]) => err.push(args.join(" "));
      try { await makeCmd().parseAsync(["node", "rig", "capture", ...argv]); } finally { console.log = origLog; console.error = origErr; }
      return { out, err };
    }

    it("asks the daemon for the input box, prints the pane text as before and the input box's hint on stderr", async () => {
      const { out, err } = await run(["ghost@my-rig"]);
      expect(requests.at(-1)!.inputBox).toBe(true);
      expect(out).toEqual(["pane text\n"]);
      expect(err).toEqual([`[rig capture: ghost@my-rig: input box: ${GHOST_HINT}]`]);
    });

    it("prints no note for an empty input box", async () => {
      const { out, err } = await run(["empty@my-rig"]);
      expect(out).toEqual(["pane text\n"]);
      expect(err).toEqual([]);
    });

    it("--json carries inputBox unchanged and prints no note", async () => {
      const { out, err } = await run(["ghost@my-rig", "--json"]);
      expect(JSON.parse(out.join("\n")).inputBox).toEqual(INPUT_BOXES["ghost@my-rig"]);
      expect(err).toEqual([]);
    });

    it("a prompt in a pane too small to show it is named on stderr, with the daemon's hint", async () => {
      const { out, err } = await run(["small@my-rig"]);
      expect(out).toEqual(["Do you want to\n"]);
      expect(err).toEqual([`[rig capture: small@my-rig: ${SMALL_PANE_HINT}]`]);
    });

    it("sends 20 lines for non-positive --lines values", async () => {
      for (const lines of ["0", "-1"]) {
        const before = requests.length;
        await captureLogs(async () => {
          await makeCmd().parseAsync(["node", "rig", "capture", "tall@my-rig", `--lines=${lines}`]);
        });
        expect(requests.length).toBeGreaterThan(before);
        expect(requests[requests.length - 1]!.lines).toBe(20);
      }
    });
  });

  describe("--readable reads a small seat at a readable size", () => {
    async function run(argv: string[]): Promise<{ out: string[]; err: string[]; exitCode: number | undefined }> {
      const out: string[] = []; const err: string[] = [];
      const origLog = console.log; const origErr = console.error;
      console.log = (...args: unknown[]) => out.push(args.join(" ")); console.error = (...args: unknown[]) => err.push(args.join(" "));
      process.exitCode = undefined;
      try { await makeCmd().parseAsync(["node", "rig", "capture", ...argv]); } finally { console.log = origLog; console.error = origErr; }
      const exitCode = process.exitCode as number | undefined;
      process.exitCode = undefined;
      return { out, err, exitCode };
    }

    it("asks for 120x40 and notes the size it was read at on stderr", async () => {
      const { out, err } = await run(["read@my-rig", "--readable"]);
      expect(requests.at(-1)!.readable).toEqual({ width: 120, height: 40 });
      expect(out).toEqual(["line1\nline2\n"]);
      expect(err).toEqual(["[rig capture: read@my-rig: read at 120x40; its size was put back and its window-size override was unset]"]);
    });

    it("says so when a web terminal took the window over meanwhile, instead of claiming a give-back", async () => {
      const { err } = await run(["kept@my-rig", "--readable"]);
      expect(err).toEqual(["[rig capture: kept@my-rig: read at 120x40; a web terminal opened on it meanwhile and holds its window now; it gives the window back when it closes]"]);
    });

    it("says when the size couldn't be put back, without claiming it was", async () => {
      const { err } = await run(["sizeback@my-rig", "--readable"]);
      expect(err).toEqual(["[rig capture: sizeback@my-rig: read at 120x40; its window-size override was unset, but putting its size back failed: busy]"]);
    });

    it("a readable request waits out the daemon's readable budget; other captures keep the usual wait", async () => {
      const seen: Array<{ timeoutMs?: number } | undefined> = [];
      const deps = runningDeps(port);
      const spying = { ...deps, clientFactory: (url: string) => {
        const client = deps.clientFactory(url);
        const post = client.post.bind(client);
        client.post = ((path: string, body: unknown, options?: { timeoutMs?: number }) => { seen.push(options); return post(path, body, options as never); }) as typeof client.post;
        return client;
      } };
      const prog = new Command(); prog.exitOverride(); prog.addCommand(captureCommand(spying));
      await captureLogs(async () => { await prog.parseAsync(["node", "rig", "capture", "--rig", "my-rig", "--readable"]); });
      const plain = new Command(); plain.exitOverride(); plain.addCommand(captureCommand(spying));
      await captureLogs(async () => { await plain.parseAsync(["node", "rig", "capture", "--rig", "my-rig"]); });
      expect(seen.map((options) => options?.timeoutMs)).toEqual([15_000, undefined]);
    });

    it("--size WxH asks for that size", async () => {
      await run(["read@my-rig", "--size", "160x50"]);
      expect(requests.at(-1)!.readable).toEqual({ width: 160, height: 50 });
    });

    it("says why a window was left as it was", async () => {
      const { err } = await run(["pinned@my-rig", "--readable"]);
      expect(err).toEqual(["[rig capture: pinned@my-rig: not resized for reading: the window's size is pinned (its window-size is manual)]"]);
    });

    it("a bad --size is refused before any request", async () => {
      const before = requests.length;
      for (const size of ["120", "0x40", "120x", "abcxdef", "2000x40"]) {
        const { err, exitCode } = await run(["read@my-rig", "--size", size]);
        expect(err[0]).toContain("--size wants WIDTHxHEIGHT");
        expect(exitCode).toBe(1);
      }
      expect(requests.length).toBe(before);
    });

    it("a capture without it asks for nothing", async () => {
      await run(["read@my-rig"]);
      expect(requests.at(-1)).not.toHaveProperty("readable");
    });
  });

  describe("--lines N shows the last N lines (not N plus the visible pane)", () => {
    async function run(argv: string[]): Promise<{ out: string[]; err: string[] }> {
      const out: string[] = []; const err: string[] = [];
      const origLog = console.log; const origErr = console.error;
      console.log = (...args: unknown[]) => out.push(args.join(" ")); console.error = (...args: unknown[]) => err.push(args.join(" "));
      try { await makeCmd().parseAsync(["node", "rig", "capture", ...argv]); } finally { console.log = origLog; console.error = origErr; }
      return { out, err };
    }

    it("--lines 5 on a tall pane prints the last 5 lines, with the omitted count on stderr", async () => {
      const { out, err } = await run(["tall@my-rig", "--lines", "5"]);
      expect(out.join("\n").split("\n").filter(Boolean)).toEqual(["row22", "row23", "row24", "row25", "row26"]);
      expect(err).toEqual(["[rig capture: tall@my-rig: 21 earlier lines not shown; last 5 shown; activity unknown: rig ps --nodes]"]);
      expect(requests.at(-1)!.lines).toBe(5); // the daemon request is unchanged
    });

    it("--json reports the count returned, the count requested and the count left out", async () => {
      const { out, err } = await run(["tall@my-rig", "--lines", "5", "--json"]);
      const parsed = JSON.parse(out.join("\n"));
      expect(parsed).toMatchObject({ ok: true, lines: 5, requestedLines: 5, omittedLines: 21, activity: "unknown" });
      expect(parsed.activityNote).toContain("rig ps --nodes");
      expect(parsed.content).toBe("row22\nrow23\nrow24\nrow25\nrow26\n");
      expect(err).toEqual([]);
    });

    it("drops the empty rows below a short pane's content before counting", async () => {
      const { out } = await run(["short@my-rig", "--lines", "3", "--json"]);
      expect(JSON.parse(out.join("\n"))).toMatchObject({ content: "line4\nline5\n$\n", lines: 3, omittedLines: 4 });
    });

    it("a pane with fewer lines than asked returns them all and prints no note", async () => {
      const { out, err } = await run(["short@my-rig", "--lines", "50"]);
      expect(out.join("\n").split("\n").filter(Boolean)).toHaveLength(7);
      expect(err).toEqual([]);
      const json = JSON.parse((await run(["short@my-rig", "--lines", "50", "--json"])).out.join("\n"));
      expect(json, "nothing left out: no activity claim").not.toHaveProperty("activity");
    });

    it("a busy Claude seat: the default capture still shows it's busy; a cut that drops the indicator says unknown, not idle", async () => {
      const whole = JSON.parse((await run(["busy@my-rig", "--json"])).out.join("\n"));
      expect(whole.content).toContain("esc to interrupt");
      expect(whole).not.toHaveProperty("activity");
      const cut = await run(["busy@my-rig", "--lines", "3", "--json"]);
      const parsed = JSON.parse(cut.out.join("\n"));
      expect(parsed.content).not.toContain("esc to interrupt");
      expect(parsed).toMatchObject({ activity: "unknown", omittedLines: 5 });
      const kept = JSON.parse((await run(["busy@my-rig", "--lines", "3", "--history-plus-pane", "--json"])).out.join("\n"));
      expect(kept.content).toContain("esc to interrupt");
      expect(kept).not.toHaveProperty("activity");
    });

    it("without --lines the output is unchanged: 20 history lines plus the pane, JSON lines echoes the request", async () => {
      const { out, err } = await run(["tall@my-rig", "--json"]);
      const parsed = JSON.parse(out.join("\n"));
      expect(requests.at(-1)!.lines).toBe(20);
      expect(parsed.content).toBe(TALL);
      expect(parsed.lines).toBe(20);
      expect(parsed).not.toHaveProperty("requestedLines");
      expect(parsed).not.toHaveProperty("activity");
      expect(err).toEqual([]);
    });

    it("--history-plus-pane keeps the legacy output for an explicit --lines", async () => {
      const { out, err } = await run(["tall@my-rig", "--lines", "5", "--history-plus-pane", "--json"]);
      const parsed = JSON.parse(out.join("\n"));
      expect(parsed.content).toBe(TALL);
      expect(parsed).not.toHaveProperty("omittedLines");
      expect(err).toEqual([]);
    });

    it.each(["abc", "0"])("--lines %s keeps today's output", async (value) => {
      const { out } = await run(["tall@my-rig", "--lines", value, "--json"]);
      expect(JSON.parse(out.join("\n")).content).toBe(TALL);
    });

    it("--rig cuts each seat's capture and leaves a failed seat as it was", async () => {
      const { out, err } = await run(["--rig", "tall", "--lines", "2"]);
      expect(out).toEqual(["--- dev-impl@my-rig ---", "row25\nrow26\n", "--- dev-qa@my-rig ---", "qa output\n"]);
      expect(err).toEqual(["[rig capture: dev-impl@my-rig: 24 earlier lines not shown; last 2 shown; activity unknown: rig ps --nodes]"]);
      const json = await run(["--rig", "partial", "--lines", "2", "--json"]);
      const results = JSON.parse(json.out.join("\n")).results;
      expect(results[0]).toMatchObject({ ok: true, content: "impl output\n", lines: 1, requestedLines: 2, omittedLines: 0 });
      expect(results[0]).not.toHaveProperty("activity");
      expect(results[1]).toEqual({ ok: false, sessionName: "dev-qa@my-rig", error: "external CLI capture is not available" });
    });
  });
});
