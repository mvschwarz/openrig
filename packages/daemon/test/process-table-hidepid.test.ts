import { afterEach, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { procHidesProcesses } from "../src/domain/process-table.js";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const mountinfo = (procOptions: string) => {
  const dir = mkdtempSync(join(tmpdir(), "mountinfo-")); dirs.push(dir);
  const file = join(dir, "mountinfo");
  writeFileSync(file, [
    "22 1 8:2 / / rw,relatime shared:1 - ext4 /dev/sda2 rw",
    `23 22 0:21 / /proc rw,nosuid,nodev,noexec,relatime shared:12 - proc proc ${procOptions}`,
  ].join("\n") + "\n");
  return file;
};

it.each([
  ["rw,hidepid=2", true],
  ["rw,hidepid=invisible", true],
  ["rw,gid=4,hidepid=1", true],
  ["rw,hidepid=0", false],
  ["rw,hidepid=off", false],
  ["rw", false],
])("/proc mounted with %s hides processes: %s", async (options, hides) => {
  expect(await procHidesProcesses(mountinfo(options), "linux")).toBe(hides);
});

it("an unreadable mount table counts as hiding processes; other platforms never do", async () => {
  expect(await procHidesProcesses(join(tmpdir(), "no-such-mountinfo"), "linux")).toBe(true);
  expect(await procHidesProcesses(join(tmpdir(), "no-such-mountinfo"), "darwin")).toBe(false);
});
