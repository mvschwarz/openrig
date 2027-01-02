/** A dispatched acceptEdits launch with none of the optional Claude settings. Null is observed absence; omission is unknown. */
export const CLAUDE_FLOOR_EFFECT = {
  runtime: "claude-code",
  axis: "permission",
  state: "observed",
  value: "acceptEdits",
  reason: "emitted_launch_arguments",
  claudeAutoMode: null,
  claudeDenyInsteadOfPrompting: null,
  claudeDeniedMcpServers: null,
} as const;
