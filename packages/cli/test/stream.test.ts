import { describe, it, expect, vi, beforeEach } from "vitest";
import type { StreamDeps } from "../src/commands/stream.js";
import { createProgram } from "../src/index.js";
import { DaemonClient } from "../src/client.js";
import { Hono } from "hono";

/**
 * `rig stream` CLI tests — PL-004 Phase A revision (R1).
 *
 * Covers parser behavior, HTTP request shape, and non-2xx exit handling for
 * stream emit / list / show / archive plus the GA CLI watch consumer over the
 * already-shipped SSE route.
 */

vi.mock("../src/daemon-lifecycle.js", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../src/daemon-lifecycle.js");
  return {
    ...actual,
    getDaemonStatus: vi.fn(async () => ({ state: "running", healthy: true, pid: 1234, port: 7433 })),
    getDaemonUrl: vi.fn(() => "http://localhost:7433"),
  };
});

interface StubResponse {
  status: number;
  data: unknown;
}

function makeDeps(opts?: {
  routes?: Record<string, StubResponse>;
}): { deps: StreamDeps; calls: Array<{ method: string; path: string; body?: unknown }> } {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const routes = opts?.routes ?? {};
  return {
    calls,
    deps: {
      lifecycleDeps: {} as StreamDeps["lifecycleDeps"],
      clientFactory: () => ({
        baseUrl: "http://configured-stream-daemon.test:8444",
        get: vi.fn(async (path: string) => {
          calls.push({ method: "GET", path });
          return routes[`GET ${path}`] ?? { status: 200, data: [] };
        }),
        getText: vi.fn(async (path: string) => {
          calls.push({ method: "GET", path });
          return { status: 200, data: "" };
        }),
        post: vi.fn(async (path: string, body: unknown) => {
          calls.push({ method: "POST", path, body });
          return routes[`POST ${path}`] ?? { status: 201, data: { streamItemId: "stream-test-1" } };
        }),
        delete: vi.fn(async (path: string) => {
          calls.push({ method: "DELETE", path });
          return { status: 204, data: null };
        }),
        postText: vi.fn(async (path: string) => {
          calls.push({ method: "POST", path });
          return { status: 200, data: "" };
        }),
        postExpectText: vi.fn(async (path: string) => {
          calls.push({ method: "POST", path });
          return { status: 200, data: "" };
        }),
      }) as unknown as ReturnType<StreamDeps["clientFactory"]>,
    },
  };
}

describe("rig stream CLI", () => {
  let logs: string[];
  let errors: string[];

  beforeEach(() => {
    logs = [];
    errors = [];
    vi.spyOn(console, "log").mockImplementation((...args) => logs.push(args.join(" ")));
    vi.spyOn(console, "error").mockImplementation((...args) => errors.push(args.join(" ")));
    process.exitCode = undefined;
  });

  it("stream is registered on createProgram with emit/list/show/archive subcommands", () => {
    const { deps } = makeDeps();
    const program = createProgram({ streamDeps: deps });
    const streamCmd = program.commands.find((c) => c.name() === "stream");
    expect(streamCmd).toBeDefined();
    const subs = streamCmd!.commands.map((c) => c.name()).sort();
    expect(subs).toContain("emit");
    expect(subs).toContain("list");
    expect(subs).toContain("show");
    expect(subs).toContain("archive");
  });

  it("emit POSTs to /api/stream/emit with sourceSession + body", async () => {
    const { deps, calls } = makeDeps({
      routes: {
        "POST /api/stream/emit": {
          status: 201,
          data: { streamItemId: "stream-emitted", streamSortKey: "01KQ...", tsEmitted: "2026-05-03T00:00:00Z" },
        },
      },
    });
    const program = createProgram({ streamDeps: deps });
    program.exitOverride();
    await program.parseAsync([
      "node", "rig", "stream", "emit",
      "--source", "alice@rig",
      "--body", "stream content",
      "--json",
    ]);
    const call = calls.find((c) => c.path === "/api/stream/emit");
    expect(call).toBeDefined();
    const body = call!.body as Record<string, unknown>;
    expect(body.sourceSession).toBe("alice@rig");
    expect(body.body).toBe("stream content");
  });

  it("emit with --id passes idempotent stream_item_id through", async () => {
    const { deps, calls } = makeDeps();
    const program = createProgram({ streamDeps: deps });
    program.exitOverride();
    await program.parseAsync([
      "node", "rig", "stream", "emit",
      "--source", "alice@rig",
      "--body", "x",
      "--id", "stream-fixed-id",
    ]);
    const call = calls.find((c) => c.path === "/api/stream/emit");
    expect((call!.body as { streamItemId: string }).streamItemId).toBe("stream-fixed-id");
  });

  it("an emit whose reply is late or unreadable names the retry that can't add a second item", async () => {
    const { runProgram } = await import("../src/cli-error.js");
    const { DaemonConnectionError, DaemonResponseError, DaemonTimeoutError } = await import("../src/client.js");
    const run = async (error: Error, extra: string[]) => {
      const deps: StreamDeps = {
        lifecycleDeps: {} as StreamDeps["lifecycleDeps"],
        clientFactory: () => ({ post: vi.fn(async () => { throw error; }) }) as unknown as ReturnType<StreamDeps["clientFactory"]>,
      };
      const lines: string[] = [];
      let code = 0;
      await runProgram(createProgram({ streamDeps: deps }),
        ["node", "rig", "stream", "emit", "--source", "alice@rig", "--body", "x", ...extra],
        { out: (l) => lines.push(l), err: (l) => lines.push(l), exit: (c) => { code = c; } });
      return { text: lines.join("\n"), code };
    };
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-06T20:00:00.000Z"));
    vi.stubEnv("OPENRIG_SESSION_NAME", "");
    vi.stubEnv("RIGGED_SESSION_NAME", "");
    try {
      const withId = await run(new DaemonTimeoutError("Request to http://localhost:7433/api/stream/emit timed out after 5000ms"), ["--id", "obs-1"]);
      expect(withId.text).toContain("repeat the same emit with --id 'obs-1'; the daemon keeps one item per ID");
      expect(withId.text).toContain("rig stream show 'obs-1'");
      expect(withId.code).toBe(1);

      const withoutId = await run(new DaemonTimeoutError("Request to http://localhost:7433/api/stream/emit timed out after 5000ms"), []);
      expect(withoutId.text).toContain("this emit had no --id, so emitting again can add a second item");
      expect(withoutId.text).toContain("rig stream list --source 'alice@rig' --since 2026-11-06T19:55:00.000Z");
      expect(withoutId.text).toContain("Pass a stable --id on emits so a later retry is safe.");

      // The daemon records the seat env's session, not --source, so the check names that seat.
      vi.stubEnv("OPENRIG_SESSION_NAME", "bob@rig");
      const unreadable = await run(new DaemonResponseError(502, ""), []);
      expect(unreadable.text).toContain("rig stream list --source 'bob@rig' --since 2026-11-06T19:55:00.000Z");

      // A refused connection delivered nothing: no "may still land".
      const refused = await run(new DaemonConnectionError("connect ECONNREFUSED 127.0.0.1:7433", "ECONNREFUSED"), []);
      expect(refused.text).not.toContain("may still land");
    } finally {
      now.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("list GETs /api/stream/list with limit + sourceSession query", async () => {
    const { deps, calls } = makeDeps({
      routes: { "GET /api/stream/list?sourceSession=bob%40rig&limit=20": { status: 200, data: [] } },
    });
    const program = createProgram({ streamDeps: deps });
    program.exitOverride();
    await program.parseAsync([
      "node", "rig", "stream", "list",
      "--source", "bob@rig",
      "--limit", "20",
      "--json",
    ]);
    const call = calls.find((c) => c.method === "GET" && c.path.startsWith("/api/stream/list"));
    expect(call).toBeDefined();
    expect(call!.path).toContain("sourceSession=bob%40rig");
    expect(call!.path).toContain("limit=20");
  });

  it.each([false, true])("metadata-only list keeps filters and prints metadata (json=%s)", async (json) => {
    const path = "/api/stream/list/metadata?sourceSession=alice%40rig&hintDestination=bob%40rig&hintTag=context&since=2026-08-03T09%3A00%3A00Z&until=2026-08-03T10%3A00%3A00Z&limit=2&afterSortKey=key-1&includeArchived=true";
    const metadata = [{ streamItemId: "obs-1", sourceSession: "alice@rig", tsEmitted: "2026-08-03T09:00:00Z",
      streamSortKey: "key-2", format: "text", hintType: null, hintUrgency: null,
      hintDestination: "bob@rig", hintTags: ["context"], interrupt: false, archivedAt: null }];
    const { deps, calls } = makeDeps({ routes: { [`GET ${path}`]: { status: 200, data: metadata } } });
    await createProgram({ streamDeps: deps }).parseAsync([
      "node", "rig", "stream", "list", "--metadata-only", "--source", "alice@rig",
      "--hint-destination", "bob@rig", "--tag", "context", "--since", "2026-08-03T09:00:00Z",
      "--until", "2026-08-03T10:00:00Z", "--limit", "2", "--after", "key-1", "--include-archived",
      ...(json ? ["--json"] : []),
    ]);
    expect(calls).toEqual([{ method: "GET", path }]);
    expect(JSON.parse(logs.join("\n"))).toEqual(metadata);
    expect(logs.join("\n")).not.toMatch(/body|excerpt/);
    expect(process.exitCode).toBeUndefined();
  });

  it.each(["json", "text"])("metadata-only refuses an older daemon's %s 404 without requesting observation text", async (kind) => {
    const oldDaemon = new Hono();
    const bodyReads: string[] = [];
    // Model the old route: unknown query fields are ignored and a normal list always returns bodies.
    oldDaemon.get("/api/stream/list", c => {
      bodyReads.push(c.req.path);
      return c.json([{ streamItemId: "retained-1", body: "observation text must stay on the daemon" }]);
    });
    // A one-segment metadata endpoint would collide with an observation's ID here.
    oldDaemon.get("/api/stream/:streamItemId", c => {
      bodyReads.push(c.req.path);
      return c.json({ streamItemId: c.req.param("streamItemId"), body: "observation text must stay on the daemon" });
    });
    if (kind === "json") oldDaemon.notFound(c => c.json({ error: "not_found" }, 404));
    const requests: string[] = [];
    const { deps } = makeDeps();
    deps.clientFactory = baseUrl => new DaemonClient(baseUrl, {
      fetchImpl: async (input, init) => {
        const request = new Request(input, init);
        requests.push(new URL(request.url).pathname);
        return oldDaemon.request(request);
      },
    });
    await createProgram({ streamDeps: deps }).parseAsync(["node", "rig", "stream", "list", "--metadata-only", "--json"]);
    expect(requests).toEqual(["/api/stream/list/metadata"]);
    expect(bodyReads).toEqual([]);
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(logs.join("\n"))).toMatchObject({ error: "stream_metadata_unsupported" });
    expect([...logs, ...errors].join("\n")).not.toContain("observation text must stay on the daemon");

    // Positive control: the same old daemon still serves bodies to an ordinary list.
    logs.length = 0;
    process.exitCode = undefined;
    await createProgram({ streamDeps: deps }).parseAsync(["node", "rig", "stream", "list", "--json"]);
    expect(bodyReads).toEqual(["/api/stream/list"]);
    expect(logs.join("\n")).toContain("observation text must stay on the daemon");
    expect(process.exitCode).toBeUndefined();
  });

  it("metadata-only keeps an empty page distinct from an unsupported daemon", async () => {
    const { deps, calls } = makeDeps();
    await createProgram({ streamDeps: deps }).parseAsync(["node", "rig", "stream", "list", "--metadata-only", "--json"]);
    expect(calls).toEqual([{ method: "GET", path: "/api/stream/list/metadata?limit=100" }]);
    expect(JSON.parse(logs.join("\n"))).toEqual([]);
    expect(process.exitCode).toBeUndefined();
  });

  it("metadata-only preserves expired-cursor errors without falling back", async () => {
    const path = "/api/stream/list/metadata?limit=100&afterSortKey=pruned";
    const error = { error: "stream_cursor_expired", afterSortKey: "pruned" };
    const { deps, calls } = makeDeps({ routes: { [`GET ${path}`]: { status: 410, data: error } } });
    await createProgram({ streamDeps: deps }).parseAsync(["node", "rig", "stream", "list", "--metadata-only", "--after", "pruned", "--json"]);
    expect(calls).toEqual([{ method: "GET", path }]);
    expect(JSON.parse(logs.join("\n"))).toEqual(error);
    expect(process.exitCode).toBe(1);
  });

  it("show GETs /api/stream/:id", async () => {
    const { deps, calls } = makeDeps({
      routes: { "GET /api/stream/stream-x": { status: 200, data: { streamItemId: "stream-x" } } },
    });
    const program = createProgram({ streamDeps: deps });
    program.exitOverride();
    await program.parseAsync([
      "node", "rig", "stream", "show", "stream-x",
      "--json",
    ]);
    const call = calls.find((c) => c.method === "GET" && c.path === "/api/stream/stream-x");
    expect(call).toBeDefined();
  });

  it("archive POSTs to /api/stream/:id/archive", async () => {
    const { deps, calls } = makeDeps({
      routes: { "POST /api/stream/stream-x/archive": { status: 200, data: { ok: true } } },
    });
    const program = createProgram({ streamDeps: deps });
    program.exitOverride();
    await program.parseAsync([
      "node", "rig", "stream", "archive", "stream-x",
      "--json",
    ]);
    const call = calls.find((c) => c.method === "POST" && c.path === "/api/stream/stream-x/archive");
    expect(call).toBeDefined();
  });

  it("non-2xx response on emit exits non-zero with structured error in JSON", async () => {
    const { deps } = makeDeps({
      routes: {
        "POST /api/stream/emit": {
          status: 400,
          data: { error: "sourceSession is required" },
        },
      },
    });
    const program = createProgram({ streamDeps: deps });
    program.exitOverride();
    await program.parseAsync([
      "node", "rig", "stream", "emit",
      "--source", "alice@rig",
      "--body", "x",
      "--json",
    ]);
    expect(process.exitCode).toBe(1);
    const out = logs.join("\n");
    expect(out).toContain("sourceSession is required");
  });

  it("show 404 for nonexistent id exits non-zero", async () => {
    const { deps } = makeDeps({
      routes: { "GET /api/stream/missing": { status: 404, data: { error: "stream item not found" } } },
    });
    const program = createProgram({ streamDeps: deps });
    program.exitOverride();
    await program.parseAsync([
      "node", "rig", "stream", "show", "missing",
      "--json",
    ]);
    expect(process.exitCode).toBe(1);
  });

  it("emit passes observation format through without changing required flags", async () => {
    const { deps, calls } = makeDeps();
    const program = createProgram({ streamDeps: deps });
    program.exitOverride();
    await program.parseAsync([
      "node", "rig", "stream", "emit",
      "--source", "alice@rig",
      "--body", "structured observation",
      "--format", "markdown",
    ]);
    const body = calls.find((call) => call.path === "/api/stream/emit")!.body as Record<string, unknown>;
    expect(body.format).toBe("markdown");
  });

  it("list passes exact tag and time-window filters through", async () => {
    const { deps, calls } = makeDeps();
    const program = createProgram({ streamDeps: deps });
    program.exitOverride();
    await program.parseAsync([
      "node", "rig", "stream", "list",
      "--tag", "review",
      "--since", "2026-08-03T09:00:00.000Z",
      "--until", "2026-08-03T10:00:00.000Z",
    ]);
    const call = calls.find((entry) => entry.method === "GET" && entry.path.startsWith("/api/stream/list"));
    expect(call?.path).toContain("hintTag=review");
    expect(call?.path).toContain("since=2026-08-03T09%3A00%3A00.000Z");
    expect(call?.path).toContain("until=2026-08-03T10%3A00%3A00.000Z");
  });

  it("watch consumes chunk-safe UTF-8, CRLF, multi-event, and EOF SSE frames as JSON lines", async () => {
    const { deps } = makeDeps();
    const encoder = new TextEncoder();
    const items = [
      { streamItemId: "stream-1", tsEmitted: "2026-08-03T09:00:00.000Z", sourceSession: "alice@rig", body: "café" },
      { streamItemId: "stream-2", tsEmitted: "2026-08-03T09:01:00.000Z", sourceSession: "bob@rig", body: "second" },
      { streamItemId: "stream-3", tsEmitted: "2026-08-03T09:02:00.000Z", sourceSession: "carol@rig", body: "eof" },
    ];
    const payload = `id: stream-1\r\ndata: ${JSON.stringify(items[0])}\r\n\r\ndata: ${JSON.stringify(items[1])}\n\ndata: not-json\n\ndata: ${JSON.stringify(items[2])}`;
    const bytes = encoder.encode(payload);
    const unicodeStart = bytes.findIndex((byte) => byte === 0xc3);
    const firstDelimiter = payload.indexOf("\r\n\r\n");
    const cuts = [3, unicodeStart + 1, unicodeStart + 2, firstDelimiter + 1, firstDelimiter + 4, bytes.length - 9]
      .filter((cut, index, all) => cut > 0 && cut < bytes.length && all.indexOf(cut) === index)
      .sort((a, b) => a - b);
    const chunks: Uint8Array[] = [];
    let start = 0;
    for (const cut of cuts) {
      chunks.push(bytes.slice(start, cut));
      start = cut;
    }
    chunks.push(bytes.slice(start));
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    });
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      expect(String(input)).toBe("http://configured-stream-daemon.test:8444/api/stream/sse");
      return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    });
    deps.fetchImpl = fetchImpl as typeof fetch;

    const program = createProgram({ streamDeps: deps });
    program.exitOverride();
    await program.parseAsync(["node", "rig", "stream", "watch", "--json"]);

    expect(logs).toEqual(items.map((item) => JSON.stringify(item)));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBeUndefined();
  });

  it("watch renders timestamp, source, and body for humans", async () => {
    const { deps } = makeDeps();
    const item = {
      streamItemId: "stream-1",
      tsEmitted: "2026-08-03T09:00:00.000Z",
      sourceSession: "alice@rig",
      body: "noticed",
    };
    deps.fetchImpl = vi.fn(async () => new Response(`data: ${JSON.stringify(item)}\n\n`, { status: 200 })) as typeof fetch;
    const program = createProgram({ streamDeps: deps });
    program.exitOverride();
    await program.parseAsync(["node", "rig", "stream", "watch"]);
    expect(logs).toEqual(["[2026-08-03T09:00:00.000Z alice@rig] noticed"]);
  });

  it("watch names HTTP, missing-body, and transport failures without reconnecting", async () => {
    const runWatch = async (fetchImpl: ReturnType<typeof vi.fn>) => {
      const { deps } = makeDeps();
      deps.fetchImpl = fetchImpl as typeof fetch;
      const program = createProgram({ streamDeps: deps });
      program.exitOverride();
      await program.parseAsync(["node", "rig", "stream", "watch"]);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(process.exitCode).toBe(2);
      process.exitCode = undefined;
    };

    const cancel = vi.fn();
    await runWatch(vi.fn(async () => new Response(new ReadableStream({ cancel }), { status: 503 })));
    expect(cancel).toHaveBeenCalledOnce();
    await runWatch(vi.fn(async () => new Response(null, { status: 200 })));
    await runWatch(vi.fn(async () => { throw new Error("socket closed"); }));

    expect(errors).toEqual([
      "Watch failed (HTTP 503)",
      "Watch failed: response body missing",
      "Watch error: socket closed",
    ]);
  });
  it("hub readers: subscribe, subscriptions, unsubscribe and read send the reader, filter and page size", async () => {
    const { deps, calls } = makeDeps();
    const run = async (...args: string[]) => {
      const program = createProgram({ streamDeps: deps });
      program.exitOverride();
      await program.parseAsync(["node", "rig", "stream", ...args, "--json"]);
    };
    await run("subscribe", "dev-lead@rig", "--tags", "ci, pr", "--type", "incident");
    await run("subscriptions");
    await run("unsubscribe", "dev-lead@rig");
    await run("read", "--limit", "5");
    expect(calls).toEqual([
      { method: "POST", path: "/api/stream/subscriptions", body: { readerSession: "dev-lead@rig", hintTags: ["ci", "pr"], hintType: "incident" } },
      { method: "GET", path: "/api/stream/subscriptions" },
      { method: "DELETE", path: "/api/stream/subscriptions/dev-lead%40rig" },
      { method: "POST", path: "/api/stream/read", body: { limit: 5 } },
    ]);
    await run("read", "--limit", "0");
    expect(calls).toHaveLength(4);
    expect(errors).toContain("--limit must be a positive integer");
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
  });
  it("act sends exactly one action: linked work, a decline with its reason, or a duplicate", async () => {
    const { deps, calls } = makeDeps();
    const run = async (...args: string[]) => {
      const program = createProgram({ streamDeps: deps });
      program.exitOverride();
      await program.parseAsync(["node", "rig", "stream", "act", "S1", ...args, "--json"]);
    };
    await run("--work", "q-7");
    await run("--decline", "not mine");
    await run("--duplicate", "q-2", "--reader", "qa@rig");
    expect(calls).toEqual([
      { method: "POST", path: "/api/stream/S1/act", body: { action: "act", workQitemId: "q-7" } },
      { method: "POST", path: "/api/stream/S1/act", body: { action: "decline", reason: "not mine" } },
      { method: "POST", path: "/api/stream/S1/act", body: { action: "duplicate", duplicateOf: "q-2", reader: "qa@rig" } },
    ]);
    await run("--work", "q-7", "--decline", "x");
    await run();
    expect(calls).toHaveLength(3);
    expect(errors.filter((e) => e === "Give exactly one of --work, --decline or --duplicate")).toHaveLength(2);
    process.exitCode = undefined;
  });
});
