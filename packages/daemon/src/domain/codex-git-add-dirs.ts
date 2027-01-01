import { execFile } from "node:child_process";
import fs from "node:fs";
import nodePath from "node:path";

/** The git metadata directories a Codex workspace-write seat may write, for the `--add-dir`s of its fresh, resume and fork launches.
 *  With `reportUnavailable`, a discovery that couldn't read them throws `CodexDiscoveryUnavailable` instead of answering none. */
export type CodexGitAddDirResolver = (cwd: string, opts?: { reportUnavailable?: boolean }) => Promise<string[]>;

/** A writable-root discovery that couldn't read its current roots, as opposed to finding none (#5016). Only a caller that asks
 *  (`reportUnavailable`) gets it, so it can keep that part's last-known roots; others keep the plain answer. */
export class CodexDiscoveryUnavailable extends Error {}

const GIT_TIMEOUT_MS = 5000;

/**
 * Issue #121. `<cwd>/.git` is a directory in an ordinary repository, but a FILE ("gitdir: ...") in a linked
 * worktree or submodule; Codex's Linux sandbox cannot mount under a file, so passing it breaks every command.
 *
 * - `.git` is a directory: `[<cwd>/.git]`, as before.
 * - `.git` does not exist: `[<cwd>/.git]`, as before. Nothing reported fails for this case, and changing it
 *   is outside the fix.
 * - `.git` is a file: the absolute git dir and common git dir from `git rev-parse`, keeping only existing
 *   directories (a linked worktree needs both to commit).
 * - Anything unresolvable (unreadable `.git`, malformed gitdir, git missing or failing): `[]`. The seat still
 *   launches; it simply gets no extra git write access, instead of a broken path that fails every command.
 */
export const resolveCodexGitAddDirs: CodexGitAddDirResolver = async (cwd, opts) => {
  const unavailable = (why: string): string[] => {
    if (opts?.reportUnavailable) throw new CodexDiscoveryUnavailable(`git metadata for ${cwd} couldn't be read: ${why}`);
    return [];
  };
  const dotGit = nodePath.join(cwd, ".git");
  let stat: fs.Stats;
  try {
    stat = fs.statSync(dotGit);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" ? [dotGit] : unavailable(code ?? "unreadable .git");
  }
  if (stat.isDirectory()) return [dotGit];
  const stdout = await new Promise<string | null>((resolve) => {
    execFile(
      "git",
      ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"],
      { timeout: GIT_TIMEOUT_MS, encoding: "utf8" },
      (error, out) => resolve(error ? null : out),
    );
  });
  if (stdout === null) return unavailable("git rev-parse failed or timed out");
  const dirs = [...new Set(stdout.split("\n").filter(Boolean))];
  const readable = dirs.filter((dir) => {
    try {
      return fs.statSync(dir).isDirectory();
    } catch {
      return false;
    }
  });
  if (readable.length < dirs.length && opts?.reportUnavailable) return unavailable("a git directory it names isn't readable");
  return readable;
};
