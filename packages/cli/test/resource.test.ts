import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { resourceCommand } from "../src/commands/resource.js";
import type { DaemonClient } from "../src/client.js";

const home = mkdtempSync(join(tmpdir(), "rig-resource-"));
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); rmSync(home, { recursive: true, force: true }); });

it("keeps exact URLs and independent references scoped to a rig", async () => {
  vi.stubEnv("OPENRIG_HOME", home);
  vi.stubEnv("OPENRIG_SESSION_NAME", "a@rig-one");
  const get = vi.fn(async (path: string) => ({ status: path.endsWith("missing") ? 404 : 200, data: {} }));
  const run = (...args: string[]) => resourceCommand({ get } as unknown as DaemonClient).parseAsync(args, { from: "user" });
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  await expect(run("link", "pr", "https://example.com/x", "qitem:missing")).rejects.toThrow("HTTP 404");
  await run("link", "pr", "https://example.com/x?b=2&a=1", "qitem:a");
  await run("link", "pr", "https://example.com/x?b=2&a=1", "workflow:b");
  await run("link", "pr", "https://example.com/x?a=1&b=2", "qitem:a");
  get.mockRejectedValueOnce(new Error("offline"));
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
});
