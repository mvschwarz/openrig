#!/usr/bin/env node
"use strict";

// OpenRig Claude compaction restore bridge (reader/deliverer).
//
// The per-seat pending marker is WRITTEN on PreCompact by the product-plugin
// writer skills/claude-compaction-restore/scripts/precompact-hook.mjs (which
// generates the restore packet and persists the real outputDir + operator
// message). This bridge READS that marker on SessionStart (matcher=compact)
// and UserPromptSubmit and injects ONE restore directive into Claude context
// via hookSpecificOutput.additionalContext. PostCompact is a cheap marker
// timestamp hook. It resolves ONLY this seat's marker (never delivers
// another seat's restore state) and surfaces the per-seat restore-map pointer.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { boundForClaude, launchProject } = require("./context-output.cjs");

async function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(""));
  });
}

function parseJson(value) {
  try {
    const parsed = JSON.parse(value || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return null;
}

// Injectable clock: the marker stamps below default to real
// wall-clock, but become deterministic when the shared hermetic env-var
// OPENRIG_TEST_CLOCK_NOW is set (an ISO instant). An empty/absent var = production
// real-time (absence is the production state — the only unguarded path, on purpose).
function nowIso(env = process.env) {
  const injected = env.OPENRIG_TEST_CLOCK_NOW;
  return typeof injected === "string" && injected.trim().length > 0 ? injected : new Date().toISOString();
}

function openrigHome(env = process.env) {
  return firstString(env.OPENRIG_HOME, env.RIGGED_HOME) || path.join(os.homedir(), ".openrig");
}

function sanitizeKey(value) {
  return value.replace(/[^a-zA-Z0-9_.@-]/g, "_");
}

function sessionKey(payload, env = process.env) {
  const raw = firstString(
    env.OPENRIG_SESSION_NAME,
    env.RIGGED_SESSION_NAME,
    payload.session_id,
    payload.sessionId,
    payload.session_name,
    payload.sessionName,
    payload.transcript_path ? path.basename(payload.transcript_path, ".jsonl") : null,
  );
  return raw ? sanitizeKey(raw) : null;
}

function markerDir(env = process.env) {
  return path.join(openrigHome(env), "compaction", "restore-pending");
}

function readMarker(filePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    return { filePath, data: parsed };
  } catch {
    return null;
  }
}

function findMarker(payload, env = process.env) {
  // Never deliver wrong-seat state: resolve ONLY this seat's keyed marker.
  // An earlier fallback-to-newest handed a seat with NO marker the NEWEST marker on
  // disk - which can be ANOTHER seat's (the reader-side parallel of the restore prompt
  // once pointing a seat at another seat's post-compaction extra).
  // No seat identity -> no marker; absence -> the loud JSONL fallback the restore prompt
  // already describes, NEVER a wrong-seat guess.
  const key = sessionKey(payload, env);
  if (!key) return null;
  const marker = readMarker(path.join(markerDir(env), `${key}.json`));
  if (!marker) return null;
  // Defense-in-depth: refuse a keyed marker that DECLARES a different seat.
  const declaredName = marker.data && typeof marker.data.sessionName === "string"
    ? marker.data.sessionName.trim()
    : "";
  if (declaredName && sanitizeKey(declaredName) !== key) return null;
  return marker;
}

// Absent-when-needed: the expected-sentinel the PreCompact hook drops FIRST (same seat
// key + identity binding as the marker). Its presence-without-a-marker is what makes an
// absent marker LOUD; its lifecycle mirrors the marker (removed once the marker delivers).
function sentinelPath(payload, env = process.env) {
  const key = sessionKey(payload, env);
  return key ? path.join(markerDir(env), `${key}.expected.json`) : null;
}

function findSentinel(payload, env = process.env) {
  const p = sentinelPath(payload, env);
  return p ? readMarker(p) : null;
}

function removeSentinel(payload, env = process.env) {
  const p = sentinelPath(payload, env);
  if (p) { try { fs.unlinkSync(p); } catch { /* best-effort cleanup */ } }
}

function writeJsonAtomic(filePath, value) {
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, filePath);
}

// The PreCompact hook's packet build for this compaction, as the sentinel names it. Null for a sentinel from a hook
// before the background build, which keeps the older behaviour.
function packetJobOf(sentinel) {
  const job = sentinel && sentinel.data.packetJob;
  return job && typeof job === "object" && typeof job.jobId === "string" && typeof job.resultPath === "string" ? job : null;
}

function readJobResult(job) {
  try {
    const result = JSON.parse(fs.readFileSync(job.resultPath, "utf8"));
    return result && result.jobId === job.jobId ? result : null;
  } catch {
    return null;
  }
}

// Only the current build's marker counts. The seat's marker file can still hold an earlier compaction's marker, or one a
// slower, older build wrote late; the current build's own result carries its marker either way.
function markerForJob(job, marker, payload, env = process.env) {
  if (marker && marker.data.jobId === job.jobId) return marker;
  const result = readJobResult(job);
  if (!result || result.ok !== true || !result.marker || typeof result.marker !== "object") return null;
  return { filePath: path.join(markerDir(env), `${sessionKey(payload, env)}.json`), data: { ...result.marker } };
}

// What the current build is doing while it has no marker: building, failed, or ended without either.
function packetJobState(job) {
  const result = readJobResult(job);
  const informational = "This is informational, not an action request.";
  if (result && result.ok === false) {
    return { state: "failed", text: `OpenRig compaction restore: the restore packet build failed: ${String(result.reason || "unknown error").slice(0, 500)}. ${informational} When OpenRig asks you to restore, fall back to the JSONL restore (claude-compaction-restore skill).` };
  }
  let running = false;
  if (Number.isInteger(job.pid)) { try { process.kill(job.pid, 0); running = true; } catch { running = false; } }
  return running
    ? { state: "building", text: `OpenRig compaction restore: the restore packet is still being built (started ${job.startedAt || "at the PreCompact hook"}); its marker appears when it's done, and a later prompt delivers it. ${informational} If OpenRig asks you to restore before then, restore from your restore map, or fall back to the JSONL restore (claude-compaction-restore skill).` }
    : { state: "ended", text: `OpenRig compaction restore: the restore packet build ended without a packet or a recorded failure. ${informational} When OpenRig asks you to restore, fall back to the JSONL restore (claude-compaction-restore skill).` };
}

// Each state is reported once. Which one was last reported is kept in the build's own file, never in the sentinel, so a
// newer compaction's sentinel is never rewritten.
function alreadyReported(job, state) {
  if (typeof job.reportPath !== "string") return false;
  try { return JSON.parse(fs.readFileSync(job.reportPath, "utf8")).state === state; } catch { return false; }
}

function noteReported(job, state) {
  if (typeof job.reportPath !== "string") return;
  try { writeJsonAtomic(job.reportPath, { jobId: job.jobId, state, reportedAt: nowIso() }); } catch { /* reported again next time */ }
}

function writeMarker(marker) {
  writeJsonAtomic(marker.filePath, marker.data);
}

// The session part of a build's job-record names, taken from the build's own result path (<session>.<jobId>.result.json), so the
// claim lands beside the job record whatever key this event's payload would give.
function jobSessionOf(job) {
  const name = path.basename(job.resultPath);
  const tail = `.${job.jobId}.result.json`;
  return name.endsWith(tail) ? name.slice(0, -tail.length) : null;
}

// A reader's claim on the exact packet before its path goes into the context (#4249). Returns the claim to record on the marker,
// or null when this marker is not a build the PreCompact hook made (a manual or older marker: never claimed, never eligible).
// A refusal says why: the packet then stays out of the context and the agent restores from the transcript instead.
function claimForDelivery(job, marker, payload, env = process.env) {
  if (!job || marker.data.jobId !== job.jobId) return null;
  const session = jobSessionOf(job);
  if (!session) return { refused: "unknown" };
  // The finisher writes the marker before the result. A prompt that lands between the two finds a marker whose build is still
  // running and has no result yet: that is not a refusal. Nothing is recorded, so the next prompt delivers it (#4349).
  if (!fs.existsSync(job.resultPath) && Number.isInteger(job.pid) && processIsRunning(job.pid)) return { refused: "pending" };
  let retention;
  try { retention = require("./packet-retention.cjs"); } catch { return { refused: "unknown" }; }
  const attemptId = `delivery-${Number(marker.data.deliveryCount || 0) + 1}`;
  const occupant = `${firstString(env.OPENRIG_SESSION_NAME, env.RIGGED_SESSION_NAME) || session}#${firstString(payload.session_id, payload.sessionId) || "unknown"}`;
  const got = retention.claimPacket({ home: openrigHome(env), session, jobId: job.jobId, attemptId, occupant, reader: "bridge", now: nowIso(env) });
  if (!got.ok) return { refused: got.reason };
  return { session, jobId: job.jobId, claimId: got.claimId, attemptId, occupant, outputDir: got.outputDir };
}

function processIsRunning(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return !!error && error.code === "EPERM"; }
}

// #5073-N-b: whether this build's compaction is observed, from what only a compaction that happened leaves behind. A packet
// being prepared proves nothing: another PreCompact hook can block the compaction after ours has written the packet, and a
// compaction can fail after it starts. Three answers:
// - observed: Claude's own SessionStart for a compaction, the PostCompact that stamped this marker, or a compact_boundary
//   in this conversation's transcript after the byte the packet was built up to;
// - absent: the transcript from that byte to its end was read whole and holds no boundary. That is what this prompt can see
//   now, not a final answer: nothing is recorded, so a later prompt looks again and a boundary written since still counts;
// - unknown: anything that can't be read whole or tied to this build. The restore context is still delivered, saying so.
// A marker with no build of its own (written by an older hook) is delivered as before. `record` is the marker's data, or the
// sentinel's while the build has no marker yet: both carry the compaction's transcript and conversation.
const BOUNDARY_SCAN_CAP_BYTES = 16 * 1024 * 1024;

function observeCompaction(job, record, payload, eventName) {
  if (eventName === "SessionStart") {
    // Registered with the compact matcher only; a source, when Claude sends one, must say so too.
    const source = firstString(payload.source);
    if (!source || source === "compact") return { state: "observed" };
  }
  if (firstString(record.postCompactAt)) return { state: "observed" };
  if (!job) return { state: "legacy" };
  const untilByte = buildPosition(job);
  if (untilByte === null) return { state: "unknown", why: "the packet build recorded no transcript position" };
  const transcript = firstString(payload.transcript_path, payload.transcriptPath);
  const built = firstString(record.transcriptPath);
  if (!transcript || (built && transcript !== built)) return { state: "unknown", why: "this prompt's transcript isn't the one the packet was built from" };
  return boundaryAfter(transcript, untilByte, firstString(record.sessionId));
}

// The byte the packet is built up to: the PreCompact hook measures the transcript and hands the build `--until-byte`. The build's
// job record holds it while the build runs, and its result keeps it once the build has ended, failed or not (precompact-hook.mjs,
// runFinisher). The job record is read first because the build writes its result before it removes the job record, so one of
// the two is always there. Null when neither names a position (a build that read no transcript).
function buildPosition(job) {
  const byte = (value) => (Number.isInteger(value) && value >= 0 ? value : null);
  const suffix = ".result.json";
  if (job.resultPath.endsWith(suffix)) {
    try {
      const record = JSON.parse(fs.readFileSync(`${job.resultPath.slice(0, -suffix.length)}.job.json`, "utf8"));
      const at = record && record.jobId === job.jobId && Array.isArray(record.args) ? record.args.indexOf("--until-byte") : -1;
      if (at >= 0) return byte(Number(record.args[at + 1]));
    } catch { /* no job record: the build has ended */ }
  }
  const result = readJobResult(job);
  return result ? byte(result.untilByte) : null;
}

function uncertainLine(why) {
  return `OpenRig couldn't confirm that this compaction happened (${why}). If your earlier context is still present, it didn't, and nothing needs restoring.`;
}

function boundaryAfter(file, from, sessionId) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const size = fs.fstatSync(fd).size;
    if (size < from) return { state: "unknown", why: "the transcript is shorter than when the packet was built" };
    const length = Math.min(size - from, BOUNDARY_SCAN_CAP_BYTES);
    const buffer = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const n = fs.readSync(fd, buffer, read, length - read, from + read);
      if (n <= 0) break;
      read += n;
    }
    if (read < length) return { state: "unknown", why: "the transcript couldn't be read in full" };
    const whole = from + read === size;
    const lines = buffer.toString("utf8").split("\n");
    if (!whole) lines.pop(); // a scan cut at the cap can end mid-line
    for (const line of lines) {
      if (!line.includes("compact_boundary")) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (entry && entry.type === "system" && entry.subtype === "compact_boundary" && (!sessionId || entry.sessionId === sessionId)) {
        return { state: "observed" };
      }
    }
    return whole ? { state: "absent" } : { state: "unknown", why: "the transcript has grown past what one prompt reads since the packet was built" };
  } catch {
    return { state: "unknown", why: "the transcript couldn't be read" };
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* already closed */ } }
  }
}

function refusedContext(reason) {
  const why = reason === "unavailable" ? "cleanup already removed it"
    : reason === "unknown" ? "its claim could not be recorded"
      : `the packet is not usable (${reason})`;
  return [
    "OpenRig compaction restore packet could not be held for this Claude session.",
    "This hook output is informational context, not the action request.",
    `Reason: ${why}. When OpenRig asks you to restore, fall back to the JSONL restore (claude-compaction-restore skill).`,
  ].join("\n");
}

function buildRestoreContext(marker) {
  const claim = marker.claim || null;
  if (claim && claim.refused) return refusedContext(claim.refused);
  // A marker names its packet. For older markers lacking that path, retain the explicit/legacy launch root or home fallback.
  // New launches forward a daemon root in PACKET_ROOT; the writer ignores its home-default value, even if explicit.
  // The legacy marker fallback below remains independent of that writer selection.
  const outputDir = firstString(marker.data.outputDir) || firstString(process.env.OPENRIG_COMPACTION_OUT_ROOT)
    || firstString(process.env.OPENRIG_COMPACTION_PACKET_ROOT) || path.join(openrigHome(), "run", "compaction-restore");
  const ack = firstString(marker.data.expectedAck) || "restored from packet at <path>; resumed at step <X>";
  const postInstruction = firstString(marker.data.postCompactInstruction);
  const restoreMapPath = firstString(marker.data.restoreMapPath);
  const pieces = [
    "OpenRig compaction restore packet is available for this Claude session.",
    "This hook output is informational context, not the action request.",
    ...(marker.uncertain ? [uncertainLine(marker.uncertain)] : []),
    `Restore packet: ${outputDir}`,
    "OpenRig may send a later normal user message asking you to restore from this packet. Treat that later normal user message as the operator-authorized action request.",
    `After restoration, reply with: ${ack}`,
  ];
  if (restoreMapPath) {
    // The per-seat restore-map pointer the marker carries.
    pieces.push(`Per-seat restore map: ${restoreMapPath} — read it during restore.`);
  }
  if (claim) {
    // The restore skill runs this after its last read of the packet and its post-restore audit; until then the packet is held.
    pieces.push(`When the restore and its audit are done, release this packet: ${require("./packet-retention.cjs").releaseCommand(claim)}`);
  }
  // The operator's text has no length limit, so it goes last: when the context is shortened, only it can be cut.
  if (postInstruction) {
    pieces.push(`Operator post-compaction context: ${postInstruction}`);
  }
  return pieces.join("\n");
}

// The restore context within Claude's hook field. Longer context is saved in the launch project; the notice keeps this hook's
// meaning: informational, with the restore itself still a later ordinary user message.
function boundRestoreContext(text, marker) {
  return boundForClaude(text, {
    base: marker.filePath,
    projectDir: launchProject(),
    notice: ({ originalChars, location, saved }) => `[OpenRig compaction restore context shortened: this context (${originalChars} characters) is too long to pass to Claude whole through a hook, so only its beginning follows. ${location} This hook output is informational context, not the action request.${saved ? " When OpenRig asks you to restore, read the complete text there." : ""}]`,
  });
}

// Marker lifecycle (never fire on a stale premise): a marker records the identity of
// the compaction it was written for (its own transcriptPath / sessionId, stamped by the
// PreCompact writer from the same Claude input). The bridge fires ONLY when the current
// start MATCHES that premise — binding to EVENT+IDENTITY, not recency (a clock window
// misfires both directions; recency would only ever be a belt). A legacy marker that
// recorded no identity falls back to the seat-key + deliver-once behavior (transitional).
function premiseMatches(markerData, payload) {
  const markerTranscript = firstString(markerData.transcriptPath);
  const markerSession = firstString(markerData.sessionId);
  if (!markerTranscript && !markerSession) return true; // legacy marker: no identity to gate on
  const payloadTranscript = firstString(payload.transcript_path, payload.transcriptPath);
  const payloadSession = firstString(payload.session_id, payload.sessionId);
  if (markerTranscript) return payloadTranscript === markerTranscript;
  return payloadSession === markerSession;
}

function hookEventName(payload) {
  return firstString(
    payload.hook_event_name,
    payload.hookEventName,
    payload.hookEvent,
    payload.event_name,
    payload.eventName,
    payload.event,
  ) || "UserPromptSubmit";
}

// --- seat project boundary: keep this block identical in every script that has it ---
// A Claude started from inside a seat (its shell, its Bash tool) inherits the seat's environment, so it loads this plugin
// and its hooks would act as the seat. OpenRig tells the plugin the seat's launch project in OPENRIG_SEAT_PROJECT_DIR;
// Claude's own CLAUDE_PROJECT_DIR is fixed for the life of a Claude and names the project it was started in (unlike the
// hook payload's cwd, which follows a `cd`). The seat's effects run only when the two name the same folder. Spellings of
// one folder (a symlink, a trailing slash, letter case on a case-insensitive disk) count as the same, and a missing
// variable (an older or manual launch, a runtime without CLAUDE_PROJECT_DIR) leaves the hook doing what it always did.
function runsForThisSeatsProject(env = process.env) {
  const launch = env.OPENRIG_SEAT_PROJECT_DIR;
  const project = env.CLAUDE_PROJECT_DIR;
  if (!launch || !project) return true;
  const canonical = (dir) => {
    const absolute = path.resolve(dir);
    // .native gives the case the disk has (plain realpathSync keeps the case the path was typed in), which is what Claude's
    // CLAUDE_PROJECT_DIR carries on a case-insensitive filesystem such as macOS's default.
    try { return fs.realpathSync.native(absolute); } catch { return absolute; }
  };
  return canonical(launch) === canonical(project);
}
// --- end seat project boundary ---

async function main() {
  // A Claude started elsewhere inside this seat is not the seat: leave its markers alone.
  if (!runsForThisSeatsProject()) return;
  const payload = parseJson(await readStdin());
  // A sub-agent's compaction runs this seat's hooks with the seat's own session id and names its agent (agent_id; the seat's own
  // conversation names none). It isn't the seat's compaction: it neither takes the seat's restore nor stamps its marker
  // (#5694 skips it in PreCompact the same way).
  if (typeof payload.agent_id === "string" && payload.agent_id) return;
  const eventName = hookEventName(payload);
  const found = findSentinel(payload);
  const sentinel = found && premiseMatches(found.data, payload) ? found : null;
  const job = packetJobOf(sentinel);
  let marker = findMarker(payload);
  if (job) marker = markerForJob(job, marker, payload);
  if (!marker) {
    // Absent-when-needed: LOUD iff a matching expected-sentinel is present (a compaction
    // WAS expected for this seat/session — the PreCompact hook drops the sentinel FIRST) but
    // the marker is absent/unresolvable (write failed / hook died partway / packet lost).
    // No sentinel = no hook = policy off = silent by construction.
    if (!sentinel) return;
    if (!job) {
      process.stderr.write("OpenRig compaction restore: a restore packet was EXPECTED for this session but its marker is missing or unresolvable — the PreCompact write may have failed. Fall back to the JSONL restore (claude-compaction-restore skill).\n");
      return;
    }
    // The current build's state reaches the agent as context, once per state. PostCompact can't carry context.
    if (eventName === "PostCompact") return;
    const status = packetJobState(job);
    if (alreadyReported(job, status.state)) return;
    // #5073-N-b: the build's state tells the agent how to restore, so it too waits for an observed compaction. An absent read
    // records nothing, so the state is reported on a later prompt once a boundary is written.
    const observed = observeCompaction(job, sentinel.data, payload, eventName);
    if (observed.state === "absent") return;
    noteReported(job, status.state);
    const text = observed.state === "unknown" ? `${status.text} ${uncertainLine(observed.why)}` : status.text;
    process.stdout.write(`${JSON.stringify({
      continue: true,
      hookSpecificOutput: { hookEventName: eventName, additionalContext: text },
    })}\n`);
    return;
  }

  if (eventName === "PostCompact") {
    // Only the marker this compaction wrote: a PostCompact for another conversation stamps nothing (#5073-N-b reads the stamp
    // as an observed compaction).
    if (!premiseMatches(marker.data, payload)) return;
    marker.data.lastBridgeEvent = eventName;
    marker.data.postCompactAt = nowIso();
    writeMarker(marker);
    return;
  }
  marker.data.lastBridgeEvent = eventName;

  // Stale-firing gate — never deliver a marker written for a different compaction.
  if (!premiseMatches(marker.data, payload)) {
    return;
  }

  if (marker.data.deliveryCount && marker.data.deliveryCount > 0) {
    return;
  }

  // A build's marker is delivered only while the sentinel names that build. With no sentinel, it was written late by a
  // build that is no longer current (the current one was delivered and its sentinel cleared).
  if (!job && marker.data.jobId) {
    return;
  }

  // #5073-N-b: no claim, context or delivery count for a compaction this prompt can see didn't happen. The sentinel, marker
  // and packet stay as they are, so a later prompt, or the managed restore request, still finds them.
  const observed = observeCompaction(job, marker.data, payload, eventName);
  if (observed.state === "absent") return;
  const claim = claimForDelivery(job, marker, payload);
  // A matching build whose result is still pending stays retryable: no delivery is counted, the marker is not rewritten and the
  // sentinel stays, so a later prompt delivers it.
  if (claim && claim.refused === "pending") return;
  const context = boundRestoreContext(buildRestoreContext({ ...marker, claim, uncertain: observed.state === "unknown" ? observed.why : null }), marker);
  marker.data.deliveredAt = nowIso();
  marker.data.deliveryCount = Number(marker.data.deliveryCount || 0) + 1;
  if (claim && !claim.refused) marker.data.packetClaim = { claimId: claim.claimId, attemptId: claim.attemptId, occupant: claim.occupant };
  // What this hook wrote, not what the model received.
  marker.data.contextOutput = context.output;
  writeMarker(marker);
  removeSentinel(payload); // Expectation fulfilled — clear the sentinel so it can't false-loud later

  process.stdout.write(`${JSON.stringify({
    continue: true,
    hookSpecificOutput: {
      hookEventName: eventName,
      additionalContext: context.text,
    },
  })}\n`);
}

if (require.main === module) {
  main().catch(() => {});
}

module.exports = {
  boundRestoreContext,
  buildRestoreContext,
  findMarker,
  hookEventName,
  parseJson,
};
