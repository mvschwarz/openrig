/** The skill files a stop, remove or shrink kept in a seat's own storage, said one way for every command that reports
 *  them (`rig down`, `rig remove`, `rig shrink`). Each entry is a path. OpenRig's unedited saved copies aren't among them:
 *  `rig down` lists those apart, and a remove or shrink, which drops the records, removes them. */
export function printKeptSkills(files: readonly string[], log: (line: string) => void = (line) => console.log(line)): void {
  if (files.length === 0) return;
  log(`Kept ${files.length} team skill file(s) in the seats' own storage (edited since OpenRig wrote them, or not recorded as OpenRig's):`);
  for (const file of files) log(`  ${file}`);
}

/** Why a removed seat's skill storage was kept whole, or why its cleanup failed: printed as `rig down` prints its
 *  warnings. */
export function printSkillWarnings(warnings: readonly string[], error: (line: string) => void = (line) => console.error(line)): void {
  for (const warning of warnings) error(`  warning: ${warning}`);
}
