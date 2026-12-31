import type { Context } from "hono";
import type { RigRepository } from "../domain/rig-repository.js";
import { TeamLifecyclePolicyRefusal, TerminalPolicyStore } from "../domain/terminal-policy.js";
import { transportSenderSession } from "./require-sender-identity.js";

/** Shared team lifecycle doors, using the same cooperative attribution as terminal interventions.
 * Call after reading the body and resolving the target, before unarchive/capture/start/stop effects.
 * Body operator claims never replace the transport caller. Read-only plans don't call this check. */
export function teamLifecyclePolicyResponse(c: Context, action: "start" | "stop", targetRigId: string | null): Response | null {
  const session = transportSenderSession(c);
  if (!session) return null;
  try {
    const repo = c.get("rigRepo" as never) as RigRepository;
    new TerminalPolicyStore(repo.db).checkTeamLifecycle(session, action, targetRigId);
    return null;
  } catch (error) {
    if (error instanceof TeamLifecyclePolicyRefusal) return c.json({ ok: false, code: error.code, error: error.message,
      action, ownRigId: error.ownRigId, ownRigName: error.ownRigName, targetRigId, targetRigName: error.targetRigName }, 403);
    return c.json({ ok: false, code: "terminal_policy_unavailable", error: "The caller's terminal policy could not be read; no team start or stop was attempted." }, 503);
  }
}
