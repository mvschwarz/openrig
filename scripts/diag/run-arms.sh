#!/bin/bash
# Diagnostic only, for one manual run of the macOS workflow on a branch: the proxy-reset arms of the cli job.
# Every arm after E0 runs inside the suite step's own wrapper (env -i, sandbox-exec, the process probe and the ps copy),
# copied from .github/workflows/macos-package-tests.yml. Outputs go to $RUNNER_TEMP/diag-out.
#   e0                      the environment record
#   sampler-start LABEL     sample the process table at +60 s, +240 s and +480 s in the background
#   sampler-stop LABEL      end that sampler (samples not yet due are recorded as not taken) and print it
#   d2 | d3 | d3-debug | pc | pc-split | d4 | summary
#   v3 BLOCK VERSION ARM    v3: ARM (pc, pc-split or d4v3) for BLOCK (a1, b1, a2, b2) on Node VERSION, which the step
#                           before set up (its outcome in SETUP_NODE_OUTCOME); NOT RUN, with the reason, if that failed,
#                           the node on PATH isn't VERSION, or a d4v3 would start after 80 min of job time
#   summary-v3              the v3 status, records and per-client lines, then summary
#   probe ARGS...           proxy-reset-probe.mjs with ARGS, inside the wrapper
set -uo pipefail
cd "$(dirname "$0")/../.."
PROBE=scripts/diag/proxy-reset-probe.mjs
stamp() { date -u +%Y-%m-%dT%H:%M:%SZ; }

if [ "${1:-}" = d4-inner ]; then
  # Inside the wrapper: the probe's split DaemonClient arm in the background, one probe per mode at once, each paced
  # (150 iterations, 3.5 s apart) to span the suite, while the full cli suite runs in the foreground.
  out=$2
  echo "D4 probes start $(stamp)"
  node "$PROBE" --arm d4-probe-target --out "$out" --modes target --clients C1-split --iterations 150 --spacing-ms 3500 \
    > "$out/d4-probe-target.summary.txt" 2>&1 &
  probe_target=$!
  node "$PROBE" --arm d4-probe-both --out "$out" --modes both --clients C1-split --iterations 150 --spacing-ms 3500 \
    > "$out/d4-probe-both.summary.txt" 2>&1 &
  probe_both=$!
  echo "D4 suite start $(stamp)"
  npm run test -w packages/cli
  suite_rc=$?
  echo "D4 suite end $(stamp) rc=$suite_rc"
  wait "$probe_target"
  target_rc=$?
  wait "$probe_both"
  both_rc=$?
  echo "D4 probes end $(stamp); their summaries:"
  cat "$out/d4-probe-target.summary.txt" "$out/d4-probe-both.summary.txt"
  echo "D4 suite rc=$suite_rc probe target rc=$target_rc probe both rc=$both_rc" | tee "$out/d4-rcs.txt"
  [ "$suite_rc" -eq 0 ] && [ "$target_rc" -eq 0 ] && [ "$both_rc" -eq 0 ]
  exit
fi

if [ "${1:-}" = d4v3-inner ]; then
  # Inside the wrapper (v3): four probes in the background at once, C1-split and C3-split in target and both mode, each
  # paced to span the suite, while the foreground command (the full cli suite) runs.
  out=$2 block=$3 iterations=$4 spacing=$5
  shift 5
  rec="$out/$block-d4v3-record.txt"
  echo "$block D4v3 node --version (inside the wrapper): $(node --version); which node: $(command -v node); npm --version: $(npm --version)" | tee "$rec"
  echo "$block D4v3 probes C1-split and C3-split, each in target and both mode, --iterations $iterations --spacing-ms $spacing; foreground: $*" | tee -a "$rec"
  arms=() pids=()
  for client in C1-split C3-split; do
    for mode in target both; do
      arm="$block-d4v3-$client-$mode"
      arms+=("$arm")
      {
        echo "$arm probe start $(stamp)"
        node "$PROBE" --arm "$arm" --out "$out" --modes "$mode" --clients "$client" --iterations "$iterations" --spacing-ms "$spacing" \
          > "$out/$arm.summary.txt" 2>&1
        rc=$?
        echo "$arm probe end $(stamp) rc=$rc"
        exit "$rc"
      } > "$out/$arm.wall.txt" &
      pids+=($!)
    done
  done
  echo "$block D4v3 suite start $(stamp)" | tee -a "$rec"
  "$@"
  suite_rc=$?
  echo "$block D4v3 suite end $(stamp) rc=$suite_rc" | tee -a "$rec"
  rcs="suite=$suite_rc" failed=$(( suite_rc != 0 ))
  for i in "${!arms[@]}"; do
    wait "${pids[$i]}"
    rc=$?
    rcs+=" ${arms[$i]#"$block"-d4v3-}=$rc"
    [ "$rc" -eq 0 ] || failed=1
  done
  for arm in "${arms[@]}"; do cat "$out/$arm.wall.txt"; done | tee -a "$rec"
  echo "$block D4v3 the probes' summaries:"
  for arm in "${arms[@]}"; do cat "$out/$arm.summary.txt"; done
  echo "$block D4v3 rc: $rcs" | tee -a "$rec"
  exit "$failed"
fi

: "${RUNNER_TEMP:?set RUNNER_TEMP to a scratch directory}"
OUT="$RUNNER_TEMP/diag-out"
mkdir -p "$OUT"

# The suite step's wrapper, verbatim except: the package expressions are written in with their cli values, and the
# arm's command ("$@") takes the place of `npm run test -w "packages/$1"`.
wrapped() {
  suite_root=$(mktemp -d "$RUNNER_TEMP/opr-test.XXXXXX")
  suite_root=$(cd "$suite_root" && pwd -P)
  mkdir -p "$suite_root/home" "$suite_root/bin"
  # Same system bytes, nonprivileged mode; no system file is changed.
  /usr/bin/install -m 0755 /bin/ps "$suite_root/bin/ps"
  # Only this job's temporary sockets (including tmux) are reachable.
  # The daemon suite runs with three Vitest workers (Vitest reads VITEST_MAX_WORKERS over its config); the cli
  # suite keeps Vitest's default.
  env -i HOME="$suite_root/home" PATH="$PATH" TMPDIR="$suite_root" TMUX_TMPDIR="$suite_root" \
    CI=true TERM=xterm-256color  \
    sandbox-exec -D IPC_ROOT="$suite_root" -p '(version 1)(allow default)(deny network-outbound)(allow network-outbound (remote ip "localhost:*"))(allow network-outbound (subpath (param "IPC_ROOT")))' \
    /bin/bash -s "$@" <<'SUITE'
set -euo pipefail
node scripts/ci-macos-process-probe.mjs
# The production readers use bare ps. Select real system bytes only after
# self/owned-child observation and network/IPC confinement are proved.
export PATH="$TMPDIR/bin:$PATH"
test "$(command -v ps)" = "$TMPDIR/bin/ps"
exec "$@"
SUITE
}

sample() {
  echo "=== $1 +$2s $(stamp)"
  /bin/ps -axo pid,ppid,command
  echo "vitest_worker_processes=$(/bin/ps -axo command | grep -c '[v]itest/dist/workers/')"
}

case "${1:-}" in
  e0)
    {
      echo "ImageOS=${ImageOS-unset} ImageVersion=${ImageVersion-unset}"
      echo "Runner Image and Operating System: this job's 'Set up job' log sections"
      sw_vers
      uname -a
      csrutil status
      echo "node --version: $(node --version); which node: $(which node)"
      echo "openssl version: $(openssl version); which openssl: $(which openssl)"
      echo "sysctl -n hw.ncpu hw.physicalcpu hw.memsize: $(sysctl -n hw.ncpu hw.physicalcpu hw.memsize | tr '\n' ' ')"
      echo "os.availableParallelism(): $(node -e "console.log(require('os').availableParallelism())")"
      echo "ulimit -n: $(ulimit -n)"
      echo "npx vitest --version: $(npx vitest --version)"
      tmp=${TMPDIR-}
      echo "TMPDIR length (step): ${#tmp}"
      wrapped /bin/bash -c 'echo "TMPDIR length (suite wrapper): ${#TMPDIR}"; echo "ulimit -n (suite wrapper): $(ulimit -n)"'
    } 2>&1 | tee "$OUT/e0.txt"
    exit 0
    ;;
  sampler-start)
    nohup "$0" sampler "$2" > /dev/null 2>&1 < /dev/null &
    echo "$2 process sampler started at $(stamp), pid $!"
    exit 0
    ;;
  sampler)
    file="$OUT/$2-ps-samples.txt"
    start=$(date +%s)
    echo "$2 sampler start $(stamp)" > "$file"
    for off in 60 240 480; do
      while [ $(( $(date +%s) - start )) -lt "$off" ]; do
        if [ -e "$OUT/$2-ended" ]; then
          echo "=== $2 +${off}s not taken: the arm ended at +$(( $(date +%s) - start ))s" >> "$file"
          continue 2
        fi
        sleep 1
      done
      sample "$2" "$off" >> "$file" 2>&1
    done
    echo "$2 sampler end $(stamp)" >> "$file"
    ;;
  sampler-stop)
    touch "$OUT/$2-ended"
    for _ in $(seq 1 15); do grep -q "sampler end" "$OUT/$2-ps-samples.txt" 2>/dev/null && break; sleep 1; done
    grep -E '^(===|vitest_worker_processes|.* sampler (start|end))' "$OUT/$2-ps-samples.txt"
    echo "::group::$2 process samples in full"
    cat "$OUT/$2-ps-samples.txt"
    echo "::endgroup::"
    ;;
  d2)
    : > "$OUT/d2-rcs.txt"
    for i in $(seq 1 20); do
      echo "::group::D2 run $i of 20, $(stamp)"
      wrapped npm run test -w packages/cli -- test/daemon-proxy.test.ts 2>&1 | tee "$OUT/d2-run-$i.log"
      rc=${PIPESTATUS[0]}
      echo "::endgroup::"
      echo "D2 run $i rc=$rc $(stamp)" | tee -a "$OUT/d2-rcs.txt"
    done
    failed=$(grep -c ' rc=[1-9]' "$OUT/d2-rcs.txt")
    echo "D2: $failed of 20 runs failed"
    [ "$failed" -eq 0 ]
    ;;
  d3)
    wrapped node "$PROBE" --arm d3 --out "$OUT" --modes target,both --clients C1,C2a,C2b,C3,C1-split,C3-split --iterations 50 2>&1 | tee "$OUT/d3.summary.txt"
    exit "${PIPESTATUS[0]}"
    ;;
  d3-debug)
    wrapped node "$PROBE" --arm d3-debug --out "$OUT" --modes target,both --clients C1 --iterations 10 --node-debug 2>&1 | tee "$OUT/d3-debug.summary.txt"
    exit "${PIPESTATUS[0]}"
    ;;
  pc)
    wrapped node "$PROBE" --arm pc --out "$OUT" --modes target,both --clients C1,C2a,C2b,C3 --pc 3 2>&1 | tee "$OUT/pc.summary.txt"
    exit "${PIPESTATUS[0]}"
    ;;
  pc-split)
    wrapped node "$PROBE" --arm pc-split --out "$OUT" --modes target,both --clients C1-split --pc 3 2>&1 | tee "$OUT/pc-split.summary.txt"
    exit "${PIPESTATUS[0]}"
    ;;
  d4)
    "$0" sampler-start d4
    wrapped "$0" d4-inner "$OUT" 2>&1 | tee "$OUT/d4.log"
    rc=${PIPESTATUS[0]}
    "$0" sampler-stop d4
    exit "$rc"
    ;;
  v3)
    # One arm of a v3 block. A limit makes it NOT RUN, with the reason; nothing is retried or substituted.
    block=$2 version=$3 arm=$4
    label="$(echo "$block" | tr a-z A-Z) $arm"
    not_run() {
      echo "::warning::$label NOT RUN ($1)"
      echo "$label: NOT RUN ($1)" >> "$OUT/v3-status.txt"
      exit 0
    }
    node_now=$(node --version 2>&1)
    echo "$label: node --version $node_now; which node $(command -v node); setup-node $version outcome ${SETUP_NODE_OUTCOME:-not given}"
    [ "${SETUP_NODE_OUTCOME:-}" = success ] || not_run "placement blocker: setup-node $version outcome ${SETUP_NODE_OUTCOME:-not given}"
    [ "$node_now" = "v$version" ] || not_run "placement blocker: the node on PATH is $node_now, not v$version"
    at=
    case "$arm" in
      pc)
        wrapped node "$PROBE" --arm "$block-pc" --out "$OUT" --modes target,both --clients C1,C2a,C2b,C3 --pc 3 2>&1 | tee "$OUT/$block-pc.summary.txt"
        rc=${PIPESTATUS[0]}
        ;;
      pc-split)
        wrapped node "$PROBE" --arm "$block-pc-split" --out "$OUT" --modes target,both --clients C1-split --pc 3 2>&1 | tee "$OUT/$block-pc-split.summary.txt"
        rc=${PIPESTATUS[0]}
        ;;
      d4v3)
        # The job's first step recorded its start; the limit is 80 min of job time at the block's start.
        if [ -s "$RUNNER_TEMP/diag-job-start" ]; then
          secs=$(( $(date +%s) - $(cat "$RUNNER_TEMP/diag-job-start") ))
          at=" at +$secs s of job time"
          echo "$label would start$at; the limit is 4800 s (80 min)"
          [ "$secs" -le 4800 ] || not_run "time: it would start$at, after 80 min"
        else
          at=" (the job's start wasn't recorded, so the 80 min limit wasn't checked)"
          echo "::warning::$label$at"
        fi
        # DIAG_D4V3_* are for a local smoke only; the workflow never sets them.
        if [ -n "${DIAG_D4V3_FOREGROUND:-}" ]; then fg=(/bin/bash -c "$DIAG_D4V3_FOREGROUND"); else fg=(npm run test -w packages/cli); fi
        "$0" sampler-start "$block-d4v3"
        wrapped "$0" d4v3-inner "$OUT" "$block" "${DIAG_D4V3_ITERATIONS:-75}" "${DIAG_D4V3_SPACING_MS:-7000}" "${fg[@]}" 2>&1 | tee "$OUT/$block-d4v3.log"
        rc=${PIPESTATUS[0]}
        "$0" sampler-stop "$block-d4v3"
        at="$at; $(grep -h 'D4v3 rc:' "$OUT/$block-d4v3-record.txt" 2>/dev/null || echo 'no rc line: the inner run ended early')"
        ;;
      *) echo "v3: unknown arm $arm" >&2; exit 64 ;;
    esac
    echo "$label: RAN rc=$rc$at" >> "$OUT/v3-status.txt"
    exit "$rc"
    ;;
  summary-v3)
    if [ "${ImageVersion-}" = 20261215.0569.1 ]; then image="ImageVersion 20261215.0569.1, the failing image"
    else image="ImageVersion ${ImageVersion-unset}, not 20261215.0569.1: this run is a control only (a named limit)"; echo "::warning::$image"; fi
    echo "Image: $image; the job's 'Runner Image' section is the record" >> "$OUT/v3-status.txt"
    cat "$OUT/v3-status.txt"
    echo "A PC VERDICT under its total, or any client outside its spawn-exit window, is a failed control: it voids that block's classification."
    cat "$OUT"/*-d4v3-record.txt 2>/dev/null
    grep -h -E '^(===|vitest_worker_processes|.* sampler (start|end))' "$OUT"/*-d4v3-ps-samples.txt 2>/dev/null
    (cd "$OUT" && grep -E '^  (target|both)/' [ab][12]-*.summary.txt 2>/dev/null)
    exec "$0" summary
    ;;
  summary)
    cat "$OUT"/d2-rcs.txt "$OUT"/d4-rcs.txt 2>/dev/null
    grep -h -E '^== |TOTAL|PC VERDICT' "$OUT"/*.summary.txt 2>/dev/null
    (cd "$OUT" && shasum -a 256 -- * | tee "$RUNNER_TEMP/diag-out-sha256.txt")
    ;;
  probe)
    shift
    wrapped node "$PROBE" "$@"
    ;;
  *)
    echo "usage: $0 e0 | sampler-start LABEL | sampler-stop LABEL | d2 | d3 | d3-debug | pc | pc-split | d4 | summary | v3 BLOCK VERSION ARM | summary-v3 | probe ARGS..." >&2
    exit 64
    ;;
esac
