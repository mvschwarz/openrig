// The kernel is the person's own team: its Advisor and Operator (and, where it runs, its Queue worker). On screens they carry their
// pod's name, never a title, and Studio's own "What it's for" line, since Core's kernel defines no summary. The
// address stays the address (About › Copy address gives advisor-lead@kernel).
export const KERNEL_RIG = "kernel";
export const KERNEL_TEAM = Object.freeze({
  "advisor.lead": Object.freeze({ name: "Advisor", whatFor: "The one you talk to. Catches you up, brings you what needs you, and writes your morning front page." }),
  "operator.agent": Object.freeze({ name: "Operator", whatFor: "Works in the background. Organizes your Claude and Codex sessions, and keeps OpenRig running." }),
  "queue.worker": Object.freeze({ name: "Queue worker", whatFor: "Sorts new requests so your Advisor and Operator see them in order." }),
});
/** The kernel member's name and line, or null for any other agent. @param {string | null | undefined} rig @param {string | null | undefined} logicalId */
export const kernelMember = (rig, logicalId) => (rig === KERNEL_RIG && typeof logicalId === "string" && Object.hasOwn(KERNEL_TEAM, logicalId) ? KERNEL_TEAM[logicalId] : null);
