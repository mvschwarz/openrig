import { periodicReminderSpecProblem } from "./policies/periodic-reminder.js";
import type { RigSpecWatchdog } from "./types.js";
import { PHASE_D_POLICIES, validateCadences, WatchdogJobsError } from "./watchdog-jobs-repository.js";

// #4398: the RigSpec `watchdogs:` list. Each entry declares one recurring job the rig owns. The daemon registers it
// once its target has started (declared-watchdogs.ts); validating, exporting or bundling a spec never starts one.

/** The policies a RigSpec can declare. Any other policy name is reported, never dropped. */
export const DECLARABLE_WATCHDOG_POLICIES = ["periodic-reminder"] as const;

const WATCHDOG_KEYS = new Set(["id", "policy", "target", "interval_seconds", "message"]);
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function isMapping(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Errors for a raw `watchdogs:` value. `qualifiedIds` holds the rig's `pod.member` ids, or null when the pods
 *  themselves are invalid (then targets are not checked, so a pod error is not reported twice). */
export function validateRigSpecWatchdogs(raw: unknown, qualifiedIds: ReadonlySet<string> | null): string[] {
  if (!Array.isArray(raw)) return ["watchdogs: must be an array"];
  const errors: string[] = [];
  const ids = new Set<string>();
  raw.forEach((entry, index) => {
    const prefix = `watchdogs[${index}]`;
    if (!isMapping(entry)) {
      errors.push(`${prefix}: must be an object with id, policy, target, interval_seconds and message`);
      return;
    }
    for (const key of Object.keys(entry)) {
      if (!WATCHDOG_KEYS.has(key)) {
        errors.push(`${prefix}.${key}: unknown key "${key}"; a declared watchdog takes id, policy, target, interval_seconds and message`);
      }
    }
    const id = entry["id"];
    if (typeof id !== "string" || !ID_PATTERN.test(id)) {
      errors.push(`${prefix}.id: required; letters, digits, '.', '_' or '-', starting with a letter or digit`);
    } else if (ids.has(id)) {
      errors.push(`${prefix}.id: "${id}" is declared more than once`);
    } else {
      ids.add(id);
    }
    const policy = entry["policy"];
    if (typeof policy !== "string" || policy.length === 0) {
      errors.push(`${prefix}.policy: required; one of ${DECLARABLE_WATCHDOG_POLICIES.join(", ")}`);
    } else if (!(DECLARABLE_WATCHDOG_POLICIES as readonly string[]).includes(policy)) {
      errors.push((PHASE_D_POLICIES as readonly string[]).includes(policy)
        ? `${prefix}.policy: "${policy}" can't be declared in a rig spec yet (only ${DECLARABLE_WATCHDOG_POLICIES.join(", ")}); register it with rig watchdog register`
        : `${prefix}.policy: unknown watchdog policy "${policy}"; a rig spec can declare ${DECLARABLE_WATCHDOG_POLICIES.join(", ")}`);
    }
    const target = entry["target"];
    if (typeof target !== "string" || !/^[^.\s]+\.[^.\s]+$/.test(target)) {
      errors.push(`${prefix}.target: required, as pod.member`);
    } else if (qualifiedIds && !qualifiedIds.has(target)) {
      errors.push(`${prefix}.target: "${target}" is not a member of this rig`);
    }
    const interval = entry["interval_seconds"];
    if (interval !== undefined && typeof interval !== "number") {
      errors.push(`${prefix}.interval_seconds: must be a number of seconds`);
    } else {
      try {
        validateCadences({ intervalSeconds: interval as number });
      } catch (err) {
        if (!(err instanceof WatchdogJobsError)) throw err;
        errors.push(`${prefix}.interval_seconds: ${err.message}`);
      }
    }
    const message = entry["message"];
    if (message !== undefined && typeof message !== "string") {
      errors.push(`${prefix}.message: must be a string`);
    } else if (policy === "periodic-reminder") {
      const problem = periodicReminderSpecProblem({ message: typeof message === "string" && message.trim() ? message : null, context: {} });
      if (problem) errors.push(`${prefix}.message: ${problem.message}`);
    }
  });
  return errors;
}

/** The typed list for a validated raw value; undefined when absent. */
export function normalizeRigSpecWatchdogs(raw: unknown): RigSpecWatchdog[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.map((entry: Record<string, unknown>) => ({
    id: entry["id"] as string,
    policy: entry["policy"] as RigSpecWatchdog["policy"],
    target: entry["target"] as string,
    intervalSeconds: entry["interval_seconds"] as number,
    message: entry["message"] as string,
  }));
}

/** The YAML shape of a typed list. It carries only the declaration: never a job id, timestamp or history. */
export function serializeRigSpecWatchdogs(list: readonly RigSpecWatchdog[]): Array<Record<string, unknown>> {
  return list.map((w) => ({ id: w.id, policy: w.policy, target: w.target, interval_seconds: w.intervalSeconds, message: w.message }));
}

/** A rig row's stored list. Stored text that no longer validates reads as an error, so a caller can report it. */
export function parseStoredRigWatchdogs(json: string | null | undefined): { list: RigSpecWatchdog[] } | { error: string } {
  if (!json) return { list: [] };
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (err) {
    return { error: `stored watchdogs are not valid JSON: ${(err as Error).message}` };
  }
  // An entry that isn't an object is passed on as is, so validation reports it rather than the projection throwing.
  const yamlShape = Array.isArray(raw)
    ? raw.map((entry) => (isMapping(entry) ? serializeRigSpecWatchdogs([entry as unknown as RigSpecWatchdog])[0] : entry))
    : raw;
  const errors = validateRigSpecWatchdogs(yamlShape, null);
  if (errors.length > 0) return { error: `stored watchdogs are not valid: ${errors.join("; ")}` };
  return { list: normalizeRigSpecWatchdogs(yamlShape)! };
}
