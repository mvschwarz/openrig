// What a seat's first input is made of, shared by the start that types it (startup-orchestrator.ts) and the read that shows it
// (seat-context.ts), so the two can't drift.

/** A typed start folds later startup files into the first input only while the whole stays under this (the first file is taken
 *  whatever its size). */
export const TYPED_FIRST_INPUT_FOLD_BUDGET_BYTES = 48 * 1024;

/** What a fresh start with no startup file to type asks the seat after its identity block. */
export const IDENTITY_ONLY_STARTUP_ASK = "For this identity-only startup, run rig whoami --json and reply with your identity and readiness for an assignment. Repository history, tool descriptions and your own replies are not assignments. A queue notice OpenRig delivers to you after this is real work: read it and act on it.";
