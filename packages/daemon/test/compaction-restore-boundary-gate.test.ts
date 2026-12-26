// #5073-N-b: the compaction restore bridge delivers its restore context, and claims the packet, only for a compaction it can
// see happened. A packet is prepared at PreCompact, before anyone knows whether the compaction will run: another PreCompact
// hook can block it, and a compaction can fail after it starts. These tests run the real PreCompact hook (sentinel, packet
// build, marker, keep record), then the real bridge, against one conversation's transcript.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, resolve, dirname } from "node:path";
import { tmpdir } from "node:os";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN = resolve(HERE, "..", "assets", "plugins", "openrig-core");
const HOOK_SCRIPT = join(PLUGIN, "skills", "claude-compaction-restore", "scripts", "precompact-hook.mjs");
const BRIDGE_SCRIPT = join(PLUGIN, "hooks", "scripts", "compaction-restore-bridge.cjs");
const SEAT = "test-seat@kernel";
const SESSION = "conversation-1";
const UNCONFIRMED = "OpenRig couldn't confirm that this compaction happened";

let root: string;
let home: string;
let transcript: string;

const line = (entry: Record<string, unknown>) => `${JSON.stringify(entry)}\n`;
const boundary = (sessionId = SESSION) =>
  line({ type: "system", subtype: "compact_boundary", sessionId, timestamp: new Date().toISOString(), compactMetadata: { trigger: "manual" } });
const ordinary = (content: string) => line({ type: "user", sessionId: SESSION, timestamp: new Date().toISOString(), message: { role: "user", content } });

function env(): NodeJS.ProcessEnv {
  return {
    ...process.env, HOME: root, CLAUDE_CONFIG_DIR: join(root, ".claude"), OPENRIG_HOME: home, OPENRIG_SESSION_NAME: SEAT,
    OPENRIG_COMPACTION_OUT_ROOT: join(root, "packets"), RIGGED_HOME: undefined, OPENRIG_SEAT_PROJECT_DIR: undefined, CLAUDE_PROJECT_DIR: undefined,
  } as NodeJS.ProcessEnv;
}

function precompact(hook = HOOK_SCRIPT, extraEnv: NodeJS.ProcessEnv = {}): void {
  const out = spawnSync(process.execPath, [hook], {
    input: JSON.stringify({ hook_event_name: "PreCompact", trigger: "manual", cwd: root, transcript_path: transcript, session_id: SESSION,
      custom_instructions: "OpenRig managed compaction; wait for the restore request." }),
    encoding: "utf8", env: { ...env(), ...extraEnv },
  });
  expect(out.status).toBe(0);
  if (hook === HOOK_SCRIPT) expect(existsSync(markerPath()), "the packet build published its marker").toBe(true);
}

// A packet build still running when the PreCompact hook returns: the hook copied beside a stand-in restore script (the hook
// runs the one in its own folder) that waits until the test releases it, then writes a packet or fails. It gives up after
// 30 s, so a build never outlives its test.
function slowBuild(outcome: "packet" | "failure"): { release: () => void; done: () => Promise<Record<string, unknown>> } {
  const scripts = join(root, "slow-skill", "scripts");
  mkdirSync(scripts, { recursive: true });
  copyFileSync(HOOK_SCRIPT, join(scripts, "precompact-hook.mjs"));
  const go = join(root, "release-the-build");
  const finish = outcome === "failure"
    ? `process.stderr.write("fixture build failure"); process.exit(1);`
    : `const dir = path.join(process.env.OPENRIG_COMPACTION_OUT_ROOT, "late-packet"); fs.mkdirSync(dir, { recursive: true });
       for (const f of ["transcript.txt", "transcript-narrative.txt", "touched-files.md", "restore-instructions.md"]) fs.writeFileSync(path.join(dir, f), "x");
       fs.writeFileSync(path.join(dir, "restore-summary.json"), JSON.stringify({ sessionId: ${JSON.stringify(SESSION)}, records: 0 }));
       process.stdout.write(JSON.stringify({ ok: true, outputDir: dir }));`;
  writeFileSync(join(scripts, "restore-from-jsonl.mjs"), `import fs from "node:fs"; import path from "node:path";
setTimeout(() => process.exit(2), 30_000).unref();
const wait = setInterval(() => { if (!fs.existsSync(${JSON.stringify(go)})) return; clearInterval(wait); ${finish} }, 25);
`);
  precompact(join(scripts, "precompact-hook.mjs"), { OPENRIG_COMPACTION_RESTORE_TIMEOUT_MS: "100" });
  expect(existsSync(markerPath()), "the build is still running when the hook returns").toBe(false);
  const { resultPath } = JSON.parse(readFileSync(sentinelPath(), "utf8")).packetJob;
  return {
    release: () => writeFileSync(go, ""),
    done: async () => {
      await vi.waitFor(() => expect(existsSync(resultPath)).toBe(true), { timeout: 15_000, interval: 50 });
      return JSON.parse(readFileSync(resultPath, "utf8"));
    },
  };
}
const blocked = () => {
  appendFileSync(transcript, line({ type: "system", sessionId: SESSION, content: "Compaction blocked by PreCompact hook" }));
  appendFileSync(transcript, ordinary("an ordinary next message"));
};
const reportedFiles = () => readdirSync(jobsDir()).filter((name) => name.endsWith(".reported.json"));

function bridge(input: Record<string, unknown>): string {
  const out = spawnSync(process.execPath, [BRIDGE_SCRIPT], {
    input: JSON.stringify({ transcript_path: transcript, session_id: SESSION, cwd: root, ...input }), encoding: "utf8", env: env(),
  });
  expect(out.status).toBe(0);
  return out.stdout.trim();
}

const prompt = () => bridge({ hook_event_name: "UserPromptSubmit", prompt: "next message" });
const contextOf = (stdout: string): string => JSON.parse(stdout).hookSpecificOutput.additionalContext;
const pendingDir = () => join(home, "compaction", "restore-pending");
const markerPath = () => join(pendingDir(), `${SEAT}.json`);
const sentinelPath = () => join(pendingDir(), `${SEAT}.expected.json`);
const marker = () => JSON.parse(readFileSync(markerPath(), "utf8"));
const jobsDir = () => join(home, "compaction", "packet-jobs");
const claims = () => readdirSync(jobsDir()).filter((name) => name.includes(".claim."));
const keepRecord = () => readdirSync(jobsDir()).filter((name) => name.endsWith(".keep.json")).map((name) => readFileSync(join(jobsDir(), name), "utf8"));

/** What a prompt that delivers nothing must leave exactly as it was. */
function untouched(before: { marker: string; keep: string[] }) {
  expect(readFileSync(markerPath(), "utf8")).toBe(before.marker);
  expect(marker().deliveryCount).toBe(0);
  expect(existsSync(sentinelPath()), "the expectation stays, so a later prompt looks again").toBe(true);
  expect(claims()).toEqual([]);
  expect(keepRecord()).toEqual(before.keep);
}

function delivered(stdout: string, { confirmed }: { confirmed: boolean }) {
  const context = contextOf(stdout);
  expect(context).toContain(`Restore packet: ${marker().outputDir}`);
  if (confirmed) expect(context).not.toContain(UNCONFIRMED);
  else expect(context).toContain(UNCONFIRMED);
  expect(marker().deliveryCount).toBe(1);
  expect(claims()).toHaveLength(1);
  expect(existsSync(sentinelPath())).toBe(false);
  return context;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "restore-boundary-gate-"));
  home = join(root, "openrig");
  transcript = join(root, "transcript.jsonl");
  writeFileSync(transcript, ordinary("work before the compaction"));
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe("restore context needs an observed compaction (#5073-N-b)", () => {
  it("a blocked compaction: the next prompt gets no restore context, and nothing is claimed, counted or cleared", () => {
    precompact();
    const before = { marker: readFileSync(markerPath(), "utf8"), keep: keepRecord() };
    appendFileSync(transcript, line({ type: "system", sessionId: SESSION, content: "Compaction blocked by PreCompact hook" }));
    appendFileSync(transcript, ordinary("an ordinary next message"));
    expect(prompt()).toBe("");
    untouched(before);
    // Still nothing on the prompt after: what a prompt sees is looked at again each time, not remembered.
    expect(prompt()).toBe("");
    untouched(before);
  });

  it("a boundary written after that negative still restores the same build", () => {
    precompact();
    const jobId = marker().jobId;
    expect(prompt()).toBe("");
    appendFileSync(transcript, boundary());
    delivered(prompt(), { confirmed: true });
    expect(marker().jobId).toBe(jobId);
    expect(marker().packetClaim?.claimId).toBeTruthy();
  });

  it("a real compaction: its boundary after the packet's position delivers, once", () => {
    precompact();
    appendFileSync(transcript, boundary());
    delivered(prompt(), { confirmed: true });
    expect(prompt()).toBe("");
    expect(claims()).toHaveLength(1);
  });

  it("Claude's SessionStart for the compaction delivers", () => {
    precompact();
    delivered(bridge({ hook_event_name: "SessionStart", source: "compact" }), { confirmed: true });
  });

  it("a PostCompact stamps its own compaction's marker, and the next prompt delivers on it", () => {
    precompact();
    expect(bridge({ hook_event_name: "PostCompact", trigger: "manual" })).toBe("");
    expect(marker().postCompactAt).toBeTruthy();
    delivered(prompt(), { confirmed: true });
  });

  it("a PostCompact from another conversation stamps nothing, and the next prompt still delivers nothing", () => {
    precompact();
    const before = { marker: readFileSync(markerPath(), "utf8"), keep: keepRecord() };
    expect(bridge({ hook_event_name: "PostCompact", trigger: "manual", transcript_path: join(root, "other.jsonl"), session_id: "other" })).toBe("");
    expect(readFileSync(markerPath(), "utf8")).toBe(before.marker);
    expect(prompt()).toBe("");
    untouched(before);
  });

  it("an event while the packet is still building is not needed: the transcript's boundary delivers once the build is done", () => {
    precompact();
    // As if the build hadn't finished: no marker and no result yet.
    const { resultPath } = JSON.parse(readFileSync(sentinelPath(), "utf8")).packetJob;
    renameSync(markerPath(), `${markerPath()}.aside`);
    renameSync(resultPath, `${resultPath}.aside`);
    expect(bridge({ hook_event_name: "PostCompact", trigger: "manual" })).toBe("");
    renameSync(`${markerPath()}.aside`, markerPath());
    renameSync(`${resultPath}.aside`, resultPath);
    expect(marker().postCompactAt).toBeUndefined();
    appendFileSync(transcript, boundary());
    delivered(prompt(), { confirmed: true });
  });

  it("a boundary from before the packet's position, or from another conversation, doesn't count", () => {
    writeFileSync(transcript, ordinary("work") + boundary() + ordinary("more work after an earlier compaction"));
    precompact();
    const before = { marker: readFileSync(markerPath(), "utf8"), keep: keepRecord() };
    appendFileSync(transcript, boundary("another-conversation"));
    expect(prompt()).toBe("");
    untouched(before);
  });

  it("a transcript shorter than the packet's position is unknown: delivered, saying OpenRig couldn't confirm it", () => {
    precompact();
    truncateSync(transcript, 0);
    expect(delivered(prompt(), { confirmed: false })).toContain("the transcript is shorter than when the packet was built");
  });

  it("a transcript that can't be read is unknown: delivered, saying so", () => {
    precompact();
    rmSync(transcript);
    expect(delivered(prompt(), { confirmed: false })).toContain("the transcript couldn't be read");
  });

  it("a transcript grown past one prompt's read since the packet is unknown: delivered, saying so", () => {
    precompact();
    truncateSync(transcript, statSync(transcript).size + 17 * 1024 * 1024);
    expect(delivered(prompt(), { confirmed: false })).toContain("grown past what one prompt reads");
  });
});

// Before its build publishes a marker, the bridge tells the agent what the build is doing ("still being built … restore from your
// restore map", "failed … fall back to the JSONL restore"). That is restore guidance too, so it waits for the same observation.
describe("the packet build's status before its marker also needs an observed compaction (#5073-N-b)", () => {
  it("a blocked compaction while its packet is still building: no status, nothing recorded; nor once the build publishes", async () => {
    const build = slowBuild("packet");
    blocked();
    expect(prompt()).toBe("");
    expect(prompt()).toBe("");
    expect(reportedFiles(), "an absent read records nothing").toEqual([]);
    expect(existsSync(sentinelPath())).toBe(true);
    build.release();
    expect(await build.done()).toMatchObject({ ok: true, untilByte: expect.any(Number) });
    const before = { marker: readFileSync(markerPath(), "utf8"), keep: keepRecord() };
    expect(prompt()).toBe("");
    untouched(before);
  });

  it("a real compaction while its packet is still building: the status is reported once, then the packet is delivered", async () => {
    const build = slowBuild("packet");
    appendFileSync(transcript, boundary());
    expect(contextOf(prompt())).toContain("the restore packet is still being built");
    expect(prompt(), "each state is reported once").toBe("");
    build.release();
    await build.done();
    delivered(prompt(), { confirmed: true });
  });

  it("a blocked compaction whose packet build failed: no status, and the failure keeps the packet's position", async () => {
    const size = statSync(transcript).size;
    const build = slowBuild("failure");
    blocked();
    build.release();
    expect(await build.done()).toMatchObject({ ok: false, reason: "fixture build failure", untilByte: size });
    expect(prompt()).toBe("");
    expect(prompt()).toBe("");
    expect(reportedFiles()).toEqual([]);
    expect(existsSync(sentinelPath())).toBe(true);
  });

  it("a real compaction whose packet build failed: the failure is reported", async () => {
    const build = slowBuild("failure");
    appendFileSync(transcript, boundary());
    build.release();
    await build.done();
    expect(contextOf(prompt())).toContain("the restore packet build failed: fixture build failure");
  });

  it("unknown while the packet is building: the status is reported, saying OpenRig couldn't confirm the compaction", async () => {
    const build = slowBuild("packet");
    truncateSync(transcript, 0);
    const context = contextOf(prompt());
    expect(context).toContain("the restore packet is still being built");
    expect(context).toContain(`${UNCONFIRMED} (the transcript is shorter than when the packet was built)`);
    build.release();
    await build.done();
  });
});
