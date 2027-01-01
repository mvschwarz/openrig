/** The skill files a stop, remove or shrink kept in a seat's own storage, said one way for every command that reports
 *  them (`rig down`, `rig remove`, `rig shrink`). Each entry is a path. The line doesn't say why each was kept: from this
 *  daemon they were edited or aren't recorded as OpenRig's, but a daemon from before this list was split also sends an
 *  unedited copy whose source changed, and the list alone can't tell them apart. */
export function printKeptSkills(files: readonly string[], log: (line: string) => void = (line) => console.log(line)): void {
  if (files.length === 0) return;
  log(`Kept ${files.length} team skill file(s) in the seats' own storage:`);
  for (const file of files) log(`  ${file}`);
}

/** Why a removed seat's skill storage was kept whole, or why its cleanup failed: printed as `rig down` prints its
 *  warnings. */
export function printSkillWarnings(warnings: readonly string[], error: (line: string) => void = (line) => console.error(line)): void {
  for (const warning of warnings) error(`  warning: ${warning}`);
}
