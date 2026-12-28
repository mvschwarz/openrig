import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readPlatformEnv } from "@openrig/daemon/windows-launch";
// The one home rule (an empty HOME counts as unset; never /tmp), shared with the daemon and the openrig-core hooks.
import { userHome } from "@openrig/daemon/openrig-home";

export { userHome };

const warnedKeys = new Set<string>();

/**
 * Sentinel file a QA/test fixture drops in its scratch OPENRIG_HOME to mark
 * the home as fixture-scoped. This is the preferred (most-honest) signal.
 */
export const FIXTURE_HOME_MARKER = ".openrig-fixture";

/**
 * OPR.0.4.3.12 — PATH-ONLY predicate: is `home` a fixture-scoped OpenRig home?
 *
 * Recognizes a fixture home by EITHER an explicit sentinel marker file
 * (`.openrig-fixture`, preferred/most-honest) OR the temp-path QA convention
 * (an `openrig-qa*` home under a system temp root, e.g.
 * `OPENRIG_HOME=/tmp/openrig-qa-…-home`).
 *
 * Deliberately has NO ConfigStore dependency: `ConfigStore` imports this
 * module, so importing it here would create a cycle. Callers that need the
 * divergent-daemon-target confirmation (restore-check) compose this path
 * predicate with `ConfigStore.resolveWithSource` at the call site.
 */
export function isFixtureScopedHome(home: string): boolean {
  if (!home) return false;
  // 1. Explicit sentinel marker file in the home — the most honest signal.
  if (existsSync(join(home, FIXTURE_HOME_MARKER))) return true;
  // 2. Temp-path QA-fixture convention: an `openrig-qa*` home under a
  //    system temp root.
  const tempRoots = [tmpdir(), "/tmp", "/private/tmp", "/var/folders"];
  const pathKey = (value: string): string => process.platform === "win32"
    ? value.replace(/\\/g, "/").toLowerCase()
    : value;
  const homeKey = pathKey(home);
  const underTemp = tempRoots.some(
    (root) => {
      const key = pathKey(root);
      return homeKey === key || homeKey.startsWith(key.endsWith("/") ? key : `${key}/`);
    },
  );
  return underTemp && /(^|\/)openrig-qa[^/]*/.test(homeKey);
}

export function getOpenRigHome(env: NodeJS.ProcessEnv = process.env): string {
  const configured = readOpenRigEnv("OPENRIG_HOME", "RIGGED_HOME", env);
  if (configured !== undefined) return configured;
  return join(userHome(env), ".openrig");
}

export function getLegacyRiggedHome(): string {
  return join(userHome(), ".rigged");
}

export const OPENRIG_HOME = getOpenRigHome();
export const LEGACY_RIGGED_HOME = getLegacyRiggedHome();

function warnOnce(key: string, message: string): void {
  if (warnedKeys.has(key)) return;
  warnedKeys.add(key);
  console.warn(message);
}

export function readOpenRigEnv(primary: string, legacy?: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const primaryValue = readPlatformEnv(env, primary);
  if (primaryValue !== undefined && primaryValue !== "") return primaryValue;

  if (legacy) {
    const legacyValue = readPlatformEnv(env, legacy);
    if (legacyValue !== undefined && legacyValue !== "") {
      warnOnce(`env:${legacy}`, `Warning: ${legacy} is deprecated; use ${primary} instead.`);
      return legacyValue;
    }
  }

  return undefined;
}

/** An explicit daemon URL with trailing slashes removed, so `http://h:7433/` addresses the
 *  same daemon as `http://h:7433`. A URL with a query or fragment is returned exactly as
 *  written, and so is a value that would strip down to no host (such as `/`), which stays
 *  an explicit (if invalid) target. */
export function normalizeOpenRigUrl(raw: string): string {
  if (/[?#]/.test(raw)) return raw;
  const stripped = raw.replace(/\/+$/, "");
  return /:\/\/[^/]/.test(stripped) ? stripped : raw;
}

/** OPENRIG_URL (legacy RIGGED_URL), normalized by normalizeOpenRigUrl. `env` defaults to
 *  process.env; callers with an injected environment pass theirs. */
export function readOpenRigUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = readOpenRigEnv("OPENRIG_URL", "RIGGED_URL", env);
  return raw === undefined ? undefined : normalizeOpenRigUrl(raw);
}

export function getPreferredOpenRigHome(): string {
  const openrigHome = getOpenRigHome();
  const legacyRiggedHome = getLegacyRiggedHome();

  if (existsSync(openrigHome)) return openrigHome;
  if (existsSync(legacyRiggedHome)) {
    warnOnce(
      "path:home",
      `Warning: using legacy state directory ${legacyRiggedHome}; migrate to ${openrigHome}.`,
    );
    return legacyRiggedHome;
  }
  return openrigHome;
}

export function getDefaultOpenRigPath(filename: string): string {
  return join(getOpenRigHome(), filename);
}

export function getCompatibleOpenRigPath(filename: string): string {
  const openrigHome = getOpenRigHome();
  const legacyRiggedHome = getLegacyRiggedHome();
  const primaryPath = join(openrigHome, filename);
  if (existsSync(primaryPath)) return primaryPath;

  const legacyPath = join(legacyRiggedHome, filename);
  if (existsSync(legacyPath)) {
    warnOnce(
      `path:${filename}`,
      `Warning: using legacy state path ${legacyPath}; migrate to ${primaryPath}.`,
    );
    return legacyPath;
  }

  return primaryPath;
}
