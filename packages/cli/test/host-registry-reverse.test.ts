// the CLI's registry twin takes a machine that dials in (transport: reverse) exactly as the daemon's does, keeps it through a
// rewrite, and resolves it to this machine's own daemon's relay for it (/api/hosts/<id>/via), so every --host verb reaches it with no
// address of its own and no parallel transport.
import { afterEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { hostCommand } from "../src/commands/host.js";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addHostEntry, loadHostRegistry, resolveHost, reverseViaLocalDaemon, validateHostRegistry, isReverseEntry, allRegistryEntries } from "../src/host-registry.js";

const dirs: string[] = [];
const prevHome = process.env.OPENRIG_HOME;
const prevUrl = process.env.OPENRIG_URL, prevToken = process.env.OPENRIG_AUTH_BEARER_TOKEN, prevTerminal = process.env.OPENRIG_TERMINAL_BEARER_TOKEN;
afterEach(() => {
  if (prevTerminal === undefined) delete process.env.OPENRIG_TERMINAL_BEARER_TOKEN; else process.env.OPENRIG_TERMINAL_BEARER_TOKEN = prevTerminal;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  if (prevHome === undefined) delete process.env.OPENRIG_HOME; else process.env.OPENRIG_HOME = prevHome;
  if (prevUrl === undefined) delete process.env.OPENRIG_URL; else process.env.OPENRIG_URL = prevUrl;
  if (prevToken === undefined) delete process.env.OPENRIG_AUTH_BEARER_TOKEN; else process.env.OPENRIG_AUTH_BEARER_TOKEN = prevToken;
});

describe("the CLI registry twin: reverse entries", () => {
  it("validates them as the daemon does: no address, exactly one bearer", () => {
    const ok = validateHostRegistry({ hosts: [{ id: "mini", transport: "reverse", bearer_file: "/h/secrets/host-mini.token" }, { id: "vps", transport: "http", url: "http://vps:7433" }] }, "t");
    expect(ok.ok).toBe(true);
    if (!ok.ok) return;
    expect(ok.registry.hosts.map((h) => h.id)).toEqual(["vps"]);
    expect(ok.registry.reverseHosts).toEqual([{ id: "mini", transport: "reverse", bearer_file: "/h/secrets/host-mini.token" }]);
    expect(allRegistryEntries(ok.registry).filter(isReverseEntry).map((e) => e.id)).toEqual(["mini"]);
    const bad = [
      { id: "m", transport: "reverse", bearer_env: "T", url: "http://m" },
      { id: "m", transport: "reverse", bearer_env: "T", target: "m" },
      { id: "m", transport: "reverse", bearer_env: "T", headers_file: " " },   // a headers file is a path (a sign-in door's pass)
      { id: "m", transport: "reverse" },
      { id: "m", transport: "reverse", bearer_env: "T", bearer_file: "/f" },
      { id: "m", transport: "reverse", bearer_env: "" },
    ];
    for (const entry of bad) expect(validateHostRegistry({ hosts: [entry] }, "t").ok, JSON.stringify(entry)).toBe(false);
  });

  it("resolves one to this machine's daemon relay, with this daemon's own bearer when it has one", () => {
    const home = mkdtempSync(join(tmpdir(), "reverse-resolve-")); dirs.push(home); process.env.OPENRIG_HOME = home;
    process.env.OPENRIG_URL = "http://127.0.0.1:7433";
    delete process.env.OPENRIG_AUTH_BEARER_TOKEN; delete process.env.OPENRIG_TERMINAL_BEARER_TOKEN;
    const v = validateHostRegistry({ hosts: [{ id: "mini", hostId: "host-abc12345", transport: "reverse", bearer_file: "/h/secrets/host-mini.token" }] }, "t");
    if (!v.ok) throw new Error(v.error);
    expect(resolveHost(v.registry, "mini")).toEqual({ ok: true, host: { id: "mini", hostId: "host-abc12345", transport: "http", url: "http://127.0.0.1:7433/api/hosts/mini/via" } });
    expect(resolveHost(v.registry, "host-abc12345")).toMatchObject({ ok: true, host: { id: "mini" } });
    process.env.OPENRIG_AUTH_BEARER_TOKEN = "home-operator";
    expect(reverseViaLocalDaemon({ id: "mini", transport: "reverse", bearer_file: "/f" }, "http://127.0.0.1:9/")).toEqual({
      id: "mini", transport: "http", url: "http://127.0.0.1:9/api/hosts/mini/via", bearer_env: "OPENRIG_AUTH_BEARER_TOKEN" });
    expect(resolveHost(v.registry, "nope")).toMatchObject({ ok: false });
    expect((resolveHost(v.registry, "nope") as { error: string }).error).toContain("mini");

    const many = validateHostRegistry({
      hosts: [
        ...Array.from({ length: 8 }, (_, i) => ({ id: `vps-${i}`, transport: "http", url: `http://vps-${i}:7433` })),
        ...Array.from({ length: 4 }, (_, i) => ({ id: `mini-${i}`, transport: "reverse", bearer_file: `/f/${i}` })),
      ],
    }, "t");
    if (!many.ok) throw new Error(many.error);
    const miss = resolveHost(many.registry, "missing");
    expect(miss.ok).toBe(false);
    if (!miss.ok) expect(miss.error).toContain("(+2 more)");
  });

  it("looks an id up across both collections before any join key, and learned bindings reach reverse entries", () => {
    const home = mkdtempSync(join(tmpdir(), "reverse-order-")); dirs.push(home); process.env.OPENRIG_HOME = home;
    process.env.OPENRIG_URL = "http://127.0.0.1:7433";
    delete process.env.OPENRIG_AUTH_BEARER_TOKEN; delete process.env.OPENRIG_TERMINAL_BEARER_TOKEN;
    const v = validateHostRegistry({ hosts: [{ id: "vps", hostId: "mini", transport: "http", url: "http://vps:7433" }, { id: "mini", transport: "reverse", bearer_file: "/f" }] }, "t");
    if (!v.ok) throw new Error(v.error);
    expect(resolveHost(v.registry, "mini")).toMatchObject({ ok: true, host: { id: "mini", url: "http://127.0.0.1:7433/api/hosts/mini/via" } });
    expect(resolveHost(v.registry, "host-learned1", { mini: { hostId: "host-learned1" } })).toMatchObject({ ok: true, host: { id: "mini" } });
    expect(resolveHost(v.registry, "host-learned1", { vps: { hostId: "host-learned1" }, mini: { hostId: "host-learned1" } })).toMatchObject({ ok: true, host: { id: "vps" } });
  });

  it("lists a machine that dials in, in JSON and as text, without probing it", async () => {
    const home = mkdtempSync(join(tmpdir(), "reverse-list-")); dirs.push(home); process.env.OPENRIG_HOME = home;
    writeFileSync(join(home, "hosts.yaml"), "hosts:\n  - id: mini\n    transport: reverse\n    bearer_file: /h/secrets/host-mini.token\n");
    process.env.OPENRIG_URL = "http://127.0.0.1:9";   // no daemon answers: the channel's state reads "unknown"
    const out = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const run = async (...argv: string[]) => { const p = new Command(); p.addCommand(hostCommand()); await p.parseAsync(["node", "rig", "host", "list", ...argv]); };
      await run("--json");
      expect(JSON.parse(String(out.mock.calls[0]?.[0]))).toEqual([expect.objectContaining({ id: "mini", transport: "reverse", status: "unknown", hostId: null })]);
      out.mockClear();
      await run();
      const text = out.mock.calls.map((c) => String(c[0])).join("\n");
      expect(text).not.toContain("No hosts registered");
      expect(text).toMatch(/mini\s.*reverse\s.*\(dials in\)\s.*unknown\s.*file:\/h\/secrets\//);
    } finally { out.mockRestore(); }
  });

  it("keeps a reverse entry through a rewrite (rig host add), and its id stays taken", () => {
    const dir = mkdtempSync(join(tmpdir(), "cli-reverse-")); dirs.push(dir);
    const path = join(dir, "hosts.yaml");
    writeFileSync(path, "hosts:\n  - id: mini\n    transport: reverse\n    bearer_file: /h/secrets/host-mini.token\n");
    expect(addHostEntry({ id: "vps", transport: "http", url: "http://vps:7433" }, path).ok).toBe(true);
    expect(readFileSync(path, "utf8")).toContain("transport: reverse");
    expect(addHostEntry({ id: "mini", transport: "http", url: "http://x" }, path).ok).toBe(false);
    const loaded = loadHostRegistry(path);
    expect(loaded.ok && loaded.registry.reverseHosts?.map((r) => r.id)).toEqual(["mini"]);
  });
});

// rig host remove of a machine that dials in reads THIS home's registry, so THIS home's daemon removes it. A default client followed
// OPENRIG_URL, so a URL naming another daemon removed that daemon's entry of the same id (its channel and credential with it) and left
// this one, reporting success. Now a mismatch is said and nothing is removed; without OPENRIG_URL, or with it naming this daemon, it's removed here.
describe("rig host remove (a machine that dials in) changes the registry it read", () => {
  async function daemon() {
    const { createServer } = await import("node:http");
    const seen: string[] = [];
    const server = createServer((req, res) => { seen.push(`${req.method} ${req.url}`); res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ ok: true, tokenFileRemoved: true })); });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    return { seen, port, url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((r) => server.close(() => r())) };
  }
  async function remove(id: string) {
    const err = vi.spyOn(console, "error").mockImplementation(() => {}), out = vi.spyOn(console, "log").mockImplementation(() => {});
    const prevExit = process.exitCode; process.exitCode = undefined;
    try {
      const p = new Command(); p.addCommand(hostCommand()); await p.parseAsync(["node", "rig", "host", "remove", id]);
      return { code: process.exitCode ?? 0, err: err.mock.calls.map((c) => String(c[0])).join("\n"), out: out.mock.calls.map((c) => String(c[0])).join("\n") };
    } finally { err.mockRestore(); out.mockRestore(); process.exitCode = prevExit; }
  }

  it("OPENRIG_URL naming another daemon: refused, naming both; neither daemon is asked; this entry stays", async () => {
    const home = mkdtempSync(join(tmpdir(), "reverse-remove-")); dirs.push(home); process.env.OPENRIG_HOME = home;
    writeFileSync(join(home, "hosts.yaml"), "hosts:\n  - id: mini\n    transport: reverse\n    bearer_file: /h/secrets/host-mini.token\n");
    const own = await daemon(), other = await daemon();
    try {
      writeFileSync(join(home, "daemon.json"), JSON.stringify({ pid: process.pid, port: own.port, host: "127.0.0.1" }));
      process.env.OPENRIG_URL = other.url;
      const r = await remove("mini");
      expect(r.code).toBe(1);
      expect(r.err).toContain(`OPENRIG_URL points at ${other.url}`); expect(r.err).toContain(`whose daemon is ${own.url}`); expect(r.err).toContain("Nothing was removed");
      expect(other.seen).toEqual([]); expect(own.seen).toEqual([]);
      expect(readFileSync(join(home, "hosts.yaml"), "utf8")).toContain("id: mini");
    } finally { await own.close(); await other.close(); }
  });

  it("no OPENRIG_URL, or one naming this home's daemon: removed through this home's daemon", async () => {
    const home = mkdtempSync(join(tmpdir(), "reverse-remove-")); dirs.push(home); process.env.OPENRIG_HOME = home;
    writeFileSync(join(home, "hosts.yaml"), "hosts:\n  - id: mini\n    transport: reverse\n    bearer_file: /h/secrets/host-mini.token\n");
    const own = await daemon(), other = await daemon();
    try {
      writeFileSync(join(home, "daemon.json"), JSON.stringify({ pid: process.pid, port: own.port, host: "127.0.0.1" }));
      delete process.env.OPENRIG_URL;
      let r = await remove("mini");
      expect(r.code).toBe(0); expect(r.out).toContain("Forgot 'mini'");
      expect(own.seen).toContain("POST /api/hosts/remove"); expect(other.seen).toEqual([]);
      own.seen.length = 0;
      process.env.OPENRIG_URL = `${own.url}/`;   // the same daemon, written with a trailing slash
      r = await remove("mini");
      expect(r.code).toBe(0); expect(own.seen).toContain("POST /api/hosts/remove"); expect(other.seen).toEqual([]);
    } finally { await own.close(); await other.close(); }
  });
});

// rig host list reads its reverse entries' channel states from THIS home's daemon, never one OPENRIG_URL names (#4499 follow-up); that
// daemon down, they read unknown.
describe("rig host list: reverse link states from this home's daemon", () => {
  it("states come from this home's daemon; OPENRIG_URL's daemon is never asked; this daemon down: unknown", async () => {
    const home = mkdtempSync(join(tmpdir(), "reverse-list-own-")); dirs.push(home); process.env.OPENRIG_HOME = home;
    writeFileSync(join(home, "hosts.yaml"), "hosts:\n  - id: mini\n    transport: reverse\n    bearer_file: /h/secrets/host-mini.token\n");
    const { createServer } = await import("node:http");
    const up = async (state: string) => { const seen: string[] = []; const server = createServer((req, res) => { seen.push(String(req.url)); res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ hosts: [{ id: "mini", link: { state } }] })); });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
      // Closing twice is safe: the test closes its own daemon part-way, and finally closes both whatever happened before.
      return { seen, port: (server.address() as { port: number }).port, close: () => { if (!server.listening) return Promise.resolve(); server.closeAllConnections(); return new Promise<void>((r) => server.close(() => r())); } }; };
    const own = await up("connected"), other = await up("refused");
    const out = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      writeFileSync(join(home, "daemon.json"), JSON.stringify({ pid: process.pid, port: own.port, host: "127.0.0.1" }));
      process.env.OPENRIG_URL = `http://127.0.0.1:${other.port}`;
      const run = async () => { out.mockClear(); const p = new Command(); p.addCommand(hostCommand()); await p.parseAsync(["node", "rig", "host", "list", "--json"]); return JSON.parse(String(out.mock.calls[0]?.[0])); };
      expect(await run()).toEqual([expect.objectContaining({ id: "mini", status: "connected" })]);
      expect(other.seen).toEqual([]);
      await own.close();
      expect(await run()).toEqual([expect.objectContaining({ id: "mini", status: "unknown" })]);
    } finally { out.mockRestore(); await own.close(); await other.close(); }
  });
});
