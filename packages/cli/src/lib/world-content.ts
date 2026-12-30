import { DaemonResponseError, type DaemonClient } from "../client.js";
import type { SystemWorldContextSelection } from "@openrig/daemon/system-world";

/** One composed piece of a world pack, as the daemon's profile route returns it. */
export interface WorldContentPiece {
  atomId: string;
  address: string;
  sourceKind: string;
  text: string;
  estimatedTokens: number;
}

/** What `rig context work-install --deliver` gives for one world: the System World's refs, then the project's
 *  install.worlds. `note` says why a declared profile wasn't used or why a pack is left for later; `warnings` are the
 *  route's own notices, passed on; `error` means nothing of that world was delivered. */
export interface WorldContent {
  ref: string;
  from: "system" | "project";
  profile: string | null;
  pieces: WorldContentPiece[];
  note?: string;
  warnings?: string[];
  error?: string;
}

/** The selected work, for a declared profile that composes the project, mission and slice. `limit` says why it can't be
 *  passed (for example, no slice is selected). `outsideLegacyWorkTree` says the legacy request omitted mission and slice;
 *  otherwise it kept them without a project. A refused enriched request can replay that same legacy request. */
export type WorldWork = { project?: string; mission: string; slice: string; outsideLegacyWorkTree?: boolean } | { limit: string };

type ProfileWire = { pieces?: WorldContentPiece[]; warnings?: string[]; provenanceWarnings?: string[]; error?: string; message?: string };
type PreviewWire = { bundleText?: string; estimatedTokens?: number; missingFiles?: Array<{ path: string; role: string }> };

const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * Compose each selected world's fresh profile through the daemon's existing profile route, in order. A world's
 * declared profile for this runtime is used when it composes here, with the selected mission and slice when the profile
 * needs them and the route can read them; otherwise it falls back to the pack's own fresh atoms, and says why. A pack with
 * no atoms has no profile to compose: one the project selected is delivered whole through the same reader
 * `rig context get` uses; one the System World lists is named with its size and that command, not pushed whole.
 */
export async function composeWorlds(input: {
  client: DaemonClient;
  selections: Array<{ selection: SystemWorldContextSelection; from: "system" | "project" }>;
  runtime: string;
  seat?: { rig: string; seat: string };
  work?: WorldWork;
  resolveRef: (ref: string) => Promise<string>;
}): Promise<WorldContent[]> {
  const out: WorldContent[] = [];
  const work = input.work && "mission" in input.work && SEGMENT.test(input.work.mission) && SEGMENT.test(input.work.slice) ? input.work : undefined;
  const legacyWork = work?.outsideLegacyWorkTree ? undefined : work && { mission: work.mission, slice: work.slice };
  const workLimit = input.work && "limit" in input.work ? input.work.limit : undefined;
  for (const { selection, from } of input.selections) {
    const declared = input.runtime === "claude" || input.runtime === "codex"
      ? selection.profiles?.[input.runtime] ?? null : null;
    const base: WorldContent = { ref: selection.ref, from, profile: null, pieces: [] };
    let relativePath: string;
    try {
      relativePath = await input.resolveRef(selection.ref);
    } catch (err) {
      out.push({ ...base, error: (err as Error).message });
      continue;
    }
    // The selected work goes only with a declared profile: without one, the route would add its default work walk to
    // every pack, repeating the files this command already delivers.
    const compose = (profile: string | null, profileWork: typeof work) => {
      const params = new URLSearchParams({ ref: relativePath, situation: "fresh", runtime: input.runtime });
      if (profile) params.set("profile", profile);
      if (input.seat && SEGMENT.test(input.seat.rig) && SEGMENT.test(input.seat.seat)) {
        params.set("rig", input.seat.rig);
        params.set("seat", input.seat.seat);
      }
      if (profile && profileWork) {
        if (profileWork.project !== undefined) params.set("project", profileWork.project);
        // Planning already selected this workspace; rig/seat only supply seat context.
        else params.set("workSource", "workspace");
        params.set("mission", profileWork.mission);
        params.set("slice", profileWork.slice);
      }
      return input.client.get<ProfileWire>(`/api/context-packs/library/by-ref/profile?${params.toString()}`);
    };
    let note: string | undefined;
    try {
      let res;
      try {
        res = await compose(declared, work);
      } catch (err) {
        if (!(declared && work?.project !== undefined && err instanceof DaemonResponseError && err.status >= 400)) throw err;
        res = { status: err.status, data: { message: err.message } };
      }
      let usedProfile = declared;
      if (declared && work?.project !== undefined && res.status !== 200) {
        const why = res.data?.message ?? res.data?.error ?? `HTTP ${res.status}`;
        note = `the request with selected work failed (${why}), so the profile was retried with its legacy workspace context`;
        res = await compose(declared, legacyWork);
      }
      if (declared && res.status === 400 && res.data?.error === "profile_context_missing") {
        const why = res.data.message ?? "it needs more context";
        note = `${note ? `${note}; ` : ""}its ${input.runtime} profile "${declared}" didn't compose here (${why}${workLimit ? `; ${workLimit}` : ""}), so this is the pack's own fresh context`;
        usedProfile = null;
        res = await compose(null, undefined);
      }
      if (res.status === 200) {
        const warnings = [...(res.data?.warnings ?? []), ...(res.data?.provenanceWarnings ?? [])];
        out.push({ ...base, profile: usedProfile, pieces: res.data?.pieces ?? [], ...(note ? { note } : {}),
          ...(warnings.length > 0 ? { warnings } : {}) });
        continue;
      }
      if (res.status === 422 && res.data?.error === "no_atoms") {
        const whole = await input.client.get<PreviewWire>(
          `/api/context-packs/library/by-ref/preview?ref=${encodeURIComponent(relativePath)}`);
        if (from === "project") {
          if (whole.status !== 200 || typeof whole.data?.bundleText !== "string") {
            out.push({ ...base, ...(note ? { note } : {}), error: `the pack declares no atoms and its whole text couldn't be read (HTTP ${whole.status})` });
            continue;
          }
          const missing = (whole.data.missingFiles ?? []).map((file) => `${file.path} (${file.role}) is listed by the pack but missing`);
          out.push({ ...base, note: `${note ? `${note}; ` : ""}the pack declares no atoms, so this is its whole text, as rig context get serves it`,
            pieces: [{ atomId: "whole-pack", address: relativePath, sourceKind: "library", text: whole.data.bundleText,
              estimatedTokens: whole.data.estimatedTokens ?? 0 }],
            ...(missing.length > 0 ? { warnings: missing } : {}) });
          continue;
        }
        const size = whole.status === 200 && typeof whole.data?.estimatedTokens === "number" ? `about ${whole.data.estimatedTokens} tokens` : "size unknown";
        out.push({ ...base, note: `${note ? `${note}; ` : ""}no profile to compose (the pack declares no atoms); it's ${size} whole, so load it when it's needed: rig context get ${selection.ref}` });
        continue;
      }
      out.push({ ...base, ...(note ? { note } : {}), error: res.data?.message ?? res.data?.error ?? `the daemon returned HTTP ${res.status}` });
    } catch (err) {
      out.push({ ...base, ...(note ? { note } : {}), error: (err as Error).message });
    }
  }
  return out;
}

/** The text form: one header per world, then its pieces as `rig context profile` prints them. */
export function worldContentLines(worlds: WorldContent[]): string[] {
  const lines: string[] = [];
  for (const world of worlds) {
    const label = `${world.from === "system" ? "System World" : "project world"} ${world.ref}${world.profile ? `, profile ${world.profile}` : ""}`;
    if (world.error) {
      lines.push(`=== ${label} (not delivered: ${world.error}) ===`);
      if (world.note) lines.push(`(${world.note})`);
      continue;
    }
    lines.push(`=== ${label} ===`);
    if (world.note) lines.push(`(${world.note})`);
    for (const warning of world.warnings ?? []) lines.push(`(warning: ${warning})`);
    for (const piece of world.pieces) {
      lines.push(`--- ${piece.atomId} [${piece.sourceKind}] ${piece.address} (~${piece.estimatedTokens} tokens)`);
      lines.push(piece.text);
      lines.push("");
    }
  }
  return lines;
}
