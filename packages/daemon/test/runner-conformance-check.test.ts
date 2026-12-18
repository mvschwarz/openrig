import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { shellQuote } from "../src/adapters/shell-quote.js";
import { CHECK, LATE_TIMERS, check, failing, hasTmux, scaledClock } from "./helpers/runner-conformance.js";

// The contract as a whole, wrapper support, advisory results, declared skips and tolerance of slow machines. Each break
// in cases 1-9 is in runner-conformance-breaks, case 3b is in runner-conformance-beat, and case 4b's breaks and passing
// variants are in runner-conformance-ask-*.
// The full passing run and the late-timers run stay at real speed, the default-path controls. The other cases run on a
// clock 4 times faster that the check, the double and its fake agent all read (scaled-clock.cts), so each window and bound
// keeps its value in scaled time.
describe.skipIf(!hasTmux)("the runner conformance check", () => {
  it("passes every case for a runner that keeps the contract", async () => {
    const { code, report } = await check(["--resume", "--first-input"]);
    expect(failing(report)).toEqual([]);
    // 3b, the optional working beat, skips: this double sends no beats unless it's run with --beat.
    expect(report.summary).toEqual({ pass: 12, fail: 0, skip: 2, advisory: 2 });
    expect(report.results.find((r) => r.id === "3b")).toMatchObject({ status: "skip", reason: expect.stringContaining("optional") });
    expect(report.results.find((r) => r.id === "4c")).toMatchObject({ status: "advisory", met: true });
    expect(report.results.find((r) => r.id === "7c")).toMatchObject({ status: "advisory", met: true });
    expect(code).toBe(0);
  }, 120_000);

  // The check's start-up bound is for how long a runner takes to start, which no clock speeds up. A runner that needs 3.5 s
  // of real time to start would miss an 8 s bound read off a clock running 4 times faster (2 s of wall time). Each case that
  // waits on something a runner does at start-up gets that bound: the handshake (1, 1b), reopening (6) and the unknown
  // request the agent sends once started (8).
  it("gives a slow-starting runner its full start-up bound on the scaled clock", async () => {
    const clock = scaledClock();
    const { code, report } = await check(["--cases", "1,1b,6,8", "--resume", ...clock.args], "", [], 90_000, clock.env, "sleep 3.5 && ");
    expect(failing(report)).toEqual([]);
    expect(report.results.map((r) => [r.id, r.status])).toEqual([["1", "pass"], ["1b", "pass"], ["6", "pass"], ["8", "pass"]]);
    expect(code).toBe(0);
  }, 90_000);

  // A runner that starts slowly and then breaks a start-up promise is still caught, by the check meant for it and not by an
  // early timeout.
  it.each([
    ["record-on-failure", "1b", "no conversation in a launch record"],
    ["new-on-resume", "6", "no new conversation starts"],
  ])("catches %s from a slow-starting runner by its own check in case %s", async (broken, id, name) => {
    const clock = scaledClock();
    const { code, report } = await check(["--cases", id, "--resume", ...clock.args], ` --break ${broken}`, [], 90_000, clock.env, "sleep 3.5 && ");
    const result = report.results.find((r) => r.id === id)!;
    expect(result.status).toBe("fail");
    const failed = result.checks.filter((c) => !c.ok);
    expect(failed.map((c) => c.name)).toContainEqual(expect.stringContaining(name));
    // Every failure is the break's own: none is a wait that gave up before the runner had started.
    expect(failed.map((c) => c.name).filter((n) => /ends in an error or an exit|opens its conversation/.test(n))).toEqual([]);
    expect(code).toBe(1);
  }, 90_000);

  // A runner that never reaches the agent on the other-error reopen must not pass case 6 on checks that hold for an untouched launch.
  it("fails case 6 when the other-error reopen never reaches the agent within the start-up bound", async () => {
    const clock = scaledClock();
    const stall = 'if [ "$OPENRIG_RESUME_REF" = fake-elsewhere ]; then sleep 30; fi && ';
    const { code, report } = await check(["--cases", "6", "--resume", ...clock.args], "", [], 90_000, clock.env, stall);
    const result = report.results.find((r) => r.id === "6")!;
    expect(result.status).toBe("fail");
    expect(result.checks.filter((c) => !c.ok).map((c) => c.name)).toEqual(["other failure: the agent is asked to reopen and answers with an error"]);
    expect(code).toBe(1);
  }, 90_000);

  it("checks native-child wrapping and environment scrubbing when the runner declares wrapper support", async () => {
    const clock = scaledClock();
    const { code, report } = await check(["--cases", "10", "--launch-wrapper", ...clock.args], "", [], 90_000, clock.env);
    expect(failing(report)).toEqual([]);
    expect(report.results.map(r => [r.id, r.status])).toEqual([["10", "pass"]]);
    expect(code).toBe(0);
  }, 60_000);

  it.each(["ignore-wrapper", "leak-wrapper"])("rejects a runner that breaks wrapper conformance: %s", async mutation => {
    const clock = scaledClock();
    const { code, report } = await check(["--cases", "10", "--launch-wrapper", ...clock.args], ` --break ${mutation}`, [], 90_000, clock.env);
    expect(report.results).toMatchObject([{ id: "10", status: "fail" }]);
    expect(code).toBe(1);
  }, 60_000);

  // Section 9 marks the shutdown duty as proposed, and a runner may list what keeps running in its limits. So the check
  // reports it on its own, outside pass and fail and the exit status.
  it("reports an agent left running after the pane closes as an advisory result that doesn't fail the run", async () => {
    const clock = scaledClock();
    const { code, report } = await check(["--cases", "7b,7c", ...clock.args], " --break leave-agent", [], 90_000, clock.env);
    const shutdown = report.results.find((r) => r.id === "7c")!;
    expect(shutdown).toMatchObject({ status: "advisory", met: false });
    expect(shutdown.checks.filter((c) => !c.ok).map((c) => c.name)).toContainEqual(expect.stringContaining("closing the pane ends the agent process"));
    expect(report.results.find((r) => r.id === "7b")!.status).toBe("pass");
    expect(report.summary).toMatchObject({ fail: 0, advisory: 1 });
    expect(code).toBe(0);
  }, 90_000);

  // Section 7 lets a runner drop a person's words (OpenRig's `said`) and still keep the contract, so passing them on is
  // reported on its own, like the shutdown duty.
  it("reports a runner that drops the person's words as an advisory result that doesn't fail the run", async () => {
    const clock = scaledClock();
    const { code, report } = await check(["--cases", "4b,4c", ...clock.args], " --break drop-words", [], 90_000, clock.env);
    const words = report.results.find((r) => r.id === "4c")!;
    expect(words).toMatchObject({ status: "advisory", met: false });
    expect(words.checks.filter((c) => !c.ok).map((c) => c.name)).toContainEqual(expect.stringContaining("the person's words are queued to the agent as a prompt"));
    expect(report.results.find((r) => r.id === "4b")!.status).toBe("pass");
    expect(report.summary).toMatchObject({ fail: 0, advisory: 1 });
    expect(code).toBe(0);
  }, 90_000);

  it("skips resume and first input when the runner's preset declares neither, and says why", async () => {
    const clock = scaledClock();
    const { code, report } = await check(["--cases", "6,9", ...clock.args], "", [], 90_000, clock.env);
    expect(report.results.map((r) => [r.id, r.status])).toEqual([["6", "skip"], ["9", "skip"]]);
    expect(report.results.every((r) => r.reason)).toBe(true);
    expect(code).toBe(0);
  }, 60_000);

  // A busy machine delays the check's own timers. Case 1 must still pass a runner that writes its record only after the
  // answer: whether a record came early is read against the fake agent's log, not against a fixed settle.
  it("passes case 1 for a runner that keeps the contract when the check's own timers run late", async () => {
    const { code, report } = await check(["--cases", "1"], "", ["--experimental-strip-types", "--require", LATE_TIMERS]);
    expect(failing(report)).toEqual([]);
    expect(report.results.map((r) => [r.id, r.status])).toEqual([["1", "pass"]]);
    expect(code).toBe(0);
  }, 90_000);

  // A busy machine also delays the runner. Case 2 must still pass a runner that handles Ctrl-C late: the agent's turn
  // stays open until the cancel arrives, so only the runner's own delivery is timed.
  it("passes case 2 for a runner that keeps the contract when it handles Ctrl-C late", async () => {
    const clock = scaledClock();
    const { code, report } = await check(["--cases", "2", ...clock.args], " --interrupt-delay 4000", [], 90_000, clock.env);
    expect(failing(report)).toEqual([]);
    expect(report.results.map((r) => [r.id, r.status])).toEqual([["2", "pass"]]);
    expect(code).toBe(0);
  }, 90_000);

  // A refusal's Notification/permission_prompt may arrive late in the window case 4 accepts it in (the per-step bound,
  // 8 s here). This runner sends it 6 s after the refusal, past the 4 s the /abort cell's turn used to stay open, so the
  // cell must still reach a live turn and check that /abort sends session/cancel.
  it("passes case 4 for a runner whose permission_prompt arrives late in its window, and still checks the cancellation", async () => {
    const clock = scaledClock();
    const { code, report } = await check(["--cases", "4", ...clock.args], " --notify-delay 6000", [], 90_000, clock.env);
    expect(failing(report)).toEqual([]);
    const cancel = report.results[0]?.checks.find((c) => c.name === "denied_by_seat, then /abort: /abort sends session/cancel");
    expect(cancel?.ok).toBe(true);
    expect(report.results.map((r) => [r.id, r.status])).toEqual([["4", "pass"]]);
    expect(code).toBe(0);
  }, 90_000);

  // The refusal is held from the moment it's answered. A runner that posts its turn's Stop and only then, late, the
  // permission_prompt broke that hold before the notification arrived, so the hold check must still catch it.
  it("catches a turn-end Stop sent before a late permission_prompt in case 4", async () => {
    const clock = scaledClock();
    const { code, report } = await check(["--cases", "4", ...clock.args], " --break stop-before-late-notification --notify-delay 6000", [], 90_000, clock.env);
    const result = report.results.find((r) => r.id === "4")!;
    expect(result.status).toBe("fail");
    expect(result.checks.filter((c) => !c.ok).map((c) => c.name)).toContainEqual("denied_by_seat: no idle Stop or beat while holding that attention");
    expect(code).toBe(1);
  }, 90_000);

  it("keeps answering permissions and observing withdrawal while tmux commands are slow", async () => {
    const bin = mkdtempSync(join(tmpdir(), "runner-check-slow-tmux-"));
    const realTmux = spawnSync("sh", ["-c", "command -v tmux"], { encoding: "utf8" }).stdout.trim();
    expect(realTmux).not.toBe("");
    // Delayed process completion must not block the check's own HTTP stand-in. The scaled clock and every bound stay
    // unchanged, including case 4's 2 s response limit and case 4b's late-answer/withdrawal checks.
    writeFileSync(join(bin, "tmux"), `#!/bin/sh\nsleep 0.12\nexec ${shellQuote(realTmux)} "$@"\n`, { mode: 0o755 });
    const clock = scaledClock();
    try {
      const { code, report } = await check(["--cases", "4,4b", ...clock.args], " --startup-idle 0 --accepted-delay 4000", [], 90_000,
        { ...clock.env, PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` });
      expect(failing(report)).toEqual([]);
      expect(report.results.map(r => [r.id, r.status])).toEqual([["4", "pass"], ["4b", "pass"]]);
      expect(code).toBe(0);
    } finally { rmSync(bin, { recursive: true, force: true }); }
  }, 90_000);

  it("keeps long reads awake when a scripted answer timer fires before its deadline", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runner-check-early-answer-"));
    const timers = join(dir, "early-timers.cjs");
    // Fire the stand-in's 300 ms answer timers early. A pending reply must not consume the only wake for that answer.
    writeFileSync(timers, "const original = setTimeout;\nglobalThis.setTimeout = (fn, ms, ...rest) => original(fn, ms === 300 ? 100 : ms, ...rest);\n");
    try {
      const { code, report } = await check(["--cases", "4b"], "", ["--require", timers]);
      expect(failing(report)).toEqual([]);
      expect(report.results.map(r => [r.id, r.status])).toEqual([["4b", "pass"]]);
      expect(code).toBe(0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 90_000);

  it("still rejects an answer slower than 2 s when the per-step wait is longer", async () => {
    const { code, report } = await check(["--cases", "4", "--wait-ms", "16000"], " --permission-delay 2500");
    expect(report.results[0]?.status).toBe("fail");
    expect(report.results[0]?.checks.filter(c => !c.ok).map(c => c.name))
      .toContain("404: it's answered at once (within 2 s)");
    expect(code).toBe(1);
  }, 90_000);

  // A runner's startup idle report can arrive before its accepted post for the first prompt has. Case 4b's pending ask
  // counts idle Stops from that accepted post, in the runner's order, so it waits for the post rather than counting the
  // startup report as an idle Stop while the ask waits.
  it("passes case 4b for a runner whose accepted post arrives after its startup idle report and the ask", async () => {
    const clock = scaledClock();
    const { code, report } = await check(["--cases", "4b", ...clock.args], " --startup-idle 0 --accepted-delay 4000", [], 90_000, clock.env);
    expect(failing(report)).toEqual([]);
    expect(report.results.map((r) => [r.id, r.status])).toEqual([["4b", "pass"]]);
    expect(code).toBe(0);
  }, 90_000);

  // A runner may report idle at startup, and a slow first request can deliver that report after the refusal. It was made
  // before the turn's prompt, not while holding the refusal, so case 4 must still pass.
  it("passes case 4 for a runner whose startup idle report arrives after the refusal", async () => {
    const clock = scaledClock();
    const { code, report } = await check(["--cases", "4", ...clock.args], " --startup-idle 3000", [], 90_000, clock.env);
    expect(failing(report)).toEqual([]);
    expect(report.results.map((r) => [r.id, r.status])).toEqual([["4", "pass"]]);
    expect(code).toBe(0);
  }, 90_000);

  // --wait-ms is for slow machines: a larger one must stretch the fake agent's own timings with the check's settling times,
  // so a runner that keeps the contract still passes. With fixed fake timings, a factor of 3 outgrows case 1's handshake
  // delay; case 2's holds would first be outgrown at about a factor of 12.
  it("still passes a runner that keeps the contract when --wait-ms triples every bound", async () => {
    const clock = scaledClock();
    const { code, report } = await check(["--cases", "1,2", "--wait-ms", "24000", ...clock.args], "", [], 90_000, clock.env);
    expect(failing(report)).toEqual([]);
    expect(report.results.map((r) => [r.id, r.status])).toEqual([["1", "pass"], ["2", "pass"]]);
    expect(code).toBe(0);
  }, 180_000);

  it("refuses a runner command without {agent}, before starting anything", () => {
    const run = spawnSync(process.execPath, [CHECK, "--runner", "my-runner"], { encoding: "utf8" });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain("{agent}");
  });
});
