import type { TmuxAdapter } from "../adapters/tmux.js";
import { redactTranscriptContent } from "./transcript-redaction.js";

/** How many of the pane's last non-blank lines a failed launch quotes, and how much of each line. */
const TAIL_LINES = 5;
const LINE_CHARS = 160;

/**
 * #4347: what a typed launch that never became ready can say about itself, from what was observed. OpenRig types its
 * launch line into the pane's shell (`TmuxAdapter.sendShellCommand`), and the script that line runs tries to remove itself
 * first. A script still there means OpenRig hasn't confirmed the shell ran the line, not that it didn't: the shell's
 * startup files can still be running, or have taken the typed line as the answer to something they asked, or the script
 * can have run and failed to remove itself (its cleanup ends in `|| true`). This names what was seen (the script is still
 * there, and the pane's last lines) and those possibilities, without claiming any of them. Undefined when nothing shows it:
 * no launch was staged for the target (an inline launch included), or the script is gone.
 */
export async function describeUnrunLaunch(
  tmux: Partial<Pick<TmuxAdapter, "stagedLaunchUnread" | "capturePaneContent">>,
  target: string | null | undefined,
  pane?: string | null,
): Promise<string | undefined> {
  if (!target || tmux.stagedLaunchUnread?.(target) !== true) return undefined;
  const shown = await describePaneTail(tmux, pane || target);
  return "OpenRig typed its launch line, and its launch script is still present, so OpenRig hasn't confirmed the pane's "
    + "shell ran it. The shell's startup may still be running or may have taken the typed line as input, or the script "
    + `may have run and failed to remove itself. ${shown} Look at the pane with rig capture ${target}.`;
}

/** #5222: what the pane showed when a typed launch didn't become ready and no launch script is left to say more (an inline
 *  launch, such as a Pi runner's): its last lines, read through describePaneTail (wrapped lines joined, credentials masked). */
export async function describeFailedLaunchScreen(
  tmux: Partial<Pick<TmuxAdapter, "capturePaneContent">>,
  target: string | null | undefined,
  pane?: string | null,
): Promise<string | undefined> {
  if (!target || !tmux.capturePaneContent) return undefined;
  return `${await describePaneTail(tmux, pane || target)} Look at the pane with rig capture ${target}.`;
}

/** What a failed launch's pane last printed, as one sentence: its last non-blank lines, or that its screen couldn't be read
 *  or showed no text. #5222: a runner that never reported ready says what its pane printed (`env: 'node': No such file or
 *  directory`), not only that it timed out. */
export async function describePaneTail(
  tmux: Partial<Pick<TmuxAdapter, "capturePaneContent">>,
  target: string,
): Promise<string> {
  // capturePaneContent answers null when the capture failed (a missing pane or session included); a pane that shows
  // nothing still captures, as blank lines.
  // Lines the pane wrapped at its edge are joined (`-J`), so a credential longer than the pane is wide reaches the mask whole.
  let screen: string | null = null;
  try { screen = (await tmux.capturePaneContent?.(target, 40, { joinWrappedLines: true })) ?? null; } catch { screen = null; }
  // The quoted lines go into a launch error that is kept and shown, so a credential the pane printed (a shell startup
  // file that echoes a token, say) is masked first, by the same rule transcripts use, before lines are cut.
  const lines = redactTranscriptContent(screen ?? "").split("\n").map((line) => line.trimEnd()).filter((line) => line.trim().length > 0)
    .slice(-TAIL_LINES).map((line) => line.length > LINE_CHARS ? `${line.slice(0, LINE_CHARS)}…` : line);
  return screen === null
    ? "The pane's screen couldn't be read (the pane or its shell may have exited)."
    : lines.length > 0
      ? `The pane's last lines: ${lines.map((line) => JSON.stringify(line)).join(" / ")}.`
      : "The pane's screen showed no text.";
}

/** `text` with the diagnosis after it as another sentence: a period only when `text` doesn't already end one. */
export function withUnrunLaunch(text: string, unrun: string | undefined): string {
  if (!unrun) return text;
  const ended = text.trimEnd();
  return `${ended}${/[.!?]$/.test(ended) ? "" : "."} ${unrun}`;
}
