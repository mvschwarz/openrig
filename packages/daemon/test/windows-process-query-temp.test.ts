import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { readNativeExecutablePaths } from "../src/domain/native-process-executable.js";

it.runIf(process.platform === "win32")("reads the current executable with a Unicode Windows TEMP", async () => {
  const dir = mkdtempSync(join(tmpdir(), "openrig-临时-"));
  try {
    vi.stubEnv("TEMP", dir);
    vi.stubEnv("TMP", dir);
    const paths = await readNativeExecutablePaths([process.pid]);
    expect(paths.get(process.pid)).toBe(realpathSync.native(process.execPath));
  } finally {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
