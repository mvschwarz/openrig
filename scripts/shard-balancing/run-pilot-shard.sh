#!/usr/bin/env bash
# Run only from the pilot workflow. The native path uses the same Vitest
# command, workers, tmux and network confinement as the required shard job.
set -euo pipefail
case "$SHARD_INDEX" in 1|2|3|4|5|6) ;; *) exit 2 ;; esac
mode=$(node scripts/shard-balancing/pilot.mjs mode)
suite_root=$(mktemp -d "$RUNNER_TEMP/opr-shard-pilot.XXXXXX")
out="$PWD/daemon-shard-pilot-out"
mkdir -p "$suite_root/home" "$out/blobs" "$out/json" "$out/meta"
sudo unshare --net -- /bin/bash -s -- "$(id -un)" "$suite_root" "$PATH" "$out" "$SHARD_INDEX" "$mode" \
  "$PILOT_PLAN_PATH" "$PILOT_PLAN_SHA256" "$GITHUB_SHA" "$GITHUB_RUN_ID" "$GITHUB_RUN_ATTEMPT" <<'SUITE'
set -euo pipefail
ip link set lo up
extra_env=()
config=()
if [ "$6" = weighted ]; then
  extra_env=("PILOT_PLAN_PATH=$7" "PILOT_PLAN_SHA256=$8" "GITHUB_SHA=$9" "GITHUB_RUN_ID=${10}" "GITHUB_RUN_ATTEMPT=${11}")
  config=(--config vitest.shard-pilot.config.ts)
fi
exec runuser -u "$1" -- env -i HOME="$2/home" PATH="$3" TMPDIR="$2" TMUX_TMPDIR="$2" CI=true TERM=xterm-256color \
  "${extra_env[@]}" npm run test -w packages/daemon -- "${config[@]}" --shard="$5/6" \
  --reporter=default --reporter=blob "--outputFile.blob=$4/blobs/shard-$5.blob" \
  --reporter=json "--outputFile.json=$4/json/shard-$5.json" --includeTaskLocation
SUITE
node scripts/shard-balancing/pilot.mjs attest "$SHARD_INDEX" "$out"
