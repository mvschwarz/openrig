import type { TmuxAdapter } from "../adapters/tmux.js";

/** How many of the pane's last non-blank lines a failed launch quotes, and how much of each line. */
const TAIL_LINES = 5;
const LINE_CHARS = 160;

/**
 * #4347: what a typed launch that never became ready can say about itself, from what was observed. OpenRig types its
 * launch line into the pane's shell (`TmuxAdapter.sendShellCommand`), and the script that line runs removes itself first,
 * so while the script is still there the shell hasn't run the line. Its startup files can still be running then, or have
 * taken the typed line as the answer to something they asked. This names what was seen (the line wasn't run, and the
 * pane's last lines) and both of those possibilities, without claiming either. Undefined when nothing shows it: no launch was staged for the target (an inline launch included),
 * or the shell read it.
 */
export async function describeUnrunLaunch(
  tmux: Partial<Pick<TmuxAdapter, "stagedLaunchUnread" | "capturePaneContent">>,
  target: string | null | undefined,
  pane?: string | null,
): Promise<string | undefined> {
  if (!target || tmux.stagedLaunchUnread?.(target) !== true) return undefined;
  let screen: string | null = null;
  try { screen = (await tmux.capturePaneContent?.(pane || target, 40)) ?? null; } catch { /* unreadable: said below */ }
  const lines = (screen ?? "").split("\n").map((line) => line.trimEnd()).filter((line) => line.trim().length > 0)
    .slice(-TAIL_LINES).map((line) => line.length > LINE_CHARS ? `${line.slice(0, LINE_CHARS)}…` : line);
  const shown = lines.length > 0
    ? `The pane's last lines: ${lines.map((line) => JSON.stringify(line)).join(" / ")}.`
    : "The pane's screen couldn't be read.";
  return `OpenRig typed its launch line, but the pane's shell hasn't run it: the launch script is still unread. `
    + `The shell's startup may still be running, or may have taken the typed line as input. ${shown} `
    + `Look at the pane with rig capture ${target}.`;
}
