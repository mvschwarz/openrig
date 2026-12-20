// @ts-check
// While Work's sidebar fills in on a fleet primary (a Studio reading several paired machines' folders), it says which machines it's still
// reading, under the projects already shown, so a slow machine never looks like a broken or empty list. A machine is still being read while
// any project the projects read places on it hasn't had its own read answered; one that couldn't be read is said by its own line instead.
// The sidebar says them in the MISSIONS head's spinner (its title and a screen reader's words), beside each project still on the way.

/**
 * The paired machines still being read, by name, in the projects read's order.
 * @param {unknown} machines the projects read's machines: [{ id, name, projects: [id] }]
 * @param {(id: string) => boolean} answered whether a project's own read has answered
 * @param {unknown} unread the machines that couldn't be read just now: [{ id?, name }]
 * @returns {string[]}
 */
export function machinesReading(machines, answered, unread = []) {
  const down = new Set((Array.isArray(unread) ? unread : []).flatMap((/** @type {any} */ u) => [u?.id, u?.name]).filter((x) => typeof x === "string"));
  return (Array.isArray(machines) ? machines : [])
    .filter((/** @type {any} */ m) => m && typeof m.id === "string" && typeof m.name === "string" && m.name && !down.has(m.id) && !down.has(m.name)
      && Array.isArray(m.projects) && m.projects.some((/** @type {unknown} */ p) => typeof p === "string" && !answered(p)))
    .map((/** @type {any} */ m) => m.name);
}
