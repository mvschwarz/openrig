// On a volume that can't make hard links (an exFAT drive, some network mounts), link() fails. A first link must still make the
// token there, as it did before the staging file, and leave no staging file behind.
import { afterAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    link: async (from: string, to: string) => {
      throw Object.assign(new Error(`ENOTSUP: operation not supported, link '${from}' -> '${to}'`), { code: "ENOTSUP" });
    },
  };
});

const { createLinkToken, linkTokenFile } = await import("../src/domain/hosts/home-dialer.js");

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

describe("the link token on a volume without hard links", () => {
  it("make() still makes one whole, private token file and leaves no staging file", async () => {
    const home = mkdtempSync(join(tmpdir(), "link-no-hard-links-")); dirs.push(home);
    expect(await createLinkToken(null, () => home).make()).toEqual({ ok: true });
    expect(readFileSync(linkTokenFile(home), "utf8")).toMatch(/^[0-9a-f]{64}\n$/);
    expect(statSync(linkTokenFile(home)).mode & 0o777).toBe(0o600);
    expect(readdirSync(dirname(linkTokenFile(home)))).toEqual(["link-token"]);
  });
});
