import { loadHostRegistry } from "./hosts-registry-reader.js";
import { resolveQueueWriteHost } from "./queue-route.js";
import { loadLearnedHostBindings } from "./learned-host-bindings.js";
import { remoteJsonRequest } from "./remote-daemon-http.js";

// OPR.0.4.6.MH3 D-5: the cross-host FORWARD write-class deadline, named at
// the call site (the S15 rule). The 5s READ budget is not the write budget;
// a forwarded coordination WRITE gets its own generous-but-bounded window
// (same class as mission-control's REMOTE_ACTION_TIMEOUT_MS). remoteJsonRequest
// never hangs — a timeout surfaces as a structured host-named failure.
export const QUEUE_FORWARD_TIMEOUT_MS = 10_000;

/** Why a forwarded queue write didn't go: the host registry, the host's auth, an unreachable host (`indeterminate` when the
 *  write was sent and may still commit there), or the host's own refusal. */
export interface QueueWriteForwardFailure {
  hostId: string;
  failureClass: string;
  remoteStatus?: number;
  outcome?: "indeterminate";
  detail: string;
}

export type QueueWriteForwardResult =
  | { ok: true; payload: unknown; status: number }
  | { ok: false; failure: QueueWriteForwardFailure };

/** A queue write sent to the host that keeps the record (`rig queue create --host`, and a reminder for a seat on another
 *  installation): the host resolved through the registry and learned bindings, the write POSTed, and the host's structured
 *  answer returned verbatim, with no local write. A failure says which kind, never a fake success. */
export async function forwardQueueWriteToHost(input: {
  hostId: string;
  path: string;
  body: Record<string, unknown>;
  headers?: Record<string, string>;
  registryLoader?: () => ReturnType<typeof loadHostRegistry>;
  bindingsLoader?: () => ReturnType<typeof loadLearnedHostBindings>;
  fetchImpl?: typeof fetch;
}): Promise<QueueWriteForwardResult> {
  const { hostId } = input;
  const fail = (detail: string, failureClass: string, remoteStatus?: number, outcome?: "indeterminate"): QueueWriteForwardResult =>
    ({ ok: false, failure: { hostId, failureClass, ...(remoteStatus !== undefined ? { remoteStatus } : {}), ...(outcome ? { outcome } : {}), detail } });
  const reg = (input.registryLoader ?? loadHostRegistry)();
  if (!reg.ok) return fail(reg.error, "registry");
  const resolved = resolveQueueWriteHost(reg.registry, hostId, (input.bindingsLoader ?? loadLearnedHostBindings)());
  if (!resolved.ok) return fail(resolved.detail, resolved.failureClass);
  const res = await remoteJsonRequest(resolved.host, input.path, {
    method: "POST",
    body: input.body,
    timeoutMs: QUEUE_FORWARD_TIMEOUT_MS,
    fetchImpl: input.fetchImpl,
    headers: input.headers ?? {},
  });
  // The origin daemon's structured response, verbatim — its row is the record; no optimistic local re-shaping, no local write.
  if (res.ok) return { ok: true, payload: res.payload, status: res.status ?? 200 };
  switch (res.kind) {
    case "bearer":
      return fail(res.detail, "auth-failed");
    case "timeout":
      // The write was sent, so the origin may still commit it after this deadline: its outcome is unknown, never a failed
      // write. The caller reconciles by the row's ID before any retry.
      return fail(
        res.phase === "body"
          ? `remote queue write timed out: response headers arrived (HTTP ${res.status}) but the body never completed`
          : `remote queue write timed out after ${QUEUE_FORWARD_TIMEOUT_MS}ms; the remote may still commit it`,
        "unreachable",
        res.status,
        "indeterminate",
      );
    case "network":
      return fail(res.detail, "unreachable", res.status, res.outcome);
    case "http":
      // The origin refused (its own validation/auth/conflict) — its structured error rides through; NO fake success.
      return fail(res.detail || `HTTP ${res.status}`, res.status === 401 || res.status === 403 ? "auth-failed" : "remote-error", res.status);
  }
}
