// `rig runtime-config`: what OpenRig wrote into a Codex home, and its removal, through the daemon. The report reads only;
// `remove` shows the exact change, and changes the home only with that preview's id. The daemon is a fake that answers
// as its routes do.
import { afterEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { runtimeConfigCommand } from "../src/commands/runtime-config.js";
import { STATE_FILE } from "../src/daemon-lifecycle.js";
import type { DaemonClient } from "../src/client.js";

const REPORT = {
  home: "/synthetic/home/.codex", seats: [],
  removable: [{ what: "OpenRig's four activity hooks and their trust", file: "/synthetic/home/.codex/config.toml" }],
  kept: [{ what: "[features] hooks = true", file: "/synthetic/home/.codex/config.toml", why: "Codex's own setting, which your sessions may use too" }],
  preview: { id: "0123456789abcdef0123", files: [{ file: "/synthetic/home/.codex/config.toml", lines: ["-# BEGIN OPENRIG MANAGED ACTIVITY HOOKS"] }],
    commands: ["codex plugin remove openrig-core@openrig"] },
};

function run(args: string[], answer: (method: string, path: string, body?: unknown) => { status: number; data: unknown }) {
  const requests: Array<{ method: string; path: string; body?: unknown }> = [];
  const client = {
    get: vi.fn(async (p: string) => { requests.push({ method: "GET", path: p }); return answer("GET", p); }),
    post: vi.fn(async (p: string, body?: unknown) => { requests.push({ method: "POST", path: p, body }); return answer("POST", p, body); }),
  } as unknown as DaemonClient;
  const deps = {
    lifecycleDeps: { spawn: () => ({ pid: 1, unref() {} }), fetch: async () => ({ ok: true }), kill: () => true,
      readFile: (p: string) => (p === STATE_FILE ? JSON.stringify({ pid: 1, port: 1, host: "127.0.0.1", db: "x", startedAt: "x" }) : null),
      writeFile() {}, removeFile() {}, exists: (p: string) => p === STATE_FILE, mkdirp() {}, openForAppend: () => 3, isProcessAlive: () => true },
    clientFactory: () => client,
  };
  const out: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { out.push(a.join(" ")); });
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => { out.push(a.join(" ")); });
  process.exitCode = undefined;
  const program = new Command().exitOverride().addCommand(runtimeConfigCommand(deps as never, { HOME: "/synthetic/home" }));
  return program.parseAsync(["node", "rig", "runtime-config", ...args]).then(() => ({ out: out.join("\n"), requests, exit: process.exitCode }));
}

afterEach(() => { vi.restoreAllMocks(); process.exitCode = undefined; });

describe("rig runtime-config", () => {
  it("report reads the person's Codex home by default and says what's OpenRig's and what stays", async () => {
    const r = await run(["report"], () => ({ status: 200, data: REPORT }));
    expect(r.requests).toEqual([{ method: "GET", path: `/api/runtime-config/codex?home=${encodeURIComponent("/synthetic/home/.codex")}` }]);
    expect(r.out).toContain("OpenRig's four activity hooks and their trust");
    expect(r.out).toContain("[features] hooks = true: Codex's own setting");
    expect(r.out).toContain("rig runtime-config remove");
    expect(r.exit).toBeUndefined();
  });

  it("remove without an id shows the exact change and the id, and changes nothing", async () => {
    const r = await run(["remove", "--codex-home", "/synthetic/other"], () => ({ status: 200, data: { ...REPORT, home: "/synthetic/other" } }));
    expect(r.requests).toEqual([{ method: "GET", path: `/api/runtime-config/codex?home=${encodeURIComponent("/synthetic/other")}` }]);
    expect(r.out).toContain("-# BEGIN OPENRIG MANAGED ACTIVITY HOOKS");
    expect(r.out).toContain("codex plugin remove openrig-core@openrig");
    expect(r.out).toContain("rig runtime-config remove --codex-home /synthetic/other --apply 0123456789abcdef0123");
  });

  it("remove --apply sends the preview's id and reports the copy it kept", async () => {
    const r = await run(["remove", "--apply", "0123456789abcdef0123"], () => ({ status: 200, data: { ...REPORT,
      applied: { backup: "/synthetic/openrig/backups/codex-config/1", written: ["/synthetic/home/.codex/config.toml"], commands: [{ command: "codex plugin remove openrig-core@openrig", ok: true }] } } }));
    expect(r.requests).toEqual([{ method: "POST", path: "/api/runtime-config/codex/remove", body: { home: "/synthetic/home/.codex", apply: "0123456789abcdef0123" } }]);
    expect(r.out).toContain("/synthetic/openrig/backups/codex-config/1");
    expect(r.exit).toBeUndefined();
  });

  it("a preview that no longer matches changes nothing and says to look again", async () => {
    const r = await run(["remove", "--apply", "0123456789abcdef0123"], () => ({ status: 409, data: { ...REPORT, previewChanged: true, preview: { ...REPORT.preview, id: "fedcba9876543210fedc" } } }));
    expect(r.out).toContain("changed since that preview");
    expect(r.out).toContain("--apply fedcba9876543210fedc");
    expect(r.exit).toBe(1);
  });
});
