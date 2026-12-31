#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { createRequire } from "node:module";

// A skill-folder copy carries this helper. A single-script export still supports --out, explicit roots and home fallback.
let projectStorage = null;
try { projectStorage = createRequire(import.meta.url)("./project-compaction.cjs"); }
catch (error) { if (error.code !== "MODULE_NOT_FOUND") throw error; /* portable single-script copy */ }

const TEXT_LIMIT = 4000;
const BASE64_RUN = 800; // strip contiguous base64 runs at least this long (screenshots, data URIs)

function sha256(text) {
  return crypto.createHash("sha256").update(String(text ?? "")).digest("hex").slice(0, 16);
}

// R3: replace binary / base64 payloads (data: URIs, long base64 runs) with a compact marker,
// so a single screenshot block does not blow the transcript into un-chunkable size.
function stripBinary(text) {
  let s = String(text ?? "");
  s = s.replace(/data:([\w.+-]+\/[\w.+-]+)?;base64,[A-Za-z0-9+/=\s]{200,}/g,
    (m, mime) => `[binary omitted: ~${m.length} bytes${mime ? `, ${mime}` : ""}]`);
  s = s.replace(new RegExp(`[A-Za-z0-9+/]{${BASE64_RUN},}={0,2}`, "g"),
    (m) => `[base64 omitted: ~${m.length} bytes]`);
  return s;
}
// Where packets go without --out (the PreCompact hook gives none, so this is the one place it's decided). The folder is
// created owner-only by writeOutputs:
// openrig-home rule (the one copy every file holds unchanged: openrig-core hooks/scripts/openrig-home.cjs; a test compares them)
function userHomeOf(env = process.env, platform = process.platform) {
  const home = typeof env.HOME === "string" && env.HOME.trim() !== "" ? env.HOME
    : platform === "win32" && typeof env.USERPROFILE === "string" && env.USERPROFILE.trim() !== "" ? env.USERPROFILE : "";
  if (home) return home;
  try { return os.userInfo().homedir || ""; } catch { return ""; }
}
function openrigHomeOf(env = process.env, platform = process.platform) {
  for (const key of ["OPENRIG_HOME", "RIGGED_HOME"]) {
    const value = env[key];
    if (typeof value === "string" && value.trim() !== "") return value;
  }
  return path.join(userHomeOf(env, platform), ".openrig");
}
// end openrig-home rule

// 1. OPENRIG_COMPACTION_OUT_ROOT, the seat's explicit root;
// 2. OPENRIG_COMPACTION_PACKET_ROOT, the daemon's root, except a home-default value, even if explicitly configured;
// 3. the launch project's ignored .openrig/compaction/packets, readable with Claude's working-directory read block;
// 4. the OpenRig home's packet folder when the project is unavailable. Older pending packets keep their recorded paths.
function defaultOutRoot(env = process.env) {
  if (env.OPENRIG_COMPACTION_OUT_ROOT) return env.OPENRIG_COMPACTION_OUT_ROOT;
  const daemon = daemonOutRoot(env);
  if (daemon) return daemon;
  if (!projectStorage && (env.OPENRIG_SEAT_PROJECT_DIR || env.CLAUDE_PROJECT_DIR)) {
    process.stderr.write("Launch-project packet selection is unavailable in this single-script copy; using the OpenRig home fallback. Copy the full skill folder or use --out to select project storage.\n");
  }
  return launchProjectPackets(env) ?? homeOutRoot(env);
}

function homeOutRoot(env = process.env) {
  return path.join(openrigHomeOf(env), "run", "compaction-restore");
}

function daemonOutRoot(env = process.env) {
  const root = env.OPENRIG_COMPACTION_PACKET_ROOT;
  // Before project-local storage, every granted launch carried the home default here, including still-running seats.
  // An explicit daemon value equal to that default is indistinguishable and is ignored too.
  return root && path.isAbsolute(root) && path.resolve(root) !== path.resolve(homeOutRoot(env)) ? root : null;
}

function launchProjectPackets(env) {
  return projectStorage?.projectCompactionDir(projectStorage.launchProject(env), { packets: true }) ?? null;
}

function parseArgs(argv) {
  const args = {
    jsonl: null,
    out: null,
    cwd: process.cwd(),
    json: false,
    tailBytes: 0,
    untilByte: null,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--jsonl") args.jsonl = argv[++i];
    else if (arg === "--out") args.out = argv[++i];
    else if (arg === "--tail-bytes") {
      args.tailBytes = Number(argv[++i]);
      if (!Number.isInteger(args.tailBytes) || args.tailBytes <= 0) throw new Error("--tail-bytes needs a whole number of bytes");
    }
    else if (arg === "--cwd") args.cwd = argv[++i];
    else if (arg === "--json") args.json = true;
    // Read only the first N bytes: the transcript as it was when the PreCompact hook ran, before compaction appends to it.
    else if (arg === "--until-byte") args.untilByte = Number(argv[++i]);
    else if (!arg.startsWith("-") && !args.jsonl) args.jsonl = arg;
    else throw new Error(`unknown argument: ${arg}`);
  }

  return args;
}

// The transcript is read a line at a time: a long-lived seat's JSONL runs to gigabytes, past the longest string Node can
// make (about 512 MB), so the whole file is never read into one string.
// From a byte offset (a tail packet), the stream starts one byte early and drops its first line: that's the rest of the
// line the cut fell in, or empty when the cut falls at a line start. It ends at the size recorded when the tail was
// chosen, so lines appended while it reads stay out of the packet and out of the range its coverage line names.
async function* readJsonLines(file, start = 0, untilByte = null) {
  if (untilByte === 0) return; // an explicit bound of 0 is an empty prefix; an absent one reads the whole file
  const bounded = Number.isInteger(untilByte) && untilByte > 0 ? { end: untilByte - 1 } : {};
  const range = start ? { start: start - 1, ...bounded } : bounded;
  const lines = createInterface({ input: fs.createReadStream(file, { encoding: "utf8", ...range }), crlfDelay: Infinity });
  let index = 0;
  let skip = start > 0;
  for await (const line of lines) {
    if (skip) {
      skip = false;
      continue;
    }
    if (!line) continue;
    index += 1;
    let record;
    try {
      record = JSON.parse(line);
    } catch (error) {
      record = { type: "parse-error", line: index, error: String(error), raw: line };
    }
    yield record;
  }
}

class PacketOutputError extends Error {
  constructor(cause) { super(cause.message, { cause }); }
}

// Only output failures may choose another destination; transcript/input failures retain their ordinary failure path.
function packetOutput(write) {
  try { return write(); }
  catch (error) { throw new PacketOutputError(error); }
}

function removePartial(directory) {
  try { fs.rmSync(directory, { recursive: true, force: true }); }
  catch (error) { throw new Error(`Could not clean partial packet at ${directory}: ${error.message}`, { cause: error }); }
}

// The reconstructed transcript and narrative go to their files as they're built, joined with newlines as before, so
// neither becomes one string either. close() returns the text's length, which sizes the read budget. writeFileSync on
// the descriptor appends at its position and retries until every byte is written; one writeSync can write fewer.
function createTextSink(file) {
  const fd = packetOutput(() => fs.openSync(file, "w"));
  let closed = false;
  const dispose = () => { if (!closed) { fs.closeSync(fd); closed = true; } };
  let count = 0;
  let length = 0;
  return {
    push(text) {
      packetOutput(() => fs.writeFileSync(fd, count ? `\n${text}` : text));
      length += text.length + (count ? 1 : 0);
      count += 1;
    },
    close(placeholder) {
      try { if (!count) packetOutput(() => fs.writeFileSync(fd, placeholder)); }
      finally { dispose(); }
      return length;
    },
    dispose,
  };
}

function findLatestJsonl(cwd) {
  const projectsRoot = path.join(os.homedir(), ".claude", "projects");
  if (!fs.existsSync(projectsRoot)) return null;

  const encoded = cwd ? cwd.replaceAll("/", "-") : null;
  const candidates = [];
  const roots = [];

  if (encoded) {
    const exact = path.join(projectsRoot, encoded);
    if (fs.existsSync(exact)) roots.push(exact);
  }
  roots.push(projectsRoot);

  for (const root of roots) {
    const result = spawnSync("find", [root, "-name", "*.jsonl", "-maxdepth", root === projectsRoot ? "4" : "2"], {
      encoding: "utf8",
    });
    if (result.status !== 0 && !result.stdout) continue;
    for (const file of result.stdout.split(/\r?\n/).filter(Boolean)) {
      try {
        const stat = fs.statSync(file);
        candidates.push({ file, mtimeMs: stat.mtimeMs });
      } catch {
        // Ignore raced/deleted transcript files.
      }
    }
    if (candidates.length) break;
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0]?.file ?? null;
}

function stringifyContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (typeof block === "string") return block;
        if (block?.type === "text") return block.text ?? "";
        if (block?.type === "image") return `[image omitted: ${block.source?.media_type ?? "image"}]`;
        if (block?.type === "tool_use") return `[tool_use:${block.name}] ${JSON.stringify(block.input ?? {})}`;
        if (block?.type === "tool_result") return `[tool_result] ${truncate(stripBinary(stringifyContent(block.content)), TEXT_LIMIT)}`;
        return JSON.stringify(block);
      })
      .join("\n");
  }
  if (content == null) return "";
  return JSON.stringify(content);
}

function truncate(text, max) {
  const s = String(text ?? "");
  if (s.length <= max) return s;
  return `${s.slice(0, max)}\n[...truncated ${s.length - max} chars...]`;
}

function walkStrings(value, acc = []) {
  if (typeof value === "string") acc.push(value);
  else if (Array.isArray(value)) value.forEach((item) => walkStrings(item, acc));
  else if (value && typeof value === "object") Object.values(value).forEach((item) => walkStrings(item, acc));
  return acc;
}

function normalizeFile(candidate, cwd) {
  let file = candidate.trim().replace(/[),.;:'"`\]\}>]+$/g, "").replace(/^[('"`<\[]+/g, "");
  if (!file || file.includes("\n")) return null;
  if (/\.(?:md|mdx|txt|json|jsonl|yaml|yml|toml|ts|tsx|js|jsx|mjs|cjs|py|sh|rs|go|sql|css|scss|html|xml|svg|csv|log|lock)\//i.test(file)) return null;
  if (file.startsWith("~")) file = path.join(os.homedir(), file.slice(1));
  let normalized = null;
  if (file.startsWith("/")) normalized = path.normalize(file);
  else if (file.startsWith("./") || file.startsWith("../")) normalized = path.normalize(path.resolve(cwd, file));
  else if (/^[A-Za-z0-9_@.+-][A-Za-z0-9_@.+/\-:]*\.[A-Za-z0-9]+$/.test(file)) {
    normalized = path.normalize(path.resolve(cwd, file));
  } else if (/^(CLAUDE|AGENTS|README|DESIGN|CULTURE|MEMORY)\.md$/.test(file)) {
    normalized = path.normalize(path.resolve(cwd, file));
  }

  if (!normalized) return null;
  try {
    if (fs.existsSync(normalized) && fs.statSync(normalized).isDirectory()) return null;
  } catch {
    // Keep the candidate if stat races; the restore agent can decide.
  }
  return normalized;
}

function extractPaths(text, cwd) {
  const paths = new Set();
  const s = String(text ?? "");
  const absolute = /(?:^|[\s"'(<\[])(\/(?:Users|private|tmp|var|opt|Volumes)\/[^\s"'()\]<>]+)/g;
  const relative = /(?:^|[\s"'(<\[])((?:\.{1,2}\/)?[A-Za-z0-9_@.+-][A-Za-z0-9_@.+/\-:]*\.(?:md|mdx|txt|json|jsonl|yaml|yml|toml|ts|tsx|js|jsx|mjs|cjs|py|sh|rs|go|sql|css|scss|html|xml|svg|csv|log|lock))(?:$|[\s"')>\],.;:])/g;
  const namedMarkdown = /(?:^|[\s"'(<\[])((?:CLAUDE|AGENTS|README|DESIGN|CULTURE|MEMORY)\.md)(?:$|[\s"')>\],.;:])/g;

  for (const regex of [absolute, relative, namedMarkdown]) {
    let match;
    while ((match = regex.exec(s)) !== null) {
      const normalized = normalizeFile(match[1], cwd);
      if (normalized) paths.add(normalized);
    }
  }
  return [...paths];
}

function createRegistry() {
  const files = new Map();
  let sequence = 0;

  return {
    add(file, kind, source) {
      if (!file) return;
      const existing = files.get(file) ?? {
        path: file,
        kinds: {},
        sources: new Set(),
        firstSeen: sequence,
        lastSeen: sequence,
      };
      existing.kinds[kind] = (existing.kinds[kind] ?? 0) + 1;
      existing.sources.add(source);
      existing.lastSeen = sequence;
      files.set(file, existing);
    },
    tick() {
      sequence += 1;
    },
    values() {
      return [...files.values()].map((entry) => ({
        ...entry,
        sources: [...entry.sources].slice(0, 8),
      }));
    },
  };
}

function toolKind(name, input) {
  if (["Write", "Edit", "MultiEdit", "NotebookEdit"].includes(name)) return "written";
  if (name === "Read") return "read";
  if (["Grep", "Glob", "LS"].includes(name)) return "discovered";
  if (name === "Bash") {
    const command = input?.command ?? "";
    if (/\b(apply_patch|tee|touch|mkdir|mv|cp|rm)\b|(^|[^>])>{1,2}[^>]/.test(command)) return "shell-write";
    return "shell-mentioned";
  }
  return "mentioned";
}

function scoreFile(entry) {
  const ext = path.extname(entry.path).toLowerCase();
  let score = 0;
  if (entry.kinds.written) score += 40;
  if (entry.kinds["shell-write"]) score += 30;
  if (entry.kinds["file-history"]) score += 35;
  if (ext === ".md" || ext === ".mdx") score += 20;
  if (entry.kinds.read) score += 10;
  if (entry.kinds.discovered) score += 4;
  if (/\/docs\/as-built\//.test(entry.path)) score += 25;
  if (/(codemap|architecture|CLAUDE|AGENTS|README|DESIGN|CULTURE|session\.log|queue\.md)/i.test(entry.path)) score += 15;
  score += Math.min(10, Object.values(entry.kinds).reduce((a, b) => a + b, 0));
  return score;
}

function discoverDocs(cwd) {
  const candidates = [
    "CLAUDE.md",
    "AGENTS.md",
    "README.md",
    "docs/as-built",
    "docs",
  ];
  const docs = new Set();

  for (const candidate of candidates) {
    const full = path.resolve(cwd, candidate);
    if (!fs.existsSync(full)) continue;
    const stat = fs.statSync(full);
    if (stat.isFile()) docs.add(full);
    if (stat.isDirectory()) {
      const result = spawnSync("find", [full, "-maxdepth", candidate === "docs" ? "2" : "1", "-type", "f", "-name", "*.md"], {
        encoding: "utf8",
      });
      for (const file of result.stdout.split(/\r?\n/).filter(Boolean)) {
        if (/as-built|codemap|architecture|README|overview/i.test(file)) docs.add(path.normalize(file));
      }
    }
  }

  return [...docs].sort();
}

async function analyze(jsonlPath, cwd, staging, start = 0, untilByte = null) {
  const registry = createRegistry();
  const transcript = createTextSink(path.join(staging, "transcript.txt"));
  let narrative;
  try {
    narrative = createTextSink(path.join(staging, "transcript-narrative.txt")); // R4: message-turns only (assistant/user text), no tool bodies
    const readTargets = new Map(); // R1: tool_use_id -> file_path for Read calls
    const cwdCounts = new Map();
    let sessionId = null;
    let records = 0;
    let firstTimestamp = null;

    for await (const record of readJsonLines(jsonlPath, start, untilByte)) {
      records += 1;
      if (!firstTimestamp && typeof record.timestamp === "string") firstTimestamp = record.timestamp;
      registry.tick();
      if (record.sessionId || record.session_id) sessionId = record.sessionId ?? record.session_id;
      if (record.cwd) {
        cwdCounts.set(record.cwd, (cwdCounts.get(record.cwd) ?? 0) + 1);
        cwd = record.cwd;
      }

      if (record.type === "file-history-snapshot") {
        const backups = record.snapshot?.trackedFileBackups ?? {};
        for (const file of Object.keys(backups)) registry.add(path.normalize(file), "file-history", "file-history-snapshot");
      }

      const message = record.message;
      if (!message) continue;
      const role = message.role ?? record.type ?? "unknown";
      const content = message.content;

      if (typeof content === "string") {
        transcript.push(`\n## ${role}\n\n${content}`);
        narrative.push(`\n## ${role}\n\n${content}`);
        for (const file of extractPaths(content, cwd)) registry.add(file, "mentioned", `${role}:text`);
        continue;
      }

      if (!Array.isArray(content)) continue;
      const parts = [];
      const narrativeParts = [];
      for (const block of content) {
        if (block?.type === "text") {
          parts.push(block.text ?? "");
          narrativeParts.push(block.text ?? "");
          for (const file of extractPaths(block.text ?? "", cwd)) registry.add(file, "mentioned", `${role}:text`);
        } else if (block?.type === "tool_use") {
          const name = block.name ?? "unknown";
          const input = block.input ?? {};
          parts.push(`\n[tool_use:${name}]\n${JSON.stringify(input, null, 2)}`);
          if (name === "Read" && block.id && (input.file_path || input.path)) {
            readTargets.set(block.id, input.file_path || input.path);
          }
          const kind = toolKind(name, input);
          if (input.file_path) registry.add(normalizeFile(input.file_path, cwd), kind, `tool:${name}:file_path`);
          if (input.path) registry.add(normalizeFile(input.path, cwd), kind, `tool:${name}:path`);
          if (input.notebook_path) registry.add(normalizeFile(input.notebook_path, cwd), kind, `tool:${name}:notebook_path`);
          for (const text of walkStrings(input)) {
            for (const file of extractPaths(text, cwd)) registry.add(file, kind, `tool:${name}:input`);
          }
        } else if (block?.type === "tool_result") {
          const resultText = stripBinary(stringifyContent(block.content));
          const target = block.tool_use_id && readTargets.get(block.tool_use_id);
          if (target) {
            // R1: a Read result reproduces a whole file — emit a pointer, not the body.
            // The live file is current; this transcript copy is a snapshot that may be stale.
            const lineCount = resultText.split("\n").length;
            parts.push(`\n[tool_result: Read ${target} — ${lineCount} lines, sha256 ${sha256(resultText)} — READ THE LIVE FILE; this snapshot may be stale]`);
          } else {
            parts.push(`\n[tool_result]\n${truncate(resultText, TEXT_LIMIT)}`);
          }
          for (const file of extractPaths(resultText, cwd)) registry.add(file, "mentioned", "tool_result");
        }
      }
      if (parts.length) transcript.push(`\n## ${role}\n\n${parts.join("\n")}`);
      if (narrativeParts.some((p) => String(p).trim())) narrative.push(`\n## ${role}\n\n${narrativeParts.join("\n")}`);
    }

    const rankedFiles = registry
      .values()
      .map((entry) => ({ ...entry, score: scoreFile(entry), markdown: [".md", ".mdx"].includes(path.extname(entry.path).toLowerCase()) }))
      .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));

    const cwdRanked = [...cwdCounts.entries()].sort((a, b) => b[1] - a[1]);
    const effectiveCwd = cwdRanked[0]?.[0] ?? cwd;

    const transcriptLength = transcript.close("(no message transcript reconstructed)\n");
    const narrativeLength = narrative.close("(no narrative reconstructed)\n");
    return {
      sessionId,
      jsonlPath,
      cwd: effectiveCwd,
      records,
      transcriptTokens: Math.round(transcriptLength / 4),
      narrativeTokens: Math.round(narrativeLength / 4),
      files: rankedFiles,
      docs: discoverDocs(effectiveCwd),
      // Only a tail packet says what it covers, so a whole-session packet's summary is unchanged.
      ...(start ? { coverage: { fromByte: start, bytes: untilByte - start, firstTimestamp } } : {}),
    };
  } finally {
    try { transcript.dispose(); }
    finally { narrative?.dispose(); }
  }
}

function markdownFileList(files) {
  const lines = [];
  lines.push("# Touched Files");
  lines.push("");
  lines.push("Files are ranked for restore relevance. Markdown and written files are the first candidates to read in full.");
  lines.push("");

  const sections = [
    ["Highest-priority Markdown/state files", (f) => f.markdown && (f.kinds.written || f.kinds["shell-write"] || f.kinds["file-history"])],
    ["Other written/tracked files", (f) => !f.markdown && (f.kinds.written || f.kinds["shell-write"] || f.kinds["file-history"])],
    ["Read/discovered/mentioned files", (f) => !(f.kinds.written || f.kinds["shell-write"] || f.kinds["file-history"])],
  ];

  for (const [title, predicate] of sections) {
    const group = files.filter(predicate);
    if (!group.length) continue;
    lines.push(`## ${title}`);
    lines.push("");
    for (const file of group) {
      const kinds = Object.entries(file.kinds).map(([kind, count]) => `${kind}:${count}`).join(", ");
      lines.push(`- score ${file.score} — \`${file.path}\` — ${kinds}`);
    }
    lines.push("");
  }

  return lines.join("\n");
}

function restoreInstructions(summary, outputPaths) {
  const lines = [];
  lines.push("# Claude Compaction Restore Instructions");
  lines.push("");
  lines.push("You have just been compacted or are restoring a compacted Claude Code seat. Your mental model is compressed and unreliable.");
  lines.push("");
  lines.push(`- JSONL transcript: \`${summary.jsonlPath}\``);
  lines.push(`- Reconstructed transcript: \`${outputPaths.transcript}\` (~${summary.transcriptTokens ?? "?"} tokens — do NOT read front-to-back)`);
  lines.push(`- Narrative companion (READ THIS FIRST): \`${outputPaths.narrative}\` (~${summary.narrativeTokens ?? "?"} tokens — message turns only, no tool bodies)`);
  lines.push(`- Touched-file triage: \`${outputPaths.touchedFiles}\``);
  lines.push(`- Working directory inferred: \`${summary.cwd}\``);
  if (summary.coverage) {
    const { fromByte, bytes, firstTimestamp } = summary.coverage;
    lines.push(`- **Coverage: this packet is built from the JSONL's last ${bytes} bytes only** (from byte ${fromByte}${firstTimestamp ? `, first timed record at ${firstTimestamp}` : ""}). Earlier history is in the JSONL itself. Touched files and their counts come from this tail, and a Read whose call is before the cut has no file path. For a whole-session packet, run restore-from-jsonl.mjs without --tail-bytes.`);
  }
  lines.push("");
  lines.push("## Read budget (the restore must leave room for the work)");
  lines.push("");
  lines.push(`- The full transcript is ~${summary.transcriptTokens ?? "?"} tokens. **Reading it front-to-back can consume the window the restore exists to rebuild.**`);
  lines.push(`- Default order: read the **narrative companion first** (~${summary.narrativeTokens ?? "?"} tokens — message turns + decisions), tail-first (most recent first).`);
  lines.push("- Drop to the full transcript only for a specific question the narrative can't answer. File bodies inside tool-results are pointers now — **read the live file, not the transcript snapshot.**");
  lines.push("- Read to a budget with a stopping rule; report depth honestly (an honest PARTIAL beats a false completion). See the skill's *Required Read-Depth Audit*.");
  lines.push("");
  lines.push("## Required Sequence");
  lines.push("");
  lines.push("1. Read this file and `touched-files.md`.");
  lines.push("2. Ask yourself: which files do I recognize as important to the work and project state?");
  lines.push("3. Mark those files mentally or in a short note.");
  lines.push("4. Read every important Markdown/state/planning file in full.");
  lines.push("5. Read project root docs in full when present: `CLAUDE.md`, `AGENTS.md`, `README.md`.");
  lines.push("6. Read as-built docs and codemaps in full before product work, code review, or architecture decisions.");
  lines.push("7. State exactly: `restored from packet at <path>; resumed at step <X>`.");
  lines.push("");
  lines.push("## Documentation Candidates");
  lines.push("");
  if (summary.docs.length) {
    for (const doc of summary.docs) lines.push(`- \`${doc}\``);
  } else {
    lines.push("- No root/as-built/codemap candidates were found automatically. Search manually before resuming code/review work.");
  }
  lines.push("");
  lines.push("## Top File Candidates");
  lines.push("");
  for (const file of summary.files.slice(0, 30)) {
    lines.push(`- \`${file.path}\` — score ${file.score}`);
  }
  lines.push("");
  lines.push("Do not continue from fuzzy memory alone.");
  return lines.join("\n");
}

// A3-R3 injectable clock (slice 51-01): the packet output-dir timestamped path
// defaults to real wall-clock, but becomes deterministic when the shared hermetic
// env-var OPENRIG_TEST_CLOCK_NOW is set (an ISO instant). Empty/absent = production.
function nowIso() {
  const injected = process.env.OPENRIG_TEST_CLOCK_NOW;
  return typeof injected === "string" && injected.trim().length > 0 ? injected : new Date().toISOString();
}

function writeOutputs(summary, outRoot, staging) {
  const stamp = nowIso().replace(/[:.]/g, "-");
  // Owner-only: a packet holds an extract of the conversation.
  packetOutput(() => fs.mkdirSync(outRoot, { recursive: true, mode: 0o700 }));
  const base = packetOutput(() => fs.mkdtempSync(path.join(outRoot, `${summary.sessionId ?? "unknown-session"}-${stamp}-`)));

  const outputPaths = {
    dir: base,
    transcript: path.join(base, "transcript.txt"),
    narrative: path.join(base, "transcript-narrative.txt"),
    touchedFiles: path.join(base, "touched-files.md"),
    instructions: path.join(base, "restore-instructions.md"),
    summary: path.join(base, "restore-summary.json"),
  };

  try {
    packetOutput(() => fs.renameSync(path.join(staging, "transcript.txt"), outputPaths.transcript));
    packetOutput(() => fs.renameSync(path.join(staging, "transcript-narrative.txt"), outputPaths.narrative));
    const files = markdownFileList(summary.files), instructions = restoreInstructions(summary, outputPaths);
    const metadata = JSON.stringify({ ...summary, outputPaths }, null, 2);
    packetOutput(() => fs.writeFileSync(outputPaths.touchedFiles, files));
    packetOutput(() => fs.writeFileSync(outputPaths.instructions, instructions));
    packetOutput(() => fs.writeFileSync(outputPaths.summary, metadata));
    return outputPaths;
  } catch (error) { removePartial(base); throw error; }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cwd = path.resolve(args.cwd);
  const jsonlPath = args.jsonl ? path.resolve(args.jsonl) : findLatestJsonl(cwd);
  if (!jsonlPath) throw new Error("could not find a Claude JSONL transcript; pass one explicitly");
  if (!fs.existsSync(jsonlPath)) throw new Error(`JSONL transcript not found: ${jsonlPath}`);

  // The two text files are written while the transcript is read, before the packet's folder is named (its session id
  // comes from the transcript), so they start in a staging folder beside it. Packet readers match `<session id>-*`.
  const outRoot = path.resolve(args.out ?? defaultOutRoot());
  const fallback = path.resolve(homeOutRoot());
  const automaticProject = args.out === null && !process.env.OPENRIG_COMPACTION_OUT_ROOT && !daemonOutRoot() && outRoot !== fallback;
  // A handled stop part way still removes the staging folder: SIGTERM (the PreCompact hook's time limit) exits 143, and
  // SIGINT (a person's Ctrl-C on the manual route) exits 130. A stop that can't be handled (SIGKILL) or a failed removal
  // can still leave it.
  let staging = null;
  const removeStagingOn = (signal, code) => process.once(signal, () => {
    if (staging) removePartial(staging);
    process.exit(code);
  });
  removeStagingOn("SIGTERM", 143);
  removeStagingOn("SIGINT", 130);
  // --tail-bytes N reads only the transcript's last N bytes (the PreCompact hook asks for it on a large transcript),
  // counted back from --until-byte when one is given.
  const size = Number.isInteger(args.untilByte) && args.untilByte >= 0 ? args.untilByte : fs.statSync(jsonlPath).size;
  const start = args.tailBytes && args.tailBytes < size ? size - args.tailBytes : 0;
  async function createPacket(root) {
    // Owner-only from first creation. Each attempt closes its sinks and removes its own staging/published fragments.
    packetOutput(() => fs.mkdirSync(root, { recursive: true, mode: 0o700 }));
    staging = packetOutput(() => fs.mkdtempSync(path.join(root, ".partial-")));
    try {
      // Reuse the same transcript byte window if an automatic project output must retry at home.
      const summary = { ...await analyze(jsonlPath, cwd, staging, start, size), untilByte: size };
      return { summary, outputPaths: writeOutputs(summary, root, staging) };
    } finally {
      removePartial(staging);
      staging = null;
    }
  }
  let packet;
  try { packet = await createPacket(outRoot); }
  catch (error) {
    if (!automaticProject || !(error instanceof PacketOutputError)) throw error;
    process.stderr.write(`Project packet output failed (${error.message}); retrying in the OpenRig home at ${fallback}. Claude's read policy may block that fallback.\n`);
    packet = await createPacket(fallback);
  }
  const { summary, outputPaths } = packet;
  const result = {
    ok: true,
    jsonlPath,
    untilByte: summary.untilByte,
    outputDir: outputPaths.dir,
    transcript: outputPaths.transcript,
    narrative: outputPaths.narrative,
    transcriptTokens: summary.transcriptTokens,
    narrativeTokens: summary.narrativeTokens,
    touchedFiles: outputPaths.touchedFiles,
    instructions: outputPaths.instructions,
    fileCount: summary.files.length,
    topFiles: summary.files.slice(0, 12).map((file) => file.path),
  };

  if (args.json) console.log(JSON.stringify(result, null, 2));
  else {
    console.log(`Restore packet: ${result.outputDir}`);
    console.log(`Instructions: ${result.instructions}`);
    console.log(`Touched files: ${result.touchedFiles}`);
    console.log(`Narrative (read first): ${result.narrative} (~${result.narrativeTokens} tokens)`);
    console.log(`Transcript (drill-down): ${result.transcript} (~${result.transcriptTokens} tokens)`);
  }
}

main().catch((error) => {
  console.error(`claude-compaction-restore failed: ${error.message}`);
  process.exit(1);
});
