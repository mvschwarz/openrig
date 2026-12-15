/** A capability/context lookup failed, rather than rejecting an explicit choice or changed target. */
export class NativePermissionSupportUnavailable extends Error {
  constructor(message: string, readonly availabilityReason: string = message) { super(message); }
}

/** The permission defaults this seat used before its automatic new-team choice. */
export interface AutomaticPermissionFallback {
  kernelAuthority: boolean;
  teamPermissionDefault: boolean;
}

export function automaticPermissionFallbackWarning(error: unknown, mode: string | undefined,
  fallback: AutomaticPermissionFallback | undefined): string | undefined {
  if (mode !== "auto" || !fallback || !(error instanceof NativePermissionSupportUnavailable)) return undefined;
  return `Native Auto default unavailable (${error.availabilityReason}); launching with the existing permission defaults. The saved Auto choice is unchanged.`;
}

/** Native permission choices are future-launch settings, not work posture. */
export interface NativePermissionSelection {
  runtime: "codex" | "claude-code";
  mode: string;
}

/** Missing managed-launch wiring must never fall back to daemon-local help. */
export async function unresolvedClaudePermissionModes(): Promise<string[] | null> {
  throw new NativePermissionSupportUnavailable("Claude seat launch context is unresolved; native mode support is unavailable. Selection/launch refused without a fallback.", "managed launch wiring is unavailable");
}

export function validateNativePermissionSelection(
  runtime: string,
  mode: string,
  supportedClaudeModes: readonly string[] | null = null,
): NativePermissionSelection {
  if (runtime !== "codex" && runtime !== "claude-code") {
    throw new Error(`Per-seat permission mode is unsupported for runtime '${runtime}'. Pi resource trust is separate.`);
  }
  if (mode === "floor" || mode === "full_bypass") return { runtime, mode };
  if (runtime === "codex") throw new Error("Codex permission mode must be floor or full_bypass (or inherit to clear the selection).");
  // Only an exact, shell-safe option advertised by the installed harness is accepted.
  if (!supportedClaudeModes) throw new NativePermissionSupportUnavailable("Claude permission options are unavailable; selection was not changed.", "the installed harness permission options could not be read");
  if (!/^[A-Za-z][A-Za-z0-9]*$/.test(mode)) {
    throw new Error(`Claude permission mode '${mode}' is not supported by the installed harness.`);
  }
  if (!supportedClaudeModes.includes(mode)) {
    throw new NativePermissionSupportUnavailable(`Claude permission mode '${mode}' is not supported by the installed harness.`,
      `the installed harness does not advertise '${mode}'`);
  }
  return { runtime, mode };
}

export function permissionBindingOverride(selection: NativePermissionSelection | null): {
  launchPosture?: "floor" | "full_bypass";
  permissionMode?: string;
} {
  if (!selection) return {};
  if (selection.mode === "floor" || selection.mode === "full_bypass") return { launchPosture: selection.mode };
  if (selection.runtime !== "claude-code") throw new Error("Invalid persisted native permission selection.");
  return { permissionMode: selection.mode };
}
