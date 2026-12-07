#!/bin/sh
# Checks the exit status of ci/sandbox-job.sh: a phase that fails must fail the job, whatever runs
# after it. Run by the `quality` job of .gitlab-ci.yml and by hand (`sh ci/sandbox-job.test.sh`).
#
# No Docker and no sandbox: the script runs from a copy of its folder (it replaces
# sandbox/node_modules of its root) against stub `node`, `yarn`, `docker` and `timeout` commands
# whose exit status each case sets through STUB_* variables. `timeout` is a stub too, so the check
# runs where there is none and never waits.
set -eu

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

mkdir -p "$WORK/bin" "$WORK/deps/node_modules" "$WORK/root/ci" "$WORK/root/sandbox"
cp "$SCRIPT_DIR/sandbox-job.sh" "$WORK/root/ci/sandbox-job.sh"
echo '{}' >"$WORK/root/sandbox/package-lock.json"
echo '{}' >"$WORK/deps/package-lock.json"

cat >"$WORK/bin/docker" <<'EOF'
#!/bin/sh
# `docker info` answers: the script takes the daemon as already running.
exit 0
EOF
cat >"$WORK/bin/timeout" <<'EOF'
#!/bin/sh
# timeout -k N SECONDS COMMAND...: runs the command, no time limit.
[ "$1" = -k ] && shift 2
shift
exec "$@"
EOF
cat >"$WORK/bin/node" <<'EOF'
#!/bin/sh
case "$*" in
  --version) echo v0.0.0-stub ;;
  "run.mjs up") exit "${STUB_UP:-0}" ;;
  "run.mjs iterate "*) exit "${STUB_ITERATE:-0}" ;;
  "run.mjs enospc") exit "${STUB_ENOSPC:-0}" ;;
  "run.mjs disk-check") exit "${STUB_DISK_CHECK:-0}" ;;
  "run.mjs down --purge") exit 0 ;;
  *) echo "stub node: unexpected arguments: $*" >&2; exit 99 ;;
esac
EOF
cat >"$WORK/bin/yarn" <<'EOF'
#!/bin/sh
case "$1" in
  --version) echo 0.0.0-stub ;;
  install) exit "${STUB_YARN:-0}" ;;
  *) echo "stub yarn: unexpected arguments: $*" >&2; exit 99 ;;
esac
EOF
chmod +x "$WORK/bin/docker" "$WORK/bin/timeout" "$WORK/bin/node" "$WORK/bin/yarn"

failures=0

# expect STATUS DESCRIPTION [VAR=value...]: runs the job with those variables on shard 1 of 4
# (unless they say otherwise) and compares its exit status. STATUS is a number or `nonzero`.
expect() {
  want=$1; description=$2; shift 2
  got=0
  env PATH="$WORK/bin:$PATH" SANDBOX_DEPS_DIR="$WORK/deps" SANDBOX_JOB_ONLY= CI_NODE_INDEX=1 CI_NODE_TOTAL=4 "$@" \
    sh "$WORK/root/ci/sandbox-job.sh" >"$WORK/job.log" 2>&1 || got=$?
  if [ "$want" = "$got" ] || { [ "$want" = nonzero ] && [ "$got" -ne 0 ]; }; then
    printf 'ok    %s (exit %s)\n' "$description" "$got"
    return
  fi
  failures=$((failures + 1))
  printf 'FAIL  %s: exit %s, expected %s\n' "$description" "$got" "$want"
  sed 's/^/      /' "$WORK/job.log"
}

expect 0 'shard 1: every phase passes'
expect 1 'shard 1: iterate fails, yarn install and enospc pass' STUB_ITERATE=1
expect 124 'shard 1: iterate is killed for its budget, yarn install and enospc pass' STUB_ITERATE=124
expect 3 'shard 1: yarn install fails, enospc passes' STUB_YARN=3
expect 4 'shard 1: enospc fails' STUB_ENOSPC=4
expect nonzero 'shard 1: iterate and yarn install fail, enospc passes' STUB_ITERATE=1 STUB_YARN=3
# Only shard 1 runs yarn install and enospc: on shard 2 their stubs would fail, and must not run.
expect 0 'shard 2: iterate passes, yarn install and enospc do not run' CI_NODE_INDEX=2 STUB_YARN=3 STUB_ENOSPC=4
expect 1 'shard 2: iterate fails, yarn install and enospc do not run' CI_NODE_INDEX=2 STUB_ITERATE=1 STUB_YARN=3 STUB_ENOSPC=4
expect 5 'up fails' STUB_UP=5
expect 0 'SANDBOX_JOB_ONLY=disk-check: the check passes' SANDBOX_JOB_ONLY=disk-check
expect 6 'SANDBOX_JOB_ONLY=disk-check: the check fails' SANDBOX_JOB_ONLY=disk-check STUB_DISK_CHECK=6

if [ "$failures" -ne 0 ]; then
  echo "sandbox-job.sh: $failures case(s) with the wrong exit status"
  exit 1
fi
echo 'sandbox-job.sh: every case exits as expected'
