// `rig studio drive|focus|annotate`: an agent's app requests, in the app contract's own bodies, to this machine's OpenRig, which carries
// them to Studio as this seat. A refusal is said in Studio's words and fails the command.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { COMMAND_LOADERS } from "../src/lazy-program.js";

// Loaded in each test, so each one fails on its own assertion before the command exists.
const load = () => import("../src/commands/studio.js");
type Client = Parameters<Awaited<ReturnType<typeof load>>["studioCommand"]>[0];

describe("rig studio drive|focus|annotate", () => {
  let out: string[], err: string[];
  beforeEach(() => {
    out = []; err = []; process.exitCode = undefined;
    vi.spyOn(console, "log").mockImplementation((m: unknown) => { out.push(String(m)); });
    vi.spyOn(console, "error").mockImplementation((m: unknown) => { err.push(String(m)); });
  });
  afterEach(() => { vi.restoreAllMocks(); process.exitCode = undefined; });

  const fake = (reply: { status: number; data: unknown } = { status: 200, data: { ok: true, gen: 4 } }) => {
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const client = async () => ({
      get: async <T>(p: string) => { calls.push({ method: "GET", path: p }); return reply as { status: number; data: T }; },
      post: async <T>(p: string, body?: unknown) => { calls.push({ method: "POST", path: p, body }); return reply as { status: number; data: T }; },
    });
    return { calls, client };
  };
  const run = async (client: Client, ...args: string[]) => (await load()).studioCommand(client).parseAsync(["node", "studio", ...args]);

  it("is one of the binary's commands", () => {
    expect(COMMAND_LOADERS.has("studio")).toBe(true);
  });

  it("sends each verb's body to its daemon path, reads with no body, and prints Studio's answer", async () => {
    const f = fake();
    await run(f.client, "drive", "quickstart", '{"open":{"team":"cafe"}}');
    await run(f.client, "focus", "quickstart", '{"selection":"row-3"}');
    await run(f.client, "annotate", "quickstart", '{"scope":"quickstart","records":[]}');
    await run(f.client, "focus", "quickstart", "--since", "2");
    await run(f.client, "open", "quickstart");
    expect(f.calls).toEqual([
      { method: "POST", path: "/api/studio/apps/quickstart/drive", body: { open: { team: "cafe" } } },
      { method: "POST", path: "/api/studio/apps/quickstart/focus", body: { selection: "row-3" } },
      { method: "POST", path: "/api/studio/apps/quickstart/annotations", body: { scope: "quickstart", records: [] } },
      { method: "GET", path: "/api/studio/apps/quickstart/focus?since=2" },
      { method: "POST", path: "/api/studio/apps/quickstart/open", body: {} },
    ]);
    expect(out.at(-1)).toBe('{"ok":true,"gen":4}');
    expect(process.exitCode).toBeUndefined();
  });

  it("reads a body from @file, and refuses one that isn't a JSON object before sending anything", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rig-studio-")), file = path.join(dir, "op.json");
    fs.writeFileSync(file, '{"say":"hi"}');
    try {
      expect((await load()).contractBody(`@${file}`)).toEqual({ say: "hi" });
      const f = fake();
      await run(f.client, "drive", "quickstart", "[1,2]");
      expect(err.at(-1)).toBe("The body is a JSON object, as the app contract gives it.");
      await run(f.client, "drive", "quickstart", "{nope");
      expect(err.at(-1)).toMatch(/^That isn't JSON: \{nope/);
      expect(f.calls).toEqual([]);
      expect(process.exitCode).toBe(1);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  // The daemon's route sits behind the operator bearer: a command that sent none was refused with 401 on any daemon that has one.
  it("sends the operator bearer with every verb, read or write", async () => {
    const before = process.env.OPENRIG_AUTH_BEARER_TOKEN;
    process.env.OPENRIG_AUTH_BEARER_TOKEN = "t-operator";
    try {
      const seen: Array<unknown> = [];
      const client = async () => ({
        get: async <T>(_p: string, options?: unknown) => { seen.push(options); return { status: 200, data: { ok: true } as T }; },
        post: async <T>(_p: string, _b?: unknown, options?: unknown) => { seen.push(options); return { status: 200, data: { ok: true } as T }; },
      });
      await run(client as Client, "drive", "quickstart", '{"say":"hi"}');
      await run(client as Client, "focus", "quickstart");
      expect(seen).toEqual([{ headers: { Authorization: "Bearer t-operator" } }, { headers: { Authorization: "Bearer t-operator" } }]);
    } finally {
      if (before === undefined) delete process.env.OPENRIG_AUTH_BEARER_TOKEN; else process.env.OPENRIG_AUTH_BEARER_TOKEN = before;
    }
  });

  // App context: the app's focus (what it shows, what's selected), read through the same route. Never drive: a drive read counts as the
  // app polling, so it would make drive report the app listening when nothing does.
  it("context reads the app's focus only, never drive; a refusal fails it", async () => {
    const calls: string[] = [];
    const client = async () => ({
      get: async <T>(p: string) => { calls.push(p); return { status: 200, data: (p.endsWith("/focus") ? { ok: true, focus: { selection: ["row-3"], view: { page: "team" } } } : { ok: true, gen: 4, appliedGen: 4 }) as T }; },
      post: async <T>() => ({ status: 200, data: {} as T }),
    });
    await run(client as Client, "context", "quickstart");
    expect(calls).toEqual(["/api/studio/apps/quickstart/focus"]);
    expect(JSON.parse(out.at(-1) ?? "{}")).toEqual({ app: "quickstart", focus: { ok: true, focus: { selection: ["row-3"], view: { page: "team" } } } });
    await run(fake({ status: 403, data: { ok: false, why: "That isn't a live agent on this machine." } }).client, "context", "quickstart");
    expect([err.at(-1), process.exitCode]).toEqual(["That isn't a live agent on this machine.", 1]);
  });

  // An agent writes only its own marks, and anchors them to an element: a mark placed by x and y slips when the app's layout changes.
  it("annotate's help says it replaces this agent's own marks, and its example anchors a mark to a selector", async () => {
    const annotate = (await load()).studioCommand(fake().client).commands.find((c) => c.name() === "annotate");
    let help = "";
    annotate?.configureOutput({ writeOut: (s: string) => { help += s; } });
    annotate?.outputHelp();
    // The description is wrapped to the terminal's width: read it as one line.
    const words = help.replace(/\s+/g, " ");
    expect(words).toMatch(/replaces this agent's own marks in that scope/);
    expect(words).not.toMatch(/replaces that scope's marks/);
    const example = help.split("\n").find((line) => line.trim().startsWith("rig studio annotate ")) ?? "";
    expect(example).not.toBe("");
    const body = JSON.parse(example.slice(example.indexOf("'") + 1, example.lastIndexOf("'")));
    expect(body.records[0]).toMatchObject({ selector: "#publish", status: "anchored" });
    expect(body.records[0].anchor).toBeUndefined();
  });

  // An agent reads a board's marks (a person's comment it answers, its own): annotate with no body, for --scope or the app's own board.
  it("annotate with no body reads the board for --scope, or the app's own; --scope beside a body is refused", async () => {
    const f = fake({ status: 200, data: { ok: true, scope: "files:home:plan.md", records: [{ id: "c1" }] } });
    await run(f.client, "annotate", "files", "--scope", "files:home:plan.md");
    await run(f.client, "annotate", "files");
    expect(f.calls).toEqual([
      { method: "GET", path: "/api/studio/apps/files/annotations?scope=files%3Ahome%3Aplan.md" },
      { method: "GET", path: "/api/studio/apps/files/annotations" },
    ]);
    expect(JSON.parse(out.at(-1) ?? "{}")).toEqual({ ok: true, scope: "files:home:plan.md", records: [{ id: "c1" }] });
    await run(f.client, "annotate", "files", '{"scope":"a","records":[]}', "--scope", "b");
    expect([err.at(-1), process.exitCode, f.calls.length]).toEqual(["--scope is for a read; a write names its scope in its body.", 1, 2]);
  });

  // A contextual board's key is the app's id, a NUL, then its context: no process argument can carry a NUL, so --context builds it here.
  it("annotate --context reads the app's contextual board (its key built here, NUL and all); beside a body or --scope it's refused", async () => {
    const f = fake({ status: 200, data: { ok: true, scope: "files\u0000plan.md", records: [] } });
    await run(f.client, "annotate", "files", "--context", "plan.md");
    expect(f.calls).toEqual([{ method: "GET", path: "/api/studio/apps/files/annotations?scope=files%00plan.md" }]);
    await run(f.client, "annotate", "files", '{"scope":"a","records":[]}', "--context", "plan.md");
    expect([err.at(-1), process.exitCode, f.calls.length]).toEqual(["--context is for a read; a write names its scope in its body.", 1, 1]);
    process.exitCode = undefined;
    await run(f.client, "annotate", "files", "--scope", "files", "--context", "plan.md");
    expect([err.at(-1), process.exitCode, f.calls.length]).toEqual(["Give --scope or --context, not both: --context reads this app's board for that context.", 1, 1]);
    // An empty context is no context (the app's own board), as the shell's scopeKey reads it: never a key it would never build.
    process.exitCode = undefined;
    await run(f.client, "annotate", "files", "--context", "");
    expect(f.calls.at(-1)).toEqual({ method: "GET", path: "/api/studio/apps/files/annotations" });
  });

  it("says a refusal in Studio's words and fails", async () => {
    await run(fake({ status: 403, data: { ok: false, why: "That isn't a live agent on this machine." } }).client, "drive", "quickstart", "{}");
    expect([err.at(-1), process.exitCode]).toEqual(["That isn't a live agent on this machine.", 1]);
    process.exitCode = undefined;
    await run(fake({ status: 200, data: { ok: false, why: "That isn't one of this machine's apps." } }).client, "focus", "nope", "{}");
    expect([err.at(-1), process.exitCode]).toEqual(["That isn't one of this machine's apps.", 1]);
    // The app contract's own refusal, as the runtime words it.
    process.exitCode = undefined;
    await run(fake({ status: 400, data: { ok: false, error: "focus write named no known field — one of: surface, selection, view, note" } }).client, "focus", "quickstart", "{}");
    expect([err.at(-1), process.exitCode]).toEqual(["focus write named no known field — one of: surface, selection, view, note", 1]);
  });
});
