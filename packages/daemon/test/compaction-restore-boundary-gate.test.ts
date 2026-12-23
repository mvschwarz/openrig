// #5073-N-b: the compaction restore bridge delivers its restore context, and claims the packet, only for a compaction it can
// see happened. A packet is prepared at PreCompact, before anyone knows whether the compaction will run: another PreCompact
// hook can block it, and a compaction can fail after it starts. These tests run the real PreCompact hook (sentinel, packet
// build, marker, keep record), then the real bridge, against one conversation's transcript.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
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

function precompact(): void {
  const out = spawnSync(process.execPath, [HOOK_SCRIPT], {
    input: JSON.stringify({ hook_event_name: "PreCompact", trigger: "manual", cwd: root, transcript_path: transcript, session_id: SESSION,
      custom_instructions: "OpenRig managed compaction; wait for the restore request." }),
    encoding: "utf8", env: env(),
  });
  expect(out.status).toBe(0);
  expect(existsSync(markerPath()), "the packet build published its marker").toBe(true);
}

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
