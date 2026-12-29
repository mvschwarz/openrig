import { parse as parseToml } from "smol-toml";
import { shellQuote } from "../adapters/shell-quote.js";
import type { CodexVisibleLayer } from "./codex-core-plugin-install.js";

// Who answers a Codex seat's approval requests, and which approval choices a Codex version still accepts.
//
// Codex 0.180.0 sends approval requests to automatic review (a model approves or denies them instead of the person) when
// no configuration names a reviewer, for a session on OpenAI's provider with Codex's guardian_approval feature on,
// approval on-request and the workspace-write sandbox. A conversation started that way keeps it on every resume. Earlier
// versions default to the person. OpenRig's plain workspace-write floor (no `-a`) and an explicit on-request choice ask a
// person, so their launches (fresh, resume, fork, restore and an in-place restart) name the person: Codex's `user`
// reviewer, a configuration key since Codex 0.115.0 (an older Codex ignores the key). A config file Codex loads for the
// seat that names a reviewer itself decides instead. Codex lists `-c approvals_reviewer` among its deprecated overrides,
// so the override is checked again at each Codex version.

/** OpenRig's launch override naming the person as the approvals reviewer. */
export const CODEX_REVIEWER_PERSON_OVERRIDE = 'approvals_reviewer="user"';

/** The approval a Codex launch selects, as far as its reviewer goes: OpenRig's plain `-s workspace-write` floor (no
 *  `-a`), or a seat's explicit approval. A named profile alone, YOLO and full bypass choose their own and have none. */
export type CodexLaunchApproval = "floor" | "on-request" | "never" | "untrusted";

const isTable = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** The config file that names this seat's approvals reviewer: `approvals_reviewer` at a file's top level, or in its
 *  `[profiles.<name>]` table for the selected profile (with none selected, the one that file's own `profile` selects).
 *  A project's `.codex/config.toml` counts only at its top level: Codex drops `profile` and `profiles` from project files.
 *  Undefined when no readable file does; a file that can't be read or parsed can't say. */
export function codexConfiguredReviewer(layers: readonly CodexVisibleLayer[], profile?: string): string | undefined {
  for (const layer of layers) {
    if (layer.state !== "read") continue;
    let config: unknown;
    try { config = parseToml(layer.content); } catch { continue; }
    if (!isTable(config)) continue;
    if (Object.hasOwn(config, "approvals_reviewer")) return layer.path;
    if (layer.project) continue;
    const selected = profile ?? (typeof config.profile === "string" ? config.profile : undefined);
    const profiles = config.profiles;
    const table = selected && isTable(profiles) && Object.hasOwn(profiles, selected) ? profiles[selected] : undefined;
    if (isTable(table) && Object.hasOwn(table, "approvals_reviewer")) return layer.path;
  }
  return undefined;
}

/** The launch argument naming the person as the reviewer: for the floor and on-request, unless a config file Codex loads
 *  for the seat names a reviewer. Never, untrusted, full bypass and a profile alone get none. */
export function codexReviewerArg(approval: CodexLaunchApproval | undefined, layers: readonly CodexVisibleLayer[], profile?: string): string {
  if (approval !== "floor" && approval !== "on-request") return "";
  return codexConfiguredReviewer(layers, profile) === undefined ? ` -c ${shellQuote(CODEX_REVIEWER_PERSON_OVERRIDE)}` : "";
}

/** Codex 0.149.0 retired the untrusted approval policy: `-a untrusted` fails its argument check, and
 *  `approval_policy = "untrusted"` (in a file or a `-c` override) fails its configuration load, so no launch argument
 *  selects it there. Older versions accept `-a untrusted`. A 0.149.0 prerelease or an unread version isn't counted:
 *  its launch is left to Codex. */
export function codexRetiredUntrusted(version?: string): boolean {
  const match = version ? /^(\d+)\.(\d+)(?:\.(\d+))?(.*)$/.exec(version.trim()) : null;
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (major > 0 || minor > 149) return true;
  if (minor < 149) return false;
  return match[4] === "" || Number(match[3] ?? 0) > 0;
}

/** Why a launch that selects untrusted approval isn't sent to a Codex that retired it, and what to choose instead. */
export function codexUntrustedRetiredRefusal(version: string): string {
  return `Codex ${version} no longer accepts the untrusted approval policy, which Codex retired in 0.149.0: it stops with `
    + `"invalid value 'untrusted' for '--ask-for-approval <APPROVAL_POLICY>'", and the same choice in its configuration stops it too. `
    + `No agent was started. To start this seat, choose approval on-request, where Codex asks you before it goes outside the `
    + `sandbox, or never: rig seat set-permissions <seat> --codex-permissions <file.json> --reason "<why>".`;
}
