import { resolveLiveCodexThreadId } from "../src/domain/model-divergence/current-generation-record.ts";
import { ResumeMetadataRefresher } from "../src/domain/resume-metadata-refresher.ts";
import { CodexRuntimeAdapter } from "../src/adapters/codex-runtime-adapter.ts";

const [, , walk, input] = process.argv;
// A null platform leaves it out, as the shared census does.
const rows = JSON.parse(input).map(([pid, ppid, startedAt, platform = "win32"]) => ({
  pid, ppid, startedAt, ...(platform === null ? {} : { platform }),
  command: pid === 1 && ppid === 0 ? "pwsh" : platform === "win32" ? "codex.exe codex" : "codex",
  executablePath: "codex.exe",
}));
const reads = [];
// Only the first launch poll has a live pane.
let polls = 0;
const getPanePid = async () => ++polls === 1 ? 1 : null;
const listProcesses = async () => rows;
const readThreadIdByPid = pid => { reads.push(pid); };

if (walk === "model") {
  await resolveLiveCodexThreadId("pane", { getPanePid, listProcesses, readThreadIdByPid });
} else if (walk === "resume") {
  const refresher = new ResumeMetadataRefresher({
    sessionRegistry: {}, tmuxAdapter: { getPanePid }, listProcesses, readCodexThreadIdByPid: readThreadIdByPid, log() {},
  });
  await refresher.captureCodexThreadId("pane", { attempts: 1 });
} else {
  const adapter = new CodexRuntimeAdapter({
    tmux: {
      getPanePid, sendShellCommand: async () => ({ ok: true }),
      capturePaneContent: async () => "OpenAI Codex", getPaneCommand: async () => "codex",
    },
    fsOps: { exists: () => false, mkdirp() {}, writeFile() {}, listFiles: () => [] },
    listProcesses, readThreadIdByPid, sleep: async () => {}, resolveGitAddDirs: async () => [],
  });
  const result = await adapter.launchHarness({ tmuxSession: "pane", cwd: "/project", nodeId: "seat" }, { name: "seat" });
  if (!result.ok) throw new Error(result.error);
}
process.stdout.write(JSON.stringify(reads));
