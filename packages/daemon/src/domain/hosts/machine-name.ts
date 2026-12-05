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
