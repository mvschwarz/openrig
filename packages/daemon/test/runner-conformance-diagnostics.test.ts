import { describe, expect, it } from "vitest";
import { check, hasTmux } from "./helpers/runner-conformance.js";

describe.skipIf(!hasTmux)("case 4b failure diagnostics", () => {
  it("reports ordered permission events and identifiers without changing the failed checks", async () => {
    const { code, report } = await check(["--cases", "4b"], " --break deliver-twice --break hold-after-withdraw");
    expect(code).toBe(1);
    const failures = report.results.find((result) => result.id === "4b")!.checks.filter((item) => !item.ok);
    const trace = (name: string) => {
      const detail = failures.find((item) => item.name === name)?.detail;
      expect(detail).toContain("; timeline=");
      return JSON.parse(detail!.split("; timeline=")[1]);
    };
    const allow = trace("allow: it's delivered once");
    expect(allow.sessionId).toBe("check-4b-allow@runner-check");
    expect(allow.requestId).toEqual(expect.any(Number));
    expect(allow.events.find((event: { event: string }) => event.event === "submit").requestId).toBe(allow.requestId);
    expect(allow.nativeRef).toBeTruthy();
    expect(allow.events.map((event: { event: string }) => event.event)).toEqual(expect.arrayContaining(["request", "submit", "read", "answer", "Stop"]));
    expect(allow.events.map((event: { elapsedMs: number }) => event.elapsedMs)).toEqual([...allow.events.map((event: { elapsedMs: number }) => event.elapsedMs)].sort((a: number, b: number) => a - b));
    expect(allow.elapsedMs).toBeGreaterThanOrEqual(allow.events.at(-1).elapsedMs);
    const pending = trace("pending: after /abort, the turn's end is reported, holding nothing");
    expect(pending.sessionId).toBe("check-4b-pending@runner-check");
    expect(pending.requestId).toEqual(expect.any(Number));
    expect(pending.events.map((event: { event: string }) => event.event)).toContain("withdraw");
  }, 90_000);
});
