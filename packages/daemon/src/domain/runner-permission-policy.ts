import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

/** Opt-in on the existing, persisted member env surface. Not a secret or a launch posture. */
export const RUNNER_PERMISSION_POLICY_ENV = "RUNNER_PERMISSION_POLICY";
const policySchema = z.strictObject({
  version: z.literal(1),
  rules: z.array(z.strictObject({
    effect: z.enum(["allow", "deny"]),
    kind: z.enum(["read", "edit", "delete", "move", "search", "execute", "think", "fetch", "switch_mode", "other"]),
    rawInput: z.json().refine((input) => input !== null),
  })),
});

export type RunnerPolicyDecision =
  | { state: "off" }
  | { state: "refused"; reason: string }
  | { state: "permitted"; digest: string };

/** Exact JSON operands only: no title parsing, shell interpretation, path resolution or remembered grants.
 * The digest binds an opted-in runner's launch-time selection to the daemon's current saved selection. A missing,
 * malformed or changed selection cannot be mistaken for the old default-permit path. Deny wins over allow. */
export function decideRunnerPolicy(raw: string | undefined, digest: string | undefined,
  call: { toolCallId?: string; kind?: string; rawInput?: unknown }): RunnerPolicyDecision {
  if (raw === undefined && digest === undefined) return { state: "off" };
  const refuse = (reason: string): RunnerPolicyDecision => ({ state: "refused", reason });
  if (raw === undefined || digest !== createHash("sha256").update(raw).digest("hex"))
    return refuse("The runner and daemon do not have the same selected permission policy; relaunch after applying the selection.");
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return refuse("The selected runner permission policy is not JSON."); }
  const parsed = policySchema.safeParse(value);
  if (!parsed.success) return refuse("The selected runner permission policy is invalid.");
  if (!call.toolCallId || !call.kind || call.rawInput === undefined || call.rawInput === null)
    return refuse("The permission request has no complete structured tool input.");
  const matches = parsed.data.rules.filter((rule) => rule.kind === call.kind && isDeepStrictEqual(rule.rawInput, call.rawInput));
  if (matches.some((rule) => rule.effect === "deny")) return refuse("The selected runner permission policy refuses this input.");
  if (!matches.some((rule) => rule.effect === "allow")) return refuse("No runner permission policy allow rule matches this complete input.");
  return { state: "permitted", digest };
}
