// Where the native Claude harnesses put their private tmux socket (#4258): inside an inherited TMUX_TMPDIR when the
// socket path fits there, else under /tmp.
import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "node:fs";
import nodePath from "node:path";
import { MAX_SOCKET_PATH, makeNativeTmuxDir, nativeTmuxBase } from "./helpers/native-tmux-dir.js";

const SOCK = "openrig-claude-version-99999";
const made: string[] = [];
afterEach(() => { for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
const scratch = (): string => { const dir = fs.realpathSync(fs.mkdtempSync("/tmp/ntd-")); made.push(dir); return dir; };

describe("the native harnesses' tmux directory", () => {
  it("is made inside an inherited TMUX_TMPDIR when the socket path fits under it", () => {
    // The macOS job's root is 40 characters: /Users/runner/work/_temp/opr-test.XXXXXX.
    const root = nodePath.join(scratch(), "r".repeat(40 - "/private/tmp/ntd-XXXXXX/".length));
    fs.mkdirSync(root);
    expect(nativeTmuxBase(SOCK, { TMUX_TMPDIR: root }, 501)).toBe(fs.realpathSync(root));

    const dir = makeNativeTmuxDir(SOCK, { TMUX_TMPDIR: root });
    expect(nodePath.dirname(dir)).toBe(root);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(nodePath.join(fs.realpathSync(dir), "tmux-501", SOCK).length).toBeLessThanOrEqual(MAX_SOCKET_PATH);
  });

  it("is made under /tmp when the socket path wouldn't fit under the inherited TMUX_TMPDIR", () => {
    const deep = nodePath.join(scratch(), "d".repeat(70));
    fs.mkdirSync(deep);
    expect(nativeTmuxBase(SOCK, { TMUX_TMPDIR: deep }, 501)).toBe("/tmp");
  });

  it("takes a socket path of exactly 103 bytes and passes over 104, saying so on stderr", () => {
    // <base>/openrig-tmux-XXXXXX (20) /tmux-501 (9) /<SOCK> (29): the base is 45 bytes for 103 and 46 for 104.
    const at = (total: number): string => {
      const parent = scratch();
      const base = nodePath.join(parent, "p".repeat(total - 20 - 9 - 1 - SOCK.length - parent.length - 1));
      fs.mkdirSync(base);
      expect(nodePath.join(base, "openrig-tmux-XXXXXX", "tmux-501", SOCK).length).toBe(total);
      return base;
    };
    const writes: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      writes.push(String(chunk)); return true;
    });
    try {
      const fits = at(103);
      expect(nativeTmuxBase(SOCK, { TMUX_TMPDIR: fits }, 501)).toBe(fits);
      expect(writes).toEqual([]);

      const over = at(104);
      expect(nativeTmuxBase(SOCK, { TMUX_TMPDIR: over }, 501)).toBe("/tmp");
      expect(writes).toEqual([`native-tmux-dir: TMUX_TMPDIR ${over} passed over: the socket path would be 104 bytes `
        + "(over 103); using /tmp\n"]);
    } finally { spy.mockRestore(); }
  });

  it("is made under /tmp when no TMUX_TMPDIR is set, or it can't be resolved", () => {
    expect(nativeTmuxBase(SOCK, {}, 501)).toBe("/tmp");
    expect(nativeTmuxBase(SOCK, { TMUX_TMPDIR: "" }, 501)).toBe("/tmp");
    // TMPDIR alone isn't used: it is the platform's default temp dir, often too deep, and the job sets both.
    expect(nativeTmuxBase(SOCK, { TMPDIR: scratch() }, 501)).toBe("/tmp");
    expect(nativeTmuxBase(SOCK, { TMUX_TMPDIR: nodePath.join(scratch(), "missing") }, 501)).toBe("/tmp");

    const dir = makeNativeTmuxDir(SOCK, {});
    made.push(dir);
    expect(nodePath.dirname(dir)).toBe("/tmp");
  });

  it("measures the path tmux will use: the resolved directory, so a link to a deep one doesn't pass", () => {
    const deep = nodePath.join(scratch(), "d".repeat(70));
    fs.mkdirSync(deep);
    const link = nodePath.join(scratch(), "l");
    fs.symlinkSync(deep, link);
    expect(nativeTmuxBase(SOCK, { TMUX_TMPDIR: link }, 501)).toBe("/tmp");
  });
});
