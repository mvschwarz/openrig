import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ComposeServicesAdapter, COMPOSE_LOGS_MAX_BYTES } from "../src/adapters/compose-services-adapter.js";

const execute = promisify(execFile);
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === "win32").each([0, 25, undefined, NaN])("preserves explicit zero log tail in native argument dispatch: %s", async (tail) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "compose-tail-argv-"));
  dirs.push(dir);
  // Controlled executable records real shell arguments; it never contacts Docker.
  fs.writeFileSync(path.join(dir, "docker"), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o700 });
  const adapter = new ComposeServicesAdapter(async (command) => {
    const { stdout } = await execute("/bin/sh", ["-c", command], { env: { PATH: dir } });
    return stdout;
  });
  const result = await adapter.logs({
    composeFile: path.join(dir, "services.yaml"),
    projectName: "owned-fixture",
    service: "api",
    tail,
  });
  expect(result.ok).toBe(true);
  const args = result.output.trim().split("\n");
  if (tail === undefined || Number.isNaN(tail)) {
    expect(args).not.toContain("--tail");
  } else {
    const tailIndex = args.indexOf("--tail");
    expect(args.slice(tailIndex, tailIndex + 2)).toEqual(["--tail", String(tail)]);
  }
  expect(args.at(-1)).toBe("api");
});

describe("ComposeServicesAdapter error output ceiling", () => {
  it("caps error diagnostics at the logs byte ceiling", async () => {
    const oversized = "e".repeat(COMPOSE_LOGS_MAX_BYTES + 8192);
    const failure = Object.assign(new Error("compose failed"), { stdout: oversized });
    const adapter = new ComposeServicesAdapter(async () => { throw failure; });
    const result = await adapter.logs({
      composeFile: "/fixture/services.yaml",
      projectName: "owned-fixture",
      tail: 100,
    });
    expect(result.ok).toBe(false);
    expect(Buffer.byteLength(result.error ?? "", "utf8")).toBeLessThanOrEqual(COMPOSE_LOGS_MAX_BYTES + 64);
  });

  it("caps a multibyte error message by UTF-8 bytes, not UTF-16 length", async () => {
    const message = "中".repeat(400_000);
    const adapter = new ComposeServicesAdapter(async () => { throw new Error(message); });
    const result = await adapter.logs({
      composeFile: "/fixture/services.yaml",
      projectName: "owned-fixture",
      tail: 100,
    });
    expect(result.ok).toBe(false);
    expect(Buffer.byteLength(result.error ?? "", "utf8")).toBeLessThanOrEqual(COMPOSE_LOGS_MAX_BYTES);
  });
});

describe("ComposeServicesAdapter.logs output ceiling", () => {
  it("caps the returned output at the logs byte ceiling", async () => {
    const oversized = "y".repeat(COMPOSE_LOGS_MAX_BYTES + 8192);
    const adapter = new ComposeServicesAdapter(async () => oversized);
    const result = await adapter.logs({
      composeFile: "/fixture/services.yaml",
      projectName: "owned-fixture",
      tail: 100,
    });
    expect(result.ok).toBe(true);
    expect(Buffer.byteLength(result.output, "utf8")).toBe(COMPOSE_LOGS_MAX_BYTES);
    expect(result.output.endsWith("yyyy")).toBe(true);
  });
});
