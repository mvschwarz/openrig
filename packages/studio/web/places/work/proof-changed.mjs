// @ts-check
// A slice's changed proof, read one way by Work's page (plan.mjs: Proven, Where, the step board) and its server (work.mjs run.proven).
/** Whether a slice's proof may not apply to its new wording: Studio's own reading after a what-change (planproof's derive, spread onto the
 *  slice): counts.applicabilityUnknown, or the stage's code { key: "unknown", reason: "changed" }, never its sentence. Core's scope.stage is a
 *  string (the SPEC's own stage) and never says changed. Such a slice is never Proven anywhere on its row. */
export const proofChanged = (/** @type {any} */ s) => {
  const st = s?.stage && typeof s.stage === "object" ? s.stage : null;
  // changedProof: the mission summary's mark (work.mjs), which keeps it where a slice's work read failed and no counts are sent.
  return s?.changedProof === true || s?.counts?.applicabilityUnknown === true || (st?.key === "unknown" && st.reason === "changed");
};
