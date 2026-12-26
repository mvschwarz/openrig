import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { pinnedTileAttachArgv, tileAttachArgv } from "../src/domain/terminal/tile-attach.js";

it.each(["pinned", "observer", "writable"].flatMap(kind => [false, true].map(foreign => ({ kind, foreign }))))(
  "a bound tile retries unknown identity after preflight and rejects a known foreign one ($kind, foreign $foreign)", async ({ kind, foreign }) => {
    const dir = mkdtempSync(path.join(tmpdir(), "tile-final-preflight-"));
    let child: ReturnType<typeof execFile> | undefined;
    try {
      const provider = path.join(dir, "tmux"), reads = path.join(dir, "reads"), visible = path.join(dir, "visible");
      writeFileSync(provider, `#!/bin/sh
case "$*" in *'#{pid} #{session_id}:#{session_name}'*) echo '123 $1:seat'; exit 0;;
*'#{pid} #{session_id}'*) echo '123 $1'; exit 0;;
*'#{pid} #{window_activity}'*) echo '123 1'; exit 0;; esac
if [ "$1" = show-environment ]; then
  n=0; [ ! -f '${reads}' ] || read -r n < '${reads}'; n=$((n + 1)); echo "$n" > '${reads}'
  [ "$n" -ne 2 ] || { ${foreign ? 'echo OPENRIG_NODE_ID=foreign-node; exit 0' : 'exit 1'}; }
  echo OPENRIG_NODE_ID=intended-node; exit 0
fi
if [ "$1" = capture-pane ] || [ "$1" = attach ] || { [ "$1" = -u ] && [ "$2" = attach ]; }; then
  echo visible > '${visible}'; echo 'recovered output'; /bin/sleep 1; exit 0
fi
exit 1
`, { mode: 0o755 });
      writeFileSync(path.join(dir, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const argv = kind === "pinned" ? pinnedTileAttachArgv(provider, [], "seat", 1, "intended-node")
        : tileAttachArgv(provider, [], "seat", kind === "observer", 1, 30, "intended-node");
      const execution = promisify(execFile)(argv[0]!, argv.slice(1), { timeout: 6000,
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } }); child = execution.child;
      let stdout = ""; child.stdout?.on("data", chunk => { stdout += String(chunk); });
      const completed = execution.then(() => ({ code: 0 }), error => ({ code: error.code }));
      if (foreign) {
        expect(await completed).toEqual({ code: 1 });
        expect(() => readFileSync(visible)).toThrow();
      } else {
        await expect.poll(() => stdout, { timeout: 2500 }).toContain("recovered output");
        child.kill("SIGTERM"); expect(await completed).toEqual({ code: 0 });
        expect(Number(readFileSync(reads, "utf8"))).toBeGreaterThanOrEqual(4);
      }
    } finally { child?.kill("SIGKILL"); rmSync(dir, { recursive: true, force: true }); }
  }, 8000,
);

it.each(["pinned", "observer", "writable"].flatMap(kind => [1, 2].map(status => ({ kind, status }))))(
  "a failed managed marker read never authorizes an adopted tile ($kind, status $status)", async ({ kind, status }) => {
    const dir = mkdtempSync(path.join(tmpdir(), "tile-failed-marker-"));
    let child: ReturnType<typeof execFile> | undefined;
    try {
      const provider = path.join(dir, "tmux"), waiting = path.join(dir, "waiting"), visible = path.join(dir, "visible");
      writeFileSync(provider, `#!/bin/sh
case "$*" in *'#{pid} #{session_id}:#{session_name}'*) echo '123 $1:seat'; exit 0;;
*'#{pid} #{session_id}'*) echo '123 $1'; exit 0;;
*'#{pid} #{window_activity}'*) echo '123 1'; exit 0;; esac
[ "$1" != show-environment ] || { echo '${status === 1 ? "no such session: $1" : "unknown variable: OPENRIG_NODE_ID"}' >&2; exit ${status}; }
case "$*" in *'@rigged_node_id'*) echo intended-node; exit 0;; esac
if [ "$1" = capture-pane ] || [ "$1" = attach ] || { [ "$1" = -u ] && [ "$2" = attach ]; }; then
  echo visible > '${visible}'; echo 'unverified output'; exit 0
fi
exit 1
`, { mode: 0o755 });
      writeFileSync(path.join(dir, "sleep"), `#!/bin/sh\necho waiting > '${waiting}'\nexec /bin/sleep 1\n`, { mode: 0o755 });
      const argv = kind === "pinned" ? pinnedTileAttachArgv(provider, [], "seat", 1, "intended-node")
        : tileAttachArgv(provider, [], "seat", kind === "observer", 1, 30, "intended-node");
      const execution = promisify(execFile)(argv[0]!, argv.slice(1), { timeout: 5000,
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } }); child = execution.child;
      const completed = execution.then(() => "closed", () => "failed");
      await expect.poll(() => { try { return readFileSync(waiting, "utf8").trim(); } catch { return ""; } }).toBe("waiting");
      child.kill("SIGTERM"); expect(await completed).toBe("closed");
      expect(() => readFileSync(visible)).toThrow();
    } finally { child?.kill("SIGKILL"); rmSync(dir, { recursive: true, force: true }); }
  }, 8000,
);

it.each(["pinned", "observer", "writable"])("a restored bound tile waits for missing managed metadata, then shows only its intended node (%s)", async kind => {
  const dir = mkdtempSync(path.join(tmpdir(), "tile-known-node-"));
  let child: ReturnType<typeof execFile> | undefined;
  try {
    const provider = path.join(dir, "tmux"), count = path.join(dir, "count"), visible = path.join(dir, "visible");
    writeFileSync(provider, `#!/bin/sh
case "$*" in *'#{pid} #{session_id}:#{session_name}'*) echo '123 $1:seat'; exit 0;; esac
case "$*" in *'#{pid} #{session_id}'*) echo '123 $1'; exit 0;; esac
case "$*" in *'#{pid} #{window_activity}'*) echo '123 1'; exit 0;; esac
if [ "$1" = show-environment ]; then
  n=0; [ ! -f "${count}" ] || read -r n < "${count}"; n=$((n + 1)); echo "$n" > "${count}"
  case "$n" in 1) exit 1;; 2) echo -OPENRIG_NODE_ID; exit 0;; 3) echo OPENRIG_NODE_ID=; exit 0;; esac
  echo OPENRIG_NODE_ID=intended-node; exit 0
fi
case "$*" in *attach*|*capture-pane*)
  read -r n < "${count}"; [ "$n" -gt 3 ] || exit 99
  echo visible > "${visible}"; printf 'intended output\\n'; exit 0;;
esac
exit 1
`, { mode: 0o755 });
    const argv = kind === "pinned" ? pinnedTileAttachArgv(provider, [], "seat", 1, "intended-node")
      : tileAttachArgv(provider, [], "seat", kind === "observer", 1, 30, "intended-node");
    const execution = promisify(execFile)(argv[0]!, argv.slice(1), { timeout: 8000 }); child = execution.child;
    let stdout = ""; child.stdout?.on("data", chunk => { stdout += String(chunk); });
    const completed = execution.then(result => result.stdout, () => "failed");
    await expect.poll(() => { try { return readFileSync(visible, "utf8").trim(); } catch { return ""; } }, { timeout: 5000 }).toBe("visible");
    await expect.poll(() => stdout, { timeout: 2000 }).toContain("intended output");
    expect(stdout).toContain("Found seat; waiting for its OpenRig identity.");
    child.kill("SIGTERM"); expect(await completed).toContain("intended output");
  } finally { child?.kill("SIGKILL"); rmSync(dir, { recursive: true, force: true }); }
}, 10000);

it("an observer discards a captured frame if adoption identity changes before it is displayed", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "tile-adoption-race-"));
  try {
    const provider = path.join(dir, "tmux"), changed = path.join(dir, "changed");
    writeFileSync(provider, `#!/bin/sh
case "$*" in *'#{pid} #{session_id}:#{session_name}'*) echo '123 $1:seat'; exit 0;;
*'#{pid} #{session_id}'*) echo '123 $1'; exit 0;;
*'#{pid} #{window_activity}'*) echo '123 1'; exit 0;; esac
[ "$1" != show-environment ] || { echo "unknown variable: OPENRIG_NODE_ID" >&2; exit 1; }
case "$*" in *'@rigged_node_id'*) [ ! -f '${changed}' ] && echo intended-node || echo foreign-node; exit 0;;
*capture-pane*) echo changed > '${changed}'; echo FOREIGN-FRAME; exit 0;; esac
exit 1
`, { mode: 0o755 });
    const argv = tileAttachArgv(provider, [], "seat", true, 1, 30, "intended-node");
    const result = await promisify(execFile)(argv[0]!, argv.slice(1), { timeout: 4000 }).then(
      output => output.stdout, error => String(error.stdout));
    expect(result).not.toContain("FOREIGN-FRAME");
    expect(readFileSync(changed, "utf8")).toContain("changed");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it.each(["pinned", "observer", "writable"].flatMap(kind => ["managed", "adopted"].map(source => ({ kind, source }))))(
  "a bound tile waits through missing, unset and empty replacement identity ($kind, $source)", async ({ kind, source }) => {
    const dir = mkdtempSync(path.join(tmpdir(), "tile-replacement-metadata-"));
    let child: ReturnType<typeof execFile> | undefined;
    try {
      const provider = path.join(dir, "tmux"), detached = path.join(dir, "detached"), probes = path.join(dir, "probes");
      const forbidden = path.join(dir, "forbidden");
      writeFileSync(provider, `#!/bin/sh
case "$*" in *'#{pid} #{session_id}:#{session_name}'*)
  [ -f '${detached}' ] || { echo '123 $1:seat'; exit 0; }
  n=0; [ ! -f '${probes}' ] || read -r n < '${probes}'; n=$((n + 1)); echo "$n" > '${probes}'
  echo '123 $2:seat'; exit 0;;
*'#{pid} #{session_id}'*) [ -f '${detached}' ] && echo '123 $2' || echo '123 $1'; exit 0;;
*'#{pid} #{window_activity}'*) echo '123 1'; exit 0;; esac
if [ "$1" = show-environment ]; then
  if [ "$3" = '$2' ]; then
    read -r n < '${probes}'
    case "$n" in 1) exit 1;; 2) echo -OPENRIG_NODE_ID; exit 0;; 3) echo OPENRIG_NODE_ID=; exit 0;; esac
  fi
  ${source === "managed" ? 'echo OPENRIG_NODE_ID=intended-node; exit 0' : 'echo \"unknown variable: OPENRIG_NODE_ID\" >&2; exit 1'}
fi
case "$*" in *'@rigged_node_id'*)
  if [ "$4" = '$2' ]; then
    read -r n < '${probes}'; [ "$n" -gt 3 ] || { [ "$n" -eq 3 ] && exit 0; exit 1; }
  fi
  ${source === "adopted" ? 'echo intended-node; exit 0' : 'exit 1'};; esac
if [ "$1" = capture-pane ] || [ "$1" = attach ] || { [ "$1" = -u ] && [ "$2" = attach ]; }; then
  [ -f '${detached}' ] || { echo detached > '${detached}'; ${kind === "observer" ? 'exit 1' : 'exit 0'}; }
  read -r n < '${probes}'
  [ "$n" -gt 3 ] || { echo forbidden > '${forbidden}'; exit 99; }
  echo 'replacement output'; /bin/sleep 1; exit 0
fi
exit 1
`, { mode: 0o755 });
      // Accelerate backoff only; all identity and attachment commands still execute as generated.
      writeFileSync(path.join(dir, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const argv = kind === "pinned" ? pinnedTileAttachArgv(provider, [], "seat", 30, "intended-node")
        : tileAttachArgv(provider, [], "seat", kind === "observer", 30, 30, "intended-node");
      const execution = promisify(execFile)(argv[0]!, argv.slice(1), { timeout: 8000,
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } }); child = execution.child;
      let stdout = ""; child.stdout?.on("data", chunk => { stdout += String(chunk); });
      const completed = execution.then(result => ({ code: 0, stdout: result.stdout }), error => ({ code: error.code, stdout: String(error.stdout) }));
      await expect.poll(() => stdout, { timeout: 3500 }).toContain("replacement output");
      child.kill("SIGTERM");
      expect(await completed).toMatchObject({ code: 0, stdout: expect.stringContaining("replacement output") });
      expect(Number(readFileSync(probes, "utf8"))).toBeGreaterThanOrEqual(4);
      expect(() => readFileSync(forbidden)).toThrow();
    } finally { child?.kill("SIGKILL"); rmSync(dir, { recursive: true, force: true }); }
  }, 10000,
);

it("unknown observer identity prevents capture before returning to the replacement wait", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "tile-frame-metadata-"));
  let child: ReturnType<typeof execFile> | undefined;
  try {
    const provider = path.join(dir, "tmux"), reads = path.join(dir, "reads"), captured = path.join(dir, "captured");
    writeFileSync(provider, `#!/bin/sh
case "$*" in *'#{pid} #{session_id}:#{session_name}'*) echo '123 $1:seat'; exit 0;;
*'#{pid} #{window_activity}'*) echo '123 1'; exit 0;; esac
if [ "$1" = show-environment ]; then
  n=0; [ ! -f '${reads}' ] || read -r n < '${reads}'; n=$((n + 1)); echo "$n" > '${reads}'
  [ "$n" -le 2 ] || exit 1
  echo OPENRIG_NODE_ID=intended-node; exit 0
fi
case "$*" in *capture-pane*) echo captured > '${captured}'; echo 'unknown output'; exit 0;; esac
exit 1
`, { mode: 0o755 });
    const argv = tileAttachArgv(provider, [], "seat", true, 1, 30, "intended-node");
    const execution = promisify(execFile)(argv[0]!, argv.slice(1), { timeout: 5000 }); child = execution.child;
    const completed = execution.then(() => "closed", () => "failed");
    // The fourth identity read is in the replacement loop, after the first frame was rejected.
    await expect.poll(() => { try { return Number(readFileSync(reads, "utf8")); } catch { return 0; } }, { timeout: 2000 }).toBeGreaterThanOrEqual(4);
    child.kill("SIGTERM");
    expect.soft(() => readFileSync(captured)).toThrow();
    expect(await completed).toBe("closed");
  } finally { child?.kill("SIGKILL"); rmSync(dir, { recursive: true, force: true }); }
});

it.each([false, true].flatMap(observer => [false, true].map(late => ({ observer, late }))))(
  "a restored tile rejects a foreign first node before output or input (observer $observer, late $late)", async ({ observer, late }) => {
    const dir = mkdtempSync(path.join(tmpdir(), "tile-first-node-"));
    try {
      const provider = path.join(dir, "tmux"), touched = path.join(dir, "foreign"), count = path.join(dir, "count");
      writeFileSync(provider, `#!/bin/sh
case "$*" in *'#{pid} #{session_id}:#{session_name}'*)
  n=0; [ ! -f "${count}" ] || read -r n < "${count}"; n=$((n + 1)); echo "$n" > "${count}"
  [ "$n" -gt ${late ? 3 : 0} ] || exit 1
  echo '123 $1:seat'; exit 0;;
esac
[ "$1" != show-environment ] || { echo OPENRIG_NODE_ID=foreign-node; exit 0; }
case "$*" in *attach*|*capture-pane*|*resize-window*|*set-hook*) echo touched > "${touched}"; exit 126;; esac
exit 1
`, { mode: 0o755 });
      writeFileSync(path.join(dir, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const argv = observer ? tileAttachArgv(provider, [], "seat", true, 1, 30, "intended-node")
        : pinnedTileAttachArgv(provider, [], "seat", 1, "intended-node");
      await expect(promisify(execFile)(argv[0]!, argv.slice(1), { timeout: 3000,
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } })).rejects.toMatchObject({ code: 1 });
      expect(() => readFileSync(touched)).toThrow();
      expect(Number(readFileSync(count, "utf8"))).toBe(late ? 4 : 1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  },
);

it("closing a detached waiting tile cannot give back a foreign pin after server/session-id reuse", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "tile-giveback-owner-"));
  let child: ReturnType<typeof execFile> | undefined;
  try {
    const provider = path.join(dir, "tmux"), detached = path.join(dir, "detached"), waiting = path.join(dir, "waiting");
    const reused = path.join(dir, "reused"), writes = path.join(dir, "writes");
    writeFileSync(provider, `#!/bin/sh
case "$*" in *'#{pid} #{session_id}:#{session_name}'*)
  [ ! -f "${detached}" ] || { echo waiting > "${waiting}"; exit 1; }
  echo '123 $1:seat'; exit 0;;
*'#{pid} #{session_id}'*) [ ! -f "${reused}" ] && echo '123 $1' || echo '456 $1'; exit 0;;
esac
[ "$1" != show-environment ] || { echo OPENRIG_NODE_ID=intended-node; exit 0; }
case "$*" in *attach*) echo detached > "${detached}"; exit 0;;
*'#{window_id} #{window-size}'*)
  [ ! -f "${reused}" ] && echo '@original manual w80 h24 p' || echo '@foreign manual w80 h24 p'; exit 0;;
*resize-window*) echo "$*" >> "${writes}"; exit 0;;
esac
exit 1
`, { mode: 0o755 });
    const argv = pinnedTileAttachArgv(provider, [], "seat", 1, "intended-node");
    const execution = promisify(execFile)(argv[0]!, argv.slice(1), { timeout: 5000 }); child = execution.child;
    const completed = execution.then(() => "closed", () => "failed");
    await expect.poll(() => { try { return readFileSync(waiting, "utf8").trim(); } catch { return ""; } }).toBe("waiting");
    // The original attach has ended and given its pin back. A different server now reuses $1.
    expect(readFileSync(writes, "utf8")).toContain("@original");
    writeFileSync(reused, "reused\n"); child.kill("SIGTERM");
    expect(await completed).toBe("closed");
    expect(readFileSync(writes, "utf8")).not.toContain("@foreign");
  } finally { child?.kill("SIGKILL"); rmSync(dir, { recursive: true, force: true }); }
});

it.each([false, true])("an ending attachment gives back only its original server's pin (foreign server %s)", async foreign => {
  const dir = mkdtempSync(path.join(tmpdir(), "tile-active-pin-"));
  let child: ReturnType<typeof execFile> | undefined;
  try {
    const provider = path.join(dir, "tmux"), active = path.join(dir, "active"), reused = path.join(dir, "reused"), writes = path.join(dir, "writes");
    writeFileSync(writes, "");
    writeFileSync(provider, `#!/bin/sh
case "$*" in *'#{pid} #{session_id}:#{session_name}'*) echo '123 $1:seat'; exit 0;;
*'#{pid} #{session_id}'*) [ ! -f "${reused}" ] && echo '123 $1' || echo '456 $1'; exit 0;; esac
[ "$1" != show-environment ] || { echo OPENRIG_NODE_ID=intended-node; exit 0; }
case "$*" in *attach*) echo active > "${active}"; /bin/sleep 1; exit 0;;
*'#{window_id} #{window-size}'*) echo '@original manual w80 h24 p'; exit 0;;
*resize-window*) echo "$*" >> "${writes}"; exit 0;; esac
exit 1
`, { mode: 0o755 });
    const argv = pinnedTileAttachArgv(provider, [], "seat", 1, "intended-node");
    const execution = promisify(execFile)(argv[0]!, argv.slice(1), { timeout: 5000 }); child = execution.child;
    const completed = execution.then(() => "closed", () => "failed");
    await expect.poll(() => { try { return readFileSync(active, "utf8").trim(); } catch { return ""; } }).toBe("active");
    if (foreign) writeFileSync(reused, "reused\n");
    child.kill("SIGTERM"); expect(await completed).toBe("closed");
    if (foreign) expect(readFileSync(writes, "utf8")).toBe("");
    else expect(readFileSync(writes, "utf8")).toContain("resize-window -t @original -x 80 -y 24");
  } finally { child?.kill("SIGKILL"); rmSync(dir, { recursive: true, force: true }); }
});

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
