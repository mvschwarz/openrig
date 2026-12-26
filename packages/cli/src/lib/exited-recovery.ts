/** The steps that bring back a seat whose agent exited to its shell: see the snapshot a launch would use; with none usable, take
 *  one now, before the stop, since a snapshot records a seat's occupant only while its session is recorded running (one taken
 *  after the stop records the seat absent, and its launch asks for a decision instead of resuming); then stop the seat and
 *  launch that snapshot, which resumes the conversation it records (a plain launch of a seat outside a pod starts a new one).
 *  A seat read from another machine names it: rig seat stop and rig snapshot act on the daemon they run on. */
export function exitedRecoveryText(input: { seat: string; rig: string; logicalId: string; host?: string }): string {
  const { seat, rig, logicalId, host } = input;
  return `${host ? `This seat is on ${host}: run these steps there (rig seat stop and rig snapshot act on the daemon they run on). ` : ""}`
    + `To bring it back: rig launch ${rig} ${logicalId} --plan shows the snapshot a launch would use. `
    + `If it shows none usable, run rig snapshot ${rig} now, before the stop, and use the id it prints `
    + `(a snapshot taken after the stop records this seat absent, and its launch asks instead of resuming). `
    + `Then rig seat stop ${seat} --reason "<why>", and rig launch ${rig} ${logicalId} --snapshot-id <snapshot> brings back the conversation that snapshot records.`;
}

/** An adopted seat (origin=claimed): OpenRig didn't launch it, so rig seat stop refuses it, and rig unclaim releases it. */
export function adoptedExitedText(seat: string): string {
  return `It was adopted (origin=claimed), so rig seat stop refuses it: run rig unclaim ${seat} `
    + `(it releases the session from OpenRig and leaves its process running), then end that process and its tmux session.`;
}
