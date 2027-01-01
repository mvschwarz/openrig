import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RigRepository } from "./rig-repository.js";
import type { TeamFolder } from "./studio-local-composition.js";
import { deriveCanonicalSessionName, deriveSessionName } from "./session-name.js";
import { addHumanFragment, projectHumans } from "./gateway/human-registry.js";
import { resolveDefaultPerson, setDefaultPerson } from "./gateway/participants.js";
import { channelStateDigest, runChannelOperation } from "./gateway/channel-operations.js";

/** The person who installed this Core: the OS account's full name, else its login name. */
export function installingPersonName(user: { username: string; uid: number } = os.userInfo(), platform: NodeJS.Platform = process.platform): string {
  try {
    if (platform === "darwin") {
      const full = execFileSync("id", ["-F", user.username], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] }).trim();
      if (full) return full;
    } else {
      const entry = fs.readFileSync("/etc/passwd", "utf8").split("\n").find(line => line.split(":")[2] === String(user.uid));
      const full = entry?.split(":")[4]?.split(",")[0]?.trim();
      if (full) return full;
    }
  } catch { /* the login name below */ }
  return user.username;
}

/** A fresh local Studio has no one to send as, so its first message would be refused. At Studio's start, when no person
 *  is registered at all, Core registers the installing person as `owner`, the default, the same record
 *  `rig gateway human add owner --display-name … --delivery-class B --default` writes. It never adds a second person,
 *  and never changes one someone registered. */
export async function registerInstallingPerson(home: string, displayName: () => string = installingPersonName): Promise<{ registered?: string; error?: string }> {
  const registry = projectHumans(home);
  if (!registry.ok || registry.entities.length > 0) return {};
  try {
    const result = await runChannelOperation({
      actor: "openrig-daemon@system", provenance: "claimed:v1", reason: "registered the installing person at the local Studio's first start",
      action: "binding", subject: "owner@external", before: { digest: channelStateDigest(null) },
      run: async () => {
        const added = addHumanFragment({ entityId: "owner", class: "human", displayName: displayName(), address: "owner@external", connectorBindings: [], prefs: { deliveryClass: "B" } }, home);
        if (!added.ok) throw new Error(added.error);
        return { value: added, after: { digest: channelStateDigest(added.fragment.connectorBindings) }, effect: "applied" };
      },
    }, home);
    const made = setDefaultPerson("owner", home);
    return made.ok ? { registered: result.value.fragment.displayName } : { error: made.error };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/** A default conversation target is presentation, not a restriction on the all-rigs roster. */
/** The folders the person's teams work in, for Studio's Files roots: each unarchived team's agent seats' working folders,
 *  once each, with the team's name. The kernel's seats aren't a team. What a folder holds is the person's choice, not checked here. */
export function teamFolderRoots(repo: RigRepository): TeamFolder[] {
  const folders: TeamFolder[] = [];
  for (const rig of repo.listRigs()) {
    if (rig.name === "kernel") continue;
    const seen = new Set<string>();
    for (const node of repo.getRig(rig.id)?.nodes ?? []) {
      if (!node.runtime || node.runtime === "human" || node.runtime === "terminal") continue;
      const cwd = node.cwd?.trim() ?? "";
      if (!path.isAbsolute(cwd)) continue;
      const folder = path.resolve(cwd);
      if (!seen.has(folder)) { seen.add(folder); folders.push({ folder, team: rig.name }); }
    }
  }
  return folders;
}

export function localStudioIdentity(repo: RigRepository, home: string): { lead?: string; customer?: string; ownerName?: string; peopleError?: string } {
  const seats = repo.listRigs().flatMap(rig => (repo.getRig(rig.id)?.nodes ?? [])
    .filter(node => node.runtime && node.runtime !== "human" && node.runtime !== "terminal")
    .map(node => {
      const dot = node.logicalId.indexOf(".");
      const address = node.binding?.externalSessionName || node.binding?.tmuxSession || (dot > 0
        ? deriveCanonicalSessionName(node.logicalId.slice(0, dot), node.logicalId.slice(dot + 1), rig.name)
        : deriveSessionName(rig.name, node.logicalId));
      const kernel = rig.name === "kernel";
      return { address, advisor: kernel && node.logicalId === "advisor.lead", operator: kernel && node.logicalId === "operator.agent" };
    }));
  // The Studio leads with the agent the person talks to: the kernel's Advisor (catch-up, Needs you, the Press, what to resume), not the
  // Operator, which works in the background. A kernel without an Advisor keeps the Operator; no kernel, the first agent seat.
  const lead = seats.find(seat => seat.advisor)?.address ?? seats.find(seat => seat.operator)?.address ?? seats[0]?.address;
  try {
    const registry = projectHumans(home);
    if (!registry.ok) return { ...(lead ? { lead } : {}), peopleError: registry.error };
    const person = resolveDefaultPerson(registry.entities, home).person;
    return { ...(lead ? { lead } : {}), ...(person ? { customer: person.address, ownerName: person.displayName } : {}) };
  } catch (error) {
    return { ...(lead ? { lead } : {}), peopleError: error instanceof Error ? error.message : String(error) };
  }
}
