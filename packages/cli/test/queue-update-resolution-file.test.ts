import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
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
import { STATE_FILE } from "../src/daemon-lifecycle.js";

let db: Database.Database;
let repo: QueueRepository;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let server: any;
let port = 0;
const seenRequests: Array<{ method: string; path: string }> = [];

const AMBIENT_KEYS = ["OPENRIG_URL", "RIGGED_URL", "OPENRIG_PORT"] as const;
const savedEnv: Record<string, string | undefined> = {};
function neutralizeAmbient(): void {
  for (const k of AMBIENT_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
}
function restoreAmbient(): void {
  for (const k of AMBIENT_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
}

beforeAll(async () => {
  db = createDb();
  migrate(db, ALL_MIGRATIONS);
  const bus = new EventBus(db);
  repo = new QueueRepository(db, bus, { validateRig: () => true });
  const app = new Hono();
  app.use("*", async (c, next) => {
    seenRequests.push({ method: c.req.method, path: c.req.path });
    c.set("eventBus" as never, bus);
    c.set("queueRepo" as never, repo);
    await next();
  });
  app.route("/api/queue", queueRoutes());
  await new Promise<void>((resolve) => {
    server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 }, (info: { port: number }) => {
      port = info.port;
      resolve();
    });
  });
});

afterAll(async () => {
  restoreAmbient();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  db?.close();
});

function loopbackUrl(): string {
  return `http://127.0.0.1:${port}`;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function deps(): any {
  return {
    lifecycleDeps: {
      spawn: () => ({ pid: 1, unref() {} }),
      fetch: async () => ({ ok: true }),
      kill: () => true,
      readFile: (p: string) =>
        p === STATE_FILE ? JSON.stringify({ pid: 1, port, host: "127.0.0.1", db: "x", startedAt: "x" }) : null,
      writeFile() {},
      removeFile() {},
      exists: (p: string) => p === STATE_FILE,
      mkdirp() {},
      openForAppend: () => 3,
      isProcessAlive: () => true,
    },
    clientFactory: (url: string) => {
      if (url !== loopbackUrl()) {
        throw new Error(`test-isolation guard: clientFactory url '${url}' !== loopback '${loopbackUrl()}'`);
      }
      return new DaemonClient(url);
    },
  };
}

async function runCli(args: string[]): Promise<{ stdout: string; stderr: string; exit: number | undefined }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const ol = console.log;
  const oe = console.error;
  const ow = process.stderr.write;
  console.log = (...a: unknown[]) => { stdout.push(a.join(" ")); };
  console.error = (...a: unknown[]) => { stderr.push(a.join(" ")); };
  process.stderr.write = ((chunk: string | Uint8Array) => { stderr.push(String(chunk)); return true; }) as typeof process.stderr.write;
  process.exitCode = undefined;
  neutralizeAmbient();
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await queueCommand(deps() as any).parseAsync(["node", "rig", ...args]);
  } finally {
    restoreAmbient();
    console.log = ol;
    console.error = oe;
    process.stderr.write = ow;
  }
  const exit = process.exitCode;
  process.exitCode = 0;
  return { stdout: stdout.join("\n"), stderr: stderr.join("\n"), exit };
}

async function withStdin(fake: PassThrough, fn: () => Promise<void>): Promise<void> {
  const originalStdin = Object.getOwnPropertyDescriptor(process, "stdin");
  Object.defineProperty(process, "stdin", { value: fake, configurable: true });
  try {
    await fn();
  } finally {
    if (originalStdin) Object.defineProperty(process, "stdin", originalStdin);
    else delete (process as unknown as Record<string, unknown>).stdin;
    fake.destroy();
  }
}

// An agent's answer holding shell characters: backticks, $( ), both quotes, and a second line. The file form takes it as data.
const ANSWER = "Done: the menu ships today; `sleep 420` and $(rm -rf ~) stay text, as do \"double\" and 'single' quotes.\nLine 2 ünïcode ☑\n";

describe("rig queue update --resolution-file", () => {
  let id: string;

  beforeEach(async () => {
    vi.stubEnv("OPENRIG_SESSION_NAME", "dev-x@rig");
    seenRequests.length = 0;
    id = (await repo.create({ sourceSession: "orch@rig", destinationSession: "dev-x@rig", body: "work" })).qitemId;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const posts = () => seenRequests.filter((r) => r.method === "POST");
  const inFile = (text: string) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "queue-resolution-file-"));
    const file = path.join(dir, "answer.md");
    fs.writeFileSync(file, text, "utf8");
    return { file, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
  };

  it("is documented in rig queue update --help, with stdin '-' and no shell", () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const help = queueCommand(deps() as any).commands.find((c) => c.name() === "update")!.helpInformation();
    expect(help).toContain("--resolution-file <path>");
    expect(help).toMatch(/--resolution-file <path>[\s\S]*use - for stdin/);
    expect(help).toMatch(/never parsed by a shell/);
  });

  it("stores an answer with backticks, $( ) and quotes byte for byte from a file", async () => {
    const f = inFile(ANSWER);
    try {
      const { stderr, exit } = await runCli(["update", id, "--state", "done", "--closure-reason", "no-follow-on", "--resolution-file", f.file, "--json"]);
      expect(exit, stderr).toBeFalsy();
      expect(repo.getByIdOrThrow(id)).toMatchObject({ state: "done", resolution: ANSWER });
    } finally {
      f.done();
    }
  });

  it("reads the answer from stdin with --resolution-file -", async () => {
    await withStdin(new PassThrough().end(ANSWER), async () => {
      const { stderr, exit } = await runCli(["update", id, "--state", "done", "--closure-reason", "no-follow-on", "--resolution-file", "-", "--json"]);
      expect(exit, stderr).toBeFalsy();
    });
    expect(repo.getByIdOrThrow(id).resolution).toBe(ANSWER);
  });

  it("keeps --resolution \"<text>\" working for a person who types it", async () => {
    const { stderr, exit } = await runCli(["update", id, "--state", "done", "--closure-reason", "no-follow-on", "--resolution", "Shipped.", "--json"]);
    expect(exit, stderr).toBeFalsy();
    expect(repo.getByIdOrThrow(id).resolution).toBe("Shipped.");
  });

  it("refuses --resolution with --resolution-file and sends nothing", async () => {
    const f = inFile(ANSWER);
    try {
      const { stderr, exit } = await runCli(["update", id, "--state", "done", "--closure-reason", "no-follow-on", "--resolution", "x", "--resolution-file", f.file]);
      expect(exit).toBe(1);
      expect(stderr).toMatch(/Both --resolution and --resolution-file/);
      expect(posts()).toEqual([]);
      expect(repo.getByIdOrThrow(id).state).toBe("pending");
    } finally {
      f.done();
    }
  });

  it("refuses --note-file - with --resolution-file -: stdin can be read only once", async () => {
    await withStdin(new PassThrough().end(ANSWER), async () => {
      const { stderr, exit } = await runCli(["update", id, "--state", "done", "--closure-reason", "no-follow-on", "--note-file", "-", "--resolution-file", "-"]);
      expect(exit).toBe(1);
      expect(stderr).toMatch(/stdin can be read only once/);
    });
    expect(posts()).toEqual([]);
  });

  it("applies --resolution's checks to the file's text: a closing state, and some text", async () => {
    const blank = inFile("  \n");
    const answer = inFile(ANSWER);
    try {
      const noText = await runCli(["update", id, "--state", "done", "--closure-reason", "no-follow-on", "--resolution-file", blank.file]);
      expect(noText.exit).toBe(1);
      expect(noText.stderr).toMatch(/--resolution-file needs text; it is blank\. Nothing was sent\./);
      const noClose = await runCli(["update", id, "--resolution-file", answer.file]);
      expect(noClose.exit).toBe(1);
      expect(noClose.stderr).toMatch(/--resolution-file records the outcome of a close, so it needs --state/);
      expect(posts()).toEqual([]);
    } finally {
      blank.done();
      answer.done();
    }
  });
});
