import { shellWord } from "../cross-host-executor.js";

/** The steps that bring back a seat whose agent exited to its shell. A snapshot is taken now, while the seat is still recorded
 *  running, so it records this seat's current conversation: one taken after the stop records the seat absent, and an earlier one
 *  can hold an older conversation. The idle shell was seen at one moment and the stop acts on the seat as it is then, so the
 *  check that justified it is named for just before the stop. That snapshot's launch resumes the conversation it records. A seat
 *  read from another machine names it: rig seat stop and rig snapshot act on the daemon they run on. A restore keeps a seat's
 *  earlier name, so a launched seat can have one the shell would split or run: each name is one shell word. */
export function exitedRecoveryText(input: { seat: string; rig: string; logicalId: string; host?: string }): string {
  const seat = shellWord(input.seat), rig = shellWord(input.rig), logicalId = shellWord(input.logicalId), host = input.host;
  return `${host ? `This seat is on ${host}: run these steps there (rig seat stop and rig snapshot act on the daemon they run on). ` : ""}`
    + `To bring it back on its conversation: run rig snapshot ${rig} now, while this seat is still recorded running, and use the id it prints: `
    + `that snapshot records the seat's current conversation (one taken after the stop records the seat absent, and an earlier one can hold an older conversation). `
    + `Just before the stop, check that rig seat status ${seat} still says its agent exited; if an agent is running there again, don't stop it. `
    + `Then rig seat stop ${seat} --reason "<why>", and rig launch ${rig} ${logicalId} --snapshot-id <that id> resumes the conversation it records where the seat's restore policy allows, or says what it would do instead (a seat set to relaunch_fresh starts a new one).`;
}

/** An adopted seat (origin=claimed): OpenRig didn't launch it, so rig seat stop refuses it, and rig unclaim releases it. A seat
 *  read from another machine names it: rig unclaim acts on the daemon it runs on (it has no --host), and the process and tmux
 *  session are that machine's. */
export function adoptedExitedText(seat: string, host?: string): string {
  return `${host ? `This seat is on ${host}: run these steps there (rig unclaim acts on the daemon it runs on, and the process and tmux session are that machine's). ` : ""}`
    + `It was adopted (origin=claimed), so rig seat stop refuses it: run rig unclaim ${shellWord(seat)} `
    + `(it releases the session from OpenRig and leaves its process running), then end that process and its tmux session.`;
}
