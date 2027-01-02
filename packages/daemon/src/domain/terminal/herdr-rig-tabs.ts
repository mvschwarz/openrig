// A rig opened in Herdr: its agents in tabs of up to nine panes (a 3x3 grid), in as few tabs as the rig needs, with each pod kept whole in
// one tab where that costs no extra tab. Both Herdrs (the TUI and the app) lay a rig out by this one rule.

/** Panes in one tab: a 3x3 grid. */
export const TAB_PANES = 9;

/** One agent in a rig: its pod groups it (an agent with none is grouped with the agents beside it that have none). */
export interface RigSeat { seat: string; pod?: string | null }

/**
 * The rig's agents in tabs, in pod order. The number of tabs is always the fewest: ceil(agents / 9). A pod goes whole into the current
 * tab when it fits there; otherwise it starts the next tab when leaving the rest of this tab empty still keeps the fewest tabs; otherwise
 * (or when the pod has more than nine agents) it's split across tabs, filling each in turn.
 */
export function packRigTabs<T extends RigSeat>(seats: readonly T[], perTab = TAB_PANES): T[][] {
  const fewest = Math.ceil(seats.length / perTab);
  const pods: T[][] = [];
  for (const s of seats) {
    const last = pods.at(-1);
    if (last && (last[0]!.pod ?? "") === (s.pod ?? "")) last.push(s); else pods.push([s]);
  }
  const tabs: T[][] = [];
  let left = seats.length;
  for (const pod of pods) {
    let tab = tabs.at(-1);
    const room = tab ? perTab - tab.length : 0;
    if (!tab || (pod.length > room && pod.length <= perTab && tabs.length + Math.ceil(left / perTab) <= fewest)) {
      // A fresh tab: there's none yet, or this pod fits whole in one while the rest still fit in the fewest tabs.
      if (!tab || tab.length > 0) { tab = []; tabs.push(tab); }
    }
    for (const s of pod) {
      if (tab!.length === perTab) { tab = []; tabs.push(tab); }
      tab!.push(s);
    }
    left -= pod.length;
  }
  return tabs;
}
