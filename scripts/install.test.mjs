import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";

const script = path.join(import.meta.dirname, "install.sh");
const source = fs.readFileSync(script, "utf8");
const nodeAdvice = [
  "Node.js 22 (22.14.0 or newer) or 24 with npm",
  "Distribution packages can be older; check node --version.",
  "official Node installer",
  "Linux route (NodeSource or nvm)",
  "https://github.com/mvschwarz/openrig/blob/main/docs/reference/getting-started.md",
];

function fixture(t, overrides = {}, prefixName = "npm prefix with spaces") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-install-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "tools");
  const prefix = path.join(dir, prefixName);
  const modules = path.join(dir, "global modules with spaces");
  const checker = path.join(modules, "@openrig", "cli", "scripts", "check-abi.mjs");
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(prefix, "bin"), { recursive: true });
  fs.mkdirSync(path.dirname(checker), { recursive: true });
  fs.writeFileSync(checker, `import fs from "node:fs";
fs.appendFileSync(process.env.TEST_LOG, "abi:check\\n");
console.log("ABI native output");
console.error("ABI native detail");
process.exitCode = Number(process.env.ABI_EXIT || 0);
`);
  const write = (file, body) => fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  write(path.join(bin, "node"), `
if [ "$1" = -e ] && [ "$3" = npm ]; then
  exec "$TEST_NODE" "$@"
elif [ "$1" = -e ]; then
  printf 'node:canonical-paths\\n' >>"$TEST_LOG"
  if [ -n "$REALPATH_EXIT" ]; then exit "$REALPATH_EXIT"; fi
else
  printf 'node:%s\\n' "$*" >>"$TEST_LOG"
fi
if [ "$1" = --version ]; then printf 'v22.22.1\\n'; else exec "$TEST_NODE" "$@"; fi`);
  write(path.join(bin, "npm"), `
printf 'npm:%s\n' "$*" >>"$TEST_LOG"
case "$*" in
  --version) printf '%s\n' "$TEST_NPM_VERSION" ;;
  'install -g @openrig/cli')
    if [ "$SKIP_POSTINSTALL" = 1 ]; then printf 'npm warn install-scripts postinstall skipped\n' >&2; fi
    printf 'npm native output\n'; printf 'npm native error\n' >&2
    if [ -n "$NPM_ERROR" ]; then printf '%s\n' "$NPM_ERROR" >&2; fi
    exit "\${INSTALL_EXIT:-0}" ;;
  'prefix -g') printf '%s\n' "$TEST_PREFIX"; exit "\${PREFIX_EXIT:-0}" ;;
  'root -g') printf '%s\n' "$TEST_MODULES"; exit "\${ROOT_EXIT:-0}" ;;
  *) exit 90 ;;
esac`);
  write(path.join(bin, "rig"), 'printf "STALE\\n" >>"$TEST_LOG"; exit 91');
  write(path.join(prefix, "bin", "rig"), `
printf 'installed:%s\n' "$*" >>"$TEST_LOG"
# Any available stdin would be an implicit answer or unconsumed script bytes.
if read -r answer; then printf 'unexpected stdin\n' >&2; exit 92; fi
case "$*" in
  'setup --dry-run'|'setup --dry-run --providers '* ) printf 'setup preview\n'; exit "\${PREVIEW_EXIT:-0}" ;;
  setup|'setup --providers '*) printf 'setup native output\n'; printf 'setup native error\n' >&2
    printf 'Next steps: choose providers, then rig up\n'; exit "\${SETUP_EXIT:-0}" ;;
  *) exit 93 ;;
esac`);
  const env = { PATH: bin, HOME: dir, TEST_PREFIX: prefix, TEST_MODULES: modules, TEST_NODE: process.execPath, TEST_NPM_VERSION: "10.9.4", TEST_LOG: path.join(dir, "calls"), ...overrides };
  return { dir, bin, prefix, checker, env,
    calls: () => fs.existsSync(env.TEST_LOG) ? fs.readFileSync(env.TEST_LOG, "utf8").trim().split("\n") : [],
    run: (...args) => spawnSync("/bin/sh", [script, ...args], { env, encoding: "utf8", timeout: 10000 }),
  };
}

test("dry run needs no tools and only prints the complete plan", t => {
  const syntax = spawnSync("/bin/sh", ["-n", script], { encoding: "utf8" });
  assert.equal(syntax.status, 0, syntax.stderr);
  const f = fixture(t);
  f.env.PATH = path.join(f.dir, "absent");
  const r = f.run("--dry-run");
  assert.equal(r.status, 0, r.stderr);
  for (const text of ["[1/4]", "npm install -g @openrig/cli", "npm root -g", "scripts/check-abi.mjs", "even if npm skipped postinstall", "rig setup --dry-run", "[4/4] rig setup", "both Claude Code and Codex", "rig setup installs herdr by default", "unavailable herdr install is a warning", "Existing cmux settings stay unchanged", "rig setup --ghostty attempts it after acceptance", "launch a team or open a kernel conversation", "Dry run:", ...nodeAdvice]) assert.ok(r.stdout.includes(text), text);
  assert.deepEqual(f.calls(), []);
});

for (const tool of ["node", "npm"]) test(`missing ${tool} reports the prerequisite step`, t => {
  const f = fixture(t);
  fs.unlinkSync(path.join(f.bin, tool));
  const r = f.run();
  assert.equal(r.status, 127);
  assert.match(r.stderr, new RegExp(`Missing prerequisite: ${tool}`));
  for (const text of nodeAdvice) assert.ok(r.stderr.includes(text), text);
  assert.match(r.stderr, /FAILED \[1\/4\].*exit 127/);
  assert.deepEqual(f.calls(), []);
});

for (const [variable, code, step, command] of [
  ["INSTALL_EXIT", 37, 2, "npm install -g @openrig/cli"],
  ["PREFIX_EXIT", 38, 2, "npm prefix -g"],
  ["ROOT_EXIT", 45, 2, "npm root -g"],
  ["ABI_EXIT", 44, 2, "check-abi.mjs"],
  ["PREVIEW_EXIT", 39, 3, "setup --dry-run"],
]) test(`${command} failure preserves status and native output`, t => {
  const f = fixture(t, { [variable]: String(code) });
  const r = f.run();
  assert.equal(r.status, code, r.stderr);
  assert.ok(r.stderr.includes(`FAILED [${step}/4]`), r.stderr);
  assert.ok(r.stderr.includes(command), r.stderr);
  assert.ok(r.stderr.includes(`exit ${code}`), r.stderr);
  assert.match(r.stdout, /npm native output/);
  assert.match(r.stderr, /npm native error/);
  assert.ok(!r.stdout.includes("Follow the next steps"));
  if (step < 4) assert.ok(!f.calls().includes("installed:setup"));
  if (variable === "ABI_EXIT") {
    assert.match(r.stdout, /ABI native output/);
    assert.match(r.stderr, /ABI native detail/);
    assert.ok(!r.stdout.includes("Node/SQLite compatibility check passed."));
    assert.ok(!f.calls().includes("installed:setup --dry-run"));
  }
});

test("installed rig wins over stale PATH and a prefix containing spaces works", t => {
  const f = fixture(t);
  const r = f.run();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(f.calls(), ["node:--version", "npm:--version", "npm:install -g @openrig/cli", "npm:prefix -g", "npm:root -g", `node:${f.checker}`, "abi:check", "installed:setup --dry-run", "installed:setup", "node:canonical-paths"]);
  assert.match(r.stdout, /choose providers, then rig up/);
  assert.match(r.stderr, /setup native error/);
});

test("skipped npm postinstall still checks the installed package before setup", t => {
  const f = fixture(t, { SKIP_POSTINSTALL: "1", TEST_NPM_VERSION: "11.19.0" });
  const r = f.run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /npm warn install-scripts postinstall skipped/);
  assert.match(r.stdout, /Node\/SQLite compatibility check passed\./);
  const calls = f.calls();
  assert.equal(calls.filter(x => x === "abi:check").length, 1);
  assert.ok(calls.indexOf("abi:check") < calls.indexOf("installed:setup --dry-run"));
});

test("missing installed checker is explicitly skipped without claiming success", t => {
  const f = fixture(t);
  fs.unlinkSync(f.checker);
  const r = f.run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /Node\/SQLite compatibility check SKIPPED: installed checker not found/);
  assert.ok(!r.stdout.includes("Node/SQLite compatibility check passed."));
  assert.ok(!f.calls().includes("abi:check"));
  assert.ok(f.calls().includes("installed:setup"));
});

test("missing installed executable never falls back to a stale rig", t => {
  const f = fixture(t);
  fs.unlinkSync(path.join(f.prefix, "bin", "rig"));
  const r = f.run();
  assert.equal(r.status, 127);
  assert.match(r.stderr, /FAILED \[2\/4\] locate installed rig/);
  assert.ok(!f.calls().includes("STALE"));
});

test("the actual HTTP download piped to sh preserves setup failure", async t => {
  const f = fixture(t, { SETUP_EXIT: "43" });
  const curl = spawnSync("/bin/sh", ["-c", "command -v curl"], { encoding: "utf8" });
  assert.equal(curl.status, 0, "curl is required for the pipe control");
  fs.symlinkSync(curl.stdout.trim(), path.join(f.bin, "curl"));
  const server = http.createServer((_req, res) => res.end(source));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/install.sh`;
  const child = spawn("/bin/sh", ["-c", 'curl -fsS --max-time 5 "$1" | /bin/sh', "pipe-test", url], { env: f.env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.on("data", b => { stdout += b; });
  child.stderr.on("data", b => { stderr += b; });
  const timer = setTimeout(() => child.kill("SIGKILL"), 10000);
  t.after(() => clearTimeout(timer));
  const status = await new Promise((resolve, reject) => { child.on("error", reject); child.on("close", resolve); });
  assert.equal(status, 43, stderr);
  assert.match(stdout, /setup native output/);
  assert.match(stderr, /setup native error/);
  assert.match(stderr, /INSTALLED, SETUP NOT COMPLETE \(exit 43\)/);
  assert.ok(!stderr.includes("FAILED [4/4]"), stderr);
  assert.ok(!f.calls().includes("STALE"));
});

// Step 4 is the one failure after which OpenRig itself is installed. The summary says so and that
// setup is not complete, keeps setup's own status, and names nothing setup's result doesn't establish:
// every incomplete setup (a sign-in still needed, a real failure beside it, an uncertain provider
// probe, a crash) reaches the wrapper only as a non-zero status, so it is never called a sign-in here.
for (const code of [1, 40]) test(`a rig setup exit ${code} reports the CLI installed and setup not complete, with status ${code}`, t => {
  const f = fixture(t, { SETUP_EXIT: String(code) });
  const r = f.run();
  assert.equal(r.status, code, r.stderr);
  assert.ok(f.calls().includes("installed:setup"));
  assert.match(r.stdout, /setup native output/);
  assert.match(r.stderr, /setup native error/);
  assert.ok(!r.stderr.includes("FAILED"), r.stderr);
  assert.ok(r.stderr.includes(`INSTALLED, SETUP NOT COMPLETE (exit ${code})`), r.stderr);
  assert.ok(r.stderr.includes(`The OpenRig CLI is installed: ${path.join(f.prefix, "bin", "rig")}`), r.stderr);
  assert.match(r.stderr, /Node\/SQLite compatibility check: passed\./);
  assert.match(r.stderr, /"Some steps need attention", with a Fix where setup gives one, or shows the error that stopped it/);
  assert.match(r.stderr, /run rig setup again; the CLI does not need reinstalling/);
  assert.ok(!/sign[ -]?in|login/i.test(r.stderr.slice(r.stderr.indexOf("INSTALLED, SETUP NOT COMPLETE"))), "the summary claims no sign-in");
  assert.ok(!r.stdout.includes("Follow the next steps"));
});

test("an incomplete setup after a skipped compatibility check says the check was skipped, not passed", t => {
  const f = fixture(t, { SETUP_EXIT: "1" });
  fs.unlinkSync(f.checker);
  const r = f.run();
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /Node\/SQLite compatibility check: SKIPPED \(not checked; see above\)\./);
  assert.ok(!r.stderr.includes("compatibility check: passed"), r.stderr);
});

test("a setup that finishes ready keeps today's closing line and no summary", t => {
  const f = fixture(t);
  const r = f.run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Follow the next steps printed by rig setup/);
  assert.ok(!r.stderr.includes("SETUP NOT COMPLETE"), r.stderr);
});

for (const shell of ["/bin/zsh", "/bin/bash", ""]) test(`missing incoming rig gives a usable PATH line (${shell || "unknown shell"}) without editing profiles`, { skip: !!shell && !fs.existsSync(shell) }, t => {
  const f = fixture(t, { SHELL: shell }, "prefix's $literal `name`");
  fs.unlinkSync(path.join(f.bin, "rig"));
  const profile = path.join(f.dir, ".zshrc");
  fs.writeFileSync(profile, "# keep my settings\n");
  const r = f.run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /rig was not found on the PATH inherited by this installer/);
  assert.match(r.stdout, /No shell profile was edited/);
  if (!shell) assert.match(r.stdout, /Shell not identified/);
  const line = r.stdout.split("\n").find(s => s.startsWith("  export PATH="));
  assert.ok(line, r.stdout);
  // Run the exact printed line in the person's shell. Spaces, quotes and metacharacters stay literal.
  const fixed = spawnSync(shell || "/bin/sh", ["-c", `${line}\ncommand -v rig`], { env: f.env, encoding: "utf8" });
  assert.equal(fixed.status, 0, fixed.stderr);
  assert.equal(fixed.stdout.trim(), path.join(f.prefix, "bin", "rig"));
  assert.equal(fs.readFileSync(profile, "utf8"), "# keep my settings\n");
});

test("a prefix already first on the incoming PATH needs no fix", t => {
  const f = fixture(t);
  f.env.PATH = `${f.prefix}/bin:${f.env.PATH}`;
  const r = f.run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /PATH check: installed rig is available/);
  assert.ok(!r.stdout.includes("PATH needs attention"));
});

test("a stale rig is named, and fish gets its own PATH syntax", t => {
  const f = fixture(t, { SHELL: "/usr/local/bin/fish" });
  const r = f.run();
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes(`The incoming PATH finds a different rig: ${f.bin}/rig`));
  assert.match(r.stdout, /fish_add_path --prepend --move \(npm prefix -g\)\/bin/);
  assert.ok(!r.stdout.includes("  export PATH="));
});

test("an incomplete setup still gives the PATH fix and preserves its exit", t => {
  const f = fixture(t, { SETUP_EXIT: "43", SHELL: "/bin/zsh" });
  fs.unlinkSync(path.join(f.bin, "rig"));
  const r = f.run();
  assert.equal(r.status, 43, r.stderr);
  assert.match(r.stderr, /INSTALLED, SETUP NOT COMPLETE/);
  assert.match(r.stdout, /PATH needs attention/);
  assert.ok(!r.stdout.includes("Follow the next steps"));
});

for (const kind of ["directory", "executable"]) test(`a symlinked ${kind} on PATH resolves to the installed rig without a warning`, t => {
  const f = fixture(t);
  const alias = path.join(f.dir, "current link");
  if (kind === "directory") fs.symlinkSync(path.join(f.prefix, "bin"), alias, "dir");
  else {
    fs.mkdirSync(alias);
    fs.symlinkSync(path.join(f.prefix, "bin", "rig"), path.join(alias, "rig"));
  }
  f.env.PATH = `${alias}:${f.env.PATH}`;
  const r = f.run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /PATH check: installed rig is available/);
  assert.ok(!r.stdout.includes("PATH needs attention"), r.stdout);
});

for (const samePath of [true, false]) test(`failed canonical lookup keeps the string comparison (same path: ${samePath})`, t => {
  const f = fixture(t, { REALPATH_EXIT: "47" });
  if (samePath) f.env.PATH = `${f.prefix}/bin:${f.env.PATH}`;
  const r = f.run();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.includes("PATH needs attention"), !samePath);
  assert.equal(r.stdout.includes("PATH check: installed rig is available"), samePath);
  assert.equal(f.calls().includes("node:canonical-paths"), !samePath);
  assert.ok(!r.stderr.includes("canonical"));
});

for (const provider of ["claude", "codex", "both", "claude,codex"]) test(`provider choice ${provider} reaches preview and setup unchanged`, t => {
  const f = fixture(t);
  const r = f.run("--providers", provider);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(f.calls().filter(c => c.startsWith("installed:")), [
    `installed:setup --dry-run --providers ${provider}`, `installed:setup --providers ${provider}`,
  ]);
  assert.ok(r.stdout.includes(`Selected providers: ${provider}`), r.stdout);
});

for (const args of [["--dry-run", "--providers", "claude"], ["--providers", "codex", "--dry-run"]]) test(`provider preview without tools: ${args.join(" ")}`, t => {
  const f = fixture(t);
  f.env.PATH = path.join(f.dir, "absent");
  const r = f.run(...args);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /--providers '(claude|codex)'/);
  assert.ok(!r.stdout.includes("Checks both Claude Code and Codex"));
  assert.deepEqual(f.calls(), []);
});

for (const args of [["--providers"], ["--providers", ""], ["--providers", "--dry-run"], ["--unknown"]]) test(`invalid installer arguments stop before commands: ${JSON.stringify(args)}`, t => {
  const f = fixture(t);
  const r = f.run(...args);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /Usage:/);
  assert.deepEqual(f.calls(), []);
});

test("chosen-provider setup failure keeps its status, output and retry choice", t => {
  const f = fixture(t, { SETUP_EXIT: "43" });
  const r = f.run("--providers", "claude");
  assert.equal(r.status, 43, r.stderr);
  assert.match(r.stderr, /setup native error/);
  assert.match(r.stderr, /SETUP NOT COMPLETE \(exit 43\)/);
  assert.match(r.stderr, /rig setup --providers 'claude'/);
});

for (const code of ["npm error code EACCES", "npm ERR! code EACCES"]) test(`global-path npm permission error conditions the existing Node remedy: ${code}`, t => {
  const f = fixture(t, { INSTALL_EXIT: "243" });
  const failedPath = path.join(f.prefix, "lib/node_modules/@openrig");
  f.env.NPM_ERROR = `${code}\nnpm error path ${failedPath}`;
  const r = f.run();
  assert.equal(r.status, 243, r.stderr);
  assert.match(r.stdout, /npm native output/);
  assert.ok(r.stderr.includes(code), r.stderr);
  assert.ok(r.stderr.includes(failedPath), r.stderr);
  assert.match(r.stderr, /npm reported a permission error \(EACCES\)/);
  assert.match(r.stderr, /Only if the failed path is inside npm.s global prefix/);
  assert.ok(!r.stderr.includes("npm could not write to its global install location"));
  assert.match(r.stderr, /user-owned Node\/npm.*nvm/);
  assert.match(r.stderr, /getting-started\.md#before-you-start/);
  assert.ok(!/sudo|chown|another user owns/.test(r.stderr));
  assert.ok(!f.calls().some(c => c.startsWith("installed:")));
});

test("cache-path EACCES preserves npm error and status without diagnosing the global prefix", t => {
  const f = fixture(t, { INSTALL_EXIT: "243" });
  const failedPath = path.join(f.dir, ".npm/_cacache/tmp/entry");
  f.env.NPM_ERROR = `npm error code EACCES\nnpm error syscall open\nnpm error path ${failedPath}`;
  const r = f.run();
  assert.equal(r.status, 243, r.stderr);
  assert.ok(r.stderr.includes(f.env.NPM_ERROR), r.stderr);
  assert.match(r.stdout, /npm native output/);
  assert.match(r.stderr, /npm reported a permission error \(EACCES\)/);
  assert.ok(!r.stderr.includes("npm could not write to its global install location"), r.stderr);
  assert.match(r.stderr, /Only if the failed path is inside npm.s global prefix/);
  assert.match(r.stderr, /For a cache path or another location, follow npm.s error for that path/);
  assert.ok(!/sudo|chown|another user owns/.test(r.stderr));
  assert.ok(!f.calls().some(c => c.startsWith("installed:")));
});

for (const [exit, error] of [["0", "npm error code EACCES"], ["1", "npm error code ENETUNREACH"], ["1", "EACCES mentioned in a package message"]]) test(`no permission diagnosis without a failed npm EACCES: ${exit}/${error}`, t => {
  const f = fixture(t, { INSTALL_EXIT: exit, NPM_ERROR: error });
  const r = f.run();
  assert.equal(r.status, Number(exit), r.stderr);
  assert.ok(!r.stderr.includes("user-owned Node/npm"), r.stderr);
});

test("npm EACCES split across writes without a final newline keeps native output and advice", t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.bin, "npm"), `#!${process.execPath}

if (process.argv.includes("--version")) console.log("10.9.9");
else {
  process.stdout.write("live npm output\\n");
  process.stderr.write("npm error code EAC");
  setTimeout(() => process.stderr.write("CES", () => { process.exitCode = 243; }), 15);
}
`, { mode: 0o755 });
  const r = f.run();
  assert.equal(r.status, 243, r.stderr);
  assert.match(r.stdout, /live npm output/);
  assert.match(r.stderr, /npm error code EACCES/);
  assert.match(r.stderr, /user-owned Node\/npm/);
});

test("the piped installer previews providers under the system shell", t => {
  const f = fixture(t);
  const preview = spawnSync("/bin/sh", ["-s", "--", "--dry-run", "--providers", "claude, codex"], {
    input: source, env: f.env, encoding: "utf8", timeout: 10000,
  });
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /rig setup --providers 'claude, codex'/);
  assert.deepEqual(f.calls(), []);
});

for (const provider of ["claude, codex", "claude,'codex"]) {
  test("provider preview is a copyable command with one provider argument: " + provider, t => {
    const f = fixture(t); f.env.PATH = path.join(f.dir, "absent");
    const r = f.run("--dry-run", "--providers", provider);
    assert.equal(r.status, 0, r.stderr);
    for (const step of ["3/4", "4/4"]) {
      const line = r.stdout.split("\n").find(line => line.includes("[" + step + "]"));
      const command = line.slice(line.indexOf("rig setup"));
      const replay = spawnSync("/bin/sh", ["-c", 'rig() { printf "%s\\0" "$@"; }\n' + command], { encoding: "utf8" });
      assert.equal(replay.status, 0, replay.stderr);
      assert.deepEqual(replay.stdout.split("\0").slice(0, -1),
        ["setup", ...(step === "3/4" ? ["--dry-run"] : []), "--providers", provider]);
    }
    assert.deepEqual(f.calls(), []);
  });
}
test("setup failure prints a copyable space-containing provider choice", t => {
  const provider = "claude, codex";
  const f = fixture(t, { SETUP_EXIT: "43" });
  const r = f.run("--providers", provider);
  assert.equal(r.status, 43, r.stderr);
  const command = r.stderr.match(/Fix those, then run (rig setup[^\n]+) again;/)[1];
  const replay = spawnSync("/bin/sh", ["-c", 'rig() { printf "%s\\0" "$@"; }\n' + command], { encoding: "utf8" });
  assert.equal(replay.status, 0, replay.stderr);
  assert.deepEqual(replay.stdout.split("\0").slice(0, -1), ["setup", "--providers", provider]);
  assert.deepEqual(f.calls().filter(c => c.startsWith("installed:")), [
    "installed:setup --dry-run --providers " + provider, "installed:setup --providers " + provider,
  ]);
});
