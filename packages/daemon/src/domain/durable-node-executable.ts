import { accessSync, constants, realpathSync, statSync } from "node:fs";
import path from "node:path";

const nodeKeg = /^(.*)\/Cellar\/(node(?:@\d+(?:\.\d+)*)?)\/[^/]+\/bin\/node$/;

/** For commands that outlive daemon launch, use Homebrew's opt link for the
 * same Node formula. Don't change formula, search PATH, or return the link's
 * realpath: Homebrew replaces that keg and may delete it while the daemon runs. */
export function homebrewNodeExecutable(executable: string): string | undefined {
  if (!path.isAbsolute(executable) || path.basename(executable) !== "node") return undefined;
  let installed = executable;
  try { installed = realpathSync(executable); } catch { /* the running daemon's keg may already be gone */ }
  const keg = nodeKeg.exec(installed);
  if (!keg) return undefined;
  const prefix = keg[1]!, formula = keg[2]!;
  const opt = path.join(prefix || "/", "opt", formula, "bin", "node");
  try {
    const current = nodeKeg.exec(realpathSync(opt));
    if (!current || current[1] !== prefix || current[2] !== formula) return undefined;
    accessSync(opt, constants.X_OK);
    if (statSync(opt).isFile()) return opt;
  } catch { /* no usable opt link: keep the daemon's existing interpreter */ }
  return undefined;
}

export function durableNodeExecutable(): string {
  return homebrewNodeExecutable(process.execPath) ?? process.execPath;
}
