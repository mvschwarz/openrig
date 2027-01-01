// OPR.0.5.3.3 — spec-validation advisory: alias-form model pins.
//
// CANONICAL_MODEL_PINS below is the SINGLE alias mapping home (f7dfca0c): this advisory nudges
// spec authors toward canonical ids at `rig spec validate` time, and the model-divergence
// detector canonicalizes the PINNED string through the same map before comparing (modelsMatch),
// so a known alias pin running exactly its canonical model no longer proclaims a false
// divergence. Do not grow a second mapping anywhere else.
//
// It is an ADVISORY, never an error (FAIL-OPEN): an alias pin a human already wrote still
// validates, and the nudge stands — canonical pins keep specs exact at the source. (The
// migration-bridge deletion contract this module's filename once triggered is completed: the
// bridge is deleted from model-divergence-monitor.ts.)

/** Measured alias -> canonical model-id map (keys lower-cased, values canonical ids). The ONE
 *  mapping home for both spec validation and the runtime detector; extend only as further alias
 *  forms are measured.
 *
 *  NULL-PROTOTYPE on purpose (r2 BLOCKING-1, f7dfca0c round 2): pins are arbitrary user strings,
 *  and on an ordinary object a lookup like map["constructor"] or map["__proto__"] returns an
 *  INHERITED Object.prototype member instead of undefined — the detector then threw mid-pass and
 *  the advisory fabricated a canonical id. With no prototype, every non-measured key reads
 *  undefined and both consumers' `?? `/null fallbacks behave. Keep this representation when
 *  extending the map; the suites pin the prototype and the behavior.
 *
 *  opus and sonnet are measured via reporter-observed ids on Claude Code 2.1.355 (#5274): Opus 5.6
 *  and Sonnet 5.6. The table keeps one id per alias, so a seat on an older Claude Code that still
 *  resolves opus or sonnet to the 5.5 ids would now read as divergent: one entry per alias cannot
 *  represent both resolutions. haiku stays at Claude Code 2.1.322's `/model` picker value on the
 *  Anthropic API (test/fixtures/claude-model-2.1.322.txt): Haiku 5.5, pending measurement. Update
 *  them when Claude Code moves an alias. fable stays at claude-fable-5-1: Claude Code resolves it to Fable 5.1
 *  or Fable 5.2 depending on its version, and one entry can't follow both, so moving it would make a
 *  seat observed on claude-fable-5-1 compare as divergent. Other providers resolve some aliases to
 *  older models, which this map doesn't follow either. best isn't in the picker: Claude Code's
 *  model-config page ("Model aliases") says it uses the same model as opus, so move the two together. */
export const CANONICAL_MODEL_PINS: Record<string, string> = Object.assign(
  Object.create(null) as Record<string, string>,
  {
    opus: "claude-opus-5-6",
    best: "claude-opus-5-6",
    fable: "claude-fable-5-1",
    sonnet: "claude-sonnet-5-6",
    haiku: "claude-haiku-5-5",
  },
);

/** Claude Code selectors the map above leaves out because no one model id stands for them, with or
 *  without the `[1m]` context-window suffix. */
export function isUnmappedClaudeSelector(pin: string): boolean {
  return /^(?:default|opusplan)(?:\[1m\])?$/i.test(pin.trim());
}

/**
 * If `pin` is a known alias form, return a named advisory stating the canonical id; if it is a
 * selector with no fixed model id, say so; else null.
 * `where` locates the pin in the spec (e.g. "pods.dev.members.driver").
 */
export function aliasModelPinAdvisory(pin: unknown, where: string): string | null {
  if (typeof pin !== "string" || pin.trim() === "") return null;
  if (isUnmappedClaudeSelector(pin)) {
    return `${where}: model pin "${pin}" is a Claude Code selector with no fixed model id. ` +
      `On a Claude Code seat the divergence check reads unknown; pin a full model id to have it checked there.`;
  }
  const canonical = CANONICAL_MODEL_PINS[pin.trim().toLowerCase()];
  if (!canonical) return null;
  return `${where}: model pin "${pin}" is an alias form — pin the canonical id "${canonical}" ` +
    `(5.3 prefers canonical pins at the source; the runtime detector canonicalizes known aliases ` +
    `through this same map, but an unrecognised alias still proclaims divergence).`;
}
