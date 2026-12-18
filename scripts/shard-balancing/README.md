# Daemon shard-balancing pilot

The ordinary workflow still uses Vitest's native SHA-1 split and the required `daemon-ubuntu` check is unchanged. The separate [`Daemon shard pilot`](../../.github/workflows/daemon-shard-pilot.yml) runs the timed comparison only on explicit request. PRs touching its machinery exercise both arms with a small Vitest fixture and check real discovery and the native fallback using synthetic run metadata. The timed experiment's toolchain, worker count and attempt checks do not apply to PR smoke runs. Neither path downloads other runs or needs cross-run credentials in CI.

## Collect and evaluate

From the repository root with Node and an authenticated `gh` able to download public Actions artifacts:

```sh
cache=$(mktemp -d)
node scripts/shard-balancing/history.mjs 2026-12-08T12:04:00Z 2026-12-08T23:37:00Z "$cache" 07f7a2bc3 > history.json
```

The dates bound workflow **creation times**. This window begins just after Vitest 5.1.2 and #4663 landed. The optional reference commit pins the configuration for historical reproduction even after `main` changes. Omit it when collecting records compatible with your current checkout. The older 172 successful-run metadata candidates are not a verified training set for this toolchain. For every successful, single-attempt PR/dispatch candidate in this window, the collector:

- Requires six successful standard GitHub-hosted Ubuntu jobs and a successful aggregate, unique unexpired artifacts from the run, and exact archive SHA-256 digests. Failed checks or missing evidence are reported as rejections, not timing samples. GitHub objects, report truthfulness and archived runtime telemetry are trusted.
- Reads all six logs for exact tested checkout, Node and runner image. The checkout is the tested merge, not the branch head recorded by the workflow API. It fetches source without executing it, compares the sharding invocation, daemon Vitest config/setup/package to the reference tree, and checks the locked Vitest version.
- Verifies the Git-tracked test set against the six JSON reports and merge using the existing completeness checker, including the two timing-isolation targets. The blob must agree with its JSON's native shard, expected project and `forks` pool. All six blobs must show the same three parallel worker slots (`concurrencyId` 1–3); there is no inference based just on CPU count.
- Computes each file cost as suite duration + collect + setup + prepare + environment load, without adding import/transform totals a second time. The per-run cache is bound to exact artifact IDs/digests, configuration and extractor schema. Do not use a cache from an untrusted source. Cache outlives artifact expiry but refreshing metadata still requires the source artifacts to exist.

The modeled candidate uses only earlier **completed** runs from the same compatibility fingerprint, at most 30 days old and with at least three usable runs. It takes per-file medians, using the nearest-rank p75 of ordinary-file weights for new/unknown ordinary files. Without compatible data or with missing time-sensitive project weights it emits the **whole native plan**. Both designated timing files and the three `tmux-load` files stay on their native shards. Ordinary files are placed in descending weight order onto the least loaded shard, with fixed path/index tie-breaking. Worker order and `groupOrder` are not changed.

After collection, an offline candidate for the current checkout can be produced with the fingerprint from `history.json`:

```sh
(cd packages/daemon && ../../node_modules/.bin/vitest list --filesOnly --json) > /tmp/daemon-discovered.json
node scripts/shard-balancing/plan.mjs /tmp/daemon-discovered.json "$cache" \
  2026-12-08T23:37:00Z '<fingerprint from an accepted run>' > weighted-plan.json
```

The offline planner always uses the current checkout as its reference; it falls back to native if that checkout's configuration does not match the cached evidence. Its output is for inspection, not a CI execution manifest.

To reproduce the recorded weighted plan, start in the pilot checkout after running the pinned collection command above. Keep the historical checkout as the working directory for both discovery and planning. It supplies the locked dependencies and Git `HEAD`; the separate pilot checkout supplies the planner source.

```sh
pilot=$(pwd -P)
replay=$(mktemp -d)
fingerprint=$(jq -r '.accepted[0].fingerprint' history.json)
git worktree add --detach "$replay/checkout" 07f7a2bc3
(
  cd "$replay/checkout"
  npm ci
  (cd packages/daemon && ../../node_modules/.bin/vitest list --filesOnly --json) > "$replay/discovered.json"
  node "$pilot/scripts/shard-balancing/plan.mjs" "$replay/discovered.json" "$cache" \
    2026-12-08T23:37:00Z "$fingerprint" > "$replay/weighted-plan.json"
)
```

The result is `$replay/weighted-plan.json`. When done, remove the detached worktree with `git worktree remove "$replay/checkout"`.

## Run the opt-in Ubuntu comparison

1. Collect fresh compatible records for the intended test revision, **omitting** the historical reference commit. For each compatibility fingerprint, at least three completed runs are needed. Freeze an operator-reviewed snapshot on the experiment commit only; no old snapshot is bundled with this PR:

   ```sh
   node scripts/shard-balancing/pilot.mjs snapshot "$cache" "$fingerprint" "$cutoff" \
     > scripts/shard-balancing/pilot-history.json
   ```

2. Run the two arms **sequentially on the same commit**, keeping the snapshot unchanged. Use `workflow_dispatch` with `native` then `weighted` where the workflow is registered. On a fork before the workflow exists on its default branch, push the same pilot commit to two explicit refs (use a new suffix for each pair):

   ```sh
   git push fork "$pilot_sha:refs/heads/ci/daemon-shard-pilot/control-01"
   # Wait for the control to finish, then:
   git push fork "$pilot_sha:refs/heads/ci/daemon-shard-pilot/weighted-01"
   ```

   Check that GitHub actually created a run; fork policies can block push-triggered workflows. `weighted` with missing or incompatible history records a **whole-plan native fallback**. It is **not** a weighted measurement. The planner binds the inventory and six lists to the commit and run attempt; shards verify the artifact digest and environment before starting. The weighted sequencer replaces only Vitest membership. The result job checks each report against its own list and bound metadata before the existing merge/completeness/recorded-isolation checks. Start a new run instead of using GitHub's partial rerun; attempts greater than one are refused.

3. Download `daemon-shard-pilot-results-attempt-1` from each run into separate directories and run `node scripts/shard-balancing/pilot.mjs compare CONTROL_DIR WEIGHTED_DIR`. This checks the same commit/environment/snapshot, each merged report's exact plan inventory, and assertion identity/status multisets. Pass the GitHub `OWNER/REPO` as the last argument to also collect measured job durations, shard spread, runner minutes (including planning and aggregation), and workflow creation→aggregate completion. Both pilot arms have the same validation plumbing; include the production native lane as a reference for overhead before proposing any default change.

## Recorded snapshot

For the window above, there were 35 successful `Tests` executions, of which 25 were single-attempt PR/dispatch candidates. **24** passed the full archive audit; run `48181582147` differed from the reference shard/runtime configuration. The accepted cohort used Ubuntu 26.04 image `20261129.15.1`, Node `22.23.5`, Vitest `5.1.2`, and three observed parallel `forks` slots per shard. The first three candidates used the native fallback (too little prior history); the remaining **21** were scored using 3–23 earlier compatible runs each. At most two files in a holdout used fallback weights.

| Per-run metric | Native observed, median / p90 | Weighted modeled, median / p90 | Median paired reduction |
|---|---:|---:|---:|
| Slowest shard (seconds) | 614 / 650 | 499.3 / 528.6 | 108.4 s |
| Slowest minus fastest (seconds) | 234 / 331 | 61.0 / 96.2 | 153.3 s |
| Six-job runner-minutes | 45.62 / 49.08 | 45.62 / 49.08 | 0.00 min |
| Six jobs, individually rounded minutes | 49 / 51 | 49 / 52 | 0 min |

The model projected an improvement for 20 of 21 holdouts. On `07f7a2bc3`, the 24 samples supplied weights for all 1,842 discovered files; the candidate's six sizes were 305/307/306/309/308/307. Neither the model's constant total work in this cohort nor the 108.4 seconds is measured weighted-run evidence.

## First hosted pair

[Native](https://github.com/hyein-cbio/openrig/actions/runs/48216822214) and [weighted](https://github.com/hyein-cbio/openrig/actions/runs/48221352138) both succeeded on experiment commit `4cca63849` with one frozen snapshot from 10 compatible runs. Weighted mode did not fall back. The two runs preserved all 1,843 discovered files and 39,908 assertion rows (identity, status and multiplicity), and both passed the recorded timing-isolation checks.

| Pilot metric | Native | Weighted |
|---|---:|---:|
| Slowest shard | 689 s | 559 s |
| Slowest minus fastest | 258 s | 135 s |
| Pilot wall time, including plan and aggregation | 777 s | 621 s |
| Runner-minutes, including plan and aggregation | 51.37 | 51.67 |
| Individually rounded runner-minutes | 55 | 56 |

This is one measured pair, not a median or p90 estimate. The 130 s reduction in the slowest job and 156 s reduction in full pilot time support further review of the opt-in pilot, not switching the default. The weighted arm used slightly more runner time.

## Interpret the replay

Each holdout uses its own observed costs **only for scoring**. Per phase, the model uses total work divided by workers, bounded below by the longest file (single-file timing phases are serial). It adds the estimated native→weighted work-time change to each job's observed wall time, retaining that job's residual. This is a counterfactual estimate, not a measured speedup or a guarantee about cache effects, test interference, queueing, planner or aggregator overhead. Rounded runner-minutes are computed per job and summed, not billed-cost evidence.

Before switching the default, run an approved opt-in paired Ubuntu comparison on the same commit/toolchain, with unchanged confinement, job/report integrity, timing-group behavior and independent discovery. Require a median slowest-shard improvement of at least 60 seconds **and** a faster complete lane. Check p90 and runner-minutes (including planner and aggregate), assertion status preservation and timing isolation. The offline replay alone cannot satisfy those gates.
