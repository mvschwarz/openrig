import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";

// A pass-through cpSync. When `swapStagedRoot` is on, the copy's result is replaced by a symlink to the source, as a
// source root swapped for a symlink between refresh's checks and its copy would leave it. Off, it is the real cpSync.
const copyRace = vi.hoisted(() => ({ swapStagedRoot: false }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const cpSync: typeof fs.cpSync = (src, dest, opts) => {
    fs.cpSync(src, dest, opts);
    if (copyRace.swapStagedRoot && typeof src === "string" && typeof dest === "string") {
      fs.rmSync(dest, { recursive: true, force: true });
      fs.symlinkSync(src, dest);
    }
  };
  return { ...fs, default: { ...fs, cpSync }, cpSync };
});
import http from "node:http";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { Command } from "commander";
import { specsCommand } from "../src/commands/specs.js";
import { DaemonClient } from "../src/client.js";
import { STATE_FILE, type LifecycleDeps, type DaemonState } from "../src/daemon-lifecycle.js";
import type { StatusDeps } from "../src/commands/status.js";

function mockLifecycleDeps(): LifecycleDeps {
  return { spawn: vi.fn(() => ({ pid: 1, unref: vi.fn() }) as never), fetch: vi.fn(async () => ({ ok: true })), kill: vi.fn(() => true), readFile: vi.fn(() => null), writeFile: vi.fn(), removeFile: vi.fn(), exists: vi.fn(() => false), mkdirp: vi.fn(), openForAppend: vi.fn(() => 3), isProcessAlive: vi.fn(() => true) };
}

function captureLogs(fn: () => Promise<void>): Promise<{ logs: string[]; exitCode: number | undefined }> {
  return new Promise(async (resolve) => {
    const logs: string[] = [];
    const origLog = console.log; const origErr = console.error; const origExitCode = process.exitCode; process.exitCode = undefined;
    console.log = (...args: unknown[]) => logs.push(args.join(" ")); console.error = (...args: unknown[]) => logs.push(args.join(" "));
    try { await fn(); } finally { console.log = origLog; console.error = origErr; } const exitCode = process.exitCode; process.exitCode = origExitCode; resolve({ logs, exitCode });
  });
}

function captureOutputs(fn: () => Promise<void>): Promise<{ stdout: string[]; stderr: string[]; exitCode: number | undefined }> {
  return new Promise(async (resolve) => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    const origExitCode = process.exitCode;
    process.exitCode = undefined;
    console.log = (...args: unknown[]) => stdout.push(args.join(" "));
    console.error = (...args: unknown[]) => stderr.push(args.join(" "));
    try {
      await fn();
    } finally {
      console.log = origLog;
      console.error = origErr;
    }
    const exitCode = process.exitCode;
    process.exitCode = origExitCode;
    resolve({ stdout, stderr, exitCode });
  });
}

function runningDeps(port: number): StatusDeps {
  return { lifecycleDeps: { ...mockLifecycleDeps(), exists: vi.fn((p: string) => p === STATE_FILE), readFile: vi.fn((p: string) => { if (p === STATE_FILE) return JSON.stringify({ pid: 123, port, db: "test.sqlite", startedAt: "2026-04-03T00:00:00Z" } as DaemonState); return null; }), fetch: vi.fn(async () => ({ ok: true })) }, clientFactory: (baseUrl) => new DaemonClient(baseUrl) };
}

const LIBRARY_ENTRIES = [
  { id: "abc123", kind: "rig", name: "review-rig", version: "0.2", sourceType: "builtin", sourcePath: "/builtin/review-rig.yaml", relativePath: "review-rig.yaml", updatedAt: "2026-04-01T00:00:00Z", summary: "A review rig" },
  { id: "def456", kind: "agent", name: "impl-agent", version: "1.0", sourceType: "user_file", sourcePath: "/home/user/.openrig/specs/impl-agent.yaml", relativePath: "impl-agent.yaml", updatedAt: "2026-04-01T00:00:00Z" },
];

const RIG_REVIEW = {
  sourceState: "library_item", kind: "rig", name: "review-rig", version: "0.2", format: "pod_aware",
  libraryEntryId: "abc123", sourcePath: "/builtin/review-rig.yaml",
  pods: [{ id: "dev", label: "Dev", members: [{ id: "impl", agentRef: "local:agents/impl", runtime: "claude-code", profile: "default" }], edges: [] }],
  edges: [], graph: { nodes: [], edges: [] }, raw: "name: review-rig\n",
};

describe("Specs CLI", () => {
  let server: http.Server;
  let port: number;
  let lastLibraryUrl = "";
  const libraryRequests: string[] = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const rawUrl = req.url ?? "";
      libraryRequests.push(rawUrl);
      const url = decodeURIComponent(rawUrl);
      if (url === "/api/specs/library" || url.startsWith("/api/specs/library?")) {
        lastLibraryUrl = url;
        res.writeHead(200, { "Content-Type": "application/json" });
        const kind = new URL(`http://localhost${url}`).searchParams.get("kind");
        const filtered = kind ? LIBRARY_ENTRIES.filter((e) => e.kind === kind) : LIBRARY_ENTRIES;
        res.end(JSON.stringify(filtered));
      } else if (url === "/api/specs/library/abc123") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ entry: LIBRARY_ENTRIES[0], yaml: "name: review-rig\n" }));
      } else if (url === "/api/specs/library/abc123/review") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(RIG_REVIEW));
      } else if (url === "/api/specs/library/abc123" && req.method === "DELETE") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, id: "abc123", name: "review-rig" }));
      } else if (url === "/api/specs/library/abc123/rename" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          ok: true,
          entry: { ...LIBRARY_ENTRIES[0], id: "renamed123", name: "renamed-rig", sourcePath: "/builtin/renamed-rig.yaml" },
        }));
      } else if (url === "/api/specs/library/sync" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(LIBRARY_ENTRIES));
      } else {
        res.writeHead(404).end();
      }
    });
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
    port = (server.address() as { port: number }).port;
  });

  afterAll(() => { server.close(); });

  function makeCmd(): Command {
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(specsCommand(runningDeps(port)));
    return prog;
  }

  it("specs help calls out managed apps in the library", () => {
    const logs: string[] = [];
    const cmd = makeCmd().commands.find((c) => c.name() === "specs")!;
    cmd.configureOutput({ writeOut: (str) => logs.push(str), writeErr: (str) => logs.push(str) });
    cmd.outputHelp();
    const help = logs.join("");
    expect(help).toContain("Browse, preview, and manage the spec library, including managed apps");
    expect(help).toContain("rig specs ls");
    expect(help).toContain("rig specs preview secrets-manager");
    expect(help).toContain("Add a spec file or full spec directory to the user library");
  });

  it("specs ls prints library entries", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "specs", "ls"]);
    });
    const output = logs.join("\n");
    expect(output).toContain("review-rig");
    expect(output).toContain("impl-agent");
  });

  it("specs ls --json prints raw JSON array", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "specs", "ls", "--json"]);
    });
    const parsed = JSON.parse(logs.join("\n"));
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed.length).toBe(2);
  });

  it("requests hidden built-ins only when explicitly asked", async () => {
    await captureLogs(async () => { await makeCmd().parseAsync(["node", "rig", "specs", "ls", "--include-builtins", "--kind", "rig"]); });
    const params = new URL(`http://localhost${lastLibraryUrl}`).searchParams;
    expect(params.get("kind")).toBe("rig");
    expect(params.get("include_builtins")).toBe("true");
  });

  it("specs ls --kind warns on unrecognized kind and still queries daemon", async () => {
    const requestStart = libraryRequests.length;
    const { stdout, stderr, exitCode } = await captureOutputs(async () => {
      await makeCmd().parseAsync(["node", "rig", "specs", "ls", "--kind", "invalid"]);
    });
    expect(stderr.join("\n")).toContain("Warning: unrecognized --kind 'invalid'. Supported kinds: rig, agent, workflow");
    expect(stdout.join("\n")).toContain("No invalid specs found");
    expect(exitCode).toBeUndefined();
    expect(libraryRequests.slice(requestStart)).toContain("/api/specs/library?kind=invalid");
  });

  it("specs ls --kind '' warns on empty kind and still queries daemon", async () => {
    const requestStart = libraryRequests.length;
    const { stdout, stderr, exitCode } = await captureOutputs(async () => {
      await makeCmd().parseAsync(["node", "rig", "specs", "ls", "--kind", ""]);
    });
    expect(stderr.join("\n")).toContain("Warning: unrecognized --kind ''. Supported kinds: rig, agent, workflow");
    expect(stdout.join("\n")).toContain("No specs found");
    expect(exitCode).toBeUndefined();
    expect(libraryRequests.slice(requestStart)).toContain("/api/specs/library?kind=");
  });

  it("specs ls --kind encodes special characters in daemon request", async () => {
    const requestStart = libraryRequests.length;
    await makeCmd().parseAsync(["node", "rig", "specs", "ls", "--kind", "rig#draft"]);
    expect(libraryRequests.slice(requestStart)).toContain("/api/specs/library?kind=rig%23draft");
  });

  it("filters an unknown kind even when built-ins are requested", async () => {
    const { stdout, stderr } = await captureOutputs(async () => {
      await makeCmd().parseAsync(["node", "rig", "specs", "ls", "--kind", "rig&kind=agent", "--include-builtins", "--json"]);
    });
    expect(stderr.join("\n")).toContain("Warning: unrecognized --kind");
    expect(JSON.parse(stdout.join("\n"))).toEqual([]);
    expect(new URL(`http://localhost${libraryRequests.at(-1)}`).searchParams.get("kind")).toBe("rig&kind=agent");
    expect(new URL(`http://localhost${libraryRequests.at(-1)}`).searchParams.get("include_builtins")).toBe("true");
  });

  it.each(["rig", "agent", "workflow"])("specs ls --kind %s runs without warning", async (kind) => {
    const requestStart = libraryRequests.length;
    const { stderr, exitCode } = await captureOutputs(async () => {
      await makeCmd().parseAsync(["node", "rig", "specs", "ls", "--kind", kind]);
    });
    expect(stderr.join("\n")).not.toContain("Warning:");
    expect(exitCode).toBeUndefined();
    expect(libraryRequests.slice(requestStart)).toContain(`/api/specs/library?kind=${kind}`);
  });

  it("specs ls with --kind reports 'No <kind> specs found' when empty", async () => {
    const { stdout, stderr } = await captureOutputs(async () => {
      await makeCmd().parseAsync(["node", "rig", "specs", "ls", "--kind", "workflow"]);
    });
    expect(stdout.join("\n")).toContain("No workflow specs found");
    expect(stdout.join("\n")).not.toContain("No specs in library");
    expect(stderr.join("\n")).not.toContain("Warning:");
  });

  it("specs ls --kind invalid --json emits parseable JSON on stdout and warning on stderr", async () => {
    const { stdout, stderr } = await captureOutputs(async () => {
      await makeCmd().parseAsync(["node", "rig", "specs", "ls", "--kind", "invalid", "--json"]);
    });
    expect(stderr.join("\n")).toContain("Warning: unrecognized --kind 'invalid'. Supported kinds: rig, agent, workflow");
    const parsed = JSON.parse(stdout.join("\n"));
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed.length).toBe(0);
  });

  it("specs show resolves by name and prints metadata", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "specs", "show", "review-rig"]);
    });
    const output = logs.join("\n");
    expect(output).toContain("review-rig");
    expect(output).toContain("/builtin/review-rig.yaml");
  });

  it("specs show with ambiguous name errors with candidates", async () => {
    // Create a server with duplicate names
    const dupServer = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify([
        { ...LIBRARY_ENTRIES[0], id: "aaa" },
        { ...LIBRARY_ENTRIES[0], id: "bbb", sourcePath: "/other/review-rig.yaml" },
      ]));
    });
    await new Promise<void>((resolve) => { dupServer.listen(0, "127.0.0.1", resolve); });
    const dupPort = (dupServer.address() as { port: number }).port;

    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(specsCommand(runningDeps(dupPort)));

    const { logs, exitCode } = await captureLogs(async () => {
      await prog.parseAsync(["node", "rig", "specs", "show", "review-rig"]);
    });
    dupServer.close();

    expect(logs.join("\n")).toContain("ambiguous");
    expect(exitCode).toBe(1);
  });

  it("specs show --kind resolves same-name rig/workflow entries", async () => {
    const dupServer = http.createServer((req, res) => {
      const url = decodeURIComponent(req.url ?? "");
      if (url.startsWith("/api/specs/library?kind=rig")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([{ ...LIBRARY_ENTRIES[0], id: "rig-same", kind: "rig", name: "conveyor" }]));
      } else {
        res.writeHead(404).end();
      }
    });
    await new Promise<void>((resolve) => { dupServer.listen(0, "127.0.0.1", resolve); });
    const dupPort = (dupServer.address() as { port: number }).port;

    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(specsCommand(runningDeps(dupPort)));

    const { logs, exitCode } = await captureLogs(async () => {
      await prog.parseAsync(["node", "rig", "specs", "show", "conveyor", "--kind", "rig"]);
    });
    dupServer.close();

    const output = logs.join("\n");
    expect(output).toContain("Kind:     rig");
    expect(output).toContain("/builtin/review-rig.yaml");
    expect(exitCode).toBeUndefined();
  });

  it("specs show --kind warns on unrecognized kind and still queries daemon", async () => {
    const requestStart = libraryRequests.length;
    const { stderr, exitCode } = await captureOutputs(async () => {
      await makeCmd().parseAsync(["node", "rig", "specs", "show", "review-rig", "--kind", "invalid"]);
    });
    expect(stderr.join("\n")).toContain("Warning: unrecognized --kind 'invalid'. Supported kinds: rig, agent, workflow");
    expect(stderr.join("\n")).toContain("Spec 'review-rig' not found in invalid library");
    expect(exitCode).toBe(1);
    expect(libraryRequests.slice(requestStart)).toContain("/api/specs/library?kind=invalid");
  });

  it("specs preview --kind warns on unrecognized kind and still queries daemon", async () => {
    const requestStart = libraryRequests.length;
    const { stderr, exitCode } = await captureOutputs(async () => {
      await makeCmd().parseAsync(["node", "rig", "specs", "preview", "review-rig", "--kind", "invalid"]);
    });
    expect(stderr.join("\n")).toContain("Warning: unrecognized --kind 'invalid'. Supported kinds: rig, agent, workflow");
    expect(stderr.join("\n")).toContain("Spec 'review-rig' not found in invalid library");
    expect(exitCode).toBe(1);
    expect(libraryRequests.slice(requestStart)).toContain("/api/specs/library?kind=invalid");
  });

  it("specs show not-found error points people back to managed apps in the library", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "specs", "show", "missing-app"]);
    });

    expect(logs.join("\n")).toContain("Run 'rig specs ls' to see available rigs, agents, workflows, and managed apps.");
    expect(exitCode).toBe(1);
  });

  it("specs preview --json returns structured review", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "specs", "preview", "review-rig", "--kind", "rig", "--json"]);
    });
    const parsed = JSON.parse(logs.join("\n"));
    expect(parsed.kind).toBe("rig");
    expect(parsed.sourceState).toBe("library_item");
    expect(parsed.libraryEntryId).toBe("abc123");
  });

  it.each([
    ["starter", "builtin", "rig", true],
    ["factory", "builtin", "rig", true],
    ["starter", "user_file", "rig", false],
    ["research", "builtin", "rig", false],
    ["starter", "builtin", "agent", false],
  ])("preview %s/%s/%s keeps the review and scopes first-team guidance", async (name, sourceType, kind, guided) => {
    const entry = { ...LIBRARY_ENTRIES[0], name, sourceType, kind };
    const review = { ...RIG_REVIEW, name, kind };
    const previewServer = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(req.url?.endsWith("/review") ? review : [entry]));
    });
    await new Promise<void>(resolve => { previewServer.listen(0, "127.0.0.1", resolve); });
    try {
      for (const json of [false, true]) {
        const program = new Command().addCommand(specsCommand(runningDeps((previewServer.address() as { port: number }).port)));
        const { logs, exitCode } = await captureLogs(() => program.parseAsync([
          "node", "rig", "specs", "preview", entry.id, "--kind", String(kind), ...(json ? ["--json"] : []),
        ]).then(() => {}));
        expect(exitCode).toBeUndefined();
        const output = logs.join("\n");
        if (guided) {
          expect(output).toContain("starter (builder + reviewer");
          expect(output).toContain("workshop (lead + builder + QA + reviewer");
          expect(output).toContain("factory (seven agents");
          expect(output).toContain("Unless you already picked a team");
          expect(output).toContain("sketch all three");
          expect(output).toContain("recommend one for your goal");
        } else {
          expect(output).not.toContain("First-team choices");
        }
        if (json) {
          const { guidance, ...original } = JSON.parse(output);
          expect(original).toEqual(review);
          expect(guidance?.length ?? 0).toBe(guided ? 1 : 0);
        }
      }
    } finally {
      await new Promise<void>(resolve => { previewServer.close(() => resolve()); });
    }
  });

  it("specs sync reports updated count", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "specs", "sync"]);
    });
    expect(logs.join("\n")).toContain("2");
  });

  it("specs add validates, copies, and reports entry ID", async () => {
    const { mkdtempSync, writeFileSync, rmSync, existsSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");

    // Use temp OpenRig home to avoid polluting real ~/.openrig/specs/
    const tmpDir = mkdtempSync(join(tmpdir(), "specs-add-"));
    const specPath = join(tmpDir, "test-spec.yaml");
    writeFileSync(specPath, 'name: test-spec\nversion: "0.2"\npods: []\nedges: []\n');
    const savedHome = process.env["HOME"];
    const savedOpenRigHome = process.env["OPENRIG_HOME"];
    process.env["HOME"] = tmpDir;
    process.env["OPENRIG_HOME"] = join(tmpDir, ".openrig");

    const addServer = http.createServer((req, res) => {
      const url = decodeURIComponent(req.url ?? "");
      let body = "";
      req.on("data", (chunk: Buffer) => { body += chunk; });
      req.on("end", () => {
        if (url.startsWith("/api/specs/review/rig") && req.method === "POST") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ kind: "rig", name: "test-spec" }));
        } else if (url === "/api/specs/library/sync" && req.method === "POST") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify([{ id: "new-id", kind: "rig", name: "test-spec", sourcePath: join(tmpDir, ".openrig", "specs", "test-spec.yaml") }]));
        } else if (url === "/api/specs/library") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify([]));
        } else {
          res.writeHead(404).end();
        }
      });
    });
    await new Promise<void>((resolve) => { addServer.listen(0, "127.0.0.1", resolve); });
    const addPort = (addServer.address() as { port: number }).port;

    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(specsCommand(runningDeps(addPort)));

    const { logs } = await captureLogs(async () => {
      await prog.parseAsync(["node", "rig", "specs", "add", specPath]);
    });

    addServer.close();

    // Verify it copied to temp HOME, not real HOME
    expect(existsSync(join(tmpDir, ".openrig", "specs", "test-spec.yaml"))).toBe(true);

    process.env["HOME"] = savedHome;
    if (savedOpenRigHome !== undefined) process.env["OPENRIG_HOME"] = savedOpenRigHome;
    else delete process.env["OPENRIG_HOME"];
    rmSync(tmpDir, { recursive: true, force: true });

    const output = logs.join("\n");
    expect(output).toContain("Added");
    expect(output).toContain("test-spec");
    expect(output).toContain("ID:");
  });

  it("specs add installs a full rig directory with adjacent resources", async () => {
    const { mkdtempSync, writeFileSync, mkdirSync, rmSync, existsSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");

    const tmpDir = mkdtempSync(join(tmpdir(), "specs-add-dir-"));
    const specDir = join(tmpDir, "building-openrig");
    mkdirSync(join(specDir, "guidance"), { recursive: true });
    mkdirSync(join(specDir, "agents", "lead", "guidance"), { recursive: true });
    writeFileSync(join(specDir, "guidance", "builder.md"), "# Builder Context\n");
    writeFileSync(join(specDir, "agents", "lead", "guidance", "role.md"), "# Lead Role\n");
    writeFileSync(join(specDir, "agents", "lead", "agent.yaml"), [
      'name: lead',
      'version: "1.0"',
      'profiles:',
      '  default:',
      '    uses:',
      '      skills: []',
      '      guidance: []',
      '      subagents: []',
      '      hooks: []',
      '      runtime_resources: []',
      '',
    ].join("\n"));
    writeFileSync(join(specDir, "rig.yaml"), [
      'version: "0.2"',
      'name: building-openrig',
      'startup:',
      '  files:',
      '    - path: guidance/builder.md',
      '      delivery_hint: guidance_merge',
      '      required: true',
      'pods:',
      '  - id: orch',
      '    label: Orchestration',
      '    members:',
      '      - id: lead',
      '        agent_ref: "local:agents/lead"',
      '        profile: default',
      '        runtime: codex',
      '        cwd: "."',
      '    edges: []',
      'edges: []',
      '',
    ].join("\n"));

    const savedHome = process.env["HOME"];
    const savedOpenRigHome = process.env["OPENRIG_HOME"];
    process.env["HOME"] = tmpDir;
    process.env["OPENRIG_HOME"] = join(tmpDir, ".openrig");

    const addServer = http.createServer((req, res) => {
      const url = decodeURIComponent(req.url ?? "");
      req.resume();
      req.on("end", () => {
        if (url.startsWith("/api/specs/review/rig") && req.method === "POST") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ kind: "rig", name: "building-openrig" }));
        } else if (url === "/api/specs/library/sync" && req.method === "POST") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify([{
            id: "dir-id",
            kind: "rig",
            name: "building-openrig",
            sourcePath: join(tmpDir, ".openrig", "specs", "building-openrig", "rig.yaml"),
          }]));
        } else if (url === "/api/specs/library") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify([]));
        } else {
          res.writeHead(404).end();
        }
      });
    });
    await new Promise<void>((resolve) => { addServer.listen(0, "127.0.0.1", resolve); });
    const addPort = (addServer.address() as { port: number }).port;

    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(specsCommand(runningDeps(addPort)));

    try {
      const { logs } = await captureLogs(async () => {
        await prog.parseAsync(["node", "rig", "specs", "add", specDir]);
      });

      expect(existsSync(join(tmpDir, ".openrig", "specs", "building-openrig", "rig.yaml"))).toBe(true);
      expect(existsSync(join(tmpDir, ".openrig", "specs", "building-openrig", "guidance", "builder.md"))).toBe(true);
      expect(existsSync(join(tmpDir, ".openrig", "specs", "building-openrig", "agents", "lead", "agent.yaml"))).toBe(true);
      expect(logs.join("\n")).toContain("building-openrig");
      expect(logs.join("\n")).toContain("ID:");
    } finally {
      addServer.close();
      process.env["HOME"] = savedHome;
      if (savedOpenRigHome !== undefined) process.env["OPENRIG_HOME"] = savedOpenRigHome;
      else delete process.env["OPENRIG_HOME"];
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("specs remove resolves by name and reports deletion", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "specs", "remove", "review-rig"]);
    });

    expect(exitCode).toBeUndefined();
    expect(logs.join("\n")).toContain("Removed");
    expect(logs.join("\n")).toContain("review-rig");
  });

  it("specs rename resolves by name and reports the new entry", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "specs", "rename", "review-rig", "renamed-rig"]);
    });

    expect(exitCode).toBeUndefined();
    expect(logs.join("\n")).toContain("Renamed");
    expect(logs.join("\n")).toContain("renamed-rig");
  });
});

interface RefreshFixture {
  tmpDir: string;
  userRoot: string;
  requests: string[];
  /** Installed bytes seen by the daemon at each library sync, keyed by path relative to userRoot. */
  syncReads: Array<Record<string, string>>;
  setEntries(entries: Array<Record<string, string>>, readOnSync?: string[]): void;
  /** Runs inside the rig review request, before the daemon answers. */
  onReview(hook: () => void): void;
  /** The host identity the daemon reports from /healthz; this home's own identity is LOCAL_HOST_ID. */
  setDaemonHostId(id: string): void;
  /** An HTTP status for the sync answer, or -1 for a 200 answer that isn't JSON. */
  failSync(status: number): void;
  run(args: string[]): Promise<{ stdout: string[]; stderr: string[]; exitCode: number | undefined }>;
  close(): Promise<void>;
}

const LOCAL_HOST_ID = "host-a1b2c3d4";

async function startRefreshFixture(): Promise<RefreshFixture> {
  const tmpDir = mkdtempSync(join(tmpdir(), "specs-refresh-"));
  const userRoot = join(tmpDir, ".openrig", "specs");
  const dbPath = join(tmpDir, "identity.sqlite");
  vi.stubEnv("HOME", tmpDir);
  vi.stubEnv("OPENRIG_HOME", join(tmpDir, ".openrig"));
  vi.stubEnv("OPENRIG_DB", dbPath);
  vi.stubEnv("RIGGED_DB", "");
  const db = new Database(dbPath);
  db.exec("CREATE TABLE self_host_identity (singleton INTEGER PRIMARY KEY, host_id TEXT)");
  db.prepare("INSERT INTO self_host_identity VALUES (1, ?)").run(LOCAL_HOST_ID);
  db.close();

  const requests: string[] = [];
  const syncReads: Array<Record<string, string>> = [];
  let entries: Array<Record<string, string>> = [];
  let readOnSync: string[] = [];
  let reviewHook: () => void = () => {};
  let daemonHostId = LOCAL_HOST_ID;
  let syncStatus = 200;
  const server = http.createServer((req, res) => {
    const url = decodeURIComponent(req.url ?? "");
    let body = "";
    req.on("data", (chunk: Buffer) => { body += chunk; });
    req.on("end", () => {
      requests.push(`${req.method} ${url}`);
      res.setHeader("Content-Type", "application/json");
      if (url === "/healthz") {
        res.end(JSON.stringify({ selfHostId: daemonHostId }));
      } else if (url === "/api/specs/library" || url.startsWith("/api/specs/library?")) {
        res.end(JSON.stringify(entries));
      } else if (url === "/api/specs/review/rig" && req.method === "POST") {
        reviewHook();
        const yaml = (JSON.parse(body) as { yaml: string }).yaml;
        if (yaml.includes("invalid: true")) {
          res.writeHead(400).end(JSON.stringify({ errors: ["invalid"] }));
          return;
        }
        res.end(JSON.stringify({ kind: "rig", name: /^name:\s*(\S+)/m.exec(yaml)?.[1] }));
      } else if (url === "/api/specs/review/agent" && req.method === "POST") {
        res.writeHead(400).end(JSON.stringify({ errors: ["not an agent"] }));
      } else if (url === "/api/specs/library/sync" && req.method === "POST") {
        if (syncStatus >= 400) {
          res.writeHead(syncStatus).end(JSON.stringify({ error: "scan failed" }));
          return;
        }
        if (syncStatus === -1) {
          // A 200 answer that isn't JSON: the client throws instead of returning a status.
          res.end("not json");
          return;
        }
        syncReads.push(Object.fromEntries(readOnSync.map((rel) => [rel, readFileSync(join(userRoot, rel), "utf-8")])));
        res.end(JSON.stringify(entries));
      } else {
        res.writeHead(404).end();
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, resolve);
  });
  const port = (server.address() as { port: number }).port;

  return {
    tmpDir,
    userRoot,
    requests,
    syncReads,
    setEntries(next, nextReadOnSync = []) {
      entries = next;
      readOnSync = nextReadOnSync;
    },
    onReview(hook) { reviewHook = hook; },
    setDaemonHostId(id) { daemonHostId = id; },
    failSync(status) { syncStatus = status; },
    run(args) {
      const prog = new Command();
      prog.exitOverride();
      prog.addCommand(specsCommand(runningDeps(port)));
      return captureOutputs(async () => {
        await prog.parseAsync(["node", "rig", "specs", ...args]);
      });
    },
    async close() {
      await new Promise<void>((resolve) => { server.close(() => resolve()); });
      vi.unstubAllEnvs();
      rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

function userEntry(userRoot: string, rel: string, name: string, id = `id-${name}`): Record<string, string> {
  return {
    id, kind: "rig", name, version: "0.2", sourceType: "user_file",
    sourcePath: join(userRoot, rel), relativePath: rel, updatedAt: "2026-11-30T00:00:00Z",
  };
}

const rigYaml = (name: string, marker: string) => `name: ${name}\nversion: "0.2"\n# ${marker}\npods: []\nedges: []\n`;

describe("Specs refresh", () => {
  let fx: RefreshFixture;
  beforeEach(async () => { fx = await startRefreshFixture(); });
  afterEach(async () => { await fx.close(); });

  const reviewOrSyncRequests = () => fx.requests.filter((r) => r.startsWith("POST /api/specs/library/sync") || r.startsWith("POST /api/specs/review"));

  function installFile(rel: string, content: string): void {
    mkdirSync(dirname(join(fx.userRoot, rel)), { recursive: true });
    writeFileSync(join(fx.userRoot, rel), content);
  }

  it("specs add records the original path, and refresh copies the edited file again before the library rescan", async () => {
    const sourcePath = join(fx.tmpDir, "repo", "team.yaml");
    mkdirSync(join(fx.tmpDir, "repo"));
    writeFileSync(sourcePath, rigYaml("team", "v1"));
    fx.setEntries([userEntry(fx.userRoot, "team.yaml", "team")], ["team.yaml"]);

    expect((await fx.run(["add", sourcePath])).exitCode).toBeUndefined();
    expect(JSON.parse(readFileSync(join(fx.userRoot, ".openrig-spec-sources.json"), "utf-8"))).toEqual({
      "team.yaml": { path: sourcePath },
    });

    writeFileSync(sourcePath, rigYaml("team", "v2"));
    const refreshed = await fx.run(["refresh", "team"]);

    expect(refreshed.exitCode).toBeUndefined();
    expect(refreshed.stdout.join("\n")).toContain(`Refreshed rig spec 'team' at ${join(fx.userRoot, "team.yaml")} from ${sourcePath}`);
    expect(refreshed.stdout.join("\n")).toContain("ID: id-team");
    expect(readFileSync(join(fx.userRoot, "team.yaml"), "utf-8")).toBe(rigYaml("team", "v2"));
    // The rescan after refresh is the same sync call and sees the new bytes.
    expect(fx.syncReads.at(-1)).toEqual({ "team.yaml": rigYaml("team", "v2") });
  });

  it("specs refresh replaces a whole spec directory from its recorded path", async () => {
    const sourceDir = join(fx.tmpDir, "repo", "crew");
    mkdirSync(join(sourceDir, "guidance"), { recursive: true });
    writeFileSync(join(sourceDir, "rig.yaml"), rigYaml("crew", "v1"));
    writeFileSync(join(sourceDir, "guidance", "old.md"), "# Old\n");
    fx.setEntries([userEntry(fx.userRoot, join("crew", "rig.yaml"), "crew")]);
    expect((await fx.run(["add", sourceDir])).exitCode).toBeUndefined();

    rmSync(join(sourceDir, "guidance", "old.md"));
    writeFileSync(join(sourceDir, "guidance", "new.md"), "# New\n");
    writeFileSync(join(sourceDir, "rig.yaml"), rigYaml("crew", "v2"));
    const refreshed = await fx.run(["refresh", "crew", "--json"]);

    expect(refreshed.exitCode).toBeUndefined();
    expect(JSON.parse(refreshed.stdout.join("\n"))).toMatchObject({
      name: "crew", kind: "rig", path: join(fx.userRoot, "crew"), from: sourceDir, id: "id-crew",
    });
    expect(readFileSync(join(fx.userRoot, "crew", "rig.yaml"), "utf-8")).toBe(rigYaml("crew", "v2"));
    expect(readFileSync(join(fx.userRoot, "crew", "guidance", "new.md"), "utf-8")).toBe("# New\n");
    expect(existsSync(join(fx.userRoot, "crew", "guidance", "old.md"))).toBe(false);
    expect(readdirSync(fx.userRoot).sort()).toEqual([".openrig-spec-sources.json", "crew"]);
  });

  it("specs refresh needs --from once for a spec with no recorded path, then reuses it", async () => {
    installFile("legacy.yaml", rigYaml("legacy", "installed"));
    const sourcePath = join(fx.tmpDir, "legacy-source.yaml");
    writeFileSync(sourcePath, rigYaml("legacy", "v2"));
    fx.setEntries([userEntry(fx.userRoot, "legacy.yaml", "legacy")]);

    const refused = await fx.run(["refresh", "legacy"]);
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr.join("\n")).toContain("No original path is recorded for 'legacy'. Run 'rig specs refresh legacy --from <path>'");
    expect(readFileSync(join(fx.userRoot, "legacy.yaml"), "utf-8")).toBe(rigYaml("legacy", "installed"));
    expect(reviewOrSyncRequests()).toEqual([]);

    expect((await fx.run(["refresh", "legacy", "--from", sourcePath])).exitCode).toBeUndefined();
    expect(readFileSync(join(fx.userRoot, "legacy.yaml"), "utf-8")).toBe(rigYaml("legacy", "v2"));

    writeFileSync(sourcePath, rigYaml("legacy", "v3"));
    expect((await fx.run(["refresh", "legacy"])).exitCode).toBeUndefined();
    expect(readFileSync(join(fx.userRoot, "legacy.yaml"), "utf-8")).toBe(rigYaml("legacy", "v3"));
  });

  it("specs refresh installs the bytes the daemon validated, even if the source changes during validation", async () => {
    installFile("team.yaml", rigYaml("team", "installed"));
    const sourcePath = join(fx.tmpDir, "source.yaml");
    writeFileSync(sourcePath, rigYaml("team", "v2"));
    fx.setEntries([userEntry(fx.userRoot, "team.yaml", "team")]);
    fx.onReview(() => writeFileSync(sourcePath, `${rigYaml("team", "saved during review")}invalid: true\n`));

    const result = await fx.run(["refresh", "team", "--from", sourcePath]);

    expect(result.exitCode).toBeUndefined();
    expect(readFileSync(join(fx.userRoot, "team.yaml"), "utf-8")).toBe(rigYaml("team", "v2"));
  });

  it("specs refresh refuses when the daemon is not this home's own daemon, even with an identical library path", async () => {
    installFile("team.yaml", rigYaml("team", "installed"));
    const sourcePath = join(fx.tmpDir, "source.yaml");
    writeFileSync(sourcePath, rigYaml("team", "v2"));
    fx.setEntries([userEntry(fx.userRoot, "team.yaml", "team")]);
    fx.setDaemonHostId("host-other999");

    const result = await fx.run(["refresh", "team", "--from", sourcePath]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr.join("\n")).toContain("could not be confirmed as this home's own daemon");
    expect(readFileSync(join(fx.userRoot, "team.yaml"), "utf-8")).toBe(rigYaml("team", "installed"));
    expect(existsSync(join(fx.userRoot, ".openrig-spec-sources.json"))).toBe(false);
    expect(fx.requests.filter((r) => r.startsWith("GET /api/specs/library") || r.startsWith("POST"))).toEqual([]);
  });

  it.each([
    { scenario: "inside the library copy", from: (root: string) => join(root, "crew", "nested") },
    { scenario: "the library copy itself", from: (root: string) => join(root, "crew") },
  ])("specs refresh refuses a source $scenario and keeps both source and library copy", async ({ from }) => {
    installFile(join("crew", "rig.yaml"), rigYaml("crew", "installed"));
    installFile(join("crew", "nested", "rig.yaml"), rigYaml("crew", "nested"));
    fx.setEntries([userEntry(fx.userRoot, join("crew", "rig.yaml"), "crew")]);

    const result = await fx.run(["refresh", "crew", "--from", from(fx.userRoot)]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr.join("\n")).toContain("overlaps the library copy");
    expect(readFileSync(join(fx.userRoot, "crew", "rig.yaml"), "utf-8")).toBe(rigYaml("crew", "installed"));
    expect(readFileSync(join(fx.userRoot, "crew", "nested", "rig.yaml"), "utf-8")).toBe(rigYaml("crew", "nested"));
    expect(reviewOrSyncRequests()).toEqual([]);
  });

  it.each([
    {
      scenario: "the source path is a symlink",
      arrange: (root: string, tmp: string) => {
        writeFileSync(join(tmp, "real.yaml"), rigYaml("team", "v2"));
        symlinkSync(join(tmp, "real.yaml"), join(tmp, "link.yaml"));
        return ["refresh", "team", "--from", join(tmp, "link.yaml")];
      },
      expected: "Spec path must not be a symlink",
    },
    {
      scenario: "the source is a directory symlink written with a trailing slash",
      arrange: (root: string, tmp: string) => {
        rmSync(join(root, "team.yaml"));
        mkdirSync(join(root, "crew"));
        writeFileSync(join(root, "crew", "rig.yaml"), rigYaml("team", "installed"));
        mkdirSync(join(tmp, "real-crew"));
        writeFileSync(join(tmp, "real-crew", "rig.yaml"), rigYaml("team", "v2"));
        symlinkSync(join(tmp, "real-crew"), join(tmp, "crew-link"));
        return ["refresh", "team", "--from", `${join(tmp, "crew-link")}/`];
      },
      installed: join("crew", "rig.yaml"),
      expected: "Spec path must not be a symlink",
    },
    {
      scenario: "the source directory contains a symlink",
      arrange: (root: string, tmp: string) => {
        rmSync(join(root, "team.yaml"));
        mkdirSync(join(root, "crew"));
        writeFileSync(join(root, "crew", "rig.yaml"), rigYaml("team", "installed"));
        mkdirSync(join(tmp, "crew"));
        writeFileSync(join(tmp, "crew", "rig.yaml"), rigYaml("team", "v2"));
        writeFileSync(join(tmp, "secret.txt"), "outside\n");
        symlinkSync(join(tmp, "secret.txt"), join(tmp, "crew", "notes.md"));
        return ["refresh", "team", "--from", join(tmp, "crew")];
      },
      installed: join("crew", "rig.yaml"),
      expected: "Spec directories must not contain symlinks",
    },
    {
      scenario: "the installed library copy is a symlink",
      arrange: (root: string, tmp: string) => {
        rmSync(join(root, "team.yaml"));
        writeFileSync(join(tmp, "elsewhere.yaml"), rigYaml("team", "installed"));
        symlinkSync(join(tmp, "elsewhere.yaml"), join(root, "team.yaml"));
        writeFileSync(join(tmp, "source.yaml"), rigYaml("team", "v2"));
        return ["refresh", "team", "--from", join(tmp, "source.yaml")];
      },
      expected: "Installed spec must not be a symlink",
    },
  ])("specs refresh refuses when $scenario and leaves the library copy unchanged", async ({ arrange, installed, expected }) => {
    const rel = installed ?? "team.yaml";
    installFile("team.yaml", rigYaml("team", "installed"));
    const args = arrange(fx.userRoot, fx.tmpDir);
    fx.setEntries([userEntry(fx.userRoot, rel, "team")]);

    const result = await fx.run(args);

    expect(result.exitCode).toBe(1);
    expect(result.stderr.join("\n")).toContain(expected);
    expect(readFileSync(join(fx.userRoot, rel), "utf-8")).toBe(rigYaml("team", "installed"));
    expect(reviewOrSyncRequests()).toEqual([]);
  });

  it("specs add is unchanged: a directory symlink written with a trailing slash still installs a real copy", async () => {
    mkdirSync(join(fx.tmpDir, "real-crew"));
    writeFileSync(join(fx.tmpDir, "real-crew", "rig.yaml"), rigYaml("crew", "v1"));
    symlinkSync(join(fx.tmpDir, "real-crew"), join(fx.tmpDir, "crew-link"));
    fx.setEntries([userEntry(fx.userRoot, join("crew-link", "rig.yaml"), "crew")]);

    const result = await fx.run(["add", `${join(fx.tmpDir, "crew-link")}/`]);

    expect(result.exitCode).toBeUndefined();
    expect(lstatSync(join(fx.userRoot, "crew-link")).isDirectory()).toBe(true);
    expect(readFileSync(join(fx.userRoot, "crew-link", "rig.yaml"), "utf-8")).toBe(rigYaml("crew", "v1"));
  });

  it.each([
    {
      scenario: "a built-in spec",
      arrange: (root: string) => ({ ...userEntry(root, "team.yaml", "team"), sourceType: "builtin", sourcePath: "/builtin/team.yaml" }),
      expected: "is not in the user library",
    },
    {
      scenario: "a member spec inside an installed directory",
      arrange: (root: string) => {
        installFile(join("crew", "rig.yaml"), rigYaml("crew", "installed"));
        installFile(join("crew", "agents", "lead", "agent.yaml"), "name: team\n");
        return userEntry(root, join("crew", "agents", "lead", "agent.yaml"), "team");
      },
      expected: "is inside the spec directory 'crew'. Refresh the directory's root spec instead.",
    },
    {
      scenario: "an agent.yaml beside the directory's root rig.yaml",
      arrange: (root: string) => {
        installFile(join("crew", "rig.yaml"), rigYaml("crew", "installed"));
        installFile(join("crew", "agent.yaml"), "name: team\n");
        return userEntry(root, join("crew", "agent.yaml"), "team");
      },
      expected: "is inside the spec directory 'crew'. Refresh the directory's root spec instead.",
    },
  ])("specs refresh refuses $scenario", async ({ arrange, expected }) => {
    const sourcePath = join(fx.tmpDir, "source.yaml");
    writeFileSync(sourcePath, rigYaml("team", "v2"));
    fx.setEntries([arrange(fx.userRoot)]);

    const result = await fx.run(["refresh", "team", "--from", sourcePath]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr.join("\n")).toContain(expected);
    expect(reviewOrSyncRequests()).toEqual([]);
  });

  it("specs refresh keeps the library copy when the new source fails validation", async () => {
    installFile("team.yaml", rigYaml("team", "installed"));
    const sourcePath = join(fx.tmpDir, "source.yaml");
    writeFileSync(sourcePath, `${rigYaml("team", "v2")}invalid: true\n`);
    fx.setEntries([userEntry(fx.userRoot, "team.yaml", "team")]);

    const result = await fx.run(["refresh", "team", "--from", sourcePath]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr.join("\n")).toContain("not a valid RigSpec or AgentSpec. Fix validation errors before refreshing.");
    expect(readFileSync(join(fx.userRoot, "team.yaml"), "utf-8")).toBe(rigYaml("team", "installed"));
    expect(readdirSync(fx.userRoot)).toEqual(["team.yaml"]);
    expect(fx.requests).not.toContain("POST /api/specs/library/sync");
  });

  it("specs refresh refuses a spec directory source for a single-file install", async () => {
    installFile("team.yaml", rigYaml("team", "installed"));
    mkdirSync(join(fx.tmpDir, "crew"));
    writeFileSync(join(fx.tmpDir, "crew", "rig.yaml"), rigYaml("team", "v2"));
    fx.setEntries([userEntry(fx.userRoot, "team.yaml", "team")]);

    const result = await fx.run(["refresh", "team", "--from", join(fx.tmpDir, "crew")]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr.join("\n")).toContain(`Spec 'team' is installed as a file, but ${join(fx.tmpDir, "crew")} is a directory.`);
    expect(readFileSync(join(fx.userRoot, "team.yaml"), "utf-8")).toBe(rigYaml("team", "installed"));
    expect(reviewOrSyncRequests()).toEqual([]);
  });

  it("specs refresh by ID reports the refreshed entry when another entry shares its name and path suffix", async () => {
    installFile("team.yaml", rigYaml("team", "installed"));
    installFile("another-team.yaml", rigYaml("team", "other"));
    const sourcePath = join(fx.tmpDir, "source.yaml");
    writeFileSync(sourcePath, rigYaml("team", "v2"));
    fx.setEntries([
      userEntry(fx.userRoot, "another-team.yaml", "team", "other-team"),
      userEntry(fx.userRoot, "team.yaml", "team", "direct-team"),
    ]);

    const result = await fx.run(["refresh", "direct-team", "--from", sourcePath, "--json"]);

    expect(result.exitCode).toBeUndefined();
    expect(JSON.parse(result.stdout.join("\n"))).toMatchObject({ id: "direct-team", path: join(fx.userRoot, "team.yaml") });
    expect(readFileSync(join(fx.userRoot, "another-team.yaml"), "utf-8")).toBe(rigYaml("team", "other"));
  });

  it("specs refresh reports a failed library rescan after replacing the copy", async () => {
    installFile("team.yaml", rigYaml("team", "installed"));
    const sourcePath = join(fx.tmpDir, "source.yaml");
    writeFileSync(sourcePath, rigYaml("team", "v2"));
    fx.setEntries([userEntry(fx.userRoot, "team.yaml", "team")]);
    fx.failSync(500);

    const result = await fx.run(["refresh", "team", "--from", sourcePath]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr.join("\n")).toContain(`Refreshed ${join(fx.userRoot, "team.yaml")}, but the library rescan failed (HTTP 500). Run 'rig specs sync'.`);
    expect(readFileSync(join(fx.userRoot, "team.yaml"), "utf-8")).toBe(rigYaml("team", "v2"));
  });

  it("specs refresh names an unreadable source record instead of failing with a parse error", async () => {
    installFile("team.yaml", rigYaml("team", "installed"));
    installFile(".openrig-spec-sources.json", "{ not json");
    fx.setEntries([userEntry(fx.userRoot, "team.yaml", "team")]);

    const result = await fx.run(["refresh", "team"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr.join("\n")).toContain(`Spec source record ${join(fx.userRoot, ".openrig-spec-sources.json")} is not valid. Fix or delete it, then pass --from <path>.`);
    expect(reviewOrSyncRequests()).toEqual([]);
  });
});

// PR 4226 maintainer review: the three quick fixes.
describe("Specs refresh: maintainer review fixes", () => {
  let fx: RefreshFixture;
  beforeEach(async () => { fx = await startRefreshFixture(); });
  afterEach(async () => { copyRace.swapStagedRoot = false; await fx.close(); });

  it("a spec directory named __proto__ keeps its source record, and refresh uses it", async () => {
    const sourceDir = join(fx.tmpDir, "repo", "__proto__");
    mkdirSync(sourceDir, { recursive: true });
    writeFileSync(join(sourceDir, "rig.yaml"), rigYaml("proto", "v1"));
    fx.setEntries([userEntry(fx.userRoot, join("__proto__", "rig.yaml"), "proto")]);
    expect((await fx.run(["add", sourceDir])).exitCode).toBeUndefined();
    const record = readFileSync(join(fx.userRoot, ".openrig-spec-sources.json"), "utf-8");
    expect(Object.hasOwn(JSON.parse(record) as object, "__proto__")).toBe(true);
    expect(record).toContain(`"__proto__": {`);

    writeFileSync(join(sourceDir, "rig.yaml"), rigYaml("proto", "v2"));
    const refreshed = await fx.run(["refresh", "proto"]);
    expect(refreshed.exitCode).toBeUndefined();
    expect(readFileSync(join(fx.userRoot, "__proto__", "rig.yaml"), "utf-8")).toBe(rigYaml("proto", "v2"));
  });

  it("a rescan request that throws gives the same 'Refreshed ..., but the library rescan failed' message", async () => {
    mkdirSync(fx.userRoot, { recursive: true });
    writeFileSync(join(fx.userRoot, "team.yaml"), rigYaml("team", "installed"));
    const sourcePath = join(fx.tmpDir, "source.yaml");
    writeFileSync(sourcePath, rigYaml("team", "v2"));
    fx.setEntries([userEntry(fx.userRoot, "team.yaml", "team")]);
    fx.failSync(-1);

    const result = await fx.run(["refresh", "team", "--from", sourcePath]);
    expect(result.exitCode).toBe(1);
    const err = result.stderr.join("\n");
    expect(err).toMatch(new RegExp(`Refreshed ${join(fx.userRoot, "team.yaml").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}, but the library rescan failed \\(.+\\)\\. Run 'rig specs sync'\\.`));
    expect(readFileSync(join(fx.userRoot, "team.yaml"), "utf-8")).toBe(rigYaml("team", "v2"));
  });

  it("a staged root that is a symlink after the copy is refused before validation, and the copy is unchanged", async () => {
    const sourceDir = join(fx.tmpDir, "repo", "crew");
    mkdirSync(sourceDir, { recursive: true });
    writeFileSync(join(sourceDir, "rig.yaml"), rigYaml("crew", "v1"));
    fx.setEntries([userEntry(fx.userRoot, join("crew", "rig.yaml"), "crew")]);
    expect((await fx.run(["add", sourceDir])).exitCode).toBeUndefined();
    writeFileSync(join(sourceDir, "rig.yaml"), rigYaml("crew", "v2"));
    const before = fx.requests.length;

    copyRace.swapStagedRoot = true;
    const result = await fx.run(["refresh", "crew"]);
    copyRace.swapStagedRoot = false;

    expect(result.exitCode).toBe(1);
    expect(result.stderr.join("\n")).toContain("Spec directories must not contain symlinks");
    expect(fx.requests.slice(before).filter((r) => r.startsWith("POST"))).toEqual([]);
    expect(readFileSync(join(fx.userRoot, "crew", "rig.yaml"), "utf-8")).toBe(rigYaml("crew", "v1"));
    expect(lstatSync(join(fx.userRoot, "crew")).isSymbolicLink()).toBe(false);
  });
});
