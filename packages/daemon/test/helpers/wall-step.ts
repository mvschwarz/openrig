import { vi } from "vitest";

/** Lets a test step the wall clock (Date.now() and new Date()) forward by `stepMs` while timers and performance.now() run
 *  on, as a clock correction does. Undo with vi.unstubAllGlobals(). */
export function stepWallClock(stepMs = 2_300): { step: () => void } {
  const RealDate = Date;
  let offsetMs = 0;
  vi.stubGlobal("Date", class extends RealDate {
    constructor(...args: unknown[]) { if (args.length === 0) super(RealDate.now() + offsetMs); else super(...(args as [number])); }
    static override now() { return RealDate.now() + offsetMs; }
  });
  return { step: () => { offsetMs += stepMs; } };
}
