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

it.each([
  { observer: false, replacement: false }, { observer: true, replacement: false },
  { observer: false, replacement: true }, { observer: true, replacement: true },
])("closing a waiting tile interrupts its backoff (observer $observer, replacement $replacement)", async ({ observer, replacement }) => {
  const dir = mkdtempSync(path.join(tmpdir(), "tile-wait-close-"));
  let child: ReturnType<typeof execFile> | undefined;
  try {
    const provider = path.join(dir, "tmux"), calls = path.join(dir, "calls"), waiting = path.join(dir, "waiting");
    writeFileSync(provider, `#!/bin/sh
if [ "$2" = display-message ] && [ "$6" = '#{pid} #{session_id}:#{session_name}' ]; then
  n=0; [ ! -f "${calls}" ] || read -r n < "${calls}"; n=$((n + 1)); echo "$n" > "${calls}"
  ${replacement ? '[ "$n" -ne 1 ] || { echo "123 \\$1:seat"; exit 0; }' : ""}
  exit 1
fi
[ "$1" != show-environment ] || { echo OPENRIG_NODE_ID=node; exit 0; }
exit 1
`, { mode: 0o755 });
    // Fast-forward the early retries, then observe the real foreground sleep at a long probe interval.
    writeFileSync(path.join(dir, "sleep"), `#!/bin/sh
read -r n < "${calls}"
[ "$n" -ge ${replacement ? 5 : 4} ] || exit 0
echo waiting > "${waiting}"
exec /bin/sleep "$@"
`, { mode: 0o755 });
    const argv = observer ? tileAttachArgv(provider, [], "seat", true) : pinnedTileAttachArgv(provider, [], "seat");
    const execution = promisify(execFile)(argv[0]!, argv.slice(1), { timeout: 10000, env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
    child = execution.child;
    // Observe rejection immediately as well, so an early exit cannot become an unhandled promise.
    const completed = execution.then(() => "closed", () => "failed");
    await expect.poll(() => { try { return readFileSync(waiting, "utf8").trim(); } catch { return ""; } }).toBe("waiting");
    execution.child.kill("SIGTERM");
    await expect.poll(() => child?.exitCode, { timeout: 1800 }).toBe(0);
    expect(await completed).toBe("closed");
  } finally {
    child?.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
}, 12000);

it.each([false, true])("an unusable tmux executable fails instead of waiting (observer %s)", async observer => {
  const dir = mkdtempSync(path.join(tmpdir(), "tile-probe-failure-"));
  try {
    const provider = path.join(dir, "tmux");
    for (const replacement of [false, true]) for (const code of [126, 127]) {
      const first = path.join(dir, `first-${replacement}-${code}`);
      writeFileSync(provider, `#!/bin/sh
if [ "$2" = display-message ] && [ "$6" = '#{pid} #{session_id}:#{session_name}' ]; then
  ${replacement ? `if [ ! -f "${first}" ]; then echo first > "${first}"; echo '123 $1:seat'; exit 0; fi` : ""}
  exit ${code}
fi
[ "$1" != show-environment ] || { echo OPENRIG_NODE_ID=node; exit 0; }
exit 1
`, { mode: 0o755 });
      const argv = observer ? tileAttachArgv(provider, [], "seat", true) : pinnedTileAttachArgv(provider, [], "seat");
      await expect(promisify(execFile)(argv[0]!, argv.slice(1), { timeout: 2000 })).rejects.toMatchObject({ code });
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
