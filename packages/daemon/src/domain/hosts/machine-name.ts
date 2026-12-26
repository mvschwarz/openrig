import { execFile } from "node:child_process";
import { hostname as osHostname } from "node:os";
import type { ResolvedSetting } from "../user-settings/settings-store.js";

/** OpenRig's own built-in rig: every machine can run one, so its name tells a person nothing about the machine. */
const KERNEL_RIG = "kernel";

/** The name a person can tell this machine by, for display only: never an id, an alias or a routing key.
 *  - the display name configured in `host.name`, when someone set it;
 *  - else the machine's hostname, unless it is empty or `localhost`;
 *  - else the one rig it runs, not counting the kernel rig;
 *  - else null: no name is known, and nothing is made up. */
export function machineName(input: {
  setting?: Pick<ResolvedSetting, "value" | "source"> | null;
  hostname?: string | null;
  rigNames?: readonly string[];
}): string | null {
  const configured = input.setting?.source !== "default" && typeof input.setting?.value === "string" ? input.setting.value.trim() : "";
  if (configured) return configured;
  const host = input.hostname?.trim() ?? "";
  if (host && host.toLowerCase() !== "localhost") return host;
  const rigs = [...new Set(input.rigNames ?? [])].filter((name) => name && name !== KERNEL_RIG);
  return rigs.length === 1 ? rigs[0]! : null;
}

/** This machine's name, from its own settings, hostname and rigs. A failed read leaves that step out. */
export function thisMachineName(deps: {
  setting: () => Pick<ResolvedSetting, "value" | "source"> | null | undefined;
  rigNames: () => readonly string[];
  hostname?: () => string;
}): string | null {
  const attempt = <T>(read: () => T): T | undefined => { try { return read(); } catch { return undefined; } };
  return machineName({
    setting: attempt(deps.setting) ?? null,
    hostname: attempt(deps.hostname ?? osHostname) ?? null,
    rigNames: attempt(deps.rigNames) ?? [],
  });
}

/** The name this machine's own Studio shows in its header: thisMachineName's order (host.name, else the hostname, else its one rig),
 *  with the hostname in its short form (before the first dot). When none of those gives a name, the full hostname, as before. */
export function studioMachineName(deps: {
  setting: () => Pick<ResolvedSetting, "value" | "source"> | null | undefined;
  rigNames: () => readonly string[];
  hostname?: () => string;
}): string {
  const full = deps.hostname ?? osHostname;
  const short = () => { const host = full(); return host.split(".")[0] || host; };
  const name = thisMachineName({ setting: deps.setting, rigNames: deps.rigNames, hostname: short });
  if (name) return name;
  try { return full(); } catch { return ""; }
}

/** How long the operating system gets to say its display name: the lookup runs once, at enrollment, and never holds it up long. */
const OS_DISPLAY_NAME_TIMEOUT_MS = 2_000;

export type RunNameCommand = (file: string, args: string[], timeoutMs: number) => Promise<string>;

const runNameCommand: RunNameCommand = (file, args, timeoutMs) => new Promise((resolve, reject) => {
  execFile(file, args, { timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 16 * 1024, encoding: "utf8" }, (error, stdout) => {
    if (error) reject(error); else resolve(stdout);
  });
});

/** The name the operating system shows for this computer, the one its owner gave it: macOS's ComputerName
 *  (`scutil --get ComputerName`), or Linux's pretty hostname (`hostnamectl --pretty`, which prints nothing when none is set).
 *  Null on any other platform, and when the command is missing, fails, runs past its bound or prints nothing. */
export async function osDisplayName(opts: { platform?: NodeJS.Platform; run?: RunNameCommand; timeoutMs?: number } = {}): Promise<string | null> {
  const platform = opts.platform ?? process.platform;
  const command: [string, string[]] | null = platform === "darwin" ? ["/usr/sbin/scutil", ["--get", "ComputerName"]]
    : platform === "linux" ? ["hostnamectl", ["--pretty"]] : null;
  if (!command) return null;
  try {
    const name = (await (opts.run ?? runNameCommand)(command[0], command[1], opts.timeoutMs ?? OS_DISPLAY_NAME_TIMEOUT_MS)).split("\n")[0]!.trim();
    return name || null;
  } catch {
    return null;
  }
}

/** The name the person gave this computer, which an enrollment sends as `display_name` for the network to show: the display
 *  name configured in `host.name` when someone set it, else the operating system's (osDisplayName), else null, and nothing is
 *  sent. Display only, like machineName: never an id, an alias or a routing key. */
export async function thisMachineDisplayName(deps: {
  setting: () => Pick<ResolvedSetting, "value" | "source"> | null | undefined;
  osName?: () => Promise<string | null>;
}): Promise<string | null> {
  try {
    const setting = deps.setting();
    const configured = setting?.source !== "default" && typeof setting?.value === "string" ? setting.value.trim() : "";
    if (configured) return configured;
  } catch { /* the setting can't be read: the operating system's name is next */ }
  try {
    return (await (deps.osName ?? osDisplayName)())?.trim() || null;
  } catch {
    return null;
  }
}
