import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { resourceCommand } from "../src/commands/resource.js";

const home = mkdtempSync(join(tmpdir(), "rig-resource-"));
const previousHome = process.env.OPENRIG_HOME;
const previousSeat = process.env.OPENRIG_SESSION_NAME;
afterEach(() => {
  if (previousHome === undefined) delete process.env.OPENRIG_HOME; else process.env.OPENRIG_HOME = previousHome;
  if (previousSeat === undefined) delete process.env.OPENRIG_SESSION_NAME; else process.env.OPENRIG_SESSION_NAME = previousSeat;
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

it("shares exact links within one rig and unlinks one reference without removing the others", async () => {
  process.env.OPENRIG_HOME = home;
  process.env.OPENRIG_SESSION_NAME = "alice@one";
  const run = (args: string[]) => resourceCommand().parseAsync(args, { from: "user" });
  const output = vi.spyOn(console, "log").mockImplementation(() => {});
  const url = "https://github.com/example/repo/pull/1";
  await run(["link", url, "--kind", "pr", "--ref", "work-a"]);
  await run(["link", url, "--kind", "pr", "--ref", "work-a"]);
  await run(["link", url, "--kind", "pr", "--ref", "work-b"]);
  await run(["link", `${url}/`, "--kind", "pr", "--ref", "work-a"]);
  process.env.OPENRIG_SESSION_NAME = "bob@one";
  await run(["unlink", url, "--kind", "pr", "--ref", "work-a"]);
  await run(["list", "--json"]);
  const rows = JSON.parse(output.mock.lastCall![0] as string) as Array<{ url: string; refs: string[] }>;
  expect(rows).toHaveLength(2);
  expect(rows.find((row) => row.url === url)?.refs).toEqual(["work-b"]);
  process.env.OPENRIG_SESSION_NAME = "bob@two";
  await run(["list", "--json"]);
  expect(JSON.parse(output.mock.lastCall![0] as string)).toEqual([]);
});
