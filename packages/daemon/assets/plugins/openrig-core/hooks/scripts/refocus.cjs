#!/usr/bin/env node
"use strict";

// Refocus is deliberately a long-session feature, not startup orientation.
// Claude observes transcript growth; both runtimes observe their exact
// PostCompact event; either accepts an explicit request. Stop/PostCompact
// retain due-state; context is consumed exclusively at a UserPromptSubmit
// boundary where the harness can actually deliver additionalContext.

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { recordRefocusResult } = require("./refocus-health.cjs");
const { openRefocusState, processExists } = require("./refocus-state.cjs");
const { boundForClaude, saveFullText, launchProject } = require("./context-output.cjs");

// Keep the operator's command lookup order; env-node CLI scripts can also use this hook's Node.
const childEnv = { ...process.env, PATH: [process.env.PATH, path.dirname(process.execPath)].filter(Boolean).join(path.delimiter) };

const DEFAULT_THRESHOLD = 2_600_000;
const FALSE_VALUES = new Set(["0", "false", "off", "no"]);
// The issue report after a failed attempt gets this long once the attempt's lookups are done.
const REPORT_MS = 1_500;
// A failed attempt's reason, kept for the retry's label. The attempt's own TRACE GAP line keeps the full text.
const PENDING_FAILURE_MAX = 300;
// The hook's time budget. Both registrations allow this hook 60 s (hooks/claude.json, hooks/codex.json). With no budget
// selected, every lookup keeps its fixed 2 s cap exactly as before. OPENRIG_REFOCUS_BUDGET_MS selects a longer one, up
// to 52 s: each lookup's cap then scales with it and every lookup is also clipped to what's left of it, so a slow lookup
// leaves an honest gap and the hook still ends well inside the outer bound.
const DEFAULT_BUDGET_MS = 4_500;
const MAX_BUDGET_MS = 52_000;
const BUDGET_MS = (() => {
  const value = Number(process.env.OPENRIG_REFOCUS_BUDGET_MS);
  return Number.isFinite(value) && value > DEFAULT_BUDGET_MS ? Math.min(value, MAX_BUDGET_MS) : DEFAULT_BUDGET_MS;
})();
const SELECTED_BUDGET = BUDGET_MS !== DEFAULT_BUDGET_MS;
const LOOKUP_CAP_MS = Math.round(2_000 * BUDGET_MS / DEFAULT_BUDGET_MS);
const CONTENT_LOOKUP_TIMEOUT_MS = LOOKUP_CAP_MS;
// With a selected budget, a lookup with less than this left is skipped and reported as a gap rather than started.
const MIN_LOOKUP_MS = 250;
const budgetLeftMs = () => Math.floor(BUDGET_MS - process.uptime() * 1_000);
const contentReserveMs = () => (process.env.OPENRIG_REFOCUS_CONTENT_REF ? CONTENT_LOOKUP_TIMEOUT_MS : 0);
// A lookup's timeout: its fixed cap by default; with a selected budget, its cap or what's left of the budget after the
// later lookups' reserve, whichever is less.
const lookupTimeout = (reserve = 0) => SELECTED_BUDGET ? Math.min(LOOKUP_CAP_MS, budgetLeftMs() - reserve) : LOOKUP_CAP_MS;
// Normal managed restore advances on ~30 s polls with a 10 s idle wait.
// A lost daemon stage must not suppress this occupant's refocus indefinitely.
const MANAGED_RESTORE_HOLD_MS = 10 * 60_000;
const DELIVERY_CLAIM_MS = 60_000;

function liveDelivery(claim) {
  if (!claim) return false;
  const age = Date.now() - claim.at;
  try {
    if (Number.isSafeInteger(claim.pid) && claim.pid > 0
      && age >= 0 && age < DELIVERY_CLAIM_MS && processExists(claim.pid)) return true;
  } catch {}
  process.stderr.write("refocus: prior delivery owner could not be confirmed. Attempting the pending refocus\n");
  return false;
}

function clearPending(state) {
  delete state.pendingOn;
  delete state.pendingAt;
  delete state.pendingFailure;
  delete state.pendingRevision;
}

// "omp" is Oh My Pi, whose plugin entry (omp/index.js) runs this script at OMP's own events. Like Codex it has an exact
// post-compaction event, so it never uses Claude's transcript-growth threshold or Claude's pasted-content envelope.
function runtime() {
  const index = process.argv.indexOf("--runtime");
  const value = index >= 0 ? process.argv[index + 1] : null;
  return value === "codex" || value === "omp" ? value : "claude";
}

function enabled(value, fallback = true) {
  if (value === undefined || value === "") return fallback;
  return !FALSE_VALUES.has(String(value).trim().toLowerCase());
}

function threshold() {
  const value = Number(process.env.OPENRIG_REFOCUS_BYTES || DEFAULT_THRESHOLD);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_THRESHOLD;
}

// Growth is measured WITHOUT base64 image payloads, every copy of them: a Read of an image writes the base64 twice in
// one line (message.content[].content[].source.data and toolUseResult.file.base64). A screenshot adds hundreds of kilobytes to the transcript but a
// bounded number of tokens to the model's context, so on a screenshot-heavy seat raw bytes reach the threshold within
// minutes of a fresh start. The measurement is incremental: complete lines are scanned once and the position is kept
// in the occupant's state (imageScan = { ino, offset, imageBytes }). A trailing partial line that already names an
// image counts as zero until it completes, so the counted size does not go down while the transcript only grows.
// With no saved position (a new occupant, or a state file from before imageScan) the scan starts at the transcript's
// current end: bytes before the baseline never count toward growth, so they are not read, and the first counted size
// equals the raw size an older baseline recorded. A replaced or truncated transcript (new inode, or an offset past the
// end) still scans from the start.
const IMAGE_SCAN_CHUNK = 1 << 20;
// The scan position is saved with the state when it has moved this far, so a run between refocuses rescans at most this.
const IMAGE_SCAN_SAVE_BYTES = 1 << 20;
const IMAGE_MARK = Buffer.from('"image"');

function imageBytesIn(value) {
  let total = 0;
  const stack = [value];
  while (stack.length) {
    const v = stack.pop();
    if (!v || typeof v !== "object") continue;
    if (Array.isArray(v)) { for (const x of v) stack.push(x); continue; }
    if (v.type === "image" && v.source && typeof v.source.data === "string") total += Buffer.byteLength(v.source.data);
    // Claude Code's Read tool writes a second copy of the same image in the line's toolUseResult.
    if (v.type === "image" && v.file && typeof v.file.base64 === "string") total += Buffer.byteLength(v.file.base64);
    for (const k of Object.keys(v)) if (v[k] && typeof v[k] === "object") stack.push(v[k]);
  }
  return total;
}

function lineImageBytes(line) {
  if (line.indexOf(IMAGE_MARK) === -1) return 0;
  try {
    return Math.min(line.length, imageBytesIn(JSON.parse(line.toString("utf8"))));
  } catch {
    return 0;
  }
}

// Returns { size, scan }: size = transcript bytes minus the base64 image payloads found in it; scan = the new position.
function measureTranscript(file, prior) {
  let fd;
  try { fd = fs.openSync(file, "r"); } catch { return { size: 0, scan: null }; }
  try {
    const st = fs.fstatSync(fd);
    const raw = st.size;
    const resume = prior && prior.ino === st.ino && Number.isFinite(prior.offset) && Number.isFinite(prior.imageBytes)
      && prior.offset >= 0 && prior.offset <= raw && prior.imageBytes >= 0 && prior.imageBytes <= prior.offset;
    const scan = resume
      ? { ino: st.ino, offset: prior.offset, imageBytes: prior.imageBytes }
      : { ino: st.ino, offset: prior ? 0 : raw, imageBytes: 0 };
    let carry = Buffer.alloc(0);
    let pos = scan.offset;
    while (pos < raw) {
      const want = Math.min(IMAGE_SCAN_CHUNK, raw - pos);
      const buf = Buffer.alloc(want);
      const n = fs.readSync(fd, buf, 0, want, pos);
      if (n <= 0) break;
      pos += n;
      const data = carry.length ? Buffer.concat([carry, buf.subarray(0, n)]) : buf.subarray(0, n);
      let from = 0;
      let nl;
      while ((nl = data.indexOf(10, from)) !== -1) {
        const line = data.subarray(from, nl + 1);
        scan.imageBytes += lineImageBytes(line);
        scan.offset += line.length;
        from = nl + 1;
      }
      carry = Buffer.from(data.subarray(from));
    }
    const tail = raw - scan.offset;
    const tailCounts = tail > 0 && carry.length === tail && carry.indexOf(IMAGE_MARK) !== -1 ? 0 : tail;
    return { size: scan.offset - scan.imageBytes + tailCounts, scan };
  } catch {
    return { size: 0, scan: null };
  } finally {
    fs.closeSync(fd);
  }
}

const readStdin = () => new Promise((resolve) => {
  let data = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => { data += chunk; });
  process.stdin.on("end", () => resolve(data));
  process.stdin.on("error", () => resolve(""));
});

function readConfiguredContent(home) {
  const contentRef = process.env.OPENRIG_REFOCUS_CONTENT_REF || "";
  if (contentRef) {
    const timeout = lookupTimeout();
    if (timeout <= MIN_LOOKUP_MS) return { content: null, contentRef, failure: "no time left in the refocus budget" };
    const result = spawnSync("rig", ["context", "get", contentRef], {
      encoding: "utf8",
      env: childEnv,
      timeout,
      maxBuffer: 16 * 1024 * 1024,
    });
    if (!result.error && result.status === 0 && result.stdout.trim()) {
      return { content: result.stdout, contentRef, failure: null };
    }
    const failure = result.error?.message
      || result.stderr?.trim()
      || result.stdout?.trim()
      || `rig context get exited ${result.status ?? "without a status"}`;
    return {
      content: null,
      contentRef,
      failure: String(failure).replace(/\s+/g, " ").trim(),
    };
  }

  const configuredFile = [
    process.env.OPENRIG_REFOCUS_CONTENT_FILE,
    path.join(home, "refocus", "REFOCUS.md"),
  ].filter(Boolean).find((candidate) => {
    try { return fs.existsSync(candidate); } catch { return false; }
  });
  if (configuredFile) {
    try {
      const content = fs.readFileSync(configuredFile, "utf8").trim();
      if (content) return { content, contentRef: "", failure: null };
    } catch {}
  }

  const shippedDefault = path.resolve(__dirname, "../../skills/refocusing/references/refocus.md");
  try {
    const content = fs.readFileSync(shippedDefault, "utf8").trim();
    if (content) return { content, contentRef: "", failure: null };
  } catch {}

  return {
    content: [
      "1. What is the person actually trying to get? Not your current task — the outcome.",
      "2. Does what you are doing RIGHT NOW move that? If you cannot say what a user gets, stop and say so.",
      "3. What have you concluded without opening the file or running the thing?",
    ].join("\n"),
    contentRef: "",
    failure: null,
  };
}

// A live seat carries no OPENRIG_REFOCUS_WORK_NODE, so the trace used to report an
// unresolved work node while the daemon could already name the seat's typed baton. Ask it.
// The explicit variable always wins and short-circuits the call. When the daemon names no
// current work, its basis travels to the trace script, which alone decides how to render it;
// a failed or unreadable answer is passed as UNKNOWN. Never guess a work node here: a guess
// would silently re-point the whole trace.
// The work packet: the trace receives the daemon's labelled work candidates and
// carries duties and notes as text. OPENRIG_REFOCUS_WORK_PACKET=1 turns it on and =0 off; unset, each
// runtime's default below applies. A runtime defaults on only once a native run has shown the packet
// reaching the agent and leading to the right next action; neither has yet. With it off, every path
// below is unchanged.
const WORK_PACKET_DEFAULT = { claude: false, codex: false, omp: false };
function workPacketEnabled() {
  return enabled(process.env.OPENRIG_REFOCUS_WORK_PACKET, WORK_PACKET_DEFAULT[runtime()] === true);
}

// With nothing in progress, the trace shows the seat's held and pending rows as context. The daemon adds them to its
// answer only on request, so ask only where the trace takes them: the packet off (its candidates carry held and next
// work already), no explicit work node, and a work tree.
function heldWorkWanted() {
  return !workPacketEnabled() && !process.env.OPENRIG_REFOCUS_WORK_NODE
    && (process.env.OPENRIG_REFOCUS_TREES || "both") !== "topology";
}

// After a compaction the one whoami lookup also asks for the seat's current workflow packets (renderWorkContext below).
let workflowPacketsWanted = false;

function readQueueWhoami(timeout = lookupTimeout()) {
  if (timeout <= MIN_LOOKUP_MS) return { unknown: "no time left in the refocus budget" };
  const request = [
    ...(workPacketEnabled() ? ["--work-candidates"] : heldWorkWanted() ? ["--held-work"] : []),
    ...(workflowPacketsWanted ? ["--workflow-packets"] : []),
  ];
  const args = ["queue", "whoami", "--json", ...request];
  let result = spawnSync("rig", args, {
    encoding: "utf8", env: childEnv, timeout, maxBuffer: 16 * 1024 * 1024,
  });
  // A rig CLI older than this hook rejects the flag. Ask again without it, inside what is left of
  // the budget, so the role and the strict answer still arrive (just without candidates or held work).
  if (request.length > 0 && !result.error && result.status !== 0
    && /unknown option/i.test(`${result.stderr || ""}${result.stdout || ""}`)) {
    const remaining = remainingLookupBudget();
    if (remaining > 250) {
      result = spawnSync("rig", ["queue", "whoami", "--json"], {
        encoding: "utf8", env: childEnv, timeout: remaining, maxBuffer: 16 * 1024 * 1024,
      });
    }
  }
  // A lookup that timed out (a slow daemon) says nothing about this seat's work: the trace shows it as an advisory gap (#2581).
  if (result.error) {
    return { unknown: `queue whoami failed: ${result.error.message}`, timedOut: result.error.code === "ETIMEDOUT" };
  }
  if (result.status !== 0 || !result.stdout || !result.stdout.trim()) {
    return { unknown: `queue whoami exited ${result.status ?? "without a status"} with no answer` };
  }
  try { return { answer: JSON.parse(result.stdout) }; }
  catch { return { unknown: "queue whoami answer was not JSON" }; }
}

function deriveWorkStart(lookup) {
  if (process.env.OPENRIG_REFOCUS_WORK_NODE) return { start: process.env.OPENRIG_REFOCUS_WORK_NODE };
  const result = lookup();
  if (result.unknown) return result;
  const workNodePath = result.answer?.currentWork?.workNodePath;
  if (typeof workNodePath === "string" && workNodePath) return { start: workNodePath };
  const basis = result.answer?.currentWorkBasis;
  return typeof basis === "string" && basis ? { basis } : { unknown: "queue whoami named no current work and no basis" };
}

// One optional lookup shares the trace/config budget. Reuse even a failed work lookup;
// retrying here would spend the same budget twice and cannot make absence trustworthy.
function remainingLookupBudget() {
  const contentReserve = process.env.OPENRIG_REFOCUS_CONTENT_REF ? CONTENT_LOOKUP_TIMEOUT_MS : 0;
  return Math.floor(Math.min(LOOKUP_CAP_MS, BUDGET_MS - LOOKUP_CAP_MS - contentReserve - process.uptime() * 1_000));
}

function renderRole(result) {
  const unknown = reason => `Role file: unknown (${reason})`;
  if (result.unknown) return unknown(result.unknown);
  const role = result.answer?.role;
  if (!role || !Array.isArray(role.files)) return unknown("queue whoami has no role information");
  if (role.state === "unknown") return unknown(role.reason || "role observation unavailable");
  if (role.state === "no-record" || role.state === "not-declared") return `Role file: ${role.state}`;
  if (!["present", "missing"].includes(role.state) || role.files.length === 0
    || role.files.some(file => !file || typeof file.resolvedPath !== "string"
      || !["present", "missing"].includes(file.state))) return unknown("malformed role information");
  return [
    ...role.files.map(file => file.state === "present"
      ? `Your seat's role file: ${JSON.stringify(file.resolvedPath)}. Re-read it if your role is unclear.`
      : `Role file: missing (${JSON.stringify(file.resolvedPath)})`),
    `Binding recorded at: ${role.recordedAt || "unknown"}. ${role.note || "Current bytes and successful startup are not verified."}`,
  ].join("\n");
}

// The trace script looks up each missing root with its own `rig config get`, two CLI starts
// inside its 2 s budget. One `rig config --json` read here fills only the roots the selected
// trees need and that are missing, under the config store's own env names, which the script
// already honours. An explicit nonempty value is never replaced; nothing missing skips the
// read; a failed, malformed or skipped read sets nothing, so the script's own lookup runs
// exactly as before. Only the two root fields are consumed and nothing from the config is logged.
//
// The read gets only what is left of the hook's budget (4.5 s by default), counted from process
// start, after reserving python's cap and, when a content ref is configured, the content lookup
// that runs after python; with 250 ms or less left it is skipped.
function traceEnv(trees) {
  const env = { ...childEnv };
  const missing = [
    ["OPENRIG_TOPOLOGY_ROOT", "topology", "topology"],
    ["OPENRIG_WORKSPACE_ROOT", "workspace", "work"],
  ].filter(([name, , tree]) => (trees === "both" || trees === tree) && !env[name]);
  if (missing.length === 0) return env;
  const timeout = remainingLookupBudget();
  if (timeout <= 250) return env;
  const result = spawnSync("rig", ["config", "--json"], {
    encoding: "utf8",
    env: childEnv,
    timeout,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) return env;
  let config;
  try { config = JSON.parse(result.stdout); } catch { return env; }
  for (const [name, section] of missing) {
    const value = config?.[section]?.root;
    if (typeof value === "string" && value) env[name] = value;
  }
  return env;
}

function renderTrace() {
  const script = path.resolve(__dirname, "../../skills/refocusing/scripts/trace-to-root.py");
  const trees = process.env.OPENRIG_REFOCUS_TREES || "both";
  const args = [
    script,
    "--trees", trees,
    "--depth", process.env.OPENRIG_REFOCUS_DEPTH || "light",
    "--check",
    "--unresolved-work-advisory",
  ];
  if (process.env.OPENRIG_REFOCUS_TOPOLOGY_NODE) {
    args.push("--topology-start", process.env.OPENRIG_REFOCUS_TOPOLOGY_NODE);
  }
  let whoami;
  const lookup = () => whoami ??= readQueueWhoami();
  const work = deriveWorkStart(lookup);
  let role = "";
  if (trees === "both" || trees === "topology") {
    if (!whoami) {
      const timeout = remainingLookupBudget();
      whoami = timeout > 250 ? readQueueWhoami(timeout) : { unknown: "no budget left" };
    }
    role = renderRole(whoami);
  }
  const packet = workPacketEnabled();
  let evidence = null;
  if (packet) {
    args.push("--packet");
    if (trees !== "topology") {
      if (!whoami) {
        const timeout = remainingLookupBudget();
        whoami = timeout > 250 ? readQueueWhoami(timeout) : { unknown: "no budget left" };
      }
      const candidates = whoami.answer?.workCandidates;
      if (candidates && typeof candidates === "object") evidence = JSON.stringify(candidates);
    }
  }
  // An explicit start always wins. Otherwise the candidates replace the strict answer: the
  // strict node ignores mission-only rows, so it could hide a second mission in flight.
  const explicitStart = Boolean(process.env.OPENRIG_REFOCUS_WORK_NODE);
  let heldWork = null;
  if (work.start && (explicitStart || !evidence)) args.push("--work-start", work.start);
  else if (evidence) args.push("--work-candidates", "-");
  else if (work.basis) {
    args.push("--work-basis", work.basis);
    // With nothing in progress, the same answer carries the seat's held and pending rows (asked for with --held-work); the
    // trace shows them as context.
    const held = whoami?.answer?.heldAndPendingWork;
    if (trees !== "topology" && held && typeof held === "object") {
      heldWork = JSON.stringify(held);
      args.push("--held-work", "-");
    }
  } else if (work.unknown) {
    args.push("--work-unknown", work.unknown);
    if (work.timedOut) args.push("--work-unknown-timed-out");
  }
  // With an explicit start, the evidence supplies only held and next work.
  if (explicitStart && evidence) args.push("--work-candidates", "-");
  // Catalogued project roots the daemon knows, so work in a project outside workspace.root
  // traces to its own root instead of failing as "outside configured root" (#2693).
  if (trees !== "topology") {
    for (const workRoot of whoami?.answer?.workRoots ?? []) {
      if (typeof workRoot === "string" && workRoot) args.push("--work-root", workRoot);
    }
    // The project the daemon selected for this seat, as work-install selects it, or why none
    // was: the broad orientation when no typed baton names the work (#3320).
    const workProject = whoami?.answer?.workProject;
    if (typeof workProject?.root === "string" && workProject.root) args.push("--work-project", workProject.root);
    else if (typeof workProject?.error === "string" && workProject.error) args.push("--work-project-unknown", workProject.error);
  }
  const env = traceEnv(trees);
  const timeout = lookupTimeout(contentReserveMs());
  env.OPENRIG_REFOCUS_PARENT_BUDGET_MS = String(Math.max(0, timeout - 350));
  const result = timeout <= MIN_LOOKUP_MS
    ? { error: new Error("no time left in the refocus budget"), status: null, stdout: "", stderr: "" }
    : spawnSync(process.env.PYTHON || "python3", args, {
      encoding: "utf8",
      ...(evidence || heldWork ? { input: evidence || heldWork } : {}),
      env,
      timeout,
      maxBuffer: 16 * 1024 * 1024,
    });
  const reason = String(result.error?.message || result.stderr?.trim() || `trace exited ${result.status ?? "without a status"}`)
    .replace(/\s+/g, " ").trim();
  const failed = Boolean(result.error) || result.status !== 0 || !result.stdout?.trim();
  const trace = [
    ...(failed ? [`TRACE GAP — ${reason}`] : []),
    result.stdout?.trim(),
  ].filter(Boolean).join("\n");
  return {
    text: [trace, role].filter(Boolean).join("\n\n"),
    failed,
    failure: failed ? `trace gap: ${reason}` : null,
    whoami,
  };
}

// --- post-compaction work context ---
// After a compaction the refocus also carries a bounded summary of the seat's selected project install, read from
// `rig context work-install --json` (the work-install resolver), and of its current workflow packets, read from the
// daemon's whoami answer (the packet-bound guidance reader). Nothing here selects a project or a step: an ambiguous or
// missing answer is named with the commands that settle it. Each part has a byte bound, so the summary sits at the front
// of the refocus without crowding out the trace; the exact expansion commands give the complete text.
const INSTALL_BYTES = 1_500;
const WORKFLOW_BYTES = 3_000;
const INTENT_CHARS = 400;
const LINE_CHARS = 300;

const oneLine = (value, max = LINE_CHARS) => {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};
const shellWord = (value) => /^[A-Za-z0-9._\/@:=+-]+$/.test(value) ? value : `'${String(value).replace(/'/g, `'\\''`)}'`;
const listed = (items, max, more) => items.length <= max ? items.join(", ")
  : `${items.slice(0, max).join(", ")} and ${items.length - max} more (${more})`;

// Whole lines, in order, within `bytes` (UTF-8, a newline each). When they don't all fit, the last line names how many
// were left out and where they are, and room for it is kept, so the result never passes `bytes`.
function withinBytes(lines, bytes, overflow) {
  const size = (line) => Buffer.byteLength(line) + 1;
  if (lines.reduce((sum, line) => sum + size(line), 0) <= bytes) return lines;
  const room = bytes - size(overflow(lines.length));
  const kept = [];
  let used = 0;
  for (const line of lines) {
    if (used + size(line) > room) break;
    kept.push(line);
    used += size(line);
  }
  return [...kept, overflow(lines.length - kept.length)];
}

// The intent an author wrote for the project: its SPEC's frontmatter `intent:` (as the trace reads it), else the first
// paragraph under an "Intent" heading.
function readIntent(file) {
  let text;
  try { text = fs.readFileSync(file, "utf8").slice(0, 64 * 1024); } catch { return null; }
  const front = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (front) {
    const lines = front[1].split(/\r?\n/);
    for (const [index, line] of lines.entries()) {
      const found = line.match(/^intent:\s*(.*)$/);
      if (!found) continue;
      let value = found[1].trim();
      if (/^[|>][+-]?$/.test(value)) {
        const block = [];
        for (const later of lines.slice(index + 1)) {
          if (later && !/^\s/.test(later)) break;
          block.push(later.trim());
        }
        value = block.filter(Boolean).join(" ");
      } else if (value.length >= 2 && value[0] === value.at(-1) && (value[0] === "'" || value[0] === '"')) {
        value = value.slice(1, -1);
      }
      if (value) return oneLine(value, INTENT_CHARS);
    }
  }
  const section = text.match(/^#{1,6}\s+intent\s*\r?\n+([\s\S]*?)(?:\r?\n\s*\r?\n|\r?\n#|$)/im);
  return section && section[1].trim() ? oneLine(section[1], INTENT_CHARS) : null;
}

function readWorkInstall() {
  const timeout = lookupTimeout(contentReserveMs());
  if (timeout <= MIN_LOOKUP_MS) return { unknown: "no time left in the refocus budget" };
  // The seat's launch folder, as the daemon selects this seat's project, rather than wherever a hook happens to run.
  const cwd = process.env.OPENRIG_SEAT_PROJECT_DIR;
  const result = spawnSync("rig", ["context", "work-install", "--json", ...(cwd ? ["--cwd", cwd] : [])], {
    encoding: "utf8", env: childEnv, timeout, maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) return { unknown: `rig context work-install failed: ${oneLine(result.error.message)}` };
  // A refusal (several projects, an invalid manifest) is still a JSON answer, on a non-zero exit.
  try {
    const answer = JSON.parse(result.stdout);
    if (answer && typeof answer === "object") return { answer };
  } catch {}
  return { unknown: `rig context work-install exited ${result.status ?? "without a status"}${result.stderr?.trim() ? `: ${oneLine(result.stderr)}` : " with no JSON answer"}` };
}

const SELECTED_BY = {
  explicit: "named explicitly", single: "the only project in the catalog", rig: "this rig's catalog entry",
  cwd: "the seat's working folder", unclaimed: "the only project no rig claims", workspace: "the uncatalogued workspace",
};

// Returns { lines } for a selected project, { none } when there is no project, or { lines, unknown } for a gap.
function renderInstall(lookup) {
  const harness = runtime() === "codex" ? "codex" : "claude";
  if (lookup.unknown) return { unknown: true, lines: [`Project install: unknown (${lookup.unknown}). Run \`rig context work-install\` to see it.`] };
  const answer = lookup.answer;
  if (answer.error) {
    const error = answer.error;
    const commands = Array.isArray(error.commands) ? error.commands.filter((command) => typeof command === "string") : [];
    if (error.code === "project_required" && commands.length > 0) {
      return { lines: withinBytes([
        `Project install: not selected. ${oneLine(error.message).replace(/\.$/, "")}. This summary doesn't choose one; run the one that is yours:`,
        ...commands.map((command) => `  ${oneLine(command)}`),
      ], INSTALL_BYTES, (left) => `  … and ${left} more: run \`rig context work-install\` to list them.`) };
    }
    return { unknown: true, lines: [`Project install: unavailable (${oneLine(`${error.code}: ${error.message}`)}). Run \`rig context work-install\` to see it.`] };
  }
  const position = answer.position;
  if (!position || typeof position !== "object" || !Array.isArray(answer.pieces)) {
    return { unknown: true, lines: ["Project install: unknown (rig context work-install gave an answer this hook can't read). Run `rig context work-install` to see it."] };
  }
  if (!position.projectId) return { none: `no project is selected (no catalog entry or project.yaml in ${position.workspaceRoot})` };
  const project = shellWord(position.projectId);
  const pieces = answer.pieces.filter((piece) => piece && piece.altitude === "project" && typeof piece.address === "string");
  const intentPiece = pieces[0];
  const intent = intentPiece?.exists ? readIntent(intentPiece.path) : null;
  const address = (piece) => piece.address.replace(/^project:/, "");
  const context = pieces.slice(1);
  const present = context.filter((piece) => piece.exists).map(address);
  const absent = context.filter((piece) => !piece.exists).map(address);
  const worlds = [...(answer.systemWorld?.context ?? []).map((world) => ({ ...world, from: "System World" })),
    ...(answer.worlds ?? []).map((world) => ({ ...world, from: "project" }))]
    .filter((world) => world && typeof world.ref === "string");
  const skills = Array.isArray(answer.skills) ? answer.skills.filter((id) => typeof id === "string") : [];
  const warnings = Array.isArray(answer.warnings) ? answer.warnings : [];
  const more = `rig context work-install --project ${project}`;
  const lines = [
    `Project install: ${position.projectId} at ${position.projectRoot} (selected by ${SELECTED_BY[position.selectedBy] ?? position.selectedBy}).`,
    intentPiece
      ? `  Intent (${address(intentPiece)}): ${intent ?? (intentPiece.exists ? "no readable intent: field or Intent section; read the file" : `absent: ${intentPiece.path}`)}`
      : "  Intent: not declared.",
    ...(context.length > 0 ? [`  Context files: ${present.length > 0 ? listed(present, 8, more) : "none present"}${absent.length > 0 ? `; absent: ${listed(absent, 4, more)}` : ""}`] : []),
    ...(skills.length > 0 ? [`  Project skills: ${listed(skills, 12, more)}`] : []),
    ...worlds.slice(0, 4).map((world) => {
      const profile = world.profiles?.[harness];
      return profile
        ? `  World ${world.ref} (${world.from}): rig context profile ${shellWord(world.ref)} --situation post-compaction --runtime ${harness} --profile ${shellWord(profile)}`
        : `  World ${world.ref} (${world.from}): rig context get ${shellWord(world.ref)}`;
    }),
    ...(worlds.length > 4 ? [`  ${worlds.length - 4} more worlds: ${more}`] : []),
    ...(worlds.some((world) => world.profiles?.[harness])
      ? ["  Add `--rig <rig> --seat <seat>` (from `rig whoami --json`) to a profile command whose atoms need them."] : []),
    ...warnings.slice(0, 2).map((warning) => `  Warning: ${oneLine(warning, 200)}`),
    `  The full install, every file's text: ${more} --deliver`,
  ];
  return { lines: withinBytes(lines, INSTALL_BYTES, (left) => `  … ${left} more lines: ${more}`) };
}

// A command is printed whole or not at all: a cut command could still look runnable. An acceptance-gated step's close
// command carries quoted candidate and evidence values, so it can be long; up to this many bytes (half the workflow
// part) it is printed exactly, and past it, or across lines, the line says where the whole command is.
const CLOSE_COMMAND_BYTES = 1_500;
function closeCommandLine(packet) {
  const command = String(packet.continuation);
  if (Buffer.byteLength(command) <= CLOSE_COMMAND_BYTES && !/[\r\n]/.test(command)) return `  Close it with: ${command}`;
  return `  Close command: too long to show here (${Buffer.byteLength(command)} bytes). \`rig workflow show ${shellWord(packet.instanceId)}\` prints it whole as packet ${packet.packetId}'s action.`;
}

// Returns { lines } for current packets, { none } when the seat holds none, or { lines, unknown } for a gap.
function renderWorkflow(whoami) {
  const gap = (why) => ({ unknown: true, lines: [`Workflow packets: unknown (${why}). Check with \`rig queue whoami --json --workflow-packets\`.`] });
  if (!whoami) return gap("the daemon was not asked");
  if (whoami.unknown) return gap(oneLine(whoami.unknown));
  const answer = whoami.answer?.workflowPackets;
  if (!answer || typeof answer !== "object" || !Array.isArray(answer.packets)) return gap("the daemon's answer carried no workflow packets; it may predate them");
  const notes = [
    ...(Array.isArray(answer.unknowns) ? answer.unknowns.slice(0, 3).map((note) => `  Not placed: ${oneLine(note, 200)}`) : []),
    ...(answer.rowsTruncated ? ["  This seat has more open rows than the daemon read; a packet may be missing from this list."] : []),
  ];
  const packets = answer.packets;
  if (packets.length === 0) return notes.length > 0 ? { lines: ["Workflow packets: none found.", ...notes] } : { none: true };
  const describe = (packet) => `${packet.workflow} instance ${packet.instanceId}, packet ${packet.packetId} (${packet.queueState}), step ${packet.stepId ?? "unknown"}${packet.actorRole ? ` (${packet.actorRole})` : ""}`;
  const guidanceCommand = (packet) => packet.guidance?.expansionCommand || `rig workflow guidance ${packet.instanceId} --packet ${packet.packetId}`;
  if (packets.length > 1 || answer.omitted > 0) {
    const total = packets.length + (answer.omitted || 0);
    const lines = [
      `Workflow packets: you hold ${total} current packets. This summary doesn't choose between them; decide from current evidence which one you are on:`,
      ...packets.flatMap((packet) => [
        `- ${describe(packet)}${packet.objective ? `. Objective: ${oneLine(packet.objective, 200)}` : ""}`,
        `  Guidance: ${guidanceCommand(packet)}`,
      ]),
      ...(answer.omitted > 0 ? [`- ${answer.omitted} more: rig queue whoami --json --workflow-packets`] : []),
      ...notes,
    ];
    return { lines: withinBytes(lines, WORKFLOW_BYTES, (left) => `  … ${left} more lines: rig queue whoami --json --workflow-packets`) };
  }
  const packet = packets[0];
  const guidance = packet.guidance ?? {};
  const head = [
    `Workflow packet: ${describe(packet)}.`,
    `  Objective: ${packet.objective ? oneLine(packet.objective, INTENT_CHARS) : "not authored for this step"}`,
    ...(packet.continuation ? [closeCommandLine(packet)] : []),
  ];
  const body = guidance.state === "unavailable"
    ? [`  Guidance: unavailable (${oneLine(guidance.reason, 200)}). Retry: ${guidanceCommand(packet)}`]
    : guidance.state === "unselected" || !Array.isArray(guidance.lines)
      ? [`  Guidance: no SDLC guidance is selected for this workflow (${guidanceCommand(packet)}).`]
      : [`  Guidance (${guidanceCommand(packet)}):`, ...guidance.lines.map((line) => `  ${line}`)];
  const lines = [...head, ...body, ...notes];
  return { lines: withinBytes(lines, WORKFLOW_BYTES, (left) =>
    `  [Guidance cut here: ${left} more lines, which can hold caveats and edges. Read them all before acting: ${guidanceCommand(packet)}]`) };
}

function renderWorkContext(whoami) {
  // Without a trace lookup (an explicit work node and only the work tree), ask the daemon here, inside the same budget.
  if (!whoami) whoami = readQueueWhoami(lookupTimeout(contentReserveMs()));
  const install = renderInstall(readWorkInstall());
  const workflow = renderWorkflow(whoami);
  // A seat with no project and no workflow packet gets one plain line.
  if (install.none && workflow.none) {
    return [`POST-COMPACTION CONTEXT: ${install.none}, and this seat holds no current workflow packet; \`rig context work-install\` lists the System World to re-enter.`];
  }
  return [
    "POST-COMPACTION CONTEXT: your selected project's install and your current workflow work, read just now. Use them to name your goal and next step; expand with the commands given.",
    ...(install.none ? [`Project install: ${install.none}.`] : install.lines),
    ...(workflow.none ? ["Workflow packets: you hold no current workflow packet."] : workflow.lines),
    "If a project, world, profile or packet is missing or ambiguous, say which and carry on with unaffected work; don't guess one.",
  ];
}
// --- end post-compaction work context ---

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

(async () => {
  if (!enabled(process.env.OPENRIG_REFOCUS_ENABLED)) process.exit(0);
  // A Claude started elsewhere inside this seat is not the seat: no state, no refocus.
  if (!runsForThisSeatsProject()) process.exit(0);

  let input = {};
  try { input = JSON.parse((await readStdin()) || "{}") || {}; } catch {}
  const event = input.hook_event_name || "UserPromptSubmit";
  const harness = runtime();
  const prepareForOmp = harness === "omp" && event === "UserPromptSubmit" && input.omp_prepare === true;
  const acceptForOmp = harness === "omp" && event === "OmpRefocusAccepted";

  // The acknowledgement is never an actionable restore turn. The managed
  // marker below also holds earlier/later peer messages, not just this prompt.
  const rawPrompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
  // Claude can wrap a complete submitted message as pasted content. Unwrap only
  // that envelope; a peer quoting a restore request is still an ordinary prompt.
  // Check the delimiters separately: overlapping whitespace/wildcard matches can
  // backtrack excessively on an incomplete paste or text after the closing tag.
  const opening = harness === "claude" ? rawPrompt.match(/^<pasted_content id="([^"]+)">/) : null;
  const closing = opening ? `</pasted_content id="${opening[1]}">` : "";
  const prompt = opening
    && rawPrompt.length >= opening[0].length + closing.length
    && rawPrompt.endsWith(closing)
    ? rawPrompt.slice(opening[0].length, -closing.length).trim()
    : rawPrompt;
  if (event === "UserPromptSubmit" && prompt.startsWith("OpenRig post-compaction turn boundary.")) process.exit(0);

  // Fresh-session orientation is the default onboarding pack's job. Even a manually invoked hook must
  // no-op here, so a stale registration cannot corrupt the world install.
  if (event === "SessionStart") process.exit(0);
  // A sub-agent's compaction runs this seat's PostCompact too and names its agent (agent_id; the seat's own names none). It
  // isn't the seat's compaction, so it owes the seat no post-compaction refocus.
  if (event === "PostCompact" && typeof input.agent_id === "string" && input.agent_id) process.exit(0);

  const seat = process.env.OPENRIG_SESSION_NAME || "unknown-seat";
  const home = process.env.OPENRIG_HOME || path.join(process.env.HOME || "/tmp", ".openrig");
  const transcriptPath = input.transcript_path || input.transcriptPath || "";

  const stateDir = path.join(home, "refocus");

  // State keys to the OCCUPANT, not the seat. A seat-keyed file made
  // a fresh occupant inherit its predecessor's lastBytes (permanently zero growth on
  // exactly the seats that swap) and its pending delivery. Identity derives from the
  // hook family's own fields; the guarded expression never evaluates basename on an
  // absent value. The legacy `${seat}.json` is NEVER read, imported, or rewritten —
  // it stays on disk as diagnosis/migration material only.
  const sanitize = (raw) => String(raw).replace(/[^A-Za-z0-9@._-]/g, "_");
  const seatKey = sanitize(seat);
  const firstString = (...vals) => {
    for (const v of vals) if (typeof v === "string" && v.trim()) return v.trim();
    return null;
  };
  const transcriptIdentity = input.transcript_path
    ? path.basename(input.transcript_path, ".jsonl")
    : input.transcriptPath
      ? path.basename(input.transcriptPath, ".jsonl")
      : null;
  const identity = firstString(input.session_id, input.sessionId, transcriptIdentity);

  // Bounded, deterministic, collision-stable key: lossy sanitization or truncation
  // appends a stable short hash of the full pre-sanitization identity, so distinct
  // identities stay distinct and every path stays inside the state directory.
  const KEY_MAX = 64;
  const keyFor = (raw) => {
    const bounded = sanitize(raw).slice(0, KEY_MAX);
    if (bounded === String(raw)) return bounded;
    const suffix = crypto.createHash("sha256").update(String(raw)).digest("hex").slice(0, 8);
    return `${bounded}__${suffix}`;
  };

  // No-identity diagnostic sentinel: an ACTIVE-EPISODE marker only — never a
  // baseline, growth claim, pending, or fire. "#" is outside the key character
  // class, so no derived identity path can ever collide with it. First missing
  // event records and surfaces once; repeats stay silent; a valid-identity event
  // clears the marker so a later distinct episode surfaces once again.
  const sentinelFile = path.join(stateDir, `${seatKey}#no-identity-sentinel.json`);
  if (identity === null) {
    let sentinel = null;
    try { sentinel = JSON.parse(fs.readFileSync(sentinelFile, "utf8")); } catch {}
    if (!sentinel || sentinel.activeEpisode !== true) {
      try {
        fs.mkdirSync(stateDir, { recursive: true });
        fs.writeFileSync(sentinelFile, JSON.stringify({ activeEpisode: true, recordedAt: new Date().toISOString() }));
      } catch {}
      process.stderr.write(`refocus: no session identity and no transcript path for ${seat} — measurement unavailable this episode\n`);
    }
    process.exit(0);
  }
  try {
    const sentinel = JSON.parse(fs.readFileSync(sentinelFile, "utf8"));
    if (sentinel && sentinel.activeEpisode === true) {
      fs.writeFileSync(sentinelFile, JSON.stringify({ activeEpisode: false, clearedAt: new Date().toISOString() }));
    }
  } catch {}

  const stateFile = path.join(stateDir, `${seatKey}__${keyFor(identity)}.json`);
  // Only the two state transitions need exclusive access. Trace rendering and
  // stdout run outside the guard so an arriving PostCompact can record its work.
  const start = openRefocusState(stateFile);
  const promptId = firstString(input.prompt_id);
  const onDemand = enabled(process.env.OPENRIG_REFOCUS_NOW, false);
  let state, size = 0, grown, claimed;
  const claim = { id: crypto.randomUUID(), pid: process.pid, at: Date.now(), promptId };
  try {
    state = start.read();
    if (acceptForOmp && !state) return;
    const measured = transcriptPath ? measureTranscript(transcriptPath, state?.imageScan) : { size: 0, scan: null };
    size = measured.size;
    const scanFrom = Number(state?.imageScan?.offset || 0);
    if (state === null) {
      // First observation for this occupant: the baseline is its OWN current size —
      // growth accumulates from here; nothing is inherited. A zero-size read means
      // the transcript is absent/unreadable, which is instrument absence, not a
      // baseline: record zero only when that is what was genuinely measured.
      state = { lastBytes: size, baselineAt: new Date().toISOString() };
      if (measured.scan) state.imageScan = measured.scan;
      if (start.exclusive) start.write(state);
    } else if (size > 0 && size < Number(state.lastBytes || 0)) {
      // Shrink invalidates growth-based due state. An exact compaction or native /refocus still needs delivery.
      const explicitOmpRequest = harness === "omp" && state.pendingOn === "UserPromptSubmit";
      if (state.pendingOn !== "PostCompact" && !explicitOmpRequest) clearPending(state);
      state.lastReset = { at: new Date().toISOString(), fromBytes: Number(state.lastBytes || 0), toBytes: size };
      state.lastBytes = size;
      if (start.exclusive) start.write(state);
      process.stderr.write(`refocus: transcript shrank for ${seat} — baseline reset; PostCompact pending retained if present\n`);
    }

    // An event that could not take the guard records its pending work separately.
    // The delivery callback never writes these slots.
    for (const kind of ["other", "compact"]) {
      const deferred = start.readDeferred(kind);
      if (!deferred?.pendingRevision || state.seenDeferred?.[kind] === deferred.pendingRevision) continue;
      state.pendingRevision = deferred.pendingRevision;
      if (kind === "compact" || !state.pendingOn) {
        state.pendingOn = deferred.pendingOn;
        state.pendingAt = deferred.pendingAt;
      }
      if (kind === "compact") {
        delete state.pendingFailure;
        state.managedRestorePending = deferred.managedRestorePending;
        state.managedRestorePendingAt = deferred.managedRestorePendingAt;
      }
      state.seenDeferred = { ...state.seenDeferred, [kind]: deferred.pendingRevision };
      if (start.exclusive) start.write(state);
    }

    if (acceptForOmp) {
      // A late message from an older preparation cannot discharge a newer compaction.
      const deliveryId = firstString(input.omp_delivery_id);
      if (start.exclusive && deliveryId && state.pendingOn && deliveryId === state.pendingRevision) {
        clearPending(state);
        if (size > 0) state.lastBytes = size;
        state.firedAt = new Date().toISOString();
        state.firedOn = "UserPromptSubmit";
        start.write(state);
      }
      return;
    }

    const lastBytes = Number(state.lastBytes || 0);
    grown = size > lastBytes ? size - lastBytes : 0;
    const growthThreshold = threshold();
    const thresholdDue = harness === "claude" && grown >= growthThreshold;
    const due = onDemand
      || event === "PostCompact"
      || Boolean(state.pendingOn)
      || thresholdDue;
    if (start.exclusive && event === "UserPromptSubmit" && promptId && state.lastPromptId === promptId) {
      process.stderr.write("refocus: another handler already wrote refocus output for this prompt\n");
      return;
    }
    if (measured.scan) {
      const moved = measured.scan.ino !== state.imageScan?.ino || measured.scan.offset - scanFrom >= IMAGE_SCAN_SAVE_BYTES
        || measured.scan.offset < scanFrom;
      state.imageScan = measured.scan;
      if (!due && moved && start.exclusive) start.write(state);
    }
    if (!due) return;

    if (event !== "UserPromptSubmit") {
      if (event === "PostCompact" && harness === "claude") {
        // PreCompact records whether THIS compact was initiated by the enforcer.
        // A manual /compact overwrites the marker with false; other occupants
        // cannot hold this session. Read the early sentinel first if it survives.
        state.managedRestorePending = false;
        for (const suffix of [".expected.json", ".json"]) {
          try {
            const marker = JSON.parse(fs.readFileSync(path.join(home, "compaction", "restore-pending", seatKey + suffix), "utf8"));
            if (marker.sessionName !== seat || (marker.sessionId ? marker.sessionId !== identity : !transcriptPath || marker.transcriptPath !== transcriptPath)) continue;
            state.managedRestorePending = marker.managedRefocusPending === true;
            break;
          } catch {}
        }
        if (state.managedRestorePending) state.managedRestorePendingAt = new Date().toISOString();
        else delete state.managedRestorePendingAt;
      }
      // A new compaction is a fresh obligation, not a retry of the refocus before it.
      const compact = event === "PostCompact";
      if (compact) delete state.pendingFailure;
      const newWork = compact || !state.pendingOn || onDemand
        || (thresholdDue && size - (state.deliveryClaim?.bytes ?? lastBytes) >= growthThreshold);
      if (newWork) state.pendingRevision = crypto.randomUUID();
      if (compact || !state.pendingOn) state.pendingOn = event;
      state.pendingAt ||= new Date().toISOString();
      if ((!start.exclusive || !start.write(state)) && newWork) {
        start.writeDeferred(compact ? "compact" : "other", {
          pendingOn: event,
          pendingRevision: state.pendingRevision,
          pendingAt: state.pendingAt,
          ...(compact ? {
            managedRestorePending: state.managedRestorePending,
            managedRestorePendingAt: state.managedRestorePendingAt,
          } : {}),
        });
      }
      return;
    }

    if (liveDelivery(state.deliveryClaim)) {
      if (onDemand && promptId && state.deliveryClaim.promptId && promptId !== state.deliveryClaim.promptId) {
        const pending = {
          pendingOn: state.pendingOn || event,
          pendingAt: state.pendingAt || new Date().toISOString(),
          pendingRevision: crypto.randomUUID(),
        };
        Object.assign(state, pending);
        if (!start.exclusive || !start.write(state)) start.writeDeferred("other", pending);
      }
      process.stderr.write("refocus: another hook is delivering. Any later pending work stays queued\n");
      return;
    }
    if (harness === "claude" && state.managedRestorePending) {
      const heldFor = Date.now() - Date.parse(state.managedRestorePendingAt);
      // Missing/invalid timestamps from older state, or a clock moving backwards,
      // cannot establish a live hold. No timer or extra turn is created here.
      if (heldFor >= 0 && heldFor < MANAGED_RESTORE_HOLD_MS
        && !prompt.startsWith("Please respond to this normal user message now by restoring this Claude session after compaction.")) return;
      delete state.managedRestorePending;
      delete state.managedRestorePendingAt;
    }

    state.pendingOn ||= event;
    state.pendingAt ||= new Date().toISOString();
    if (prepareForOmp && (onDemand || !state.pendingRevision)) state.pendingRevision = crypto.randomUUID();
    state.deliveryClaim = { ...claim, bytes: size };
    claimed = start.exclusive && start.write(state);
    if (prepareForOmp && !claimed) {
      if (onDemand) start.writeDeferred("other", {
        pendingOn: event, pendingAt: state.pendingAt, pendingRevision: state.pendingRevision,
      });
      return;
    }
  } finally {
    start.close();
  }

  // After a compaction (not an on-demand refocus), the refocus also carries the seat's work context, on every runtime.
  const postCompaction = !onDemand && state.pendingOn === "PostCompact";
  workflowPacketsWanted = postCompaction;
  // Run the public trace before resolving a context ref. Besides keeping the
  // content ladder untouched, this makes `rig context get` the last resolver
  // call and preserves the existing observable ref contract.
  const rendered = renderTrace();
  const trace = rendered.text;
  const workContext = postCompaction ? [...renderWorkContext(rendered.whoami), ""] : [];
  const configured = readConfiguredContent(home);
  const failed = rendered.failed || Boolean(configured.failure);
  // A post-compaction refocus still pending after a failed attempt is a retry of it, not a second compaction.
  const why = onDemand || (prepareForOmp && state.pendingOn === "UserPromptSubmit")
    ? "on demand"
    : state.pendingOn === "PostCompact"
      ? state.pendingFailure
        ? `retrying the post-compaction refocus; the last attempt failed: ${state.pendingFailure}`
        : "just compacted — your picture is lossy"
      : `${Math.round(grown / 1e6 * 10) / 10}MB of work since your last refocus`;

  const body = configured.failure
    ? [
        `REFOCUS CONTENT REF FAILED: ${configured.contentRef} — ${configured.failure}`,
        "",
        "The configured source failed; use the shipped default below for this turn.",
        "",
        "",
      ]
    : configured.contentRef
      ? [`REFOCUS CONTENT SOURCE: OPENRIG_REFOCUS_CONTENT_REF=${configured.contentRef}`, "", configured.content]
      : [configured.content];

  // A ref failure must still carry the generic default. Avoid recursing through
  // the failed ref by reading the shipped file directly.
  if (configured.failure) {
    try {
      body[4] = fs.readFileSync(
        path.resolve(__dirname, "../../skills/refocusing/references/refocus.md"),
        "utf8",
      ).trim();
    } catch {
      body[4] = "1. What is the person actually trying to get?\n2. Does the current action move that outcome?\n3. What claim has not been checked at source?";
    }
  }

  // After a compaction, the work context goes at the front, so a ref failure or a shortened output keeps it.
  const payload = (configured.failure
    ? [...workContext, ...body, "", trace]
    : [
        `REFOCUS (${why}). Use these checks to guide your next action without reciting the checklist. Report relevant findings, progress or blockers as usual.`,
        "",
        ...workContext,
        trace,
        "",
        ...body,
      ]).join("\n");
  let additionalContext = payload;
  let contextOutput;
  if (runtime() === "codex") {
    // Keep the handler declaration unchanged; Codex's default is 2,500 tokens, ceil(UTF-8 bytes / 4).
    const limitTokens = 2_500;
    const bytes = Buffer.from(payload);
    contextOutput = { status: "full", limitTokens, originalBytes: bytes.length, outputBytes: bytes.length, omittedBytes: 0 };
    if (bytes.length > limitTokens * 4) {
      const { fullPath } = saveFullText(stateFile, payload);
      const location = fullPath ? `Full text saved to: ${fullPath}` : "Full text could not be saved.";
      // Reserve the notice before taking the prefix; streaming decode drops an incomplete final UTF-8 character.
      const prefix = new TextDecoder().decode(bytes.subarray(0, Math.max(0, limitTokens * 4 - Buffer.byteLength(location) - 256)), { stream: true });
      const prefixBytes = Buffer.byteLength(prefix);
      const omittedBytes = bytes.length - prefixBytes;
      additionalContext = `${prefix}\n\n[REFOCUS SHORTENED: omitted ${omittedBytes} trailing UTF-8 bytes from the assembled trace, role and standing instructions. ${location}]`;
      contextOutput = { status: "shortened", limitTokens, originalBytes: bytes.length, outputBytes: Buffer.byteLength(additionalContext), prefixBytes, omittedBytes, fullPath };
    }
  } else if (harness === "claude") {
    // Claude Code swaps a longer field for a file path and a short preview it doesn't ask Claude to read. Keep the
    // whole field within its cap: the notice and the saved file's path first, then as much of the refocus as fits.
    const bounded = boundForClaude(payload, {
      base: stateFile,
      projectDir: launchProject(),
      notice: ({ originalChars, location, saved }) => `[REFOCUS SHORTENED: this refocus (${originalChars} characters) is too long to pass to Claude whole through a hook, so only its beginning follows. ${location}${saved ? " Read that file before your next action: it holds the complete trace, role and standing instructions." : ""}]`,
    });
    additionalContext = bounded.text;
    contextOutput = bounded.output;
  }
  const output = JSON.stringify({
    ...(prepareForOmp ? { ompRevision: state.pendingRevision, ompComplete: !failed } : {}),
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext,
    },
  });
  // Reserve the existing completion guard before emitting. Acquiring it only in
  // the stdout callback can leave a delivered revision pending when it is busy.
  // A delivery that couldn't take the start guard reserves it too, and records its
  // completion when it gets it; otherwise a start guard that was only briefly busy
  // leaves this same refocus due for the next prompt as well. Without the guard it
  // still writes the refocus and records nothing, as before.
  const finish = openRefocusState(stateFile);
  if (claimed && !finish.exclusive) {
    process.stderr.write("refocus: completion state is busy; the refocus remains pending\n");
    return;
  }
  process.stdout.write(output, (error) => {
    try {
      if (!finish.exclusive) return;
      const latest = finish.read();
      // A claimed delivery completes only its own claim; an unclaimed one only while no claim is recorded.
      if (!latest || (claimed ? latest.deliveryClaim?.id !== claim.id : latest.deliveryClaim)) return;
      delete latest.deliveryClaim;
      if (!error && promptId && !prepareForOmp) latest.lastPromptId = promptId;
      const samePending = latest.pendingRevision === state.pendingRevision;
      if (failed || error) {
        if (samePending) {
          const failure = rendered.failure
            || (configured.failure ? `content ref ${configured.contentRef}: ${configured.failure}` : null)
            || `the refocus could not be written: ${String(error?.message ?? error).replace(/\s+/g, " ").trim()}`;
          latest.pendingFailure = failure.length > PENDING_FAILURE_MAX ? `${failure.slice(0, PENDING_FAILURE_MAX - 1)}…` : failure;
        }
      } else if (!prepareForOmp) {
        if (size > 0 && latest.lastReset?.at === state.lastReset?.at) latest.lastBytes = size;
        latest.firedAt = new Date().toISOString();
        latest.firedOn = event;
        // Writer completion, not a model-context receipt. A shortened output names its omitted tail and full-text file.
        if (contextOutput) latest.contextOutput = contextOutput;
        else delete latest.contextOutput;
        if (samePending) clearPending(latest);
      }
      finish.write(latest);
    } finally {
      finish.close();
      // Report after releasing the completion guard; the daemon lookup must not hold it.
      recordRefocusResult({ home, seat, identity, failed: failed || Boolean(error), env: childEnv,
        deadlineMs: Math.max(BUDGET_MS, Math.floor(process.uptime() * 1_000)) + REPORT_MS });
    }
  });
})();
