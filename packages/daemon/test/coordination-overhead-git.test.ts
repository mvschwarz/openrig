import { createHash } from "node:crypto";
import { describe, it, expect } from "vitest";
import { bashKinds, stripGitGlobals } from "../src/domain/coordination-overhead.js";

// git's global options before its subcommand (rules v2) are read by a linear scan, with no regex. Code scanning flagged the reference
// rules' regex as exponential backtracking (its quoted and bare value forms overlap inside a repeated group, on lines like
// `git\t-C\t""\t-C\t""...`), and overhead reads every command line in the seats' transcripts. The scan must give the reference regex's
// result on every line. That regex isn't kept here (code scanning flags it in a test too): its outputs over the generated lines below
// are pinned as one SHA-256, computed from it once, and the spot cases name its output literally.
const ORACLE_LINES = 22656;
const ORACLE_SHA256 = "d6ccca57e3290c9ff37525f2a39f50a393e97b95bc717f1ae469c94aebcaf9f4";
const SPOT: ReadonlyArray<readonly [string, string]> = [
  ["git", "git"], ["gitx -C r commit", "gitx -C r commit"], ["git-lfs push", "git-lfs push"], [" git -C r commit", " git -C r commit"],
  ["git -C", "git -C"], ["git -C r", "git"], ["git --no-pager", "git"], ["echo git -C r commit", "echo git -C r commit"],
  ["git -C r commit -m x", "git commit -m x"], ['git -C "a b" push', "git push"], ["git -C 'a b' status", "git status"],
  ["git --git-dir=.git --work-tree /w log", "git log"], ['--git-dir="x y"', '--git-dir="x y"'], ["git --no-pager -P log", "git log"],
  ["git -Pfoo log", "git -Pfoo log"], ["git -Cx status", "git -Cx status"], ["git --git-dirx status", "git --git-dirx status"],
  ["git --bare status", "git --bare status"], ['git -C "a status', "git status"], ['git -C "ab"cd push', "git push"],
  ["git -c user.name=x commit", "git commit"], ["git\t-C\t''\tstatus", "git\tstatus"], ["git --namespace=n --no-optional-locks fetch", "git fetch"],
  ["git --git-dir= status", "git --git-dir= status"],
];

describe("git's global options, linear", () => {
  it("the flagged shapes (code scanning 215 and 216) read quickly", () => {
    for (const line of [`git\t-C\t${'""\t-C\t'.repeat(5000)}x`, `git\t--git-dir=${'""\t--git-dir\t'.repeat(5000)}x`, `git -C ${'"" -C '.repeat(5000)}`]) {
      const t0 = performance.now();
      stripGitGlobals(line);
      bashKinds(line);
      expect(performance.now() - t0).toBeLessThan(200);
    }
  });

  it("the same result as the reference regex on every generated line", () => {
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
    expect(lines.length).toBe(ORACLE_LINES);
    const h = createHash("sha256");
    for (const line of lines) h.update(stripGitGlobals(line) + "\u0000");
    expect(h.digest("hex"), "the reference regex's outputs over the same lines").toBe(ORACLE_SHA256);
    for (const [line, want] of SPOT) expect(stripGitGlobals(line), JSON.stringify(line)).toBe(want);
  });
});
