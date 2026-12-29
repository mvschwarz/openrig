// Which coding agents this computer can run now: Accounts' own answer, the login files and tokens it falls back to, and why a running
// agent alone isn't proof of a sign-in (host.mjs accountsSignin, loginRuntimes, signedInFrom).
import test from "node:test";
import assert from "node:assert/strict";
import { loginRuntimes, accountsSignin } from "../server/host.mjs";

test("fallback: Claude's login in CLAUDE_CONFIG_DIR and an ANTHROPIC_AUTH_TOKEN count as signed in", () => {
  const none = () => false, files = (want) => (f) => want.includes(f);
  assert.deepEqual([...loginRuntimes({ env: { CLAUDE_CONFIG_DIR: "/agents/claude" }, home: "/h", has: files(["/agents/claude/.credentials.json"]) })], ["claude-code"]);
  assert.deepEqual([...loginRuntimes({ env: { CLAUDE_CONFIG_DIR: "/agents/claude" }, home: "/h", has: files(["/h/.claude/.credentials.json"]) })], [], "with CLAUDE_CONFIG_DIR set, Claude doesn't read ~/.claude");
  assert.deepEqual([...loginRuntimes({ env: { ANTHROPIC_AUTH_TOKEN: "t" }, home: "/h", has: none })], ["claude-code"]);
});

test("Accounts' own answer (GET /api/signin through the apps runtime): token or signedIn true, false, and unknown kept unknown", async () => {
  const cfg = { sdkRuntime: "http://127.0.0.1:9", frontDoor: "desk" };
  const answer = (body, status = 200) => { const seen = []; return { seen, fetchImpl: async (u, o) => { seen.push([String(u), o?.method ?? "GET"]); return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }); } }; };
  {
    const a = answer({ current: { claude: { signedIn: null, via: "token" }, codex: { signedIn: false } } });
    const m = await accountsSignin(cfg, { fetchImpl: a.fetchImpl });
    assert.deepEqual([...m], [["claude-code", true], ["codex", false]]); assert.deepEqual(a.seen, [["http://127.0.0.1:9/api/signin", "GET"]]);
  }
  assert.deepEqual([...await accountsSignin(cfg, { fetchImpl: answer({ current: { claude: { signedIn: true }, codex: {} } }).fetchImpl })], [["claude-code", true], ["codex", null]], "no answer for Codex is unknown, not signed out");
  assert.equal(await accountsSignin(cfg, { fetchImpl: answer({ error: "no" }, 404).fetchImpl }), null, "an older Apps: fall back");
  assert.equal(await accountsSignin(cfg, { fetchImpl: answer({ attempts: [] }).fetchImpl }), null, "no current: fall back");
  // A read that was made and failed is "failed", which the host keeps as unknown, not "no contract".
  assert.equal(await accountsSignin(cfg, { fetchImpl: async () => { throw new Error("down"); } }), "failed", "a timeout or a refused connection");
  assert.equal(await accountsSignin(cfg, { fetchImpl: answer({ ok: false }, 503).fetchImpl }), "failed", "a 5xx");
  assert.equal(await accountsSignin(cfg, { fetchImpl: async () => new Response("<html>", { status: 200 }) }), "failed", "an unreadable answer");
  assert.equal(await accountsSignin({ frontDoor: "desk" }), null, "no apps runtime");
});

test("loginRuntimes: a Claude token in the environment counts as signed in (a server or lane has no credentials file)", async () => {
  const { loginRuntimes } = await import("../server/host.mjs");
  const none = () => false, files = (want) => (f) => want.some((w) => f.endsWith(w));
  assert.deepEqual([...loginRuntimes({ env: {}, home: "/h", has: none })], []);
  assert.deepEqual([...loginRuntimes({ env: { CLAUDE_CODE_OAUTH_TOKEN: "tok" }, home: "/h", has: none })], ["claude-code"]);
  assert.deepEqual([...loginRuntimes({ env: { ANTHROPIC_API_KEY: "k" }, home: "/h", has: none })], ["claude-code"]);
  assert.deepEqual([...loginRuntimes({ env: { CLAUDE_CODE_OAUTH_TOKEN: "  " }, home: "/h", has: none })], [], "blank is not signed in");
  assert.deepEqual([...loginRuntimes({ env: {}, home: "/h", has: files([".claude/.credentials.json"]) })], ["claude-code"]);
  assert.deepEqual([...loginRuntimes({ env: { CODEX_HOME: "/c" }, home: "/h", has: files(["/c/auth.json"]) })], ["codex"]);
});

test("a running Codex (or Claude) agent is not proof of sign-in: it may sit at the sign-in screen", async () => {
  const { signedInFrom } = await import("../server/host.mjs");
  const tester = { app: "codex", state: "running" }, lead = { app: "claude-code", state: "idle" }, other = { app: "hermes", state: "running" };
  assert.deepEqual([...signedInFrom([tester, lead], new Set(["claude-code"]))].sort(), ["claude-code"], "codex stays missing: its tester waits at sign-in");
  assert.deepEqual([...signedInFrom([tester], new Set(["codex"]))], ["codex"], "its own login counts");
  assert.deepEqual([...signedInFrom([other], new Set())], ["hermes"], "a runtime without a login check still counts by its running agent");
  assert.deepEqual([...signedInFrom([{ app: "hermes", state: "stopped" }], new Set())], []);
});
