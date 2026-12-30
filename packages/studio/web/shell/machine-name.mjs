// @ts-check
// A machine page's heading ("<workspace> machine"). An added hosted machine is already named as a machine
// ("Hosted machine 2", as written into ui.config.workspace), so a name that already has the WORD
// "machine" in it is shown as it is, never "Hosted machine 2 machine" (it ends in its number, so "ends in machine" would miss it). Pure, so a test runs it as the page does.

/** @param {unknown} ws the workspace name from the box's config */
export function machineName(ws) {
  const name = String(ws ?? "").replace(/\s+/g, " ").trim() || "This";
  return /\bmachine\b/i.test(name) ? name : `${name} machine`;
}
