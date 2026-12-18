# Integration scenarios

The first PR automation increment is described in [ci/README.md](ci/README.md).
It runs the existing daemon-restart baton fixture plus a fault control in the
installed-package testbed, now alongside the library's queue-baton scenario and
its explicit seed binding. The same job also runs `transcript-reads-addressed-seat`
and `capture-returns-addressed-seat` once each, healthy only (`ci/result.mjs`).
Hosted green/red execution is required before claiming either verified. The
fifteen authored scenarios below are a broader target; they are not fifteen
admitted CI passes.

## Historical 51-03 seed contract — the ten (+ one)

Compose-only L2 scenario set for the OpenRig containerized test system (mission
release-0.5.1). Each scenario pins a NAMED defect class from the 0.4.8/0.5.0 marathon
and becomes standing infrastructure instead of a hand-built probe.

## Authoring authority (verified at authoring time)
- 51-03 spec: README `99f35af5c2d854a7` / PRD `aa0638f161cc3b82` (hash-verified).
- **Format is the LOCKED 51-02 spec** (README `b157f5bc68940963` / PRD `1bf3340188e39212`)
  and the BINDING arch shape `ARCH-SHAPE-scenario-format-and-runner` sha256
  `fc30a736c104863a…`. The daemon-lifecycle step verb for #11 is arch-ruled in
  `ARCH-RULING-51-09-host-identity-and-51-02-step-verb` (`daemon: {op: sigterm|restart}`
  on the shared env-helper's lifecycle surface).
- `emit.behavior` vocabulary = 51-01's LOCKED FOUR {compaction, slow_output,
  mid_turn_death, restore}. `usage_limit` is real-runtime-only and MUST fail validation
  loud in a stub topology — no scenario here names it.
- Assertions ride the shipped-observable surface set ONLY: `ps` · `queue` · `stream` ·
  `scope` · `pane` · `transcript` · `tui_socket` · `policy_provenance`. `proof` is
  reserved: the scenario runner has no read binding for it (`rig proof show` exists, but
  no scenario surface reads it), and the validator rejects it. No internal DB pokes.

## Layout

Edit the `.mts` sources for the CI runners, delivery harness, and eval fixture generator. Regenerate the adjacent Node-compatible `.mjs` entry points from the repository root with `node --import tsx packages/test-system/scripts/sync-entrypoints.mts`. Commit source and output together. CI bundles the scenario runner from TypeScript and checks that the checked-in JavaScript is current.

For local typechecking, run `npm run typecheck:prep` followed by `npx --no-install tsc -p packages/test-system/tsconfig.json`.
- `scenarios/` — the fifteen scenarios (§6 ten, the A1 eleventh, and four later ones:
  `capture-returns-addressed-seat`, `down-stops-every-seat`,
  `send-renders-in-addressed-pane`, `transcript-reads-addressed-seat`), one YAML file
  each, the scenario name naming its defect class. Beside them: the topology rig specs
  they bring up (`*-stub.yaml`, seats `runtime: stub`) and the `agents/` and
  `culture.md` those specs reference.
- `scenarios/scripts/` — four per-seat stub scripts (JSON). A scenario names them with
  `env.stub_scripts` (paths relative to the scenario file); the built-in default script
  applies when a scenario names none.
- `scripts/` — only its README, on the scripted-response contract.
- `evals/` — the live-model eval harness, a separate gate from these scenarios (see
  `evals/README.md`).
- `delivery/` — the delivery conformance suite for real Claude Code and Codex programs. So far it has the stand-in
  model servers (see `delivery/README.md`).
- `ROUTING.md` — the runner, stub and format capabilities this set depends on, and which
  of them have landed. Per 51-03 mini-req 2 these are ROUTED, never shimmed here.

## The seed contract (per-scenario, binding — kills the unfalsifiable-RED risk)
Each of the eleven historical scenarios carries a `seed_regression: {class: …}` step
and, in its header, a **SEED definition**: exactly what a seeded regression of its class plants, and why the
scenario's `expect` legs MUST catch it. Acceptance per scenario = the PAIR: GREEN on the
shipped tip + RED on the seeded run whose runner diff (expected vs last-observed) names
the class. A scenario that cannot be shown RED is not delivered.

The four later scenarios carry no seed step. Each header names a planted negative
instead, and that negative is a product-code mutation.

For executable seeds, place the step before the affected action and supply the
pipeline's `deps.seedRegression` controller. It must arm a real local fault in the
seeded run and explicitly record that fault as disabled in the healthy run. The
paired harness verifies the injection receipt and the specific failed observation.
The remaining historical markers after their assertions are not executable proofs.

## Run status honesty
The runner (`packages/daemon/scripts/run-scenarios.mjs`, over
`packages/daemon/test/helpers/scenario-*.ts`) and its hermetic env-helper exist. The stub
runs the four emit behaviors only from a per-seat launch script (`env.stub_scripts`); the
step verbs `restore`, `mutate` and `policy` are refused at load time (`UNBOUND_STEP_VERB`
— the format names them but the runner has no shipped binding), and a non-`refocus` `emit`
behavior throws `UnboundActionError` when the runner reaches it. In CI, `queue-baton-survives-restart` runs with
its seed, and `transcript-reads-addressed-seat` and `capture-returns-addressed-seat` run
healthy only (see [ci/README.md](ci/README.md)). The other ten historical scenarios are
not yet runnable as meaningful checks, and `down-stops-every-seat` and
`send-renders-in-addressed-pane` don't run in CI. Scenario #11 is RED-FIRST: its GREEN gates on the 51-06 transactional
execution-closure fix and on its own setup and assertion-shape gaps (R-17, R-20); until
then its expected-RED runs are recorded as expected-RED, never massaged. See `ROUTING.md`
for the exact per-item dependencies.
