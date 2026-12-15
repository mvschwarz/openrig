/** An older daemon can ignore new fields. A read-only plan must acknowledge the exact selection before a mutation. */
export function accountHomePlanMatches(plan: Record<string, unknown>, home: string | null,
  token?: { label: string; tokenFile: string }): boolean {
  if (plan["ok"] !== true || plan["dryRun"] !== true || plan["accountHome"] !== home) return false;
  const selected = plan["accountToken"] as { label?: unknown; tokenFile?: unknown } | null | undefined;
  return token ? selected?.label === token.label && selected?.tokenFile === token.tokenFile : selected == null;
}

/** A switch plan's settings on its target runtime, one line each with where the value comes from, and its permissions:
 *  what `rig seat set-runtime` and `rig provider switch` both print. */
export function switchPlanSettingLines(plan: Record<string, unknown>): string[] {
  const source = (from: string) => from === "explicit" ? "as given" : from === "kept" ? "the seat's own choice, kept"
    : from === "agent_spec" ? "from the seat's agent spec" : "the runtime's default";
  const settings = (plan["settings"] ?? {}) as Record<string, { value: string | null; source: string } | undefined>;
  const lines: string[] = [];
  for (const [key, title] of [["model", "model"], ["effort", "effort"], ["advisor", "advisor"], ["codexConfigProfile", "Codex profile"]] as const) {
    const setting = settings[key];
    if (!setting || (key === "advisor" && plan["to"] !== "claude-code") || (key === "codexConfigProfile" && plan["to"] !== "codex")) continue;
    lines.push(`  ${title}: ${setting.value ?? "none"} (${source(setting.source)})`);
  }
  const permission = plan["permission"] as { mode: string; source: string; automaticDefault?: boolean } | undefined;
  if (permission) lines.push(`  permissions: ${permission.automaticDefault ? "OpenRig's automatic Auto default, kept; member and rig policies still take precedence" : permission.source === "explicit" ? `${permission.mode} (as given)`
    : permission.source === "kept" ? `${permission.mode} (the seat's own choice, kept)` : "the seat's member and rig policy"}`);
  return lines;
}

/** A completed switch's outcome: the successor's confirmation, and what happened to the seat's queue. */
export function switchOutcomeLines(result: Record<string, unknown>): string[] {
  const confirmation = result["confirmation"] as { note: string } | undefined;
  const openRows = result["openRows"], claimsMoved = result["claimsMoved"];
  return [
    ...(confirmation ? [`The successor confirmed the handover: "${confirmation.note}"`] : []),
    // An older daemon doesn't report the counts; zero would claim it moved nothing.
    typeof openRows === "number" && typeof claimsMoved === "number"
      ? `Queue: ${openRows} open rows stay addressed to the seat; ${claimsMoved} claims moved to the successor.`
      : "Queue: the daemon didn't report the seat's open rows or moved claims.",
  ];
}
