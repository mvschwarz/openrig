// Claude's hook field has a cap: Claude Code replaces an additionalContext over 10,000 characters with a file path and a
// short preview, and doesn't ask Claude to read the file. refocus.cjs and compaction-restore-bridge.cjs keep each hook's
// whole output line within 10,000 UTF-8 bytes, which fits however the characters are counted, and save the complete text
// to a file their notice names. Each case runs the real hook as a harness does, with a stub `rig` and trace script. These
// show what the hook wrote, not what a Claude model received.
import { describe, expect, it, vi, type TestContext } from "vitest";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { managedRestoreReadRules } from "../src/domain/managed-restore-read-access.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPTS = resolve(HERE, "../assets/plugins/openrig-core/hooks/scripts");
const REFOCUS = join(SCRIPTS, "refocus.cjs");
const BRIDGE = join(SCRIPTS, "compaction-restore-bridge.cjs");
const load = createRequire(import.meta.url);
const { boundForClaude, fieldBytes, CLAUDE_CONTEXT_CAP, CLAUDE_FIELD_BYTES } = load(join(SCRIPTS, "context-output.cjs"));
const bridge = load(BRIDGE);
const SEAT = "dev-impl@bound-rig";
const CAP = 10_000;
const FIELD = 9_800;
// The hard cases together: astral emoji (two UTF-16 units, four UTF-8 bytes), CJK (three bytes), and JSON's escapes.
const MIXED = 'quote " backslash \\ tab \t newline \n emoji 🙂🧭 CJK 漢字 accent é ';
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const savedPath = (text: string) => text.match(/saved at: (\S+\.context\.txt)/)?.[1] ?? "";

// Characters, UTF-8 bytes and the escaped field are different sizes, in that order, and the whole line stays within the cap.
function expectWithinCap(text: string, line?: string) {
  expect([...text].length).toBeLessThanOrEqual(text.length);
  expect(text.length).toBeLessThanOrEqual(Buffer.byteLength(text));
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(fieldBytes(text));
  expect(fieldBytes(text)).toBeLessThanOrEqual(FIELD);
  if (line !== undefined) expect(Buffer.byteLength(line)).toBeLessThanOrEqual(CAP);
  expect(LONE_SURROGATE.test(text)).toBe(false);
}

function tempDir(onTestFinished: TestContext["onTestFinished"], prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A preload that refuses only the full-text save, as a full or read-only disk would.
function refuseSave(dir: string): string {
  const preload = join(dir, "refuse-context-save.cjs");
  writeFileSync(preload, `const fs = require("node:fs"), write = fs.writeFileSync;
fs.writeFileSync = (file, ...args) => {
  if (String(file).endsWith(".context.txt")) throw new Error("fixture context save refused");
  return write(file, ...args);
};`);
  return preload;
}

describe("the bound for Claude's hook field", () => {
  const notice = ({ originalChars, location }: { originalChars: number; location: string }) => `[SHORT ${originalChars}. ${location}]`;

  it("takes the strictest reading of Claude Code's cap: the escaped field's UTF-8 bytes, leaving room for the line", () => {
    expect(CLAUDE_CONTEXT_CAP).toBe(CAP);
    expect(CLAUDE_FIELD_BYTES).toBe(FIELD);
    expect(["a", "é", "漢", "🙂", "\n", "\"", "\\", "\u0001"].map(fieldBytes)).toEqual([1, 2, 3, 4, 2, 2, 2, 6]);
  });

  it("returns text at the bound unchanged and saves nothing; one byte more is shortened within it", ({ onTestFinished }) => {
    const dir = tempDir(onTestFinished, "bound-");
    const at = "a".repeat(FIELD);
    const full = boundForClaude(at, { base: join(dir, "state"), notice });
    expect(full.text).toBe(at);
    expect(full.output).toEqual({ status: "full", limitFieldBytes: FIELD, originalChars: FIELD, originalFieldBytes: FIELD, outputChars: FIELD, outputFieldBytes: FIELD, omittedChars: 0 });
    expect(readdirSync(dir)).toEqual([]);
    const over = boundForClaude(`${at}b`, { base: join(dir, "state"), notice });
    expect(over.output.status).toBe("shortened");
    expectWithinCap(over.text);
    expect(over.output.outputFieldBytes).toBe(fieldBytes(over.text));
    expect(readFileSync(over.output.fullPath, "utf8")).toBe(`${at}b`);
  });

  it.for([["a", 1], ["é", 2], ["漢", 3], ["🙂", 4], ["\n", 2], ["\"", 2], ["\u0001", 6]] as const)("counts %j as %i bytes at the bound", ([character, size], { onTestFinished }) => {
    const dir = tempDir(onTestFinished, "bound-");
    const most = Math.floor(FIELD / size);
    expect(boundForClaude(character.repeat(most), { base: join(dir, "state"), notice }).output.status).toBe("full");
    const over = boundForClaude(character.repeat(most + 1), { base: join(dir, "state"), notice });
    expect(over.output.status).toBe("shortened");
    expectWithinCap(over.text);
  });

  it("never cuts inside an emoji", ({ onTestFinished }) => {
    const dir = tempDir(onTestFinished, "bound-");
    for (let shift = 0; shift < 4; shift++) {
      const bounded = boundForClaude(`${"x".repeat(shift)}${"🙂".repeat(CAP)}`, { base: join(dir, "state"), notice });
      expectWithinCap(bounded.text);
      expect(Buffer.from(bounded.text, "utf8").toString("utf8")).toBe(bounded.text);
    }
  });

  it("saves the complete text byte for byte, owner-only, and the output is notice, beginning, then the count", ({ onTestFinished }) => {
    const dir = tempDir(onTestFinished, "bound-");
    const text = MIXED.repeat(400);
    const bounded = boundForClaude(text, { base: join(dir, "state"), notice });
    const { fullPath, prefixChars, omittedChars } = bounded.output;
    expect(Buffer.compare(readFileSync(fullPath), Buffer.from(text, "utf8"))).toBe(0);
    expect(statSync(fullPath).mode & 0o777).toBe(0o600);
    expect(bounded.text).toBe(`[SHORT ${text.length}. The complete text is saved at: ${fullPath}]\n\n${text.slice(0, prefixChars)}\n[${omittedChars} more characters are in the saved file.]`);
    expect(omittedChars).toBe(text.length - prefixChars);
    expectWithinCap(bounded.text);
    expect(bounded.text.length).toBeLessThan(fieldBytes(bounded.text));
    expect(JSON.parse(JSON.stringify({ additionalContext: bounded.text })).additionalContext).toBe(bounded.text);
  });

  it("writes a new file each time and leaves earlier ones intact", ({ onTestFinished }) => {
    const dir = tempDir(onTestFinished, "bound-");
    const first = boundForClaude("1".repeat(FIELD + 1), { base: join(dir, "state"), notice });
    const second = boundForClaude("2".repeat(FIELD + 1), { base: join(dir, "state"), notice });
    expect(second.output.fullPath).not.toBe(first.output.fullPath);
    expect(readFileSync(first.output.fullPath, "utf8")).toBe("1".repeat(FIELD + 1));
  });

  it("says plainly when the complete text could not be saved", ({ onTestFinished }) => {
    const dir = tempDir(onTestFinished, "bound-");
    const bounded = boundForClaude("z".repeat(CAP * 2), { base: join(dir, "missing", "state"), notice });
    expect(bounded.output).toMatchObject({ status: "shortened", fullPath: null, saveError: expect.stringContaining("ENOENT") });
    expect(bounded.text).toContain("The complete text could not be saved (");
    expect(bounded.text).toContain("more characters were left out.]");
    expectWithinCap(bounded.text);
  });

  it("keeps even a notice longer than the bound within it", ({ onTestFinished }) => {
    const dir = tempDir(onTestFinished, "bound-");
    const bounded = boundForClaude("z".repeat(CAP * 2), { base: join(dir, "state"), notice: () => "N".repeat(CAP + 50) });
    expect(fieldBytes(bounded.text)).toBe(FIELD);
  });
});

interface Fixture { root: string; home: string; bin: string }

/** Isolated hook state with a stub `rig` and a trace script that prints STUB_TRACE_FILE when set. */
function fixture(onTestFinished: TestContext["onTestFinished"]): Fixture {
  const root = tempDir(onTestFinished, "refocus-bound-");
  const home = join(root, "openrig");
  const bin = join(root, "bin");
  mkdirSync(home, { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "rig"), `#!/bin/sh
case "$1 $2" in
  "queue whoami") echo '{"role":{"state":"no-record","files":[]},"currentWorkBasis":"none"}';;
  *) echo '{}';;
esac
`);
  writeFileSync(join(bin, "trace"), `#!/bin/sh
[ -n "$STUB_TRACE_READY" ] && touch "$STUB_TRACE_READY"
if [ -n "$STUB_TRACE_RELEASE" ]; then
  while [ ! -f "$STUB_TRACE_RELEASE" ]; do sleep 0.02; done
fi
if [ -n "$STUB_TRACE_FILE" ]; then cat "$STUB_TRACE_FILE"; else echo "TRACE OK"; fi
`);
  chmodSync(join(bin, "rig"), 0o755);
  chmodSync(join(bin, "trace"), 0o755);
  return { root, home, bin };
}

interface Run { stdout: string; stderr: string }

function refocus(f: Fixture, event: string, extra: Record<string, string> = {}, opts: { promptId?: string; harness?: "claude" | "codex"; preload?: string } = {}): Promise<Run> {
  const transcript = join(f.root, "s1.jsonl");
  if (!existsSync(transcript)) writeFileSync(transcript, "");
  return new Promise((done) => {
    const child = spawn(process.execPath, [...(opts.preload ? ["--require", opts.preload] : []), REFOCUS, "--runtime", opts.harness ?? "claude"], {
      env: {
        PATH: `${f.bin}:${process.env.PATH}`, HOME: f.root, OPENRIG_HOME: f.home, OPENRIG_SESSION_NAME: SEAT,
        PYTHON: join(f.bin, "trace"), OPENRIG_REFOCUS_WORK_NODE: f.home, OPENRIG_WORKSPACE_ROOT: f.home,
        OPENRIG_TOPOLOGY_ROOT: f.home, ...extra,
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", () => done({ stdout, stderr }));
    child.stdin.end(JSON.stringify({ hook_event_name: event, session_id: "s1", transcript_path: transcript, prompt: "next", prompt_id: opts.promptId }));
  });
}

const context = (r: Run): string => (r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : "");
const stateOf = (f: Fixture) => JSON.parse(readFileSync(join(f.home, "refocus", `${SEAT}__s1.json`), "utf8")) as Record<string, any>;
const savedFiles = (f: Fixture) => readdirSync(join(f.home, "refocus")).filter((name) => name.endsWith(".context.txt"));
const standing = (f: Fixture, text: string) => { const file = join(f.root, "standing.md"); writeFileSync(file, text); return file; };
const ON_DEMAND = "REFOCUS (on demand). Use these checks to guide your next action without reciting the checklist. Report relevant findings, progress or blockers as usual.";
// About 1.2 KB of standing instructions, the size #5211 reported.
const STANDING = Array.from({ length: 16 }, (_, i) => `${i + 1}. Name the outcome the person wants before the next action; 漢字 🙂`).join("\n");

/** A trace for a seat with many parked rows, shaped like #5211's: about 4 KB of missions to name, then a 7 KB held list. */
function parkedTrace(f: Fixture): { file: string; lastHeld: string } {
  const missions = Array.from({ length: 15 }, (_, i) => `- mission-${i}: ${"Ship the guide so its readers can publish accurate pages — ".repeat(4).trim()}`);
  const held = Array.from({ length: 20 }, (_, i) => `- q-held-${i} — ${"parked until the gate opens; 漢字 🙂 ".repeat(4)}— blocked on q-gate-${i} — continuation: ${"resume the build and rerun the check ".repeat(3)}[mission: mission-${i % 15}]`);
  const file = join(f.root, "trace.txt");
  writeFileSync(file, ["## WORK — name it", ...missions, "HELD WORK (blocked; this is not next):", ...held].join("\n"));
  return { file, lastHeld: held.at(-1)! };
}

describe("refocus on Claude stays within the hook field", () => {
  it("delivers long standing instructions once, shortened, with the complete text saved", async ({ onTestFinished }) => {
    const f = fixture(onTestFinished);
    const content = standing(f, `STANDING START\n${MIXED.repeat(300)}\nSTANDING END`);
    await refocus(f, "PostCompact");
    const run = await refocus(f, "UserPromptSubmit", { OPENRIG_REFOCUS_CONTENT_FILE: content });
    const text = context(run);
    expectWithinCap(text, run.stdout);
    expect(text.startsWith("[REFOCUS SHORTENED: this refocus (")).toBe(true);
    expect(text).toContain("Read that file before your next action");
    expect(text).not.toContain("STANDING END");
    const full = readFileSync(savedPath(text), "utf8");
    expect(full.startsWith("REFOCUS (just compacted")).toBe(true);
    expect(full.endsWith(`${readFileSync(content, "utf8")}\n\nTRACE OK\n\nRole file: no-record`)).toBe(true);
    const state = stateOf(f);
    expect(state.contextOutput).toMatchObject({
      status: "shortened", limitFieldBytes: FIELD, originalChars: full.length, originalFieldBytes: fieldBytes(full),
      outputChars: text.length, outputFieldBytes: fieldBytes(text), fullPath: savedPath(text),
    });
    expect(state.contextOutput.omittedChars).toBe(full.length - state.contextOutput.prefixChars);
    expect(text).toContain(`\n\n${full.slice(0, state.contextOutput.prefixChars)}\n[`);
    expect(state.firedAt).toEqual(expect.any(String));
    expect(state.pendingOn).toBeUndefined();
    expect(context(await refocus(f, "UserPromptSubmit", { OPENRIG_REFOCUS_CONTENT_FILE: content }))).toBe("");
  });

  it("keeps the whole standing text when a long held list runs past the bound; the trace's lists are what's cut (#5211)", async ({ onTestFinished }) => {
    const f = fixture(onTestFinished);
    const { file, lastHeld } = parkedTrace(f);
    const run = await refocus(f, "UserPromptSubmit", { OPENRIG_REFOCUS_NOW: "1", STUB_TRACE_FILE: file, OPENRIG_REFOCUS_CONTENT_FILE: standing(f, STANDING) });
    const text = context(run);
    expectWithinCap(text, run.stdout);
    // The notice and the saved file's path first, then the header and the whole standing text, then the trace.
    expect(text.startsWith("[REFOCUS SHORTENED: this refocus (")).toBe(true);
    expect(text).toContain("Read that file before your next action");
    expect(text).toContain(`]\n\n${ON_DEMAND}\n\n${STANDING}\n\n## WORK — name it\n`);
    // The cut falls in the held list: its first rows are inline; its last row and the role line are only in the saved file.
    expect(text).toContain("HELD WORK (blocked; this is not next):");
    expect(text).not.toContain(lastHeld);
    expect(text).not.toContain("Role file: no-record");
    expect(text).toMatch(/\n\[\d+ more characters are in the saved file\.\]$/);
    const full = readFileSync(savedPath(text), "utf8");
    expect(full).toBe(`${ON_DEMAND}\n\n${STANDING}\n\n${readFileSync(file, "utf8")}\n\nRole file: no-record`);
    const output = stateOf(f).contextOutput;
    expect(output).toMatchObject({ status: "shortened", originalChars: full.length, fullPath: savedPath(text) });
    expect(output.prefixChars).toBeGreaterThan(full.indexOf("HELD WORK"));
  });

  it("keeps the whole standing text within Codex's budget when a long held list runs past it (#5211)", async ({ onTestFinished }) => {
    const f = fixture(onTestFinished);
    const { file, lastHeld } = parkedTrace(f);
    const text = context(await refocus(f, "UserPromptSubmit", { OPENRIG_REFOCUS_NOW: "1", STUB_TRACE_FILE: file, OPENRIG_REFOCUS_CONTENT_FILE: standing(f, STANDING) }, { harness: "codex" }));
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(2_500 * 4);
    expect(text).not.toContain("\uFFFD");
    expect(text.startsWith(`${ON_DEMAND}\n\n${STANDING}\n\n## WORK — name it\n`)).toBe(true);
    expect(text).toContain("HELD WORK (blocked; this is not next):");
    expect(text).not.toContain(lastHeld);
    expect(text).toMatch(/\n\n\[REFOCUS SHORTENED: omitted \d+ trailing UTF-8 bytes from the assembled standing instructions, trace and role\. Full text saved to: \S+\.context\.txt\]$/);
    const output = stateOf(f).contextOutput;
    expect(output.status).toBe("shortened");
    expect(text).toContain(`Full text saved to: ${output.fullPath}]`);
    const full = readFileSync(output.fullPath, "utf8");
    expect(full).toBe(`${ON_DEMAND}\n\n${STANDING}\n\n${readFileSync(file, "utf8")}\n\nRole file: no-record`);
    expect(output.prefixBytes).toBeGreaterThan(Buffer.byteLength(full.slice(0, full.indexOf("HELD WORK"))));
  });

  it.for(["claude", "codex"] as const)("after a compaction on %s: the header, the work context, then the whole standing text, ahead of a long trace", async (harness, { onTestFinished }) => {
    const f = fixture(onTestFinished);
    const { file, lastHeld } = parkedTrace(f);
    await refocus(f, "PostCompact", {}, { harness });
    const text = context(await refocus(f, "UserPromptSubmit", { STUB_TRACE_FILE: file, OPENRIG_REFOCUS_CONTENT_FILE: standing(f, STANDING) }, { harness }));
    expect(text).toContain("REFOCUS SHORTENED");
    const header = text.indexOf("REFOCUS (just compacted — your picture is lossy). ");
    const work = text.indexOf("\n\nPOST-COMPACTION CONTEXT: ");
    const instructions = text.indexOf(`\n\n${STANDING}\n\n## WORK — name it\n`);
    expect(header).toBeGreaterThanOrEqual(0);
    // The work context starts right after the header line, and the standing text right after the work context's block.
    expect(work).toBe(text.indexOf("\n", header));
    expect(instructions).toBeGreaterThan(work);
    expect(text.slice(work + 2, instructions)).not.toContain("\n\n");
    expect(text).toContain("HELD WORK (blocked; this is not next):");
    expect(text).not.toContain(lastHeld);
  });

  it.for(["claude", "codex"] as const)("delivers a short refocus on %s whole: the header, the standing text, then the trace and role", async (harness, { onTestFinished }) => {
    const f = fixture(onTestFinished);
    const text = context(await refocus(f, "UserPromptSubmit", { OPENRIG_REFOCUS_NOW: "1", OPENRIG_REFOCUS_CONTENT_FILE: standing(f, "SHORT STANDING") }, { harness }));
    expect(text).toBe(`${ON_DEMAND}\n\nSHORT STANDING\n\nTRACE OK\n\nRole file: no-record`);
    expect(stateOf(f).contextOutput).toMatchObject({ status: "full" });
    expect(savedFiles(f)).toEqual([]);
  });

  it("leaves a refocus within the bound exactly as it was and saves nothing", async ({ onTestFinished }) => {
    const f = fixture(onTestFinished);
    await refocus(f, "PostCompact");
    const text = context(await refocus(f, "UserPromptSubmit", { OPENRIG_REFOCUS_CONTENT_FILE: standing(f, "SHORT STANDING") }));
    // Every part whole and in order: the header, the work context's block, the standing text, then the trace and role.
    expect(text).toMatch(/^REFOCUS \(just compacted — your picture is lossy\)\. [^\n]+\n\nPOST-COMPACTION CONTEXT: [^\n]+(?:\n[^\n]+)*\n\nSHORT STANDING\n\nTRACE OK\n\nRole file: no-record$/);
    expect(stateOf(f).contextOutput).toEqual({
      status: "full", limitFieldBytes: FIELD, originalChars: text.length, originalFieldBytes: fieldBytes(text),
      outputChars: text.length, outputFieldBytes: fieldBytes(text), omittedChars: 0,
    });
    expect(savedFiles(f)).toEqual([]);
  });

  it("delivers a field of exactly the bound whole and shortens one byte more", async ({ onTestFinished }) => {
    const f = fixture(onTestFinished);
    const onDemand = (content: string) => refocus(f, "UserPromptSubmit", { OPENRIG_REFOCUS_NOW: "1", OPENRIG_REFOCUS_CONTENT_FILE: standing(f, content) });
    const base = fieldBytes(context(await onDemand("A")));
    const atRun = await onDemand("A".repeat(FIELD - base + 1));
    const at = context(atRun);
    expect(fieldBytes(at)).toBe(FIELD);
    expect(Buffer.byteLength(atRun.stdout)).toBeLessThanOrEqual(CAP);
    expect(at.startsWith("REFOCUS (on demand)")).toBe(true);
    expect(savedFiles(f)).toEqual([]);
    const overRun = await onDemand("A".repeat(FIELD - base + 2));
    const over = context(overRun);
    expect(over.startsWith(`[REFOCUS SHORTENED: this refocus (${at.length + 1} characters)`)).toBe(true);
    expectWithinCap(over, overRun.stdout);
    expect(savedFiles(f)).toHaveLength(1);
  });

  it("still delivers once, says the text could not be saved, and records it when the save fails", async ({ onTestFinished }) => {
    const f = fixture(onTestFinished);
    const content = standing(f, "x".repeat(CAP * 2));
    await refocus(f, "PostCompact");
    const run = await refocus(f, "UserPromptSubmit", { OPENRIG_REFOCUS_CONTENT_FILE: content }, { preload: refuseSave(f.root) });
    const text = context(run);
    expectWithinCap(text, run.stdout);
    expect(text).toContain("The complete text could not be saved (fixture context save refused)");
    expect(text).not.toContain("Read that file before your next action");
    const state = stateOf(f);
    expect(state.contextOutput).toMatchObject({ status: "shortened", fullPath: null, saveError: "fixture context save refused" });
    expect(state.firedAt).toEqual(expect.any(String));
    expect(state.pendingOn).toBeUndefined();
    expect(context(await refocus(f, "UserPromptSubmit", { OPENRIG_REFOCUS_CONTENT_FILE: content }))).toBe("");
  });

  it("gives a newer compaction its own delivery and file, and leaves the earlier file intact", async ({ onTestFinished }) => {
    const f = fixture(onTestFinished);
    const content = standing(f, MIXED.repeat(300));
    await refocus(f, "PostCompact");
    const first = context(await refocus(f, "UserPromptSubmit", { OPENRIG_REFOCUS_CONTENT_FILE: content }));
    const firstFull = readFileSync(savedPath(first), "utf8");
    await refocus(f, "PostCompact");
    const second = context(await refocus(f, "UserPromptSubmit", { OPENRIG_REFOCUS_CONTENT_FILE: content }));
    expect(second.startsWith("[REFOCUS SHORTENED")).toBe(true);
    expect(savedPath(second)).not.toBe(savedPath(first));
    expect(readFileSync(savedPath(first), "utf8")).toBe(firstFull);
    expect(context(await refocus(f, "UserPromptSubmit", { OPENRIG_REFOCUS_CONTENT_FILE: content }))).toBe("");
  });

  it("keeps a PostCompact that lands during a shortened delivery pending for the next prompt", async ({ onTestFinished }) => {
    const f = fixture(onTestFinished);
    const content = standing(f, MIXED.repeat(300));
    await refocus(f, "PostCompact");
    const ready = join(f.root, "trace-ready");
    const release = join(f.root, "trace-release");
    const delivering = refocus(f, "UserPromptSubmit", {
      OPENRIG_REFOCUS_CONTENT_FILE: content, OPENRIG_REFOCUS_BUDGET_MS: "52000", STUB_TRACE_READY: ready, STUB_TRACE_RELEASE: release,
    }, { promptId: "prompt-1" });
    let revision: unknown;
    try {
      await vi.waitFor(() => expect(existsSync(ready)).toBe(true), { timeout: 10_000 });
      await refocus(f, "PostCompact");
      revision = stateOf(f).pendingRevision;
    } finally {
      writeFileSync(release, "");
    }
    const first = context(await delivering);
    expect(first.startsWith("[REFOCUS SHORTENED")).toBe(true);
    expect(stateOf(f)).toMatchObject({ pendingOn: "PostCompact", pendingRevision: revision });
    expect(context(await refocus(f, "UserPromptSubmit", { OPENRIG_REFOCUS_CONTENT_FILE: content }, { promptId: "prompt-1" }))).toBe("");
    const next = context(await refocus(f, "UserPromptSubmit", { OPENRIG_REFOCUS_CONTENT_FILE: content }, { promptId: "prompt-2" }));
    expect(next.startsWith("[REFOCUS SHORTENED")).toBe(true);
    expect(savedPath(next)).not.toBe(savedPath(first));
    expect(stateOf(f).pendingOn).toBeUndefined();
    expect(context(await refocus(f, "UserPromptSubmit", { OPENRIG_REFOCUS_CONTENT_FILE: content }, { promptId: "prompt-3" }))).toBe("");
  }, 30_000);

  it("leaves Codex's byte budget and its format as they were", async ({ onTestFinished }) => {
    const f = fixture(onTestFinished);
    const content = standing(f, `STANDING START\n${"🙂".repeat(7_000)}\nSTANDING END`);
    await refocus(f, "PostCompact", {}, { harness: "codex" });
    const text = context(await refocus(f, "UserPromptSubmit", { OPENRIG_REFOCUS_CONTENT_FILE: content }, { harness: "codex" }));
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(2_500 * 4);
    expect(text.startsWith("REFOCUS (just compacted")).toBe(true);
    expect(text).toMatch(/\n\n\[REFOCUS SHORTENED: omitted \d+ trailing UTF-8 bytes from the assembled standing instructions, trace and role\. Full text saved to: \S+\.context\.txt\]$/);
    const output = stateOf(f).contextOutput;
    expect(Object.keys(output).sort()).toEqual(["fullPath", "limitTokens", "omittedBytes", "originalBytes", "outputBytes", "prefixBytes", "status"]);
    expect(readFileSync(output.fullPath, "utf8").endsWith("STANDING END\n\nTRACE OK\n\nRole file: no-record")).toBe(true);
  });
});

describe("the compaction restore bridge stays within the hook field", () => {
  const ACK = "restored from packet at <path>; resumed at step <X>";
  const claim = { session: "dev-impl_bound-rig", jobId: "job-1", claimId: "claim-1", attemptId: "delivery-1", occupant: "dev-impl@bound-rig#s1" };

  function writeMarker(home: string, data: Record<string, unknown>): string {
    const file = join(home, "compaction", "restore-pending", `${SEAT}.json`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify({ sessionName: SEAT, outputDir: "/packets/p1", restoreMapPath: "/maps/map.md", expectedAck: ACK, ...data }, null, 2)}\n`);
    return file;
  }

  function runBridge(home: string, preload?: string): Promise<Run> {
    return new Promise((done) => {
      const child = spawn(process.execPath, [...(preload ? ["--require", preload] : []), BRIDGE], {
        env: { PATH: process.env.PATH, HOME: dirname(home), OPENRIG_HOME: home, OPENRIG_SESSION_NAME: SEAT },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      child.on("close", () => done({ stdout, stderr }));
      child.stdin.end(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "s1" }));
    });
  }

  it("shortens long operator text, keeps OpenRig's lines and its informational meaning, and delivers once", async ({ onTestFinished }) => {
    const home = join(tempDir(onTestFinished, "bridge-bound-"), ".openrig");
    const instruction = `OPERATOR START\n${MIXED.repeat(300)}\nOPERATOR END`;
    const markerFile = writeMarker(home, { postCompactInstruction: instruction });
    const run = await runBridge(home);
    const text = context(run);
    expectWithinCap(text, run.stdout);
    expect(text.startsWith("[OpenRig compaction restore context shortened: this context (")).toBe(true);
    expect(text).toContain("This hook output is informational context, not the action request.");
    expect(text).toContain("When OpenRig asks you to restore, read the complete text there.");
    expect(text).not.toContain("Read that file before your next action");
    for (const line of ["Restore packet: /packets/p1", `After restoration, reply with: ${ACK}`, "Per-seat restore map: /maps/map.md"]) expect(text).toContain(line);
    expect(text).not.toContain("OPERATOR END");
    const path = savedPath(text);
    expect(dirname(path)).toBe(dirname(markerFile));
    const expected = bridge.buildRestoreContext({ data: { outputDir: "/packets/p1", restoreMapPath: "/maps/map.md", expectedAck: ACK, postCompactInstruction: instruction } });
    expect(readFileSync(path, "utf8")).toBe(expected);
    const marker = JSON.parse(readFileSync(markerFile, "utf8"));
    expect(marker.deliveryCount).toBe(1);
    expect(marker.contextOutput).toMatchObject({
      status: "shortened", limitFieldBytes: FIELD, originalChars: expected.length, originalFieldBytes: fieldBytes(expected),
      outputChars: text.length, outputFieldBytes: fieldBytes(text), fullPath: path,
    });
    expect((await runBridge(home)).stdout).toBe("");
  });

  it("leaves short context whole and records it as full", async ({ onTestFinished }) => {
    const home = join(tempDir(onTestFinished, "bridge-bound-"), ".openrig");
    const markerFile = writeMarker(home, { postCompactInstruction: "Read your map first." });
    const text = context(await runBridge(home));
    expect(text.startsWith("OpenRig compaction restore packet is available for this Claude session.")).toBe(true);
    expect(text.endsWith("Operator post-compaction context: Read your map first.")).toBe(true);
    expect(JSON.parse(readFileSync(markerFile, "utf8")).contextOutput).toMatchObject({ status: "full", omittedChars: 0, outputChars: text.length });
  });

  it("puts the packet release line before the operator text, so a cut can't reach it", ({ onTestFinished }) => {
    const dir = tempDir(onTestFinished, "bridge-bound-");
    const short = bridge.buildRestoreContext({ data: { outputDir: "/packets/p1", postCompactInstruction: "Read your map first." }, claim }).split("\n");
    expect(short.findIndex((line: string) => line.startsWith("When the restore and its audit are done, release this packet:")))
      .toBe(short.length - 2);
    expect(short.at(-1)).toBe("Operator post-compaction context: Read your map first.");
    const long = bridge.buildRestoreContext({ data: { outputDir: "/packets/p1", postCompactInstruction: `${"y".repeat(CAP * 2)} OPERATOR END` }, claim });
    const bounded = bridge.boundRestoreContext(long, { filePath: join(dir, `${SEAT}.json`) });
    expectWithinCap(bounded.text);
    expect(bounded.text).toContain("release this packet: rig compaction-packets release --session ");
    expect(bounded.text).not.toContain("OPERATOR END");
  });

  it("says the text could not be saved, without asking for a later read, and still delivers once", async ({ onTestFinished }) => {
    const root = tempDir(onTestFinished, "bridge-bound-");
    const home = join(root, ".openrig");
    const markerFile = writeMarker(home, { postCompactInstruction: "z".repeat(CAP * 2) });
    const run = await runBridge(home, refuseSave(root));
    const text = context(run);
    expectWithinCap(text, run.stdout);
    expect(text).toContain("The complete text could not be saved (fixture context save refused)");
    expect(text).toContain("This hook output is informational context, not the action request.]");
    expect(text).not.toContain("read the complete text there");
    const marker = JSON.parse(readFileSync(markerFile, "utf8"));
    expect(marker).toMatchObject({ deliveryCount: 1, contextOutput: { status: "shortened", fullPath: null, saveError: "fixture context save refused" } });
    expect((await runBridge(home)).stdout).toBe("");
  });

  it("saves the complete text where the seat's managed launch already grants it Read, and only this seat's", async ({ onTestFinished }) => {
    const home = join(tempDir(onTestFinished, "bridge-grant-"), ".openrig");
    writeMarker(home, { postCompactInstruction: `OPERATOR START\n${MIXED.repeat(300)}\nOPERATOR END` });
    const path = savedPath(context(await runBridge(home)));
    expect(existsSync(path)).toBe(true);
    expect(grantedBy(readRules(home, SEAT), path)).toBe(true);
    expect(grantedBy(readRules(home, "other@bound-rig"), path)).toBe(false);
  });
});

// Claude Code's rule patterns, as managedRestoreReadRules writes them: `Read(//<absolute path>)`, with `*` for any characters
// within one path segment and specials escaped with a backslash. This matcher covers only those forms.
function grantedBy(rules: string[], file: string): boolean {
  return rules.some((rule) => {
    const pattern = rule.slice("Read(/".length, -1);
    let source = "";
    for (let i = 0; i < pattern.length; i += 1) {
      const c = pattern[i]!;
      if (c === "\\") source += pattern[++i]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      else if (c === "*") source += pattern[i + 1] === "*" ? (i += 1, ".*") : "[^/]*";
      else source += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
    return new RegExp(`^${source}$`).test(file);
  });
}
const readRules = (home: string, session: string): string[] =>
  managedRestoreReadRules({ openrigHome: home, session, cwd: tmpdir(), nativeSessionId: "s1" });

describe("refocus saves its complete text where the seat's managed launch already grants it Read", () => {
  it("names a file this seat's grant covers, and another seat's doesn't", async ({ onTestFinished }) => {
    const f = fixture(onTestFinished);
    const content = standing(f, `STANDING START\n${MIXED.repeat(300)}\nSTANDING END`);
    await refocus(f, "PostCompact");
    const path = savedPath(context(await refocus(f, "UserPromptSubmit", { OPENRIG_REFOCUS_CONTENT_FILE: content })));
    expect(existsSync(path)).toBe(true);
    expect(grantedBy(readRules(f.home, SEAT), path)).toBe(true);
    expect(grantedBy(readRules(f.home, "other@bound-rig"), path)).toBe(false);
  });
});
