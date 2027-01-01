import { nativeIdFromLine } from "./native-record-identity.js";

// Coordination overhead: the share of a team's model spend that went on coordinating instead of producing.
//
// A faithful port of a published method (per-call classification of native transcripts, frozen rules): every model call
// is one unit; its weight is its cost-weighted tokens; its class comes from what its tool uses DO, and calls that only
// read, wait or think take the class of the next action in their turn (else the previous one, else the turn's trigger).
//
//   overhead = (C + O) / (P + C + O + H)
//     P production     changing files or code, building, testing, committing, deploying, delegating to a sub-agent
//     C coordination   sending messages, writing or reading the queue, reading other seats' state, replying to an agent
//     O orientation    re-reading identity, role, context or skills; restoring after compaction; restore notes and recaps
//     H human dialogue talking with a person, with no production or agent coordination
//   weight (cost) = input + 1.25 x cache-write(5 min) + 2 x cache-write(1 h) + 0.1 x cache-read + 5 x output
//
// The rules below are kept rule-for-rule identical to the reference implementation, including its quirks, so the
// same transcripts give the same shares. Change a rule only together with the reference and its validation.
//
// Privacy: this module reads transcripts but keeps only counts, kinds and timestamps. No message, command or file text
// leaves the parser.

export type CallClass = "P" | "C" | "O" | "H";
export const CALL_CLASSES: readonly CallClass[] = ["P", "C", "O", "H"];
export type TurnTrigger = "agent_handoff" | "agent_message" | "watchdog" | "system" | "subagent" | "human";
/** How scripts count: by what their content does (the default), all as production, or script writes as not production. */
export type ScriptMode = "hint" | "allprod" | "neutral";
/** Per call (the default), or the simple whole-turn rule (reported only as a sensitivity). */
export type ResolveMode = "call" | "turn";
export type WeightName = "cost" | "fresh" | "out" | "all";
export const WEIGHT_NAMES: readonly WeightName[] = ["cost", "fresh", "out", "all"];

export type ToolKind =
  | "prod" | "script_prod" | "script_msg" | "script_board" | "script_read"
  | "coord_msg" | "coord_board" | "orient" | "read" | "wait" | "scratch";
type SegKind = Exclude<ToolKind, "script_prod" | "script_msg" | "script_board" | "script_read"> | "script";

export interface CallTokens { input: number; cacheWrite: number; cacheRead: number; output: number; cacheWrite1h: number }
export interface OverheadCall { ts: string; tokens: CallTokens; kinds: Partial<Record<ToolKind, number>> }
export interface OverheadTurn { ts: string; trigger: TurnTrigger; fyi: boolean; calls: OverheadCall[] }

// ---------------------------------------------------------------- what started a turn

const FYI_RE = /no reply needed|no reply required|no action needed|no response needed|\bFYI\b|heads[- ]up|for your information|for awareness/i;
const HEADER_RE = /From:\s*(<unknown sender>|[A-Za-z0-9._-]+@[A-Za-z0-9._@-]+)\s*\n\s*To:\s*([A-Za-z0-9._@-]+)/;
const SYSTEM_PREFIXES = ["This session is being continued", "<command-name>", "<local-command", "OpenRig post-compaction",
  "Please respond to this normal user message now by restoring", "Now audit your compaction",
  "OpenRig automatic compaction preparation", "Base directory for this skill", "Caveat:",
  "OpenRig-generated identity context", "OpenRig session identity", "Operator post-restore",
  // OpenRig's own seat plumbing reaches a pi seat as plain user messages: rebuild/seat handovers, role priming, a review gate.
  "# Seat rebuild handover", "=== OpenRig seat handover", "# Role:", "Read your role file and durable campaign brief",
  "# Queue Worker — Startup Context", "[REVIEW-GATE]"];
const SUB_PREFIXES = ["Another Claude session sent a message", "<task-notification>", "The user sent a new message while you were working"];
const startsWithAny = (s: string, prefixes: readonly string[]) => prefixes.some((p) => s.startsWith(p));

export function stripWrappers(t: string): string {
  return t.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").replace(/<\/?pasted_content[^>]*>/g, "").trim();
}

/** What started a turn, from its opening input. */
export function classifyTrigger(raw: string): { trigger: TurnTrigger; fyi: boolean } {
  const t = stripWrappers(raw);
  const head = t.slice(0, 900);
  if (head.startsWith("[OpenRig watchdog") || head.startsWith("Standby wake")) return { trigger: "watchdog", fyi: false };
  // A pasted message can be wrapped by an 'Urgent (marked by ...)' or 'Recovered queue notification' line.
  const m = HEADER_RE.exec(head);
  if (m && (head.startsWith("From:") || head.startsWith("Urgent (marked by") || head.startsWith("Recovered queue") || m.index < 200)) {
    if (head.includes("Queue handoff") || head.slice(0, 500).includes("qitem-")) return { trigger: "agent_handoff", fyi: false };
    return { trigger: "agent_message", fyi: FYI_RE.test(t.slice(0, 4000)) };
  }
  if (startsWithAny(head, SUB_PREFIXES)) return { trigger: "subagent", fyi: false };
  if (startsWithAny(head, SYSTEM_PREFIXES) || (head.startsWith("[Image") && t.length < 200)) return { trigger: "system", fyi: false };
  return { trigger: "human", fyi: false };
}

// ---------------------------------------------------------------- what one shell command does

const words = (s: string) => new Set(s.split(/\s+/).filter(Boolean));
const READ_CMDS = words(`ls cat head tail grep rg egrep fgrep find wc jq date stat file echo printf pwd which whereis type sort uniq cut tr
column diff cmp shasum sha256sum md5 md5sum basename dirname realpath readlink env printenv ps df du lsof uname whoami id hostname
uptime top vm_stat sysctl netstat lsof pgrep test [ true false tree less more nl od xxd hexdump strings awk sed diffstat comm paste
join fold fmt rev tac seq yes sleep read wait ioreg pmset sw_vers mdfind mdls log nslookup dig ping host nc`);
const WAIT_CMDS = new Set(["sleep", "wait"]);
const GIT_WRITE = words(`add commit push merge rebase checkout switch stash tag cherry-pick reset restore
worktree clone pull fetch am apply mv rm init revert branch config submodule update-ref gc`);
const GIT_BRANCH_READ = /^git\s+branch\s*(-[avr]+|--list|--show-current|--contains|-vv)?\s*$/;
const GH_READ_SUB = words("view list diff checks status search browse");
const PROD_WORDS = words(`npm pnpm yarn bun npx node pytest vitest jest cargo go make tsc uv pip pip3 brew launchctl systemctl docker podman
open kill pkill killall mkdir cp mv rm touch chmod chown ln tee install tar unzip zip gzip gunzip rsync scp xcodebuild swift swiftc
tmux screen osascript defaults plutil codesign hdiutil diskutil mount umount cloudflared wrangler vercel supabase terraform kubectl
helm ansible ffmpeg magick convert sips patch apply_patch applypatch dd truncate base64 gpg openssl security`);
const SCRIPT_WORDS = words("python python3 ruby perl bash sh zsh deno lua php java");
const COORD_MSG_Q = words("create handoff handoff-and-complete update block resolve claim unclaim reply ack route forward close done");
const COORD_ORIENT = words("whoami context skill compact-plan config help version doctor recap");
const SEG_SKIP_PREFIXES = ["#", "export ", "set ", "unset ", "source ", ". ", "cd ", "pushd ", "popd ", "}", "{", "fi", "done", "then",
  "else", "do ", "while ", "for ", "if ", "until ", "case ", "esac", "function ", "local ", "trap "];
const SEG_LOOP_PREFIXES = ["while ", "until ", "for ", "if "];

const basename = (p: string) => p.slice(p.lastIndexOf("/") + 1);
const splitWs = (s: string) => s.split(/\s+/).filter(Boolean);
const stripQuotes = (s: string) => s.replace(/^["']+|["']+$/g, "");

const HD_RE = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/;

/** Drop heredoc bodies but keep the rest of the marker's line (so `cat <<'E' > f` still shows its redirect). */
export function cutHeredoc(cmd: string): string {
  const out: string[] = [];
  let delim: string | null = null;
  for (let ln of cmd.split("\n")) {
    if (delim !== null) { if (ln.trim() === delim) delim = null; continue; }
    const m = HD_RE.exec(ln);
    if (m) { delim = m[2]!; ln = ln.replace(HD_RE, ""); }
    out.push(ln);
  }
  return out.join("\n");
}

const SCRATCH_PATH = /^(\/private)?\/tmp\/|^\$\{?TMPDIR|scratchpad|(^|\/)(body|msg|message|handoff|reply|summary|draft|row|post|send|note|payload)[\w.-]*\.(txt|md|json)$|(^|\/)to-[\w.-]+\.(txt|md)$|\$[A-Z_]*(BODY|MSG|F|B|S)\b/i;

// Rules v2: orientation and scratch are decided on orientation documents and message paths only, never on source trees or code
// files (a source file named memory/store.ts or compaction-service.ts is work, and so is a source handoff.json).
const SOURCE_TREE = /(^|\/)(src|packages|lib|crates|apps?|tests?)\//;
const CODE_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|kt|swift|c|h|cc|cpp|rb|sh|sql|css|html|toml|ya?ml)$/i;
const ORIENT_PATH = /(^|\/)(RESTORE[-_]?MAP|RESTORED|RECAP|LEARNED|MEMORY|HANDOVER|PROGRESS-NOTE)[^/]*\.(md|txt|json)(\.tmp)?$|\/memory\/|\/compaction\/(preparation|restore)|\.md\.tmp$/i;

/** Where a file write goes: anything under a source tree is production; else restore/recap/memory documents (orientation, never a
 *  code file), message bodies and temp files (scratch), else production. */
export function writeTargetKind(path: string): "orient" | "scratch" | "prod" {
  if (SOURCE_TREE.test(path)) return "prod";
  if (!CODE_EXT.test(path) && ORIENT_PATH.test(path)) return "orient";
  if (SCRATCH_PATH.test(path)) return "scratch";
  return "prod";
}

// git's global options, some taking a value, before its subcommand: `git -C <dir> commit` is a commit, not a read (rules v2). Read by a
// linear scan, never a regex: the earlier one (`^git(\s+(-[Cc]\s+VALUE|--(git-dir|work-tree|namespace)(=|\s+)VALUE|--no-pager|
// --no-optional-locks|-P))+(?=\s|$)`, VALUE `"[^"]*"|'[^']*'|\S+`) was flagged by code scanning as exponential backtracking, and
// overhead reads every command line in the seats' transcripts. Same results: an option, and a value, ends at whitespace or the line's end; a quoted value
// is taken only when whitespace or the end follows its closing quote, else the value is the run of non-space characters; the strip ends
// after the last option that reads whole.
const isWs = (c: string | undefined) => c !== undefined && /\s/.test(c);
const GIT_FLAGS = ["--no-pager", "--no-optional-locks", "-P"];
const GIT_VALUED = ["--git-dir", "--work-tree", "--namespace"];

/** The end of the value starting at `i` (it ends at whitespace or the line's end), or -1 when there's none. */
function gitValueEnd(s: string, i: number): number {
  if (i >= s.length || isWs(s[i])) return -1;
  const q = s[i];
  if (q === '"' || q === "'") {
    const close = s.indexOf(q, i + 1);
    if (close >= 0 && (close + 1 === s.length || isWs(s[close + 1]))) return close + 1;
  }
  let j = i;
  while (j < s.length && !isWs(s[j])) j++;
  return j;
}

/** The end of the global option starting at `i` (and its value), ending at whitespace or the line's end, or -1. */
function gitOptionEnd(s: string, i: number): number {
  const endsHere = (j: number) => j === s.length || isWs(s[j]);
  for (const f of GIT_FLAGS) if (s.startsWith(f, i) && endsHere(i + f.length)) return i + f.length;
  if (s[i] === "-" && (s[i + 1] === "C" || s[i + 1] === "c") && isWs(s[i + 2])) {
    let j = i + 2;
    while (isWs(s[j])) j++;
    return gitValueEnd(s, j);
  }
  for (const f of GIT_VALUED) {
    if (!s.startsWith(f, i)) continue;
    let j = i + f.length;
    if (s[j] === "=") return gitValueEnd(s, j + 1);
    if (!isWs(s[j])) return -1;
    while (isWs(s[j])) j++;
    return gitValueEnd(s, j);
  }
  return -1;
}

/** `git <global options> <rest>` -> `git <rest>`; any other line unchanged. Linear in the line's length. */
export function stripGitGlobals(s: string): string {
  if (!s.startsWith("git")) return s;
  let end = -1, i = 3;
  while (isWs(s[i])) {
    let j = i;
    while (isWs(s[j])) j++;
    const k = gitOptionEnd(s, j);
    if (k < 0) break;
    end = k;
    i = k;
  }
  return end < 0 ? s : `git${s.slice(end)}`;
}

const REDIR_TARGET = /(?<![<>\d&=-])>>?\s*(?!&|\/dev\/null)([^\s;&|<>()]+)/g;
const DEVNULL_RE = /\d?>&\d|\d?>\s*\/dev\/null|&>\s*\/dev\/null/g;

function hasFileRedirect(seg: string): boolean {
  const s = seg.replace(/\d?>&\d|\d?>\s*\/dev\/null|&>\s*\/dev\/null|>\s*&\d/g, "");
  return (s.replace(/<[^>\n]*>/g, "").includes(">") && !/->|=>|>=/.test(s.replaceAll(">>", ">")))
    || (/(?<![<=-])>>?\s*[~/\w.$"']/.test(s) && !s.includes("->"));
}

function segKind(seg: string): SegKind | null {
  let s = seg.trim();
  s = s.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+)+/, "");
  s = s.replace(/^(?:time|nohup|sudo|command|exec|builtin)\s+/, "");
  s = s.replace(/^timeout\s+\d+\s+/, "");
  if (!s || startsWithAny(s, SEG_SKIP_PREFIXES)) {
    if (!startsWithAny(s, SEG_LOOP_PREFIXES)) return null;
  }
  s = stripGitGlobals(s);
  const toks = splitWs(s);
  if (toks.length === 0) return null;
  const w0 = basename(stripQuotes(toks[0]!));
  if (w0 === "rig") {
    const sub = toks[1] ?? "", sub2 = toks[2] ?? "";
    if (sub === "send" || sub === "broadcast" || (sub === "stream" && ["emit", "act", "subscribe", "unsubscribe"].includes(sub2))) return "coord_msg";
    if (sub === "queue") return COORD_MSG_Q.has(sub2) ? "coord_msg" : "coord_board";
    if (COORD_ORIENT.has(sub)) return "orient";
    return "coord_board";
  }
  if ((w0 === "ssh" || w0 === "scp" || w0 === "rsync") && /\brig\s+(send|queue|capture)/.test(s)) {
    return /\brig\s+(send|queue\s+(create|handoff|update|claim|block))/.test(s) ? "coord_msg" : "coord_board";
  }
  if (WAIT_CMDS.has(w0)) return "wait";
  if (w0 === "git") {
    const sub = toks.slice(1).find((t) => !t.startsWith("-")) ?? "";
    if (sub === "branch" && GIT_BRANCH_READ.test(s)) return "read";
    if (GIT_WRITE.has(sub)) return "prod";
    return "read";
  }
  if (w0 === "gh") {
    const sub2 = toks[2] ?? "";
    if (toks[1] === "api") {
      return /-X\s*(POST|PUT|PATCH|DELETE)|--method\s+(POST|PUT|PATCH|DELETE)|\s-f\s|\s-F\s|--field|--raw-field/.test(s) ? "prod" : "read";
    }
    return GH_READ_SUB.has(sub2) ? "read" : "prod";
  }
  if (w0 === "curl" || w0 === "wget") {
    return /-X\s*(POST|PUT|PATCH|DELETE)|\s-d\s|--data|\s-F\s|--upload-file|-T\s/.test(s) ? "prod" : "read";
  }
  if (w0 === "sed" && /\s-[a-zA-Z]*i/.test(s)) return "prod";
  if (w0 === "perl" && /\s-[a-zA-Z]*i/.test(s)) return "prod";
  if (hasFileRedirect(s)) {
    const targets = [...s.replace(DEVNULL_RE, "").matchAll(REDIR_TARGET)].map((m) => stripQuotes(m[1]!));
    const kinds = targets.length ? targets.map(writeTargetKind) : ["prod"];
    return kinds.includes("prod") ? "prod" : kinds.includes("orient") ? "orient" : "scratch";
  }
  if (SCRIPT_WORDS.has(w0)) return "script";
  if (PROD_WORDS.has(w0)) return "prod";
  if (READ_CMDS.has(w0)) return "read";
  return "script";
}

const RIG_MSG_RE = /\brig\s+(send|broadcast|queue\s+(create|handoff|handoff-and-complete|update|claim|block|resolve|unclaim)|stream\s+emit)/;
const RIG_BOARD_RE = /\brig\s+(queue|capture|seat|stream|watchdog|ps|status|view|health|parked|network|telemetry|events|usage|provider)\b|qitem-|\/api\/queue|queue_items|outbox|queue_transitions|watchdog_history/;
const WRITE_RE = new RegExp(String.raw`open\([^)]*,\s*['"][wa]b?\+?['"]|write_text|write_bytes|\.write\(|shutil\.|os\.(replace|rename|remove|unlink|makedirs)|git(\s+-[Cc]\s+\S+)*\s+(commit|push|add|merge|checkout|rebase)`
  + String.raw`|sed\s+-i|tee\s|json\.dump\(|rm\s+-|\bmv\s|\bcp\s|launchctl|systemctl|docker|podman|\bnpm\s|pytest|vitest|kill\s|os\.system|subprocess\.(run|call|Popen)\(\s*\[?\s*['"](git|npm|node|launchctl|kill|rm|mv|cp|ssh)`
  + String.raw`|curl\s+[^\n]*(-X\s*(POST|PUT|PATCH|DELETE)|\s-d\s)|(^|[\s;|&])\d?>>?\s*[~/\w.$"']`, "m");
const READ_NAME_RE = /check|status|show|list|read|report|audit|scan|probe|inspect|verify|diff|count|stat|get|dump|summar|analy|query|find|search|grep|print|view|tail|watch|poll|monitor|measure/i;

/** Resolve an ambiguous script or command by its content (only the resulting kind is kept, never the text). */
function scriptKind(cmd0: string): ToolKind {
  const cmd = cmd0.replace(/['"]\s*,\s*['"]/g, " "); // subprocess list form ['rig','queue',...] -> rig queue ...
  if (!cmd.trim().includes("\n") && !/\s-[ce]\s|<</.test(cmd)) { // a script FILE we cannot see: judge by its name
    const w = splitWs(cmd);
    const f = w.length && SCRIPT_WORDS.has(basename(w[0]!)) ? (w.slice(1).find((t) => !t.startsWith("-")) ?? w[0]!) : (w[0] ?? "");
    if (!RIG_MSG_RE.test(cmd) && !RIG_BOARD_RE.test(cmd)) return READ_NAME_RE.test(basename(f)) ? "script_read" : "script_prod";
  }
  if (RIG_MSG_RE.test(cmd)) return "script_msg";
  if (WRITE_RE.test(cmd.replace(DEVNULL_RE, ""))) return "script_prod";
  if (RIG_BOARD_RE.test(cmd)) return "script_board";
  return "script_read";
}

/** The kinds of one shell command line (compound commands split; pipes keep the first stage, a trailing tee is a write). */
export function bashKinds(cmd: string): ToolKind[] {
  const head = cutHeredoc(cmd);
  const kinds: SegKind[] = [];
  for (const seg of head.split(/\s*(?:&&|\|\||;|\n)\s*/)) {
    const stages = seg.split(/\s\|\s/);
    let k = segKind(stages[0]!);
    if (stages.slice(1).some((st) => /^\s*tee\b/.test(st))) k = "prod";
    if (k) kinds.push(k);
  }
  if (head !== cmd && kinds.length === 0) kinds.push("script");
  return kinds.map((k) => (k === "script" ? scriptKind(cmd) : k));
}

const READ_TOOLS = new Set(["Read", "Grep", "Glob", "LS", "WebFetch", "WebSearch", "ToolSearch", "TaskOutput", "BashOutput", "ReadMcpResourceTool", "ListMcpResourcesTool"]);
const MSG_TOOLS = new Set(["SendMessage", "AskUserQuestion", "PushNotification", "SendToProject", "SendToProjectContext"]);
const PROD_TOOLS = new Set(["Agent", "Task", "Workflow", "EnterWorktree", "ExitWorktree"]);
const WAIT_TOOLS = new Set(["TaskStop", "Monitor", "ScheduleWakeup", "CronCreate", "CronDelete", "CronList", "TodoWrite", "TaskCreate", "TaskUpdate", "EnterPlanMode", "ExitPlanMode", "EndConversation", "SendFeedback"]);

/** The kinds of one Claude Code tool_use block. */
export function toolKinds(name: string, input: unknown): ToolKind[] {
  const inp = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  if (name === "Bash") return bashKinds(typeof inp.command === "string" ? inp.command : "");
  if (name === "Edit" || name === "Write" || name === "NotebookEdit" || name === "MultiEdit") {
    return [writeTargetKind(String(inp.file_path || inp.notebook_path || ""))];
  }
  if (name === "Artifact") return ["prod"];
  if (READ_TOOLS.has(name)) return ["read"];
  if (name === "Skill") return ["orient"];
  if (MSG_TOOLS.has(name)) return ["coord_msg"];
  if (name === "ListAgents") return ["coord_board"];
  if (PROD_TOOLS.has(name)) return ["prod"];
  if (WAIT_TOOLS.has(name)) return ["wait"];
  if (name.startsWith("mcp__")) return /(create|update|publish|write|delete|send|post|set_|upload|edit|run_script|launch)/.test(name) ? ["prod"] : ["read"];
  return ["script_read"];
}

function countKinds(target: Partial<Record<ToolKind, number>>, kinds: readonly ToolKind[]) {
  for (const k of kinds) target[k] = (target[k] ?? 0) + 1;
}

// ---------------------------------------------------------------- pi (senpi JSONL): what one tool call does

const PI_BASH_TEMPLATE_RE = /\$`((?:[^`\\]|\\.)*)`/g; // a Bun.$`...` template literal carries the shell line verbatim
const PI_BASH_CALL_RE = /tool\.bash\(\s*\{[^{}]*?['"]?command['"]?\s*:\s*('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")/g;
const PI_WRITE_CALL_RE = /tool\.(?:write|edit)\(\s*('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")/g;
const PI_TOOL_REF_RE = /\btool\.(read|bash_output|task_output|lsp_diagnostics|webfetch|tool_search|tool_schema|bash_input|task_send|ask_user_question|task|memory|todo|kill_bash|create_goal|monitor)\b/g;

/** The kinds of one pi toolCall block. Pi names its tools in lower case (senpi prefixes some with `tool.`); write and edit
 *  address their target with `path`, and `eval` — senpi's code mode, most of a pi seat's calls — carries the commands in its
 *  code, so its kinds are read out of that code the same way a Bash command's are. */
export function piToolKinds(name: string, args: unknown): ToolKind[] {
  const n = name.startsWith("tool.") ? name.slice("tool.".length) : name;
  const inp = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
  if (n === "bash") return bashKinds(typeof inp.command === "string" ? inp.command : "");
  // Typing into a live shell is the command being typed; steering it with keys is waiting on it.
  if (n === "bash_input") return typeof inp.input === "string" && inp.input.trim() !== "" ? bashKinds(inp.input) : ["wait"];
  if (n === "write" || n === "edit") return [writeTargetKind(String(inp.path || ""))];
  if (n === "eval") return evalKinds(typeof inp.code === "string" ? inp.code : "");
  if (n === "task_send" || n === "ask_user_question") return ["coord_msg"];
  if (n === "task") return ["prod"];
  if (n === "memory") return ["orient"];
  if (["read", "bash_output", "task_output", "lsp_diagnostics", "webfetch", "tool_search", "tool_schema"].includes(n)) return ["read"];
  if (["todo", "kill_bash", "create_goal", "monitor"].includes(n)) return ["wait"];
  return ["script_read"];
}

/** The kinds of one pi `eval` call, read from the code it carries: shell commands (Bun.$ templates, tool.bash calls) by
 *  bashKinds; direct tool.<name> calls by the tool map; a write's or edit's target path by where it points. Code naming
 *  none of these is judged by what its content does, and otherwise it read. */
export function evalKinds(code: string): ToolKind[] {
  const kinds: ToolKind[] = [];
  for (const m of code.matchAll(PI_BASH_TEMPLATE_RE)) kinds.push(...bashKinds(m[1]!));
  for (const m of code.matchAll(PI_BASH_CALL_RE)) {
    const raw = m[1]!;
    let cmd: string;
    if (raw[0] === "'") cmd = raw.slice(1, -1);
    else { try { cmd = JSON.parse(raw) as string; } catch { cmd = raw.slice(1, -1); } }
    kinds.push(...bashKinds(String(cmd)));
  }
  for (const m of code.matchAll(PI_WRITE_CALL_RE)) {
    const raw = m[1]!;
    let p: string;
    if (raw[0] === "'") p = raw.slice(1, -1);
    else { try { p = JSON.parse(raw) as string; } catch { p = raw.slice(1, -1); } }
    kinds.push(writeTargetKind(p));
  }
  for (const m of code.matchAll(PI_TOOL_REF_RE)) kinds.push(...piToolKinds(`tool.${m[1]!}`, {}));
  if (kinds.length) return kinds;
  // Not a shell name-judgment (eval code opens with `const`, `await`, ...): what the text does decides.
  if (RIG_MSG_RE.test(code)) return ["script_msg"];
  if (WRITE_RE.test(code.replace(DEVNULL_RE, ""))) return ["script_prod"];
  if (RIG_BOARD_RE.test(code)) return ["script_board"];
  return ["script_read"];
}

// ---------------------------------------------------------------- transcript parsers (incremental: feed one line at a time)

const CLAUDE_SKIP_PREFIX = ['{"type":"api-request', '{"type":"file-history', '{"type":"data-flow', '{"type":"last-prompt"',
  '{"type":"queue-operation"', '{"type":"attachment"', '{"type":"system"', '{"type":"pr-link"',
  '{"type":"custom-title"', '{"type":"mode"', '{"type":"permission-mode"', '{"type":"session-owner"',
  '{"type":"atis-latch"', '{"type":"tools-used"', '{"type":"cost-state"', '{"type":"derived-from"'];

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {});

function claudeTokens(u: Record<string, unknown>): CallTokens {
  return { input: num(u.input_tokens), cacheWrite: num(u.cache_creation_input_tokens), cacheRead: num(u.cache_read_input_tokens),
    output: num(u.output_tokens), cacheWrite1h: num(rec(u.cache_creation).ephemeral_1h_input_tokens) };
}

export interface TranscriptParser {
  /** Feed one JSONL line (with or without its newline). Lines that don't parse are skipped. */
  feed(line: string): void;
  readonly turns: OverheadTurn[];
  /** The seat name the transcript itself recorded, when it did (Claude's agent-name line). */
  readonly agentName: string | null;
  /** The native conversation the record itself names, by the raw reader's rule (native-record-identity.ts): undefined until a line
   *  identifies it. The overhead read credits a record to a seat only when this is the conversation recorded for it. */
  readonly nativeId: string | undefined;
}

/** Claude Code transcript (one JSONL file per session). A call is one assistant API message, de-duplicated by message id. */
export function createClaudeTranscriptParser(): TranscriptParser {
  const turns: OverheadTurn[] = [];
  const calls = new Map<string, { call: OverheadCall; outTok: number }>();
  let cur: OverheadTurn | null = null;
  let agentName: string | null = null;
  let nativeId: string | undefined;
  return {
    get turns() { return turns; },
    get agentName() { return agentName; },
    get nativeId() { return nativeId; },
    feed(line: string) {
      // Every line, before any is skipped, as the raw reader reads them: the first that names the conversation does.
      if (nativeId === undefined) nativeId = nativeIdFromLine(line, "claude-code");
      if (startsWithAny(line, CLAUDE_SKIP_PREFIX)) return;
      if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"') && !line.includes('"type":"agent-name"')) return;
      let e: Record<string, unknown>;
      try { e = rec(JSON.parse(line)); } catch { return; }
      const t = e.type;
      if (t === "agent-name") { if (!agentName && typeof e.agentName === "string") agentName = e.agentName; return; }
      if (t === "user") {
        if (e.isMeta) return;
        const c = rec(e.message).content;
        if (Array.isArray(c) && c.length > 0 && c.every((b) => rec(b).type === "tool_result" && b && typeof b === "object")) return;
        const text = typeof c === "string" ? c
          : (Array.isArray(c) ? c : []).filter((b) => b && typeof b === "object" && !Array.isArray(b)).map((b) => { const x = rec(b).text; return typeof x === "string" ? x : ""; }).join(" ");
        const { trigger, fyi } = classifyTrigger(text);
        cur = { ts: typeof e.timestamp === "string" ? e.timestamp : "", trigger, fyi, calls: [] };
        turns.push(cur);
        return;
      }
      if (t === "assistant") {
        const m = rec(e.message);
        const u = rec(m.usage);
        const hasU = Object.keys(u).length > 0;
        if (cur === null) { cur = { ts: typeof e.timestamp === "string" ? e.timestamp : "", trigger: "human", fyi: false, calls: [] }; turns.push(cur); }
        const key = String((m.id || e.uuid) ?? "");
        let r = calls.get(key);
        if (!r) {
          r = { call: { ts: typeof e.timestamp === "string" ? e.timestamp : "", tokens: claudeTokens(u), kinds: {} }, outTok: num(u.output_tokens) };
          calls.set(key, r);
          cur.calls.push(r.call);
        }
        if (hasU && num(u.output_tokens) >= r.outTok) { r.call.tokens = claudeTokens(u); r.outTok = num(u.output_tokens); }
        for (const b0 of Array.isArray(m.content) ? m.content : []) {
          const b = rec(b0);
          if (b.type === "tool_use") countKinds(r.call.kinds, toolKinds(String(b.name ?? ""), b.input));
        }
      }
    },
  };
}

const CODEX_CMD_RE = /cmd\s*:\s*("(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`|'(?:[^'\\]|\\.)*')/gs;
function codexExecCmds(code: string): string[] {
  const out: string[] = [];
  for (const m of code.matchAll(CODEX_CMD_RE)) {
    const raw = m[1]!;
    if (raw[0] === '"') { try { const v = JSON.parse(raw); out.push(typeof v === "string" ? v : raw.slice(1, -1)); } catch { out.push(raw.slice(1, -1)); } }
    else out.push(raw.slice(1, -1));
  }
  return out;
}

// Rules v2.1: a Codex shell call is read by its command, the same way as a Claude Bash command.
const CODEX_SHELL_NAMES = new Set(["exec_command", "shell", "shell_command", "container.exec", "local_shell"]);
/** Python's shlex.quote for an argument that holds whitespace (the reference joins an argument list this way). */
const shQuote = (x: string) => `'${x.replaceAll("'", `'"'"'`)}'`;
/** The command of a Codex shell call: {"cmd": "..."} or {"command": "..." | ["bash", "-lc", "..."]}, as JSON text or an object. */
export function codexShellCommand(args: unknown): string {
  let a: unknown;
  try { a = typeof args === "string" ? JSON.parse(args) : (args ?? {}); } catch { return ""; }
  if (!a || typeof a !== "object" || Array.isArray(a)) return "";
  const o = a as Record<string, unknown>;
  const c = o.cmd || o.command || "";
  if (Array.isArray(c)) {
    const xs = c.map((x) => String(x));
    if (xs.length >= 3 && ["bash", "sh", "zsh"].includes(basename(xs[0]!)) && xs[1]!.startsWith("-") && xs[1]!.includes("c")) return xs[2]!;
    return xs.map((x) => (/\s/.test(x) ? shQuote(x) : x)).join(" ");
  }
  return String(c);
}

function codexItemKinds(p: Record<string, unknown>): ToolKind[] {
  const t = p.type, name = String(p.name ?? "");
  if (t === "local_shell_call" || (t === "function_call" && CODEX_SHELL_NAMES.has(name))) {
    const cmd = codexShellCommand(t === "local_shell_call" ? p.action : p.arguments);
    const ks = cmd ? bashKinds(cmd) : [];
    return ks.length ? ks : ["script_read"];
  }
  if (t === "custom_tool_call") {
    if (name === "exec") {
      const ks: ToolKind[] = [];
      for (const c of codexExecCmds(typeof p.input === "string" ? p.input : "")) ks.push(...bashKinds(c));
      return ks.length ? ks : ["script_read"];
    }
    if (name === "apply_patch") return ["prod"];
    return ["script_read"];
  }
  if (t === "function_call") {
    if (name === "wait" || name === "sleep" || name === "close_agent") return ["wait"];
    if (name === "spawn_agent") return ["prod"];
    if (["followup_task", "send_message", "request_user_input_async", "request_user_input"].includes(name)) return ["coord_msg"];
    if (name === "list_agents") return ["coord_board"];
    return ["script_read"];
  }
  return [];
}

const CODEX_CONTEXT_PREFIXES = ["<environment_context>", "<user_instructions>", "<world_state", "<permissions"];

/** Codex rollout. A token_count event closes one model call; the tool calls issued in that call sit just before it. */
export function createCodexRolloutParser(): TranscriptParser {
  const turns: OverheadTurn[] = [];
  let cur: OverheadTurn | null = null;
  let pending: ToolKind[] = [];
  let lastTotal: unknown = undefined;
  let nativeId: string | undefined;
  return {
    get turns() { return turns; },
    get agentName() { return null; },
    get nativeId() { return nativeId; },
    feed(line: string) {
      // The rollout's first line is its session_meta, which names the conversation (the raw reader's rule).
      if (nativeId === undefined) nativeId = nativeIdFromLine(line, "codex");
      if (!line.startsWith("{")) return;
      let e: Record<string, unknown>;
      try { e = rec(JSON.parse(line)); } catch { return; }
      const t = e.type, p = rec(e.payload), pt = p.type;
      const ts = typeof e.timestamp === "string" ? e.timestamp : "";
      if (t === "session_meta") return;
      if (t === "response_item" && pt === "message" && p.role === "user") {
        const text = (Array.isArray(p.content) ? p.content : []).filter((c) => c && typeof c === "object").map((c) => { const x = rec(c).text; return typeof x === "string" ? x : ""; }).join(" ");
        if (startsWithAny(text, CODEX_CONTEXT_PREFIXES)) return;
        const { trigger, fyi } = classifyTrigger(text);
        cur = { ts, trigger, fyi, calls: [] };
        turns.push(cur);
        pending = [];
        return;
      }
      if (t === "response_item" && (pt === "custom_tool_call" || pt === "function_call" || pt === "local_shell_call")) { pending.push(...codexItemKinds(p)); return; }
      if (t === "event_msg" && pt === "token_count") {
        const info = rec(p.info), lu = rec(info.last_token_usage), tot = rec(info.total_token_usage).total_tokens;
        if (Object.keys(lu).length === 0 || tot === undefined || tot === null || tot === lastTotal) return;
        lastTotal = tot;
        if (cur === null) { cur = { ts, trigger: "human", fyi: false, calls: [] }; turns.push(cur); }
        const inp = num(lu.input_tokens), cr = num(lu.cached_input_tokens);
        const kinds: Partial<Record<ToolKind, number>> = {};
        countKinds(kinds, pending);
        cur.calls.push({ ts, tokens: { input: Math.max(inp - cr, 0), cacheWrite: num(lu.cache_write_input_tokens), cacheRead: cr, output: num(lu.output_tokens), cacheWrite1h: 0 }, kinds });
        pending = [];
      }
    },
  };
}

function piTokens(u: Record<string, unknown>): CallTokens {
  return { input: num(u.input), cacheWrite: num(u.cacheWrite), cacheRead: num(u.cacheRead), output: num(u.output), cacheWrite1h: num(u.cacheWrite1h) };
}

/** Pi transcript (senpi JSONL, session format v3: every entry is {type, id, parentId, timestamp}; the first line is the
 *  session header). A turn is a user message; a call is one assistant message entry — counted also when it aborted or
 *  errored with no usage, which Pi persists and the seat did spend. A fork header (parentSession) marks copied history:
 *  entries stamped at or before the fork's creation are the parent's, never the fork's own spend (the same millisecond
 *  decides nothing by itself, so it stays out too, as the usage-facts reader leaves its ambiguous origin out). Injected
 *  context (custom_message/custom/session_info/model_change), compaction, tool results and standalone usage entries are
 *  neither turns nor calls. */
export function createPiTranscriptParser(): TranscriptParser {
  const turns: OverheadTurn[] = [];
  const calls = new Map<string, { call: OverheadCall; outTok: number }>();
  let cur: OverheadTurn | null = null;
  let nativeId: string | undefined;
  let forkCreated: string | null = null;
  return {
    get turns() { return turns; },
    get agentName() { return null; },
    get nativeId() { return nativeId; },
    feed(line: string) {
      // Every line, before any is skipped, as the raw reader reads them: a pi file's first line is its session header.
      if (nativeId === undefined) nativeId = nativeIdFromLine(line, "pi");
      let e: Record<string, unknown>;
      try { e = rec(JSON.parse(line)); } catch { return; }
      if (e.type === "session") {
        if (typeof e.parentSession === "string" && e.parentSession !== "" && typeof e.timestamp === "string" && !Number.isNaN(Date.parse(e.timestamp)))
          forkCreated = e.timestamp;
        return;
      }
      if (e.type !== "message") return;
      const m = rec(e.message);
      const ts = typeof e.timestamp === "string" ? e.timestamp : "";
      if (forkCreated !== null) {
        const at = ms(ts), created = ms(forkCreated);
        if (Number.isFinite(at) && Number.isFinite(created) && at <= created) return;
      }
      if (m.role === "user") {
        const text = typeof m.content === "string" ? m.content
          : (Array.isArray(m.content) ? m.content : []).filter((b) => b && typeof b === "object" && !Array.isArray(b))
            .map((b) => { const x = rec(b).text; return typeof x === "string" ? x : ""; }).join(" ");
        const { trigger, fyi } = classifyTrigger(text);
        cur = { ts, trigger, fyi, calls: [] };
        turns.push(cur);
        return;
      }
      if (m.role === "assistant") {
        const u = rec(m.usage);
        if (cur === null) { cur = { ts, trigger: "human", fyi: false, calls: [] }; turns.push(cur); }
        const key = typeof m.responseId === "string" && m.responseId !== "" ? m.responseId : String(e.id ?? "");
        let r = calls.get(key);
        if (!r) {
          r = { call: { ts, tokens: piTokens(u), kinds: {} }, outTok: num(u.output) };
          calls.set(key, r);
          cur.calls.push(r.call);
        }
        if (Object.keys(u).length > 0 && num(u.output) >= r.outTok) { r.call.tokens = piTokens(u); r.outTok = num(u.output); }
        for (const b0 of Array.isArray(m.content) ? m.content : []) {
          const b = rec(b0);
          if (b.type === "toolCall") countKinds(r.call.kinds, piToolKinds(String(b.name ?? ""), b.arguments));
        }
      }
    },
  };
}

// ---------------------------------------------------------------- classes, weights and shares

export function callWeights(t: CallTokens): Record<WeightName, number> {
  const cost = t.input + 1.25 * (t.cacheWrite - t.cacheWrite1h) + 2.0 * t.cacheWrite1h + 0.1 * t.cacheRead + 5.0 * t.output;
  return { cost, fresh: t.input + t.cacheWrite + t.output, out: t.output, all: t.input + t.cacheWrite + t.cacheRead + t.output };
}

/** The class a call earns by what it does; null when it only reads, waits, thinks or writes a scratch file. */
export function ownClass(c: OverheadCall, scripts: ScriptMode = "hint"): CallClass | null {
  const k = c.kinds, n = (x: ToolKind) => k[x] ?? 0;
  let sp = n("script_prod"), sm = n("script_msg"), sb = n("script_board");
  const sr = n("script_read");
  if (scripts === "allprod") { sp = sp + sm + sb + sr; sm = 0; sb = 0; }
  if (scripts === "neutral") sp = 0;
  if (n("prod") > 0 || sp > 0) return "P";
  if (n("coord_msg") > 0 || sm > 0 || n("coord_board") > 0 || sb > 0) return "C";
  if (n("orient") > 0) return "O";
  return null;
}

const FALLBACK: Record<TurnTrigger, CallClass> = { agent_handoff: "C", agent_message: "C", watchdog: "C", subagent: "P", system: "O", human: "H" };

/** The class of every call in a turn: non-acting calls take the next action's class, else the previous one, else the trigger's. */
export function resolveTurn(turn: OverheadTurn, scripts: ScriptMode = "hint", mode: ResolveMode = "call"): CallClass[] {
  const own = turn.calls.map((c) => ownClass(c, scripts));
  if (mode === "turn") {
    const k: CallClass = own.includes("P") ? "P"
      : own.includes("C") || ["agent_handoff", "agent_message", "watchdog"].includes(turn.trigger) ? "C"
      : own.includes("O") ? "O" : FALLBACK[turn.trigger] ?? "H";
    return turn.calls.map(() => k);
  }
  const out = [...own];
  let nxt: CallClass | null = null;
  for (let i = own.length - 1; i >= 0; i--) { if (own[i] !== null) nxt = own[i]!; else if (nxt !== null) out[i] = nxt; }
  let prev: CallClass | null = null;
  for (let i = 0; i < out.length; i++) { if (out[i] !== null) prev = out[i]!; else out[i] = prev ?? FALLBACK[turn.trigger] ?? "H"; }
  return out as CallClass[];
}

export interface OverheadTally {
  /** Weighted totals by weight name and class. */
  weight: Record<WeightName, Record<CallClass, number>>;
  calls: Record<CallClass, number>;
  turns: number;
  firstCallAt: string | null;
  lastCallAt: string | null;
}

export function emptyTally(): OverheadTally {
  const z = () => ({ P: 0, C: 0, O: 0, H: 0 });
  return { weight: { cost: z(), fresh: z(), out: z(), all: z() }, calls: z(), turns: 0, firstCallAt: null, lastCallAt: null };
}

export interface TallyOptions { since?: string; until?: string; scripts?: ScriptMode; mode?: ResolveMode }

/** Add a transcript's turns to a tally. Each turn is classified whole; only its calls inside [since, until) are counted. */
/** A time as milliseconds, NaN when it isn't one. Times are compared as instants, never as strings: Core writes some at second
 *  precision ("…:00Z") and normalized bounds carry milliseconds ("…:00.000Z"), and as strings 'Z' sorts after '.'. */
export const ms = (t: string | null | undefined): number => (t ? Date.parse(t) : NaN);

export function tallyTurns(turns: readonly OverheadTurn[], opts: TallyOptions = {}, into: OverheadTally = emptyTally()): OverheadTally {
  const lo = opts.since ? ms(opts.since) : null, hi = opts.until ? ms(opts.until) : null;
  for (const turn of turns) {
    const cls = resolveTurn(turn, opts.scripts ?? "hint", opts.mode ?? "call");
    let counted = false;
    turn.calls.forEach((c, i) => {
      // With a window, a call with no readable time is outside it.
      if (lo !== null || hi !== null) { const t = ms(c.ts); if (!Number.isFinite(t) || (lo !== null && t < lo) || (hi !== null && t >= hi)) return; }
      const k = cls[i]!, w = callWeights(c.tokens);
      for (const name of WEIGHT_NAMES) into.weight[name][k] += w[name];
      into.calls[k] += 1;
      counted = true;
      if (Number.isFinite(ms(c.ts))) {
        if (into.firstCallAt === null || ms(c.ts) < ms(into.firstCallAt)) into.firstCallAt = c.ts;
        if (into.lastCallAt === null || ms(c.ts) > ms(into.lastCallAt)) into.lastCallAt = c.ts;
      }
    });
    if (counted) into.turns += 1;
  }
  return into;
}

export function mergeTallies(a: OverheadTally, b: OverheadTally): OverheadTally {
  const out = emptyTally();
  for (const name of WEIGHT_NAMES) for (const k of CALL_CLASSES) out.weight[name][k] = a.weight[name][k] + b.weight[name][k];
  for (const k of CALL_CLASSES) out.calls[k] = a.calls[k] + b.calls[k];
  out.turns = a.turns + b.turns;
  const byTime = (x: string, y: string) => ms(x) - ms(y);
  const lo = [a.firstCallAt, b.firstCallAt].filter((x): x is string => !!x).sort(byTime);
  const hi = [a.lastCallAt, b.lastCallAt].filter((x): x is string => !!x).sort(byTime);
  out.firstCallAt = lo[0] ?? null;
  out.lastCallAt = hi[hi.length - 1] ?? null;
  return out;
}

export interface OverheadShares {
  total: number;
  P: number; C: number; O: number; H: number;
  /** The headline: (C + O) / all. */
  overhead: number;
}

/** Shares of one weight. Null when nothing was counted (not measurable yet, never zero). */
export function sharesOf(t: OverheadTally, weight: WeightName = "cost"): OverheadShares | null {
  const w = t.weight[weight], total = w.P + w.C + w.O + w.H;
  if (!(total > 0)) return null;
  return { total, P: w.P / total, C: w.C / total, O: w.O / total, H: w.H / total, overhead: (w.C + w.O) / total };
}
