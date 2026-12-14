import type { TmuxAdapter } from "../../src/adapters/tmux.js";
import type { SeatDeliveryGuard } from "../../src/domain/seat-delivery-guard.js";

/** Keep the same pane identity, but let a person edit while the cleanup key resolves its target. */
export function refuseEnterDuringLaunch(adapter: TmuxAdapter, editDuringLookup: () => void) {
  let pasted = false;
  let refused = false;
  adapter.deliveryGuard = {
    attachInputInspection() {},
    input: (_name: string, fn: () => Promise<unknown>) => fn(),
    target: (session: string) => ({ session, pane: "%1", nodeId: "worker" }),
    needsInputCheck: () => false,
    checkInput() {},
  } as unknown as SeatDeliveryGuard;
  adapter.listSessionPanes = async () => {
    if (refused) editDuringLookup();
    return [{ id: "%1", index: 0, cwd: "/work", width: 80, height: 24, active: true }];
  };
  return () => {
    if (!pasted) { pasted = true; return; }
    refused = true;
    throw new Error("selection changed");
  };
}
