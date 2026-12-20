import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { pinnedTileAttachArgv, tileAttachArgv } from "../src/domain/terminal/tile-attach.js";

// Run the actual generated POSIX shell, with a scripted tmux boundary. This is not native tmux/Herdr proof.
it.each([
  { observer: false, legacy: false }, { observer: true, legacy: false },
  { observer: false, legacy: true }, { observer: true, legacy: true },
])("a restored tile survives more missing-seat replies than its retry interval (observer $observer, legacy $legacy)", async ({ observer, legacy }) => {
  const dir = mkdtempSync(path.join(tmpdir(), "tile-late-seat-"));
  try {
    const provider = path.join(dir, "tmux");
    const calls = path.join(dir, "calls");
    const seen = path.join(dir, "visible");
    writeFileSync(provider, [
      "#!/bin/sh",
      `calls="${calls}"; seen="${seen}";`,
      'if [ "$2" = display-message ] && [ "$6" = "#{pid} #{session_id}:#{session_name}" ]; then',
      'n=0; [ ! -f "$calls" ] || read -r n < "$calls"; n=$((n + 1)); printf "%s\\n" "$n" > "$calls";',
      '[ "$n" -ge 3 ] || exit 1; printf "%s\\n" "123 \\$1:seat"; exit 0; fi;',
      'case "$*" in *attach*|*capture-pane*)',
      'read -r n < "$calls"; [ "$n" -ge 3 ] || exit 99; printf "%s\\n" "seat-visible" > "$seen";',
      'case "$*" in *attach*) exit 0;; esac;; esac;',
      "exit 1",
    ].join("\n"), { mode: 0o755 });
    const prior: { pinned: string[]; observer: string[] } = JSON.parse(readFileSync(new URL("./fixtures/tile-080.json", import.meta.url), "utf8"));
    const old = (observer ? prior.observer : prior.pinned).slice(0, 6);
    old[4] = "seat"; old[5] = provider;
    // The old pinned script's default timeout is accelerated at its documented retry parameter.
    if (!observer) old[2] = old[2]!.replace("wait_left=30;", "wait_left=1;");
    const argv = legacy ? old : observer ? tileAttachArgv(provider, [], "seat", true, 1) : pinnedTileAttachArgv(provider, [], "seat", 1);
    const execution = promisify(execFile)(argv[0]!, argv.slice(1), { timeout: 8000 });
    if (legacy) {
      await expect(execution).rejects.toMatchObject({ code: observer ? 1 : 99 });
      expect(Number(readFileSync(calls, "utf8").trim())).toBe(1);
      return;
    }
    await execution;
    expect(readFileSync(seen, "utf8").trim()).toBe("seat-visible");
    expect(Number(readFileSync(calls, "utf8").trim())).toBeGreaterThanOrEqual(3);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 10000);
