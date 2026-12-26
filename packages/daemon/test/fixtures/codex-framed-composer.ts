// #5213's reported Codex 0.179 layout, with synthetic draft/footer variants. This is a layout fixture,
// not a native capture; the completion row above it supplies the existing idle-seat evidence.
export const CODEX_FRAME_RULE = "────────────────────────────────────────";
export const CODEX_FRAME_STATUS = "  Model high · ~/project · thread name";
export const CODEX_FRAME_HINT = "  ← for agents · ? for shortcuts                ⚠ 1 warning · f2 to view";

export function codexFramedComposer(body = "Ask Codex to do anything", footer = [CODEX_FRAME_STATUS, CODEX_FRAME_HINT]): string {
  const rows = body.split("\n");
  return ["  Worked for 5m 15s • 7:12 PM", "", CODEX_FRAME_RULE, `› ${rows[0]}`,
    ...rows.slice(1).map(row => `  ${row}`), CODEX_FRAME_RULE, ...footer, ""].join("\n");
}
