// @ts-check
// The other machines this Studio steers (home's Core host registry, through the Machines place's list: GET /api/places/machines/ →
// { machines: [{ id, name, reach }] }). Work, Needs you, Files and Sign-ins read only this machine; with other machines paired, an empty
// answer here isn't the fleet's, so those pages say so. One read per page (ctx), shared by every part of the page that asks; the host
// keeps the list itself for a few seconds, so a page that asks again soon costs nothing on Core.

const reads = new WeakMap(), settled = new WeakMap();
/** The paired machines: an array (empty when there are none), or null when the list couldn't be read (a page then reads as it always has,
 *  never as "paired"). Never throws. @param {any} ctx @returns {Promise<{ id: string, name: string }[] | null>} */
export function pairedMachines(ctx) {
  if (!ctx || typeof ctx.api !== "function") return Promise.resolve(null);
  if (!reads.has(ctx)) {
    reads.set(ctx, Promise.resolve(ctx.api("/api/places/machines/")).then((r) => (r && r.ok !== false && !r.why && Array.isArray(r.machines)
      ? r.machines.filter((/** @type {any} */ m) => m && typeof m.id === "string" && m.id) : null), () => null)
      .then((list) => { settled.set(ctx, list); return list; }));
  }
  return reads.get(ctx);
}
/** Whether this page's read (pairedMachines, already answered) listed other machines: for a part drawn after the page awaited it. false
 *  before it answers or when it couldn't be read. @param {any} ctx */
export const pairedNow = (ctx) => !!ctx && typeof ctx === "object" && hasPaired(settled.get(ctx));
/** Whether a pairedMachines answer lists at least one other machine. @param {unknown} list */
export const hasPaired = (list) => Array.isArray(list) && list.length > 0;
