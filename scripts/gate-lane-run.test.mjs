// Generated from gate-lane-run.test.mts by npm run generate:script-entries.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { tempDir } from "./owned-test-fixtures.mjs";
import { join } from "node:path";
import { renderRefusal, runLegs, buildVerdict, runGate, observeForeignLoad, cleanStaleVendoredBundle } from "./gate-lane-run.mjs";
// F1 gate-lane runner logic (arch d6a6c1db, 5 pins). Legs: typecheck AND vitest (repo + supported
// workspaces). The web-UI leg is ruled OUT (founder, 2026-08-21) â€” see the absence test below.
// P5: refusal teaches the port constant, names the gate holder or honest-unknown, always hard-refuse.
test("P5 refusal â€” gate holder is NAMED (pid/started-at) + teaches the port constant, always refuses", () => {
    const t = renderRefusal({ reason: "gate-holder", holder: { pid: 4242, startedAt: "2026-08-07T09:00:00Z" } }, 40404);
    assert.match(t, /40404/); // teaches the port constant
    assert.match(t, /4242/); // names the holder pid
    assert.match(t, /2026-08-07T09:00:00Z/); // + started-at
    assert.match(t, /refus/i); // hard-refuse
});
test("P5 refusal â€” foreign squatter is HONEST-UNKNOWN + still teaches the port constant + refuses", () => {
    const t = renderRefusal({ reason: "foreign-holder" }, 40404);
    assert.match(t, /40404/);
    assert.match(t, /unknown|foreign/i); // honest-unknown, not a fabricated holder
    assert.doesNotMatch(t, /pid \d/i); // no fabricated pid
    assert.match(t, /refus/i);
});
test("runLegs runs the two supported legs â€” and the web-UI leg is ruled OUT, never present", async () => {
    const ran = [];
    const exec = async (cmd) => { ran.push(cmd); return { ok: true, code: 0 }; };
    const legs = await runLegs(exec);
    const names = legs.map((l) => l.name);
    assert.ok(names.includes("typecheck"), "typecheck leg");
    assert.ok(names.includes("vitest"), "vitest leg (repo + supported workspaces)");
    // Founder ruling 2026-08-21: the web UI is best-effort experimental since the 0.5.0 TUI pivot â€”
    // the gate must not run or block on packages/ui. This absence is deliberate; do not re-add.
    assert.ok(!names.includes("vitest:ui"), "no web-UI leg â€” ruled out, not forgotten");
    assert.ok(ran.every((c) => !/test:ui/.test(c)), "gate never invokes test:ui");
    assert.ok(legs.every((l) => l.ok));
});
test("green = typecheck AND vitest BOTH â€” one failed leg fails the gate", async () => {
    const exec = async (cmd) => ({ ok: !/lint/.test(cmd), code: /lint/.test(cmd) ? 1 : 0 }); // typecheck fails
    const legs = await runLegs(exec);
    const v = buildVerdict({ legs, foreignLoad: { advisory: [], foreignProcessCount: 0, loadavg: [0, 0, 0] }, startedAt: "t0", endedAt: "t1" });
    assert.equal(v.gate, "fail");
    const typecheck = v.legs.find((leg) => leg.name === "typecheck");
    assert.ok(typecheck);
    assert.equal(typecheck.ok, false);
});
test("advisory foreign-load â€” counts foreign node/vitest/tsc processes + loadavg (never the gate's own pid)", () => {
    const fl = observeForeignLoad({
        loadavg: [4.1, 3.2, 2.0],
        processes: [
            { pid: process.pid, command: "node scripts/gate-lane.mjs" }, // self â€” excluded
            { pid: 111, command: "node â€¦/vitest" },
            { pid: 222, command: "tsc --noEmit" },
            { pid: 333, command: "Finder" }, // non-toolchain â€” not counted
        ],
    });
    assert.equal(fl.foreignProcessCount, 2);
    assert.deepEqual(fl.loadavg, [4.1, 3.2, 2.0]);
    assert.ok(fl.advisory.some((a) => /2 foreign/.test(a)));
    assert.ok(fl.advisory.some((a) => /loadavg/.test(a)));
});
test("C2 verdict â€” a GREEN carries the foreign-load context it ran under (recorded, not just printed)", () => {
    const v = buildVerdict({
        legs: [{ name: "typecheck", ok: true, cmd: "npm run lint", code: 0, durationMs: 0 }, { name: "vitest", ok: true, cmd: "npm run test:repo", code: 0, durationMs: 0 }, { name: "vitest:ui", ok: true, cmd: "npm run test:ui", code: 0, durationMs: 0 }],
        foreignLoad: { advisory: ["3 foreign node processes, loadavg 4.10"], foreignProcessCount: 3, loadavg: [4.1, 0, 0] },
        startedAt: "t0", endedAt: "t1",
    });
    assert.equal(v.gate, "pass");
    assert.deepEqual(v.foreignLoad.advisory, ["3 foreign node processes, loadavg 4.10"]);
    assert.equal(v.startedAt, "t0");
});
test("exclusion-ledger â€” empty seed stays STRICT; an active resident covering a failed leg â†’ PASS + named", () => {
    const legs = [{ name: "typecheck", ok: true, cmd: "npm run lint", code: 0, durationMs: 0 }, { name: "vitest", ok: false, cmd: "npm run test:repo", code: 1, durationMs: 0 }, { name: "vitest:ui", ok: true, cmd: "npm run test:ui", code: 0, durationMs: 0 }];
    // EMPTY seed (the shipped reality): the failed vitest leg is uncovered â†’ gate FAIL (strict).
    const strict = buildVerdict({ legs, foreignLoad: { advisory: [], foreignProcessCount: 0, loadavg: [0, 0, 0] }, startedAt: "t0", endedAt: "2025-08-10", ledger: [] });
    assert.equal(strict.gate, "fail");
    assert.equal(strict.ledger.activeExclusions.length, 0);
    assert.match(strict.ledgerState, /0 exclusion|no exclusion/i);
    // With an ACTIVE resident excluding the failed leg â†’ gate PASS, exclusion NAMED in the verdict.
    const excl = [{ suite: "vitest", reason: "known-flaky", receipt: "A/B abc", owner: "dev-driver", expiry: "2025-08-20" }];
    const covered = buildVerdict({ legs, foreignLoad: { advisory: [], foreignProcessCount: 0, loadavg: [0, 0, 0] }, startedAt: "t0", endedAt: "2025-08-10", ledger: excl, cutCeiling: "2025-09-01" });
    assert.equal(covered.gate, "pass");
    assert.equal(covered.ledger.activeExclusions.length, 1);
    assert.match(covered.ledgerState, /vitest/);
});
// The gate tests SOURCE truth. A stale desk leftover at packages/cli/daemon (a gitignored build
// artifact from a prior `npm run build:package`) would poison test:repo's freshness guard â€” the guard
// correctly flags an assembled-but-stale bundle, but the gate is not a package-time context. The runner
// removes it at gate start so a leftover can never poison a run; real package-time assembly is still
// guarded, and a fresh clone (no bundle) is a no-op.
test("gate cleans a stale vendored daemon bundle at start so a desk leftover can't poison test:repo", (t) => {
    const root = tempDir(t, "gate-vendored-");
    const bundleDist = join(root, "packages", "cli", "daemon", "dist");
    mkdirSync(bundleDist, { recursive: true });
    writeFileSync(join(bundleDist, "index.js"), "// stale leftover from an old build:package assembly");
    assert.ok(existsSync(bundleDist), "planted stale bundle exists");
    const removed = cleanStaleVendoredBundle(root);
    assert.equal(existsSync(join(root, "packages", "cli", "daemon")), false, "the whole vendored daemon tree is removed");
    assert.match(removed, /packages[\\/]cli[\\/]daemon$/);
    // idempotent: a fresh clone with no bundle is a clean no-op (force:true), never a throw.
    assert.doesNotThrow(() => cleanStaleVendoredBundle(root));
});
// SELF-DESCRIBING VERDICT (gate-lane.mjs:56 smoke-indistinguishability fix). A SMOKE run skips every
// leg but is sealed as a NORMAL PASS â€” hash-verifying the JSON proved the file authentic while proving
// NOTHING about whether the gate RAN. The verdict must now CARRY its mode + per-leg evidence.
test("SELF-DESCRIBING (pm GATE CONDITION): verdict.smoke tracks WHAT RAN via runGate â€” the SHIPPED wiring, not a mirror", async () => {
    // Calls the SAME runGate gate-lane.mjs calls (ONE wiring origin â€” not a lookalike that could pass
    // while production drifts). realExec is a SPY, so we observe the EFFECT without spawning real npm: on a
    // smoking run runGate picks its skip branch and realExec is NEVER touched; on a real run runGate routes
    // every leg through realExec. The field must coincide with what the spy saw â€” an env/hardcoded field
    // cannot satisfy BOTH directions AND both effect assertions.
    const gateWith = async (smoke) => {
        const ran = [];
        const realExec = async (cmd) => { ran.push(cmd); return { ok: true, code: 0 }; };
        const verdict = await runGate({ smoke, realExec, foreignLoad: { advisory: [], foreignProcessCount: 0, loadavg: [0, 0, 0] }, startedAt: "t0", ledger: [] });
        return { verdict, ran };
    };
    // NEGATIVE CONTROL A â€” a SMOKING run seals smoke:true AND runs nothing (a hardcoded smoke:false fails
    // the first; a field decoupled from the wiring fails the second).
    const smoked = await gateWith(true);
    assert.equal(smoked.verdict.smoke, true, "the smoking run seals smoke:true");
    assert.equal(smoked.ran.length, 0, "smoke:true coincides with ZERO real executions (the effect)");
    // NEGATIVE CONTROL B â€” a REAL run seals smoke:false AND routes every leg through realExec (a hardcoded
    // smoke:true fails). Both directions + both effect checks together forbid a constant that lies.
    const real = await gateWith(false);
    assert.equal(real.verdict.smoke, false, "the real run seals smoke:false");
    assert.equal(real.ran.length, 2, "smoke:false coincides with both legs routed through realExec (the effect)");
    // FAIL-SAFE â€” buildVerdict without a smoke arg defaults false, never a silent true.
    assert.equal(buildVerdict({ legs: [], foreignLoad: { advisory: [], foreignProcessCount: 0, loadavg: [0, 0, 0] }, startedAt: "t0", endedAt: "t1" }).smoke, false);
});
test("SELF-DESCRIBING: per-leg durationMs recorded (the mixed-mode discriminator a whole-run total hides)", async () => {
    const exec = async () => ({ ok: true, code: 0 });
    const legs = await runLegs(exec);
    for (const l of legs) {
        assert.equal(typeof l.durationMs, "number", `${l.name} carries a numeric durationMs`);
        assert.ok(l.durationMs >= 0, `${l.name} durationMs is non-negative`);
    }
    // and buildVerdict carries them through PER LEG (not only the whole-run startedAt/endedAt).
    const v = buildVerdict({ legs, foreignLoad: { advisory: [], foreignProcessCount: 0, loadavg: [0, 0, 0] }, startedAt: "t0", endedAt: "t1" });
    assert.ok(v.legs.every((l) => typeof l.durationMs === "number"), "verdict.legs carry per-leg durationMs");
});
