/** A dispatched acceptEdits launch with neither optional Claude setting. Null is observed absence; omission is unknown. */
export const CLAUDE_FLOOR_EFFECT = {
  runtime: "claude-code",
  axis: "permission",
  state: "observed",
  value: "acceptEdits",
  reason: "emitted_launch_arguments",
  claudeAutoMode: null,
  claudeDenyInsteadOfPrompting: null,
} as const;
