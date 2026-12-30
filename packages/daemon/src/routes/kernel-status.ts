// V0.3.1 slice 05 kernel-rig-as-default — forward-fix #3 architectural.
//
// GET /api/kernel/status — read-only observability surface for the
// background kernel-boot. Pairs with the architectural decoupling in
// kernel-boot-tracker.ts: healthz binds early; this route lets
// operators (and CLI's `--wait-for-kernel`) observe kernel agent
// readiness independently of HTTP health.
//
// Returns one of two shapes:
//
//   200 { kernel_state, agents[], first_unready_since, variant, detail, last_boot_failure, existing_restore? }
//     — when the tracker is wired (the standard daemon composition).
//
//   503 { error: 'kernel_boot_tracker_unavailable', message: ... }
//     — when AppDeps was constructed without a tracker (test fixtures
//       or custom daemon compositions). Clear hint instead of a 500.
//
// POST /api/kernel/boot — the boot again, after a sign-in, on the running daemon. Only from auth_blocked; any other state is
// answered as it is. 200 { started, ...the status above }; 409 while it or the TUI's kernel setup runs.

import { Hono, type Context } from "hono";
import type { KernelBootTracker } from "../domain/kernel-boot-tracker.js";
import type { KernelBootRetry } from "../domain/kernel-boot.js";
import { authBearerTokenMiddleware } from "../middleware/auth-bearer-token.js";
import { exclusive } from "./operation-lock.js";

export const kernelStatusRoutes = new Hono();

function trackerUnavailable(c: Context) {
  return c.json(
    {
      error: "kernel_boot_tracker_unavailable",
      message:
        "Kernel-boot tracker not wired into this daemon. Use --no-kernel or check startup logs for a kernel-boot failure that prevented tracker construction.",
    },
    503,
  );
}

kernelStatusRoutes.get("/status", (c) => {
  const tracker = c.get("kernelBootTracker" as never) as KernelBootTracker | undefined;
  if (!tracker) return trackerUnavailable(c);
  return c.json(statusBody(tracker));
});

// Gated like the startup writes in routes/startup.ts: the terminal bearer check, which lets requests through when no
// terminal token is configured. It shares their "kernel" lock, so it never runs beside the TUI's kernel setup, and the TUI's
// setup waits for any bootstrap it starts (the tracker's bootstrapRunning()), which outlives this request.
kernelStatusRoutes.post("/boot", async (c, next) => authBearerTokenMiddleware({
  expectedToken: (c.get("terminalBearerToken" as never) as string | null | undefined) ?? null,
  diagnosticContext: "terminal",
})(c, next), (c) => exclusive(c, "kernel", async () => {
  const tracker = c.get("kernelBootTracker" as never) as KernelBootTracker | undefined;
  if (!tracker) return trackerUnavailable(c);
  const retry = c.get("retryKernelBoot" as never) as KernelBootRetry | undefined;
  if (!retry) {
    return c.json({ error: "kernel_boot_retry_unavailable",
      message: "This daemon can't run its kernel boot again. Restart it with rig daemon stop, then rig daemon start." }, 503);
  }
  const { started } = await retry();
  return c.json({ started, ...statusBody(tracker) });
}));

function statusBody(tracker: KernelBootTracker) {
  const status = tracker.getStatus();
  return {
    kernel_state: status.kernelState,
    agents: status.agents.map((a) => ({
      session_name: a.sessionName,
      runtime: a.runtime,
      startup_status: a.startupStatus,
      // The seat's newest session is detached or exited: its startup_status is history.
      ...(a.down ? { down: true } : {}),
    })),
    first_unready_since: status.firstUnreadySince,
    variant: status.variant,
    detail: status.detail,
    // A boot failure the kernel has recovered from; kernel_state then reads ready.
    last_boot_failure: status.lastBootFailure,
    // The boot is the restore of an existing kernel, not a first boot ("in_progress" | "finished"):
    // `rig start` goes on to the other rigs whatever it reports.
    ...(status.existingRestore ? { existing_restore: status.existingRestore } : {}),
    // Why a runtime the kernel started has an unconfirmed sign-in (its check couldn't decide).
    ...(status.signInUnconfirmed ? { sign_in_unconfirmed: status.signInUnconfirmed } : {}),
    // Why this home's seats run on a tmux server of its own, when the home chose it itself at its first kernel boot.
    ...(status.tmuxServerNote ? { tmux_server_note: status.tmuxServerNote } : {}),
  };
}
