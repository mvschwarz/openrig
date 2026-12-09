# Offline evaluation of daemon shard balancing

This is a read-only experiment for #4472. The ordinary workflow still uses Vitest's native SHA-1 split. Nothing here runs a weighted CI job, downloads other runs during a PR job, or changes the `daemon-ubuntu` check.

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

The planner always uses the current checkout as its reference; it falls back to native if that checkout's configuration does not match the cached evidence. To reproduce the snapshot's weighted plan, run discovery at `07f7a2bc3` and invoke `plan.mjs` by absolute path from that checkout. The plan includes source commit, cutoff, sample IDs, weights and all six lists. It is not a CI execution manifest. A future pilot would need to bind its plan digest, checkout and run/attempt to all six reports and compare each one with its assigned list. An unavailable or invalid published plan should fail rather than let individual jobs silently choose native mode.

## Recorded snapshot

For the window above, there were 35 successful `Tests` executions, of which 25 were single-attempt PR/dispatch candidates. **24** passed the full archive audit; run `48181582147` differed from the reference shard/runtime configuration. The accepted cohort used Ubuntu 26.04 image `20261129.15.1`, Node `22.23.5`, Vitest `5.1.2`, and three observed parallel `forks` slots per shard. The first three candidates used the native fallback (too little prior history); the remaining **21** were scored using 3–23 earlier compatible runs each. At most two files in a holdout used fallback weights.

| Per-run metric | Native observed, median / p90 | Weighted modeled, median / p90 | Median paired reduction |
|---|---:|---:|---:|
| Slowest shard (seconds) | 614 / 650 | 499.3 / 528.6 | 108.4 s |
| Slowest minus fastest (seconds) | 234 / 331 | 61.0 / 96.2 | 153.3 s |
| Six-job runner-minutes | 45.62 / 49.08 | 45.62 / 49.08 | 0.00 min |
| Six jobs, individually rounded minutes | 49 / 51 | 49 / 52 | 0 min |

The model projected an improvement for 20 of 21 holdouts. On `07f7a2bc3`, the 24 samples supplied weights for all 1,842 discovered files; the candidate's six sizes were 305/307/306/309/308/307. Neither the model's constant total work in this cohort nor the 108.4 seconds is measured weighted-run evidence.

## Interpret the results

Each holdout uses its own observed costs **only for scoring**. Per phase, the model uses total work divided by workers, bounded below by the longest file (single-file timing phases are serial). It adds the estimated native→weighted work-time change to each job's observed wall time, retaining that job's residual. This is a counterfactual estimate, not a measured speedup or a guarantee about cache effects, test interference, queueing, planner or aggregator overhead. Rounded runner-minutes are computed per job and summed, not billed-cost evidence.

Before switching the default, run an approved opt-in paired Ubuntu comparison on the same commit/toolchain, with unchanged confinement, job/report integrity, timing-group behavior and independent discovery. Require a median slowest-shard improvement of at least 60 seconds **and** a faster complete lane. Check p90 and runner-minutes (including planner and aggregate), assertion status preservation and timing isolation. The offline replay alone cannot satisfy those gates.
