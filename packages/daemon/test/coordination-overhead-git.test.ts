import { describe, it, expect } from "vitest";
import { bashKinds, stripGitGlobals } from "../src/domain/coordination-overhead.js";

// git's global options before its subcommand (rules v2) are read by a linear scan, with no regex. Code scanning flagged the earlier regex
// as exponential backtracking (its quoted and bare value forms overlap inside a repeated group, on lines like `git\t-C\t""\t-C\t""...`),
// and overhead reads every command line in the seats' transcripts. The old regex is kept here as the oracle: same result on every line.
const OLD = /^git(\s+(-[Cc]\s+("[^"]*"|'[^']*'|\S+)|--(git-dir|work-tree|namespace)(=|\s+)("[^"]*"|'[^']*'|\S+)|--no-pager|--no-optional-locks|-P))+(?=\s|$)/;
const oracle = (s: string) => s.replace(OLD, "git");

describe("git's global options, linear", () => {
  it("the flagged shapes (code scanning 215 and 216) read quickly", () => {
    for (const line of [`git\t-C\t${'""\t-C\t'.repeat(5000)}x`, `git\t--git-dir=${'""\t--git-dir\t'.repeat(5000)}x`, `git -C ${'"" -C '.repeat(5000)}`]) {
      const t0 = performance.now();
      stripGitGlobals(line);
      bashKinds(line);
      expect(performance.now() - t0).toBeLessThan(200);
    }
  });

  it("the same result as the old regex on every generated line", () => {
    const opts = ["-C r", "-C /w/repo", '-C "a b"', "-C 'a b'", '-C "a', '-C "ab"cd', "-c user.name=x", '-c "k=v w"', "--git-dir=.git", "--git-dir .git",
      '--git-dir="x y"', "--work-tree=/w", "--work-tree /w", "--namespace=n", "--no-pager", "--no-optional-locks", "-P", "-Pfoo", "-Cx", "--git-dirx",
      "--git-dir=", '-C ""', "-C\t''", "--bare", "-C", "--git-dir"];
    const tails = ["", " commit -m x", " status", " push", "\tlog", " branch -D b", "x"];
    const seps = [" ", "\t", "  ", "\n"];
    const lines: string[] = [];
    // Every option alone and every pair, with each separator before it and each tail; then random triples.
    for (const t of tails) for (const s1 of seps) for (const a of opts) {
      lines.push(`git${s1}${a}${t}`);
      for (const b of opts) lines.push(`git${s1}${a}${seps[(a.length + b.length) % seps.length]}${b}${t}`);
    }
    let seed = 7;
    const rand = (k: number) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return Math.floor((seed / 4294967296) * k); };
    for (let i = 0; i < 3000; i++) {
      const parts = Array.from({ length: 3 }, () => opts[rand(opts.length)]!);
      lines.push(`git${parts.map((p) => seps[rand(seps.length)] + p).join("")}${tails[rand(tails.length)]}`);
    }
    for (const line of lines) expect(stripGitGlobals(line), JSON.stringify(line)).toBe(oracle(line));
    expect(lines.length).toBeGreaterThan(5000);
    for (const line of ["git", "gitx -C r commit", "git-lfs push", " git -C r commit", "git -C", "git -C r", "git --no-pager", "echo git -C r commit"]) {
      expect(stripGitGlobals(line), JSON.stringify(line)).toBe(oracle(line));
    }
  });
});
