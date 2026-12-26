export interface WindowsProcessRow {
  platform: "win32";
  pid: number;
  ppid: number;
  executableName: string;
  executablePath: string;
  command: string;
  startedAt: string;
  /** PID/parent are observed, but identity fields are unreadable. Empty fields
   * carry no identity evidence; keep the live PID in absence/lineage checks. */
  identityReadable?: false;
  /** Such a row whose PID was gone right after the CIM query. */
  ended?: true;
}
export function readPlatformEnv(env: NodeJS.ProcessEnv, name: string, platform?: NodeJS.Platform): string | undefined;
export function windowsPowerShell(env?: NodeJS.ProcessEnv, lookup?: "native" | "shell-bootstrap"): string;
export function resolveWindowsCommand(words: string[], searchPath: string, pathExt?: string, cwd?: string, policy?: { packageName?: string; nodeExecutable?: string }): string[];
export function parseWindowsProcesses(output: string): WindowsProcessRow[];
export function windowsCensusArgs(): string[];
export function findWindowsExecutable(program: string, searchPath: string, pathExt?: string, cwd?: string): { directories: string[]; selected?: string };
