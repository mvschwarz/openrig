import { readOpenRigEnv } from "./openrig-compat.js";
import { sessionRigOf } from "./session-name.js";

/** Same precedence as queue list: an explicit rig wins, -A widens, otherwise use the seat's rig. */
export function readRigScope(opts: { rig?: string; allRigs?: boolean }, infer = true): string | undefined {
  if (opts.rig !== undefined) return opts.rig;
  if (opts.allRigs || !infer) return undefined;
  const session = readOpenRigEnv("OPENRIG_SESSION_NAME", "RIGGED_SESSION_NAME");
  return session ? sessionRigOf(session) : undefined;
}

/** Preserve array output contracts; object JSON can carry the scope alongside its data. */
export function labelReadRigScope(body: unknown, rig: string | undefined, json: boolean): unknown {
  if (rig === undefined) return body;
  if (json && body !== null && typeof body === "object" && !Array.isArray(body)) {
    return { ...body, scope: { rig, widenWith: "--all-rigs" } };
  }
  console.error(`Scope: rig "${rig}"; use --all-rigs without --rig to widen.`);
  return body;
}
