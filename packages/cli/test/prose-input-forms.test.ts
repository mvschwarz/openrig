import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { Command } from "commander";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { createDb } from "../../daemon/src/db/connection.js";
import { migrate } from "../../daemon/src/db/migrate.js";
import { ALL_MIGRATIONS } from "../../daemon/src/db/all-migrations.js";
import { EventBus } from "../../daemon/src/domain/event-bus.js";
import { QueueRepository } from "../../daemon/src/domain/queue-repository.js";
import { queueRoutes } from "../../daemon/src/routes/queue.js";
import { DaemonClient } from "../src/client.js";
import { queueCommand } from "../src/commands/queue.js";
import { sendCommand, type SendDeps } from "../src/commands/send.js";
import { broadcastCommand } from "../src/commands/broadcast.js";
import { streamCommand, type StreamDeps } from "../src/commands/stream.js";
import { readMessageFile, resolveProseInput } from "../src/prose-input.js";
import { STATE_FILE } from "../src/daemon-lifecycle.js";

// Text a shell would act on if it parsed it: both forms of command substitution, a variable, quotes and newlines. It must
// reach OpenRig as these exact characters. The substitutions only echo, so nothing harmful runs even if a test regressed.
const SENTINEL =
  "Note with `echo PROSE-SENTINEL-BACKTICK` and $(echo PROSE-SENTINEL-SUBST), $HOME, 'single' & \"double\" quotes\nline 2 ünïcode ☑\n\n";

const tmpDirs: string[] = [];
function sentinelFile(content = SENTINEL): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prose-input-"));
  tmpDirs.push(dir);
  const file = path.join(dir, "prose.md");
  fs.writeFileSync(file, content, "utf8");
  return file;
}
afterAll(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

async function withStdin(text: string, fn: () => Promise<void>): Promise<void> {
  const fake = new PassThrough().end(text);
  const original = Object.getOwnPropertyDescriptor(process, "stdin");
  Object.defineProperty(process, "stdin", { value: fake, configurable: true });
  try {
    await fn();
  } finally {
    if (original) Object.defineProperty(process, "stdin", original);
    fake.destroy();
  }
}

/** Captures console and stderr output and the exit code of one command run. */
async function capture(fn: () => Promise<unknown>): Promise<{ stdout: string; stderr: string; exit: number | undefined }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const ol = console.log;
  const oe = console.error;
  const ow = process.stderr.write;
  console.log = (...a: unknown[]) => { stdout.push(a.join(" ")); };
  console.error = (...a: unknown[]) => { stderr.push(a.join(" ")); };
  process.stderr.write = ((chunk: string | Uint8Array) => { stderr.push(String(chunk)); return true; }) as typeof process.stderr.write;
  process.exitCode = undefined;
  try {
    await fn();
  } finally {
    console.log = ol;
    console.error = oe;
    process.stderr.write = ow;
  }
  const exit = process.exitCode;
  process.exitCode = 0;
  return { stdout: stdout.join("\n"), stderr: stderr.join("\n"), exit };
}

describe("resolveProseInput", () => {
  const FLAGS = { inline: "--reason", file: "--reason-file", noun: "reason" };

  it("returns undefined when neither form is given, and inline text verbatim", async () => {
    expect(await resolveProseInput({}, FLAGS)).toBeUndefined();
    expect(await resolveProseInput({ inline: SENTINEL }, FLAGS)).toBe(SENTINEL);
    expect(await resolveProseInput({ inline: "-" }, FLAGS)).toBe("-");
  });

  it("reads a file's exact UTF-8 text, and stdin for -", async () => {
    expect(await resolveProseInput({ file: sentinelFile() }, FLAGS)).toBe(SENTINEL);
    const reader = vi.fn(async () => SENTINEL);
    expect(await resolveProseInput({ file: "-" }, FLAGS, reader)).toBe(SENTINEL);
    expect(reader).toHaveBeenCalledTimes(1);
  });

  it("refuses both forms, naming the command's own flags, without reading either", async () => {
    const reader = vi.fn(async () => "unread");
    await expect(resolveProseInput({ inline: "x", file: "-" }, FLAGS, reader)).rejects.toMatchObject({
      fact: "Both --reason and --reason-file were passed; the reason source is ambiguous.",
      consequence: "The command did not run; the daemon was not contacted.",
      action: "Pass at most one of --reason or --reason-file.",
    });
    expect(reader).not.toHaveBeenCalled();
  });

  it("refuses an empty path, a missing path and a directory, naming the flag and the path", async () => {
    const consequence = "Nothing was sent.";
    await expect(resolveProseInput({ file: "" }, { ...FLAGS, consequence })).rejects.toMatchObject({
      fact: "--reason-file path is empty.", consequence,
    });
    const missing = path.join(os.tmpdir(), "prose-input-missing-4394.md");
    await expect(resolveProseInput({ file: missing }, FLAGS)).rejects.toMatchObject({
      fact: `--reason-file path does not exist: ${missing}`, action: expect.stringContaining("--reason-file -"),
    });
    const dir = path.dirname(sentinelFile());
    await expect(resolveProseInput({ file: dir }, FLAGS)).rejects.toMatchObject({
      fact: `--reason-file path is not a regular file: ${dir}`,
    });
  });

  it("readMessageFile refuses a message argument beside --text-file and reports it", async () => {
    let text: string | undefined = "unset";
    const out = await capture(async () => { text = await readMessageFile(sentinelFile(), "also an argument"); });
    expect(text).toBeUndefined();
    expect(out.exit).toBe(1);
    expect(out.stderr).toContain("Both a message argument and --text-file were given");
    expect(out.stderr).toContain("Nothing was sent; the daemon was not contacted.");
  });
});

// The queue verbs run against the real queue routes in-process, so each test sees what the daemon stored.
describe("queue verbs: --note-file, --reason-file and --text-file", () => {
  let db: Database.Database;
  let repo: QueueRepository;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let server: any;
  let port = 0;
  const seen: Array<{ method: string; path: string; raw: string }> = [];

  beforeAll(async () => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    const bus = new EventBus(db);
    repo = new QueueRepository(db, bus, { validateRig: () => true });
    const app = new Hono();
    app.use("*", async (c, next) => {
      seen.push({ method: c.req.method, path: c.req.path, raw: c.req.method === "POST" ? await c.req.raw.clone().text() : "" });
      c.set("eventBus" as never, bus);
      c.set("queueRepo" as never, repo);
      await next();
    });
    app.route("/api/queue", queueRoutes());
    await new Promise<void>((resolve) => {
      server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 }, (info: { port: number }) => { port = info.port; resolve(); });
    });
  });

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    db?.close();
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function deps(): any {
    const url = `http://127.0.0.1:${port}`;
    return {
      lifecycleDeps: {
        spawn: () => ({ pid: 1, unref() {} }), fetch: async () => ({ ok: true }), kill: () => true,
        readFile: (p: string) => (p === STATE_FILE ? JSON.stringify({ pid: 1, port, host: "127.0.0.1", db: "x", startedAt: "x" }) : null),
        writeFile() {}, removeFile() {}, exists: (p: string) => p === STATE_FILE, mkdirp() {}, openForAppend: () => 3, isProcessAlive: () => true,
      },
      clientFactory: (target: string) => {
        if (target !== url) throw new Error(`test-isolation guard: ${target} is not the in-process daemon ${url}`);
        return new DaemonClient(target);
      },
    };
  }

  const AMBIENT = ["OPENRIG_URL", "RIGGED_URL", "OPENRIG_PORT"] as const;
  function rig(args: string[]) {
    return capture(async () => {
      const saved = AMBIENT.map((k) => [k, process.env[k]] as const);
      for (const k of AMBIENT) delete process.env[k];
      try {
        await queueCommand(deps()).parseAsync(["node", "rig", ...args]);
      } finally {
        for (const [k, v] of saved) if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    });
  }
  const notes = (id: string) =>
    (db.prepare("SELECT transition_note FROM queue_transitions WHERE qitem_id = ? ORDER BY rowid").all(id) as Array<{ transition_note: string | null }>)
      .map((t) => t.transition_note);

  let id: string;
  beforeEach(async () => {
    vi.stubEnv("OPENRIG_SESSION_NAME", "dev-x@rig");
    seen.length = 0;
    id = (await repo.create({ sourceSession: "orch@rig", destinationSession: "dev-x@rig", body: "work" })).qitemId;
  });
  afterEach(() => vi.unstubAllEnvs());

  it("block --note-file records the file's exact text as the park note", async () => {
    const out = await rig(["block", id, "--on", "external:fixture", "--note-file", sentinelFile(), "--json"]);
    expect(out.exit, out.stderr).toBeFalsy();
    expect(repo.getByIdOrThrow(id).state).toBe("blocked");
    expect(notes(id).at(-1)).toBe(SENTINEL);
  });

  it("block --note-file - reads stdin and keeps the continuation prefix first", async () => {
    await withStdin(SENTINEL, async () => {
      const out = await rig(["block", id, "--on", "external:fixture", "--continuation", "resume the fixture", "--note-file", "-", "--json"]);
      expect(out.exit, out.stderr).toBeFalsy();
    });
    expect(notes(id).at(-1)).toBe(`continuation: resume the fixture\n\n${SENTINEL}`);
  });

  it("block still takes an inline --note, and refuses --note beside --note-file before contacting the daemon", async () => {
    const inline = await rig(["block", id, "--on", "external:fixture", "--note", "plain inline note", "--json"]);
    expect(inline.exit, inline.stderr).toBeFalsy();
    expect(notes(id).at(-1)).toBe("plain inline note");

    const other = (await repo.create({ sourceSession: "orch@rig", destinationSession: "dev-x@rig", body: "work" })).qitemId;
    seen.length = 0;
    const both = await rig(["block", other, "--on", "external:fixture", "--note", "x", "--note-file", sentinelFile()]);
    expect(both.exit).toBe(1);
    expect(seen).toEqual([]);
    expect(both.stderr).toContain("Both --note and --note-file were passed");
    expect(repo.getByIdOrThrow(other).state).toBe("pending");
  });

  it.each(["handoff", "handoff-and-complete"])("%s --note-file records the exact text on the source row", async (verb) => {
    const out = await rig([verb, id, "--to", "dev-y@rig", "--summary", "next step", "--note-file", sentinelFile(), "--no-nudge", "--json"]);
    expect(out.exit, out.stderr).toBeFalsy();
    expect(notes(id)).toContain(SENTINEL);
  });

  it.each(["handoff", "handoff-and-complete"])("%s --note-file - reads the note from stdin", async (verb) => {
    await withStdin(SENTINEL, async () => {
      const out = await rig([verb, id, "--to", "dev-y@rig", "--summary", "next step", "--note-file", "-", "--no-nudge", "--json"]);
      expect(out.exit, out.stderr).toBeFalsy();
    });
    expect(notes(id)).toContain(SENTINEL);
  });

  it.each([["--body-file", "-"], ["--body", "-"]])("handoff refuses %s %s beside --note-file - before reading stdin or contacting the daemon", async (flag, value) => {
    const before = repo.getByIdOrThrow(id);
    const out = await rig(["handoff", id, "--to", "dev-y@rig", "--summary", "s", flag, value, "--note-file", "-", "--no-nudge"]);
    expect(out.exit).toBe(1);
    expect(seen).toEqual([]);
    expect(repo.getByIdOrThrow(id)).toEqual(before);
    expect(out.stderr).toContain("stdin can be read only once");
  });

  it("handoff still takes an inline --note", async () => {
    const out = await rig(["handoff", id, "--to", "dev-y@rig", "--summary", "s", "--note", "plain inline note", "--no-nudge", "--json"]);
    expect(out.exit, out.stderr).toBeFalsy();
    expect(notes(id)).toContain("plain inline note");
  });

  it("unclaim --reason-file records the exact reason, and plain unclaim still records manual", async () => {
    repo.claim({ qitemId: id, destinationSession: "dev-x@rig" });
    const out = await rig(["unclaim", id, "--reason-file", sentinelFile(), "--json"]);
    expect(out.exit, out.stderr).toBeFalsy();
    expect(notes(id).at(-1)).toBe(`unclaimed: ${SENTINEL}`);

    repo.claim({ qitemId: id, destinationSession: "dev-x@rig" });
    const plain = await rig(["unclaim", id, "--json"]);
    expect(plain.exit, plain.stderr).toBeFalsy();
    expect(notes(id).at(-1)).toBe("unclaimed: manual");
  });

  it("fallback --reason-file sends the exact reason, and plain fallback still sends manual", async () => {
    const out = await rig(["fallback", id, "--destination", "dev-z@rig", "--reason-file", sentinelFile(), "--json"]);
    expect(out.exit, out.stderr).toBeFalsy();
    expect(JSON.parse(seen.find((r) => r.path.endsWith("/fallback"))!.raw).reason).toBe(SENTINEL);
    expect(repo.getByIdOrThrow(id).resolution).toBe(`fallback: ${SENTINEL}`);

    const other = (await repo.create({ sourceSession: "orch@rig", destinationSession: "dev-x@rig", body: "work" })).qitemId;
    seen.length = 0;
    const plain = await rig(["fallback", other, "--destination", "dev-z@rig", "--json"]);
    expect(plain.exit, plain.stderr).toBeFalsy();
    expect(JSON.parse(seen.find((r) => r.path.endsWith("/fallback"))!.raw).reason).toBe("manual");
  });

  it("relay-answer --text-file sends the person's exact words, and needs --text or --text-file", async () => {
    await rig(["relay-answer", id, "--attributed-to", "reader@external", "--channel", "slack", "--text-file", sentinelFile(), "--json"]);
    const posted = seen.find((r) => r.path.endsWith("/relayed-answer"));
    expect(JSON.parse(posted!.raw).text).toBe(SENTINEL);

    seen.length = 0;
    const neither = await rig(["relay-answer", id, "--attributed-to", "reader@external", "--channel", "slack"]);
    expect(neither.exit).toBe(1);
    expect(seen).toEqual([]);
    expect(neither.stderr).toContain("Neither --text nor --text-file was passed");
  });

  it("each verb's help names its file form and stdin", () => {
    const cmd = queueCommand(deps());
    for (const [verb, flag] of [["block", "--note-file"], ["handoff", "--note-file"], ["handoff-and-complete", "--note-file"],
      ["unclaim", "--reason-file"], ["fallback", "--reason-file"], ["relay-answer", "--text-file"]]) {
      const help = cmd.commands.find((c) => c.name() === verb)!.helpInformation().replace(/\s+/g, " ");
      expect(help, verb).toContain(`${flag} <path>`);
      expect(help, verb).toMatch(/use - for stdin/);
    }
  });
});

// rig send, rig broadcast and rig stream emit, against a stub client that records what each would post.
describe("message verbs: --text-file and --body-file", () => {
  type Post = { path: string; body: Record<string, unknown> };
  function stubDeps(posts: Post[], data: unknown = { ok: true, outcome: "delivered", sessionName: "dev-y@rig" }): SendDeps {
    const post = vi.fn(async (p: string, body: Record<string, unknown>) => { posts.push({ path: p, body }); return { status: 200, data }; });
    return {
      lifecycleDeps: {
        spawn: () => ({ pid: 1, unref() {} }), fetch: async () => ({ ok: true }), kill: () => true,
        readFile: (p: string) => (p === STATE_FILE ? JSON.stringify({ pid: 1, port: 1, host: "127.0.0.1", db: "x", startedAt: "x" }) : null),
        writeFile() {}, removeFile() {}, exists: (p: string) => p === STATE_FILE, mkdirp() {}, openForAppend: () => 3, isProcessAlive: () => true,
      },
      clientFactory: () => ({ post, get: vi.fn(async () => ({ status: 404, data: {} })) }),
    } as unknown as SendDeps;
  }
  function run(command: Command, args: string[]) {
    const program = new Command().exitOverride();
    program.addCommand(command);
    return capture(() => program.parseAsync(["node", "rig", ...args]));
  }
  beforeEach(() => vi.stubEnv("OPENRIG_SESSION_NAME", "dev-x@rig"));
  afterEach(() => vi.unstubAllEnvs());

  it("rig send --text-file sends the file's exact text to one seat", async () => {
    const posts: Post[] = [];
    const out = await run(sendCommand(stubDeps(posts)), ["send", "dev-y@rig", "--text-file", sentinelFile()]);
    expect(out.exit ?? 0, out.stderr).toBe(0);
    expect(posts.find((p) => p.path === "/api/transport/send")!.body.exactText).toBe(SENTINEL);
  });

  it("rig send --pod --text-file - sends stdin's exact text to the pod", async () => {
    const posts: Post[] = [];
    await withStdin(SENTINEL, async () => {
      await run(sendCommand(stubDeps(posts, { results: [] })), ["send", "--pod", "dev", "--text-file", "-"]);
    });
    expect(posts.length).toBeGreaterThan(0);
    expect(Object.values(posts[0]!.body)).toContain(SENTINEL);
  });

  it("rig send refuses a message argument beside --text-file, and an empty file, before sending", async () => {
    const posts: Post[] = [];
    const both = await run(sendCommand(stubDeps(posts)), ["send", "dev-y@rig", "argument text", "--text-file", sentinelFile()]);
    expect(both.exit).toBe(1);
    expect(both.stderr).toContain("Both a message argument and --text-file were given");
    const empty = await run(sendCommand(stubDeps(posts)), ["send", "dev-y@rig", "--text-file", sentinelFile("")]);
    expect(empty.exit).toBe(1);
    expect(empty.stderr).toMatch(/empty or whitespace-only/);
    expect(empty.stderr).toContain("--text-file");
    expect(posts).toEqual([]);
  });

  it("rig broadcast --text-file sends the file's exact text", async () => {
    const posts: Post[] = [];
    await run(broadcastCommand(stubDeps(posts, { total: 1, sent: 1, failed: 0, results: [{ ok: true, sessionName: "a@r" }] })),
      ["broadcast", "--rig", "r", "--text-file", sentinelFile()]);
    expect(Object.values(posts.find((p) => p.path === "/api/transport/broadcast")!.body)).toContain(SENTINEL);
  });

  it("under --json a prose refusal is the shared error object on stdout, for stream emit, send and broadcast", async () => {
    const posts: Post[] = [];
    const parse = (out: { stdout: string }) => JSON.parse(out.stdout.trim()) as { ok: boolean; error: { code: string; message: string } };
    const emit = await run(streamCommand(stubDeps(posts) as unknown as StreamDeps), ["stream", "emit", "--source", "dev-x@rig", "--json"]);
    expect(emit.exit).toBe(1);
    expect(parse(emit)).toMatchObject({ ok: false, error: { code: "body_required", message: expect.stringContaining("Neither --body nor --body-file") } });
    expect(emit.stderr).toBe("");
    const send = await run(sendCommand(stubDeps(posts)), ["send", "dev-y@rig", "argument text", "--text-file", sentinelFile(), "--json"]);
    expect(send.exit).toBe(1);
    expect(parse(send)).toMatchObject({ ok: false, error: { code: "prose_input_refused", message: expect.stringContaining("Both a message argument and --text-file") } });
    expect(send.stderr).toBe("");
    const broadcast = await run(broadcastCommand(stubDeps(posts)), ["broadcast", "--rig", "r", "--text-file", "/no/such/prose.md", "--json"]);
    expect(broadcast.exit).toBe(1);
    expect(parse(broadcast)).toMatchObject({ ok: false, error: { code: "prose_input_refused", message: expect.stringContaining("does not exist") } });
    expect(broadcast.stderr).toBe("");
    expect(posts).toEqual([]);
  });

  it("rig stream emit --body-file sends the exact body; it needs --body or --body-file, not both", async () => {
    const posts: Post[] = [];
    const deps = stubDeps(posts, { streamItemId: "s1" }) as unknown as StreamDeps;
    const out = await run(streamCommand(deps), ["stream", "emit", "--source", "dev-x@rig", "--body-file", sentinelFile()]);
    expect(out.exit ?? 0, out.stderr).toBe(0);
    expect(posts.find((p) => p.path === "/api/stream/emit")!.body.body).toBe(SENTINEL);

    posts.length = 0;
    const neither = await run(streamCommand(deps), ["stream", "emit", "--source", "dev-x@rig"]);
    expect(neither.exit).toBe(1);
    expect(neither.stderr).toContain("Neither --body nor --body-file was passed");
    const both = await run(streamCommand(deps), ["stream", "emit", "--source", "dev-x@rig", "--body", "x", "--body-file", sentinelFile()]);
    expect(both.exit).toBe(1);
    expect(both.stderr).toContain("Both --body and --body-file were passed");
    expect(posts).toEqual([]);
  });
});
