// Two first links at once (a retry, two terminals) each call make(). The loser of the exclusive create must never read a token
// the winner hasn't finished writing, and so must never tell the person to remove a good file.
import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createLinkToken, linkTokenFile } from "../src/domain/hosts/home-dialer.js";

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

describe("the link token under concurrent first links", () => {
  it("every concurrent make() succeeds, and the file holds one whole token", async () => {
    const failures: string[] = [];
    for (let round = 0; round < 500; round++) {
      const home = mkdtempSync(join(tmpdir(), "link-race-")); dirs.push(home);
      const makers = Array.from({ length: round % 2 === 0 ? 2 : 4 }, () => createLinkToken(null, () => home));
      const results = await Promise.all(makers.map((m) => m.make()));
      for (const r of results) if (!r.ok) failures.push(r.why);
      const token = readFileSync(linkTokenFile(home), "utf8");
      expect(token).toMatch(/^[0-9a-f]{64}\n$/);
      expect(statSync(linkTokenFile(home)).mode & 0o777).toBe(0o600);
      expect(readdirSync(dirname(linkTokenFile(home)))).toEqual(["link-token"]);
    }
    expect(failures, `${failures.length} of the concurrent makes failed; first: ${failures[0] ?? ""}`).toEqual([]);
  });
});
