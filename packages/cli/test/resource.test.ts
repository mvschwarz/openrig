import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { resourceCommand } from "../src/commands/resource.js";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, readFileSync: vi.fn(fs.readFileSync) };
});

let home: string;
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); rmSync(home, { recursive: true, force: true }); });

function setup() {
  home = mkdtempSync(join(tmpdir(), "rig-resource-"));
  vi.stubEnv("OPENRIG_HOME", home);
  vi.stubEnv("OPENRIG_SESSION_NAME", "");
  vi.stubEnv("RIGGED_SESSION_NAME", "");
  const get = vi.fn().mockResolvedValue({ status: 200, data: {} });
  const factory = vi.fn(() => ({ get }));
  const run = (...args: string[]) => resourceCommand(factory).parseAsync(args, { from: "user" });
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  return { get, factory, log, run, list: () => JSON.parse(log.mock.lastCall![0]) };
}

it("lists the remaining links if one is unlinked after directory enumeration", async () => {
  const { run, list } = setup();
  for (const id of ["a", "b"]) await run("--rig", "one", "link", "pr", `https://example.com/${id}`, `qitem:${id}`);
  const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
  vi.mocked(readFileSync).mockImplementationOnce((path, options) => {
    fs.unlinkSync(path as string);
    return fs.readFileSync(path, options);
  });
  await expect(run("--rig", "one", "list", "--json")).resolves.toBeDefined();
  const remaining = list();
  expect(remaining).toHaveLength(1);
  await run("--rig", "one", "list", "--json");
  expect(list()).toEqual(remaining);
});

it("keeps exact URLs and independent references scoped to a rig", async () => {
  const { factory, log, run } = setup();
  vi.stubEnv("OPENRIG_SESSION_NAME", "a@rig-one");
  await run("link", "pr", "https://example.com/x?b=2&a=1", "qitem:a");
  await run("link", "pr", "https://example.com/x?b=2&a=1", "workflow:b");
  await run("link", "pr", "https://example.com/x?a=1&b=2", "qitem:a");
  factory.mockClear();
  await run("unlink", "pr", "https://example.com/x?b=2&a=1", "qitem:a");
  await run("list", "--json");
  expect(JSON.parse(log.mock.lastCall![0])).toEqual(expect.arrayContaining([
    { kind: "pr", url: "https://example.com/x?b=2&a=1", ref: "workflow:b" },
    { kind: "pr", url: "https://example.com/x?a=1&b=2", ref: "qitem:a" },
  ]));
  expect(JSON.parse(log.mock.lastCall![0])).toHaveLength(2);
  vi.stubEnv("OPENRIG_SESSION_NAME", "a@rig-two");
  await run("list", "--json");
  expect(JSON.parse(log.mock.lastCall![0])).toEqual([]);
  expect(factory).not.toHaveBeenCalled();
});

it("uses an explicit rig outside a seat and creates the client only when linking", async () => {
  const { factory, run, list } = setup();
  resourceCommand(factory);
  expect(factory).not.toHaveBeenCalled();
  await expect(run("list")).rejects.toThrow("--rig <name>");
  await run("list", "--rig", "rig-one", "--json");
  expect(list()).toEqual([]);
  expect(factory).not.toHaveBeenCalled();
  await run("--rig", "rig-one", "link", "pr", "https://example.com/x", "qitem:a");
  expect(factory).toHaveBeenCalledOnce();
  await run("--rig", "rig-one", "list", "--json");
  expect(list()).toEqual([{ kind: "pr", url: "https://example.com/x", ref: "qitem:a" }]);
});

it.each([
  [{ status: 404, data: { error: "qitem_not_found" } }, "not found on this daemon"],
  [{ status: 404, data: "404 Not Found" }, "couldn't verify"],
  [new Error("offline"), "couldn't verify"],
])("keeps the exact link when lookup returns %j", async (response, outcome) => {
  const { get, log, run, list } = setup();
  if (response instanceof Error) get.mockRejectedValueOnce(response);
  else get.mockResolvedValueOnce(response);
  const url = "https://fixture-user:fixture-password@example.com/x";
  await run("--rig", "rig-one", "link", "pr", url, "qitem:a");
  expect(log.mock.lastCall![0]).toContain(outcome);
  expect(log.mock.lastCall![0]).not.toContain("fixture-password");
  await run("--rig", "rig-one", "list", "--json");
  expect(list()).toEqual([{ kind: "pr", url, ref: "qitem:a" }]);
});
