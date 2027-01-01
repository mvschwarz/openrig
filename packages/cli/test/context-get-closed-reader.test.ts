import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const bin = fileURLToPath(new URL("../dist/bin-wrapper.js", import.meta.url));
const pack = "packs/fixture";
// Too large to fit in the stdout pipe before a short reader can close it.
const text = "Résumé\n".repeat(256 * 1024) + "\nlast line";
const expected = Buffer.from(text);

describe("rig context get stdout", () => {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    res.setHeader("Content-Type", "application/json");
    switch (url.pathname) {
      case "/healthz":
        res.end(JSON.stringify({ ok: true }));
        break;
      case "/api/context-packs/library/resolve-address":
        res.end(JSON.stringify({ text }));
        break;
      case "/api/context-packs/library/by-ref":
        if (url.searchParams.get("ref") === pack) res.end(JSON.stringify({ relativePath: pack }));
        else res.writeHead(404).end(JSON.stringify({ error: "context_pack_not_found" }));
        break;
      case "/api/context-packs/library/by-ref/preview":
        res.end(JSON.stringify({ bundleText: text, missingFiles: [] }));
        break;
      default:
        res.writeHead(404).end(JSON.stringify({ error: "not_found" }));
    }
  });
  let origin: string;

  beforeAll(async () => {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  async function run(address: string, closeReader: boolean) {
    const child = spawn(process.execPath, [bin, "context", "get", address], {
      env: { ...process.env, OPENRIG_URL: origin },
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 10_000,
    });
    const chunks: Buffer[] = [];
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.stdout.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      if (closeReader) child.stdout.destroy();
    });
    const [code, signal] = await once(child, "close");
    return { code, signal, stderr, stdout: Buffer.concat(chunks) };
  }

  const addresses = [`${pack}/notes.md#welcome`, `${pack}/notes.md`, pack];

  it.each(addresses)("ends quietly when a reader closes early for %s", async (address) => {
    const { stdout, ...outcome } = await run(address, true);
    expect(stdout.length).toBeGreaterThan(0);
    expect(stdout.length).toBeLessThan(expected.length);
    expect(expected.subarray(0, stdout.length).equals(stdout)).toBe(true);
    expect(outcome).toEqual({ code: 0, signal: null, stderr: "" });
  });

  it.each(addresses)("preserves exact bytes for a reader that stays open for %s", async (address) => {
    const { stdout, ...outcome } = await run(address, false);
    expect(outcome).toEqual({ code: 0, signal: null, stderr: "" });
    expect(stdout.equals(expected)).toBe(true);
  });
});
