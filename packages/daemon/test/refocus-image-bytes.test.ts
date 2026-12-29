// Refocus growth counts transcript bytes WITHOUT base64 image payloads. On a seat that takes screenshots, raw bytes
// reached the 2.6 MB threshold within a minute or two of a fresh start (65-83% of the bytes were image data), so the
// refocus fired into a seat that had just booted. These fixtures pin: screenshots alone never fire; text growth still
// fires with screenshots before it; a partial image line never makes the counted size go down; newline-free text
// counts every byte as before; a first observation starts at the transcript's end, so an older state's queued refocus
// survives the upgrade.
import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const HOOK = resolve(HERE, "../assets/plugins/openrig-core/hooks/scripts/refocus.cjs");
const SEAT = "dev50-driver@test-rig";
const THRESHOLD = 1000;

let root: string | undefined;
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

function makeHome(): { home: string; transcript: string } {
  root = mkdtempSync(join(tmpdir(), "refocus-image-"));
  const home = join(root, "home");
  mkdirSync(join(home, "refocus"), { recursive: true });
  const trace = join(home, "trace-success");
  writeFileSync(trace, '#!/bin/sh\nprintf "WORK TRACE: fixture intent\\n"\n');
  chmodSync(trace, 0o755);
  return { home, transcript: join(root, "transcript.jsonl") };
}

function runHook(home: string, transcript: string) {
  const res = spawnSync("node", [HOOK], {
    encoding: "utf8",
    input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "occupant-img", transcript_path: transcript }),
    env: {
      ...process.env,
      OPENRIG_HOME: home,
      OPENRIG_SESSION_NAME: SEAT,
      OPENRIG_REFOCUS_BYTES: String(THRESHOLD),
      OPENRIG_REFOCUS_ENABLED: "1",
      OPENRIG_REFOCUS_NOW: "",
      OPENRIG_REFOCUS_CONTENT_REF: "",
      OPENRIG_REFOCUS_CONTENT_FILE: "",
      OPENRIG_REFOCUS_TREES: "work",
      OPENRIG_REFOCUS_WORK_NODE: home,
      OPENRIG_WORKSPACE_ROOT: home,
      PYTHON: join(home, "trace-success"),
    },
    timeout: 15_000,
  });
  expect(res.status, res.stderr ?? "").toBe(0);
  return { stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

const fired = (r: { stdout: string }) => r.stdout.includes("hookSpecificOutput");
const stateOf = (home: string) =>
  JSON.parse(readFileSync(join(home, "refocus", `${SEAT}__occupant-img.json`), "utf8"));
const text = (n: number) =>
  JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "t".repeat(n) }] } }) + "\n";
// Shaped like a real Read of a PNG (Claude Code 2.1.x): the same base64 in the tool_result and in toolUseResult.file.
const image = (n: number) =>
  JSON.stringify({
    type: "user",
    message: { content: [{ type: "tool_result", content: [
      { type: "image", source: { type: "base64", media_type: "image/png", data: "A".repeat(n) } },
    ] }] },
    toolUseResult: { type: "image", file: { base64: "A".repeat(n), type: "image/png", originalSize: n } },
  }) + "\n";

describe("refocus growth without image payloads", () => {
  it("screenshot bytes past the threshold do not fire; text growth after them still does", () => {
    const { home, transcript } = makeHome();
    writeFileSync(transcript, text(100));
    expect(fired(runHook(home, transcript)), "first observation sets the baseline").toBe(false);

    appendFileSync(transcript, image(5 * THRESHOLD));
    expect(fired(runHook(home, transcript)), "image payload bytes are not work").toBe(false);

    appendFileSync(transcript, text(THRESHOLD + 200));
    expect(fired(runHook(home, transcript)), "text growth past the threshold fires").toBe(true);
  });

  it("a partial image line neither fires nor, once complete, resets the baseline", () => {
    const { home, transcript } = makeHome();
    writeFileSync(transcript, text(100));
    runHook(home, transcript);
    const img = image(5 * THRESHOLD);
    appendFileSync(transcript, img.slice(0, img.length - 200));
    expect(fired(runHook(home, transcript))).toBe(false);
    appendFileSync(transcript, img.slice(img.length - 200));
    const complete = runHook(home, transcript);
    expect(fired(complete)).toBe(false);
    expect(complete.stderr, "the counted size never went down").not.toMatch(/baseline reset/);
    expect(stateOf(home).lastReset).toBeUndefined();
  });

  it("a first observation reads nothing before the transcript's end", () => {
    const { home, transcript } = makeHome();
    writeFileSync(transcript, text(100) + image(5 * THRESHOLD) + text(100));
    const raw = readFileSync(transcript).length;
    expect(fired(runHook(home, transcript))).toBe(false);
    const state = stateOf(home);
    expect(state.imageScan).toMatchObject({ offset: raw, imageBytes: 0 });
    expect(state.lastBytes, "the baseline is the raw size, as an older baseline recorded it").toBe(raw);
  });

  it("an old-format state with images in its history keeps a queued refocus", () => {
    const { home, transcript } = makeHome();
    writeFileSync(transcript, text(100) + image(5 * THRESHOLD) + text(100));
    const raw = readFileSync(transcript).length;
    // A state file written before imageScan existed: its baseline is the raw size, and Stop queued a refocus.
    writeFileSync(join(home, "refocus", `${SEAT}__occupant-img.json`), JSON.stringify({
      lastBytes: raw, baselineAt: new Date().toISOString(),
      pendingOn: "Stop", pendingAt: new Date().toISOString(), pendingRevision: "queued-before-upgrade",
    }));
    const r = runHook(home, transcript);
    expect(r.stderr, "the image-free size is not taken for a shrink").not.toMatch(/baseline reset/);
    expect(fired(r), "the queued refocus is delivered").toBe(true);
  });

  it("text without newlines counts every byte, as before", () => {
    const { home, transcript } = makeHome();
    writeFileSync(transcript, "x".repeat(500));
    runHook(home, transcript);
    writeFileSync(transcript, "x".repeat(500 + THRESHOLD + 500));
    expect(fired(runHook(home, transcript))).toBe(true);
    expect(stateOf(home).lastBytes).toBe(500 + THRESHOLD + 500);
  });
});
