#!/bin/bash
# scripts/run-gates.sh — the gates `.git/hooks/pre-push` runs, runnable by hand.
#
#   scripts/run-gates.sh [--full] [--base <ref>]              the gates for what changed
#   scripts/run-gates.sh --real-pg [--full]                    backend pytest on real PostgreSQL
#   scripts/run-gates.sh --e2e[=auto|all|<project>,...]        Playwright, on GATES_REMOTE only
#   scripts/run-gates.sh [--real-pg] [--workers N] [--timeout 20m] --tests <pytest args…>
#                                                              chosen pytest on GATES_REMOTE, not a gate (TESTS ON
#                                                              THE GATE HOSTS, below)
#
# TWO SIDES, EACH WITH ITS OWN LEDGER (2026-11-15, user decision). backend = ruff, makemigrations, pytest;
# JS = tsc and eslint of core / web / mobile / officer, then core vitest and the web, mobile and officer jest.
#   - A side that goes green is recorded - the tree and the files it covered - even when the other side
#     failed: <git common dir>/soulledger-gates-passed-backend and ...-js (a --full pass covers `*`).
#   - Each side picks its own base. With no --base: the latest of HEAD's last 300 commits whose tree that
#     side passed (a full pass, or selective passes covering that commit's changes against the merge-base
#     with origin/main), else the merge-base. The first lines say which base each side took and why.
#   - A push (the hook passes --prepush, and the pushed files in PREPUSH_CHANGED) is let through when both
#     sides' ledgers vouch for the pushed tree and its files; when only one side's do, only the other side
#     runs. A green --real-pg run is recorded for the backend side too (record_side).
#
# WHAT RUNS. Each side decides from its own changed files (the diff from its base, plus untracked files).
#   - backend: pytest by app (scripts/select-backend-tests.py) plus the tests listed in
#     backend/tests/reads-outside-backend.txt that read what changed; the whole suite when the selector says
#     so (settings, a conftest, dependencies, apps/core ...). The migration round trips only when a
#     migration or their harness changed.
#   - JS: the web jest by `--findRelatedTests` plus frontend/jest.always-run.txt (the tests that read files);
#     the two apps' jest the same way; tsc / eslint / vitest for each area that changed. A rule in FULL_RULES
#     (scripts/gates_classify.py) sends the web jest to a full run and says which.
# FULL: `--full` or GATES_FULL=1 - everything, with the coverage floors. A push to main is NOT full.
# Nothing forces selective (GATES_FULL=0 does not).
# ONE SIDE: GATES_SIDES=js or GATES_SIDES=backend (default both) runs that side only; the other prints that
# it was skipped and records nothing. Ignored on a push; GATES_SIDES=js with --real-pg is refused.
# SHARDS: a selective run on PostgreSQL also runs the selected files' `sharded` tests, without the two
# *_equal_single_db comparisons. --real-pg --full runs the whole group (--ds=config.settings_sharded -m sharded) beside the suite,
# under xdist: GATES_SHARDED_WORKERS of PYTEST_WORKERS (default a sixth, rounded up).
#
# FAIL LATE. Static checks run before a side's tests, but a red tsc / eslint / ruff / makemigrations does
# not stop the side: its remaining steps run, every red step is listed at the end, and the run exits
# non-zero. One side failing never stops the other.
#
# WHERE. With GATES_REMOTE (.prepush.env) the whole run happens on that machine, the two sides side by
# side, under a time limit: 30 minutes, 90 when --full or when the backend resolves to its whole suite
# (GATES_REMOTE_TIMEOUT / GATES_REMOTE_FULL_TIMEOUT). This machine syncs, waits, and records the ledgers.
# Without GATES_REMOTE everything runs here, one step after another.
#
# FAIL CLOSED, ALWAYS. A check that cannot run (tool missing, dependencies not installed) refuses the push
# rather than skipping; when this script cannot tell what a change affects, it runs everything.
#
# TO BYPASS A PUSH: `SKIP_PREPUSH=1 git push` (handled in the hook).
# Why each rule is the way it is, with dates: docs/engineering-notes/README.md §13; ADR 0003.

set -u

# YIELD TO THE PERSON AT THE KEYBOARD (macOS): re-run under the `utility` QoS clamp and nice 10. Not
# `background` (efficiency cores, throttled I/O: timing tests fail). GATES_QOS=none opts out (§13.1).
if [ -z "${GATES_QOS_APPLIED:-}" ] && [ "${GATES_QOS:-utility}" != none ] && command -v taskpolicy >/dev/null 2>&1; then
    export GATES_QOS_APPLIED=1
    exec taskpolicy -c "${GATES_QOS:-utility}" nice -n 10 bash "${BASH_SOURCE[0]}" "$@"
fi
# TWO WORKERS PER TEST RUNNER: the QoS clamp yields CPU, not memory (§13.1). PYTEST_WORKERS /
# JEST_WORKERS / VITEST_WORKERS override.
export JEST_WORKERS="${JEST_WORKERS:-2}"
PYTEST_WORKERS="${PYTEST_WORKERS:-2}"
VITEST_WORKERS="${VITEST_WORKERS:-2}"

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PREPUSH=0; MODE=auto; BASE=""; REAL_PG=0; E2E=""; TESTS=0; TESTS_FROM=""; TEST_ARGS=(); TESTS_LIMIT=20m; TESTS_WORKERS=""
# Everything after --tests is pytest's, except --real-pg, --workers N and --timeout T, read by the same
# lines before and after --tests (§13.2).
IN_TESTS=0
while [ $# -gt 0 ]; do
    case "$1" in
        --real-pg)  REAL_PG=1 ;;
        --workers)  TESTS_WORKERS="${2:?--workers needs a number}"; shift
                    [[ "$TESTS_WORKERS" =~ ^[0-9]+$ ]] || { echo "run-gates: --workers takes a number (0 = serial)"; exit 2; } ;;
        --timeout)  TESTS_LIMIT="${2:?--timeout needs a time limit}"; shift ;;
        *) if [ "$IN_TESTS" = 1 ]; then TEST_ARGS+=("$1"); else case "$1" in
        --tests)    TESTS=1; IN_TESTS=1 ;;
        --tests-from) TESTS=1; TESTS_FROM="${2:?--tests-from needs a file}"; shift ;;  # the container's side
        --prepush)  PREPUSH=1 ;;
        --full)     MODE=full ;;
        --e2e)      E2E=chromium ;;
        --e2e=*)    E2E="${1#--e2e=}"; [ "$E2E" = all ] && E2E="chromium,firefox,mobile-chrome" ;;
        --base)     BASE="${2:?--base needs a ref}"; shift ;;
        -h|--help)  awk 'NR == 1 { next } !/^#/ { exit } { sub(/^# ?/, ""); print }' "${BASH_SOURCE[0]}"; exit 0 ;;
        *)          echo "run-gates: unknown argument $1 (see --help)"; exit 2 ;;
        esac; fi ;;
    esac
    shift
done
P="gates"; [ "$PREPUSH" = 1 ] && P="pre-push"
# GATES_SIDES: js | backend | both. Not on a push: the hook runs the sides the ledgers do not vouch for
# (A PUSH OF A TREE ... below); a delegated run (GATES_IN_REMOTE=1) takes what the caller passed it.
GATES_SIDES="${GATES_SIDES:-both}"
case "$GATES_SIDES" in
    both|js|backend) ;;
    *) echo "run-gates: GATES_SIDES must be js, backend or both, got '$GATES_SIDES'"; exit 2 ;;
esac
if [ "$GATES_SIDES" != both ] && [ "$PREPUSH" = 1 ] && [ "${GATES_IN_REMOTE:-0}" != 1 ]; then
    echo "$P: GATES_SIDES=$GATES_SIDES ignored on a push — the sides the ledgers do not vouch for run"; GATES_SIDES=both
fi
if [ "$GATES_SIDES" = js ] && [ "$REAL_PG" = 1 ]; then
    echo "run-gates: --real-pg runs only the backend; GATES_SIDES=js leaves it nothing to run"; exit 2
fi
side_on() { [ "$GATES_SIDES" = both ] || [ "$GATES_SIDES" = "$1" ]; }

ROOT="$(git rev-parse --show-toplevel)"
# The tree this run tests, read now: record_side must not vouch for a HEAD that moved while it ran (§13.3).
START_TREE="$(git rev-parse HEAD^{tree} 2>/dev/null)"
cd "$ROOT" || exit 1

# Git runs hooks with GIT_DIR (and friends) set; a test that shells out to git from a subdirectory would
# take that subdirectory for the repository root (§13.4). Git finds the repository from the cwd from here.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_PREFIX GIT_COMMON_DIR GIT_OBJECT_DIRECTORY

# Optional per-machine settings (.prepush.env, gitignored). A worktree has no copy of it, so the main
# checkout's is the fallback; a worktree's own still wins (§13.5). The lookup is prepush_env in
# scripts/remote-common.sh, shared with demo-remote.sh and mobile-remote.sh. Each helper beside this
# script is required: fail closed.
[ -f "$HERE/remote-common.sh" ] || { echo "$P: no remote-common.sh beside $HERE/run-gates.sh — run scripts/install-hooks.sh. Refusing."; exit 1; }
. "$HERE/remote-common.sh"
# THE DECISION RULES ARE PYTHON: scripts/gates_classify.py says what a change list runs (the sides, the
# readers, the forced-full reasons, --e2e=auto, the ledgers' verdicts). Stdlib only.
[ -f "$HERE/gates_classify.py" ] || { echo "$P: no gates_classify.py beside $HERE/run-gates.sh — run scripts/install-hooks.sh. Refusing."; exit 1; }
gates_py() { python3 -I "$HERE/gates_classify.py" "$@"; }
# The service probe and the PostgreSQL-only test list (run_backend_tests): scripts/gates_services.py.
[ -f "$HERE/gates_services.py" ] || { echo "$P: no gates_services.py beside $HERE/run-gates.sh — run scripts/install-hooks.sh. Refusing."; exit 1; }
MAIN_ROOT="$(cd "$(git rev-parse --path-format=absolute --git-common-dir)/.." 2>/dev/null && pwd)"
PREPUSH_ENV="$(prepush_env)"
if [ -n "$PREPUSH_ENV" ]; then
    echo "$P: per-machine settings from $PREPUSH_ENV"
    . "$PREPUSH_ENV"
fi

# ── THE REMOTE MACHINE (GATES_REMOTE): scripts/gates-remote.sh ─────────────────────────────────────
# Routing, the Windows PC, ssh + rsync + locks + time limits, pruning, dependency hashes, containers.
[ -f "$HERE/gates-remote.sh" ] || { echo "$P: no gates-remote.sh beside $HERE/run-gates.sh — run scripts/install-hooks.sh. Refusing."; exit 1; }
. "$HERE/gates-remote.sh"

# ── --e2e: PLAYWRIGHT ON THE REMOTE MACHINE ─────────────────────────────────────────────────────
# `--e2e` runs chromium, `--e2e=all` the three projects, `--e2e=chromium,mobile-chrome` a list (the project
# rule in CLAUDE.md). `next build`, then one `playwright test` for all the projects in GATES_REMOTE_E2E_IMAGE,
# 4 workers, one retry: a test green on the retry is reported as flaky, by name (scripts/e2e-report.py).
# Never on this machine: no GATES_REMOTE, no E2E. Measurements: §13.7.
# A PASS IS RECORDED: a green run on a clean checkout appends HEAD's tree and its projects to $STAMP-e2e; a
# run asking for projects that tree already passed prints "already passed" and exits 0. A dirty checkout
# neither skips nor records. FORCE=1 runs anyway.
# tree_is_clean — tracked files equal HEAD, and no untracked file where the sync sends it (remote_sync's
# directories) or a gate reads it. Sets CLEAN_WHY when not. Shared with record_side below.
tree_is_clean() {
    CLEAN_WHY=""
    if ! git -C "$ROOT" diff --quiet HEAD --; then CLEAN_WHY="tracked files differ from HEAD"; return 1; fi
    local stray
    stray="$(git -C "$ROOT" ls-files --others --exclude-standard -- backend frontend packages mobile mobile-officer scripts | head -3)"
    [ -z "$stray" ] || { CLEAN_WHY="untracked files a gate may have read: $(echo "$stray" | tr '\n' ' ')"; return 1; }
}
# The pass ledgers. GATES_STAMP_FILE is the test seam. $STAMP is only the prefix.
#   $STAMP-backend, $STAMP-js   one per side, written by record_side at the end:
#                               <tree> TAB <date, commit> TAB <covered files, |-separated, or * for --full>
#   $STAMP-e2e                  the browser suites' (--e2e).
STAMP="${GATES_STAMP_FILE:-$(git rev-parse --path-format=absolute --git-common-dir)/soulledger-gates-passed}"
E2E_STAMP="$STAMP-e2e"

# side_proves <backend|js> <tree> <files | "-"> — do this side's ledgers vouch for <tree> and these files (a
# full pass, or the tree's selective lines united covering them)? "-": a full pass only. Sets PROVEN_KIND.
side_proves() {
    PROVEN_KIND=""
    [ -f "$STAMP-$1" ] || return 1
    PROVEN_KIND="$(printf '%s' "$3" | gates_py proves "$STAMP-$1" "$2")"
    [ -n "$PROVEN_KIND" ]
}

# WHAT CHANGED. The hook passes the pushed range's files in PREPUSH_CHANGED (one path per line,
# `git diff --no-renames`). PREPUSH_CHANGED with PREPUSH_CLASSIFY_ONLY=1 is also the test seam: it prints
# the decisions and exits before any gate. A delegated run is handed each side's list as well
# (PREPUSH_CHANGED_BACKEND / PREPUSH_CHANGED_JS).
# THE BASE IS THE LAST TREE THAT PASSED, PER SIDE (§13.6): with no --base, the most recent of HEAD's last 300
# commits whose tree that side's ledgers vouch for against the merge-base (gates_classify.py side-base); such a
# side records diff(merge-base, HEAD) as covered (COVERED_*). Not for --full, --real-pg or --e2e. None found,
# or the walk failed: the merge-base, which runs more, never less.
side_base() {  # <backend|js> → SIDE_BASE (empty: none) and SIDE_WHY
    local out
    SIDE_BASE=""; SIDE_WHY="; gates_classify.py side-base failed"
    out="$(gates_py side-base "$STAMP-$1" "$MB")" && eval "$out"
}
changed_since_base() {
    if [ -n "${PREPUSH_CHANGED+x}" ]; then
        CHANGED="$PREPUSH_CHANGED"
        CHANGED_BE="${PREPUSH_CHANGED_BACKEND-$CHANGED}"; CHANGED_JS="${PREPUSH_CHANGED_JS-$CHANGED}"
        COVERED_BE="$CHANGED_BE"; COVERED_JS="$CHANGED_JS"
        RANGE="${PREPUSH_RANGE:-(PREPUSH_CHANGED)}"
        return 0
    fi
    local side ledger=0 from_be=0 from_js=0
    if [ -n "$BASE" ]; then
        git rev-parse --verify -q "$BASE^{commit}" >/dev/null || { echo "$P: --base $BASE is not a commit"; exit 2; }
        BASE_BE="$BASE"; BASE_JS="$BASE"; MB=""   # an explicit base: nothing to extend the coverage with
    else
        MB="$(git merge-base HEAD origin/main 2>/dev/null || true)"
        [ -z "$E2E" ] && [ "$REAL_PG" = 0 ] && [ "$MODE" != full ] && [ "${GATES_FULL:-}" != 1 ] && ledger=1
        for side in backend js; do
            SIDE_BASE=""; SIDE_WHY=""
            [ "$ledger" = 1 ] && side_base "$side"
            if [ -n "$SIDE_BASE" ]; then
                echo "$P: $side base: $(git rev-parse --short "$SIDE_BASE") ($SIDE_WHY) — $(git rev-list --count "$SIDE_BASE..HEAD") commits since"
                [ "$side" = backend ] && from_be=1 || from_js=1
            else
                [ -n "$MB" ] || { echo "$P: no merge-base with origin/main; pass --base <ref>"; exit 2; }
                SIDE_BASE="$MB"
                echo "$P: $side base: $(git rev-parse --short "$MB") (merge-base with origin/main${SIDE_WHY})"
            fi
            [ "$side" = backend ] && BASE_BE="$SIDE_BASE" || BASE_JS="$SIDE_BASE"
        done
    fi
    CHANGED_BE="$( { git diff --name-only --no-renames "$BASE_BE"; git ls-files --others --exclude-standard; } | sort -u)"
    CHANGED_JS="$CHANGED_BE"
    [ "$BASE_JS" = "$BASE_BE" ] \
        || CHANGED_JS="$( { git diff --name-only --no-renames "$BASE_JS"; git ls-files --others --exclude-standard; } | sort -u)"
    CHANGED="$(printf '%s\n%s\n' "$CHANGED_BE" "$CHANGED_JS" | grep -v '^$' | sort -u)"
    if [ "$BASE_JS" = "$BASE_BE" ]; then RANGE="$(git rev-parse --short "$BASE_BE")..(working tree)"
    else RANGE="backend $(git rev-parse --short "$BASE_BE").., JS $(git rev-parse --short "$BASE_JS")..(working tree)"; fi
    # What a side's pass vouches for (record_side): its base vouched for diff(MB, base), this run tests
    # diff(base, HEAD), and diff(MB, HEAD) lies within the two.
    COVERED_BE="$CHANGED_BE"; COVERED_JS="$CHANGED_JS"
    local branch=""
    [ -n "$MB" ] && branch="$(git diff --name-only --no-renames "$MB" HEAD)"
    [ "$from_be" = 1 ] && [ -n "$MB" ] && COVERED_BE="$(printf '%s\n%s\n' "$CHANGED_BE" "$branch" | grep -v '^$' | sort -u)"
    [ "$from_js" = 1 ] && [ -n "$MB" ] && COVERED_JS="$(printf '%s\n%s\n' "$CHANGED_JS" "$branch" | grep -v '^$' | sort -u)"
    return 0
}
# --e2e=auto: browsers only when the change (changed_since_base) can reach them — E2E_AUTO_RE / E2E_BLIND_RE
# in scripts/gates_classify.py. Nothing → say why and exit 0; something → chromium + mobile-chrome.
# An explicit list always runs.
if [ "$E2E" = auto ]; then
    changed_since_base
    HIT="$(echo "$CHANGED" | gates_py e2e-auto)" || { echo "$P: gates_classify.py e2e-auto failed — refusing to guess"; exit 1; }
    if [ -z "$HIT" ]; then
        echo "$P: --e2e=auto: nothing in $RANGE reaches the browser suites (no frontend/ or packages/core/ file a browser loads, JS dependency, E2E runner or unknown root-level file changed) — not running E2E"
        exit 0
    fi
    echo "$P: --e2e=auto: $HIT changed — chromium + mobile-chrome"
    E2E="chromium,mobile-chrome"
fi
if [ -n "$E2E" ]; then
    [ -n "${GATES_REMOTE:-}" ] || { echo "$P: --e2e runs on the machine GATES_REMOTE names (.prepush.env), never on this one"; exit 2; }
    E2E="$(echo "$E2E" | tr , '\n' | grep -v '^$' | sort -u | paste -sd, -)"
    E2E_TREE=""
    if tree_is_clean; then
        E2E_TREE="$(git rev-parse HEAD^{tree})"
        if [ "${FORCE:-}" != 1 ] && [ -f "$E2E_STAMP" ]; then
            # Every requested project among those this tree passed, across all its lines.
            MISSING="$(gates_py e2e-missing "$E2E_STAMP" "$E2E_TREE" "$E2E")" || MISSING="(gates_classify.py failed)"
            if [ -z "$MISSING" ]; then
                echo "$P: tree ${E2E_TREE:0:10} already passed E2E for ${E2E//,/ } ($(grep -m1 "^$E2E_TREE	" "$E2E_STAMP" | cut -f3)) — not running it again (FORCE=1 runs it)"
                exit 0
            fi
        fi
    fi
    EIMG="${GATES_REMOTE_E2E_IMAGE:-sl-gates-e2e:2}"
    win_route e2e "$EIMG" || :  # THE WINDOWS PC, scripts/gates-remote.sh
    # Its own synced tree and its own lock: it neither waits for nor rsyncs under a gate run (§13.8).
    RWORK="$RDIR/work/$RID-e2e"
    # The tree is marked as in use before the sync (SYNCED TREES NOBODY USES, scripts/gates-remote.sh).
    ssh -o ConnectTimeout=5 -o BatchMode=yes "$GATES_REMOTE" "docker image inspect $EIMG >/dev/null 2>&1 && { mkdir -p $RWORK && touch $RWORK/.sl-last-use; :; }" 2>/dev/null \
        || { echo "$P: $GATES_REMOTE is unreachable, or has no $EIMG image — E2E does not run on this machine"; exit 1; }
    echo "$P: E2E on $GATES_REMOTE ($RWORK): ${E2E//,/ }"
    remote_sync || { echo "$P: could not rsync this tree to $GATES_REMOTE:$RWORK"; exit 1; }
    ssh -o BatchMode=yes "$GATES_REMOTE" "mkdir -p $RDIR/tmp/$RID" || exit 1
    ENAME="sl-e2e-$RID-$$"
    ELIMIT="${GATES_REMOTE_E2E_TIMEOUT:-20m}"; remote_limit "$ELIMIT" GATES_REMOTE_E2E_TIMEOUT
    trap 'ssh -o BatchMode=yes "$GATES_REMOTE" "docker rm -f $ENAME" >/dev/null 2>&1' EXIT
    trap 'exit 130' INT TERM
    remote_e2e_run "$ENAME" "$ELIMIT" "$EIMG"
    ERC=$?
    trap - EXIT
    remote_verdict "$ERC" "$ELIMIT" GATES_REMOTE_E2E_TIMEOUT
    if [ "$ERC" -eq 0 ]; then
        echo "$P: E2E ok on $GATES_REMOTE"
        if [ -z "$E2E_TREE" ]; then
            echo "$P: not recording this E2E pass — $CLEAN_WHY"
        elif ! tree_is_clean || [ "$(git rev-parse HEAD^{tree})" != "$E2E_TREE" ]; then
            echo "$P: not recording this E2E pass — the checkout changed while it ran"
        else
            ledger_append "$E2E_STAMP" "$E2E_TREE" "$E2E" "$(date '+%Y-%m-%d %H:%M'), $(git rev-parse --short HEAD)"
            echo "$P: recorded an E2E pass for tree ${E2E_TREE:0:10} (${E2E//,/ }) — the same tree and projects will not run again"
        fi
        exit 0
    fi
    echo "$P: E2E failed on $GATES_REMOTE (exit $ERC). Log: $GATES_REMOTE:$RDIR/tmp/$RID/e2e.log"
    exit 1
fi

# No backend/.env (every worktree, every fresh clone) → no SECRET_KEY → settings refuse to load. Use CI's
# two values and say so; never the main checkout's backend/.env (it points at the shared box).
# ≥32 bytes, or PyJWT's InsecureKeyLengthWarning — an error in pytest.ini. ENCRYPTION_KEY: the root conftest.
CI_SECRET_KEY="ci-test-key-not-for-production-32-bytes-min"
if [ -z "${SECRET_KEY:-}" ] && [ ! -f "$ROOT/backend/.env" ]; then
    echo "$P: no backend/.env here — using CI's SECRET_KEY/DEBUG for the backend gates"
    export SECRET_KEY="$CI_SECRET_KEY"
    export DEBUG="true"
fi

# ── TESTS ON THE GATE HOSTS: --tests ──────────────────────────────────────────────────────────────
# `--tests <pytest args…>` runs them in backend/ on a gate host, in a gate slot, like a gate run. Not a gate:
# no selection, no ledger. Arguments go over NUL-separated, never through a shell; SQLite unless --real-pg;
# 20 minutes (--timeout, GATES_TESTS_TIMEOUT); pytest's exit status. No GATES_REMOTE: refused.
pytest_progress() {  # <label> <log> <name of the variable holding the failures already shown>
    local pct bad new now=""
    pct=$(grep -oE '\[ *[0-9]+%\]' "$2" | tail -1 | tr -d '[] ')
    bad=$(grep -E '\[ *[0-9]+%\]' "$2" | grep -E ' (FAILED|ERROR)( |$)' | grep -oE '[^ []+::[^ ]+' | awk '!seen[$0]++')
    [ -s "$2.status" ] && now=$("$PY" -I "$ROOT/backend/config/gate_progress.py" "$2.status" 2>/dev/null)
    echo "    … $1 ${pct:-0%} · $((EL / 60))m$((EL % 60))s · failed so far: $(printf '%s' "$bad" | grep -c . || true)${now:+ · $now}"
    new=$(printf '%s\n' "$bad" | grep -vxF -e "${!3}" | grep . || true)
    [ -n "$new" ] && printf '%s\n' "$new" | sed 's/^/        FAILED /'
    printf -v "$3" '%s' "$bad"
}
tests_here() {  # in the container: the arguments from $TESTS_FROM, pytest's exit status
    local args=() a log st x=() pg=() shown="" every="${GATES_PROGRESS_EVERY:-30}"
    while IFS= read -r -d '' a; do args+=("$a"); done <"$ROOT/$TESTS_FROM"
    rm -f "$ROOT/$TESTS_FROM"
    cd "$ROOT/backend" || exit 2
    PY="$ROOT/backend/.venv/bin/python"
    RPORT=$("$PY" -c "import socket; s=socket.socket(); s.bind(('127.0.0.1',0)); print(s.getsockname()[1])") \
        && redis-server --port "$RPORT" --daemonize yes --save '' --appendonly no >/dev/null 2>&1 \
        || { echo "$P: could not start a throwaway redis-server"; exit 2; }
    trap 'redis-cli -p "$RPORT" shutdown nosave >/dev/null 2>&1' EXIT
    export REDIS_URL="redis://127.0.0.1:$RPORT/0" CELERY_BROKER_URL="redis://127.0.0.1:$RPORT/1" CELERY_RESULT_BACKEND="redis://127.0.0.1:$RPORT/2"
    if [ "$REAL_PG" = 1 ]; then
        case "${GATES_PG_URL:-}" in
            postgres://*|postgresql://*) export DATABASE_URL="$GATES_PG_URL"; pg=(--create-db) ;;
            *) echo "$P: --real-pg: no PostgreSQL handed to this container (GATES_PG_URL)"; exit 2 ;;
        esac
    else
        export DATABASE_URL="sqlite:///:memory:"
    fi
    [ "${PYTEST_WORKERS:-0}" = 0 ] || x=(-n "$PYTEST_WORKERS" --dist worksteal)
    echo "  → pytest (${DATABASE_URL%%:*}, ${x[*]:-serial}):$(printf ' %q' "${args[@]}")"
    log=$(mktemp "${TMPDIR:-/tmp}/tests-pytest.XXXXXX")
    SECRET_KEY="$CI_SECRET_KEY" DEBUG=true SOULLEDGER_GATE_STATUS="$log.status" "$PY" -m pytest -v --no-header --no-cov -rfE \
        -o faulthandler_timeout="${PYTEST_TEST_TIMEOUT:-600}" -o faulthandler_exit_on_timeout=true \
        ${x[@]+"${x[@]}"} ${pg[@]+"${pg[@]}"} "${args[@]}" >"$log" 2>&1 &
    local pid=$! T0; T0=$(date +%s); local next="$every"
    while kill -0 "$pid" 2>/dev/null; do
        sleep 1; EL=$(( $(date +%s) - T0 ))
        [ "$EL" -ge "$next" ] && { next=$(( next + every )); pytest_progress pytest "$log" shown; }
    done
    wait "$pid"; st=$?
    grep -E '^(FAILED|ERROR) ' "$log" | sed 's/^/    /'
    tail -1 "$log"
    rm -f "$log.status" "$log.status.tmp"
    if [ "$st" = 0 ]; then rm -f "$log"; else echo "    full log: $log"; fi
    echo "$P: pytest exit $st ($(( $(date +%s) - T0 ))s)"
    exit "$st"
}
if [ "$TESTS" = 1 ] && [ "${GATES_IN_REMOTE:-0}" = 1 ]; then
    P=tests; tests_here
elif [ "$TESTS" = 1 ]; then
    P=tests
    [ -n "${GATES_REMOTE:-}" ] || { echo "$P: no GATES_REMOTE in .prepush.env — --tests runs on the gate hosts only. Not running here."; exit 2; }
    [ "${#TEST_ARGS[@]}" -gt 0 ] || { echo "$P: --tests needs pytest arguments (test paths, -k …); the whole suite is a gate run"; exit 2; }
    TESTS_LIMIT="${GATES_TESTS_TIMEOUT:-$TESTS_LIMIT}"; remote_limit "$TESTS_LIMIT" "--timeout / GATES_TESTS_TIMEOUT"
    win_route tests "$RIMG" || :
    [ "$REAL_PG" = 0 ] || [ -n "${GATES_REMOTE_DB_URL:-}" ] || { echo "$P: --real-pg: no GATES_REMOTE_DB_URL (.prepush.env)"; exit 2; }
    ssh -o ConnectTimeout=5 -o BatchMode=yes "$GATES_REMOTE" "docker image inspect $RIMG >/dev/null 2>&1 && { mkdir -p $RWORK $RDIR/tmp/$RID && touch $RWORK/.sl-last-use; :; }" 2>/dev/null \
        || { echo "$P: $GATES_REMOTE is unreachable, or has no $RIMG image. Not running here."; exit 2; }
    T_SYNC=$(date +%s)
    remote_sync || { echo "$P: could not rsync this tree to $GATES_REMOTE:$RWORK"; exit 2; }
    printf '%s\0' "${TEST_ARGS[@]}" | ssh -o BatchMode=yes "$GATES_REMOTE" "cat > $RWORK/.sl-tests-$$" \
        || { echo "$P: could not hand the arguments to $GATES_REMOTE"; exit 2; }
    echo "$P: on $GATES_REMOTE ($RWORK, synced in $(( $(date +%s) - T_SYNC ))s), limit $TESTS_LIMIT — not a gate, nothing recorded"
    RNAME="sl-gates-$RID-$$"
    trap 'ssh -o BatchMode=yes "$GATES_REMOTE" "docker rm -f $RNAME" >/dev/null 2>&1' EXIT
    trap 'exit 130' INT TERM
    TFLAGS=""; [ "$REAL_PG" = 1 ] && TFLAGS="--real-pg "
    # A few named test files get few workers: 1–2 files → 1, 3–5 → one each, more (or a directory, or only -k)
    # → the slot's size. Never 0 (no xdist, no shared PostgreSQL template). --workers wins (§13.9).
    if [ -z "$TESTS_WORKERS" ]; then
        NFILES=0; prev=""  # a test path, not an option's value (-k x.py, --deselect a.py::t, --ignore a.py)
        for a in "${TEST_ARGS[@]}"; do
            [[ "$a" != -* && "$a" =~ \.py(::.*)?$ && ! "$prev" =~ ^(-k|-m|-p|-o|-c|--deselect|--ignore|--ignore-glob|--rootdir)$ ]] && NFILES=$((NFILES + 1))
            prev="$a"
        done
        SLOTW="${GATES_REMOTE_PYTEST_WORKERS:-$SLOT_WORKERS}"
        if [ "$NFILES" -ge 1 ] && [ "$NFILES" -le 2 ]; then TESTS_WORKERS=1
        elif [ "$NFILES" -ge 3 ] && [ "$NFILES" -le 5 ] && [[ "$SLOTW" =~ ^[0-9]+$ ]] && [ "$NFILES" -lt "$SLOTW" ]; then TESTS_WORKERS=$NFILES
        fi
        [ -n "$TESTS_WORKERS" ] && echo "$P: $NFILES test file(s) named: $TESTS_WORKERS pytest worker(s) (--workers N overrides)"
    fi
    [ -n "$TESTS_WORKERS" ] && GATES_REMOTE_PYTEST_WORKERS="$TESTS_WORKERS"  # after win_route, which sizes the PC's
    DEPS_JS=""  # pytest only: no node_modules install on a fresh tree (REMOTE_DEPS); a gate run there installs it
    remote_gate_run "$RNAME" "$TESTS_LIMIT" "exec bash scripts/run-gates.sh $TFLAGS--tests-from .sl-tests-$$"
    RSTATUS=$?
    trap - EXIT
    remote_verdict "$RSTATUS" "$TESTS_LIMIT" "--timeout"
    [ "$RSTATUS" = 0 ] || echo "$P: a log named /sl-tmp/… is $GATES_REMOTE:$RDIR/tmp/$RID/… (kept a day)"
    echo "$P: exit $RSTATUS ($(( $(date +%s) - T_SYNC ))s with the sync and any wait for a slot)"
    exit "$RSTATUS"
fi

changed_since_base
# A PUSH OF A TREE BOTH SIDES ALREADY PASSED IS NOT RUN AGAIN: each side's ledgers must vouch for the pushed
# tree (side_proves) — a full pass, or selective passes covering every file the push changes (a larger change
# set never selects less). One side proven: only the other runs. --full / GATES_FULL=1 at push time accept
# only a full pass. E2E was never part of this.
PUSHED_SHA=""
case "${PREPUSH_RANGE:-}" in *..*) PUSHED_SHA="${PREPUSH_RANGE##*..}" ;; esac
PUSHED_TREE=""
[ -n "$PUSHED_SHA" ] && PUSHED_TREE="$(git rev-parse -q --verify "$PUSHED_SHA^{tree}" 2>/dev/null || true)"
if [ "$PREPUSH" = 1 ] && [ -n "$PUSHED_TREE" ]; then
    WANT="$CHANGED"; { [ "$MODE" = full ] || [ "${GATES_FULL:-}" = 1 ]; } && WANT=-
    BE_KIND=""; JS_KIND=""
    side_proves backend "$PUSHED_TREE" "$WANT" && BE_KIND="$PROVEN_KIND"
    side_proves js "$PUSHED_TREE" "$WANT" && JS_KIND="$PROVEN_KIND"
    if [ -n "$BE_KIND" ] && [ -n "$JS_KIND" ]; then
        if [ "$BE_KIND" = full ] && [ "$JS_KIND" = full ]; then
            echo "$P: tree ${PUSHED_TREE:0:10} already passed \`scripts/run-gates.sh --full\` — not running it again"
        else
            echo "$P: tree ${PUSHED_TREE:0:10} already passed \`scripts/run-gates.sh\` for these changes (backend $BE_KIND, JS $JS_KIND) — not running it again"
        fi
        exit 0
    elif [ -n "$BE_KIND" ] || [ -n "$JS_KIND" ]; then
        if [ -n "$BE_KIND" ]; then GATES_SIDES=js; else GATES_SIDES=backend; fi
        echo "$P: tree ${PUSHED_TREE:0:10}: the $([ -n "$BE_KIND" ] && echo backend || echo JS) side's ledgers vouch for these changes ($BE_KIND$JS_KIND) — running the $GATES_SIDES side only"
    fi
fi

# record_side <backend|js> <status>: outside a push, on a clean checkout, a green side goes into its own ledger
# whatever the other did: `*` for --full, else COVERED_BE / COVERED_JS. --real-pg: `$STAMP-realpg` and
# `$STAMP-backend` (§13.10).
record_side() {
    [ "$PREPUSH" = 0 ] && [ "$2" = 0 ] || return 0
    if [ "$REAL_PG" = 1 ]; then [ "$1" = backend ] && [ "$TESTS" = 0 ] || return 0; fi
    side_on "$1" || return 0  # GATES_SIDES left it out: nothing ran, nothing to vouch for
    cd "$ROOT" || return 0
    tree_is_clean || { echo "$P: not recording the $1 pass — $CLEAN_WHY"; return 0; }
    local tree files=("$STAMP-$1") file cov kind=selective
    [ "$REAL_PG" = 1 ] && files+=("$STAMP-realpg")
    tree="$(git rev-parse HEAD^{tree})"
    [ "$tree" = "$START_TREE" ] || { echo "$P: not recording the $1 pass — HEAD moved during the run (tested ${START_TREE:0:10}, now ${tree:0:10})"; return 0; }
    if [ "$FULL_RUN" = 1 ]; then
        cov='*'; kind=full
    elif [ "$1" = backend ]; then
        cov="$(echo "$COVERED_BE" | grep -v '^$' | paste -sd'|' -)"
    else
        cov="$(echo "$COVERED_JS" | grep -v '^$' | paste -sd'|' -)"
    fi
    for file in "${files[@]}"; do
        ledger_append "$file" "$tree" "$(date '+%Y-%m-%d %H:%M'), $(git rev-parse --short HEAD)" "$cov"
    done
    echo "$P: recorded a $kind pass ($1) for tree ${tree:0:10}"
}
# Consumed: nothing below (pytest included) should inherit the hand-off.
unset PREPUSH_CHANGED PREPUSH_CHANGED_BACKEND PREPUSH_CHANGED_JS PREPUSH_RANGE
[ -z "$CHANGED" ] && { echo "$P: no file changes in $RANGE"; exit 0; }

# readers_for <list file> — of a readers list (backend/tests/reads-outside-backend.txt, frontend/jest.always-run.txt),
# the first field of each line whose other fields name `*` or a top-level entry in $TOPS (gates_classify.py).
readers_for() {
    printf '%s' "$TOPS" | gates_py readers "$1"
}
# classify <changed files> — every decision below, from one change list: scripts/gates_classify.py's classify,
# whose answers (TOUCHES_*, RUN_*, the readers, RUN_MIGRATION / RUN_META / RUN_SCOPE / META_SKIP, FULL_F /
# APP_FULL_F) become this script's variables, each rule with its reason there. Computed ONCE: every `if`
# below reads them, and so does the classify-only output.
classify() {
local out flags=""
[ "$MODE" = full ] && flags="$flags --full"
[ "${GATES_FULL:-}" = 1 ] && flags="$flags --gates-full"
# shellcheck disable=SC2086
out="$(printf '%s' "$1" | gates_py classify "$ROOT" $flags)" \
    || { echo "$P: scripts/gates_classify.py failed — cannot tell what this change runs. Refusing."; exit 1; }
eval "$out"
if [ -n "$UNKNOWN_ROOT" ] && [ -z "${CLASSIFY_QUIET:-}" ]; then
    echo "$P: root-level file(s) this hook does not recognise — running every gate:"
    echo "$UNKNOWN_ROOT" | sed 's/^/    /'
    echo "$P: if one of these cannot affect a gate, add it to INERT_ROOT_RE in scripts/gates_classify.py."
fi
[ "$READERS_MISSING" = 1 ] \
    && echo "$P: no backend/tests/reads-outside-backend.txt in this checkout — cannot tell which backend tests read other areas, so the backend suite runs"
# A push to main is NOT a full run: `--full` / GATES_FULL=1 are the way to ask for everything.
unset PREPUSH_TO_MAIN

# ── --real-pg: THE BACKEND SIDE ON REAL POSTGRESQL ────────────────────────────────────────────────
# The by-app selection plus every PostgreSQL-only test (the set test_concurrency.py pins), on backend/.env's
# DATABASE_URL with a throwaway Redis; round trips only when a migration changed; `--full` runs everything.
# ruff and makemigrations run, no JS. Recorded for the backend side (record_side).
if [ "$REAL_PG" = 1 ]; then
    P="real-pg"
    RUN_CORE=0; RUN_FRONTEND=0; RUN_MOBILE=0; RUN_OFFICER=0; RUN_JEST_READERS=0; MOBILE_READERS=""
    RUN_BACKEND=1; BACKEND_READERS=""
    [ "$FULL_RUN" = 1 ] && RUN_MIGRATION=1
fi
}  # classify
# full <why>: one more reason for the web jest to run in full (FULL_F, which classify fills).
full() { FULL_F="$FULL_F$1"$'\n'; }

# EACH SIDE DECIDES FROM ITS OWN CHANGES: the backend's from CHANGED_BE, the JS side's from CHANGED_JS (each
# holds the other side's files too, so the readers follow them). One list: classify once.
BE_VARS="TOUCHES_BACKEND BACKEND_ROOT RUN_BACKEND BACKEND_READERS TOUCHES_MIGRATION RUN_MIGRATION RUN_META RUN_SCOPE META_SKIP TOPS"
classify "$CHANGED_BE"
if [ "$CHANGED_JS" != "$CHANGED_BE" ]; then
    for v in $BE_VARS; do eval "SAVED_$v=\"\$$v\""; done
    CLASSIFY_QUIET=1 classify "$CHANGED_JS"
    for v in $BE_VARS; do eval "$v=\"\$SAVED_$v\""; done
fi

echo "$P: $RANGE — frontend:$TOUCHES_FRONTEND backend:$TOUCHES_BACKEND core:$TOUCHES_CORE changed files (root: js $JS_ROOT, backend $BACKEND_ROOT)"

# backend_selection <python> — scripts/select-backend-tests.py over CHANGED_BE, into BE_SEL: the test files to
# run, or "FULL<tab>why". Each of its three callers ends the run, so it runs once per run.
backend_selection() {
    BE_SEL=$(echo "$CHANGED_BE" | "$1" -I "$HERE/select-backend-tests.py")
}
if [ "${PREPUSH_CLASSIFY_ONLY:-0}" = "1" ]; then
    echo "classify: core=$RUN_CORE frontend=$RUN_FRONTEND backend=$RUN_BACKEND"
    echo "classify-mobile: mobile=$RUN_MOBILE"
    echo "classify-officer: officer=$RUN_OFFICER"
    echo "classify-app-jest: full=$([ -n "$APP_FULL_F" ] && echo 1 || echo 0)"
    printf '%s' "$APP_FULL_F" | sed 's/^/  app full because: /'
    echo "classify-migration: migration=$RUN_MIGRATION"
    echo "classify-meta: meta=$RUN_META"
    echo "classify-collection-scope: scope=$RUN_SCOPE"
    if [ "$RUN_BACKEND" = 1 ] && [ "$FULL_RUN" = 0 ] && [ -f "$HERE/select-backend-tests.py" ]; then
        backend_selection python3; SEL="$BE_SEL"
        case "$SEL" in FULL*) echo "classify-backend-select: whole suite (${SEL#FULL	})" ;;
                       *) echo "classify-backend-select: $(echo "$SEL" | grep -c . || true) test files" ;; esac
    fi
    echo "classify-jest: full=$([ -n "$FULL_F" ] && echo 1 || echo 0)"
    printf '%s' "$FULL_F" | sed 's/^/  full because: /'
    echo "classify-jest-readers: $(echo "$JEST_READERS" | grep -c . || true)"
    printf '%s\n' "$JEST_READERS" | grep . | sed 's/^/  jest reader: /'
    echo "classify-readers: jest=$RUN_JEST_READERS mobile=$([ -n "$MOBILE_READERS" ] && echo 1 || echo 0) backend=$(echo "$BACKEND_READERS" | grep -c . || true)"
    printf '%s' "$BACKEND_READERS" | sed 's/^/  backend reader: /'; echo
    echo "classify-mobile-readers: $(echo "$MOBILE_READERS" | grep -c . || true)"
    printf '%s\n' "$MOBILE_READERS" | grep . | sed 's/^/  mobile reader: /'
    exit 0
fi

# fail <why>: stop. Inside a side (IN_SIDE, set by the subshells at the end) it ends that side only: the
# reason goes to the side's notes ($NOTES) for the summary, and the other side runs on.
fail() {
    echo ""; echo "$P: $1"
    if [ -n "${IN_SIDE:-}" ]; then printf '%s\n' "$1" >>"$NOTES"; exit 1; fi
    if [ "$PREPUSH" = 1 ]; then echo "pre-push: push refused. SKIP_PREPUSH=1 git push  to override deliberately."
    else echo "$P: FAILED"; fi
    exit 1
}
# static_fail <why>: a red type check or linter (FAIL LATE): said now, noted for the summary, and the side
# goes on (§13.11).
static_fail() {
    echo "$P: $1"
    [ -n "${NOTES:-}" ] && printf '%s\n' "$1" >>"$NOTES"
    STATIC_RED=1
}

# ── DELEGATED RUNS: THE WHOLE RUN ON ANOTHER MACHINE ──────────────────────────────────────────────
# With GATES_REMOTE this machine decides what runs, rsyncs, and runs THIS SCRIPT there in a container
# (scripts/gates-remote.sh) on GATES_REMOTE_DB_URL's PostgreSQL; its exit status is this run's.
# NO FALLBACK: GATES_REMOTE set and the machine unusable → the run stops (running here froze this machine).
if [ -n "${GATES_REMOTE:-}" ] && [ "${GATES_IN_REMOTE:-0}" != 1 ]; then
    [ -n "${GATES_REMOTE_DB_URL:-}" ] || fail "GATES_REMOTE is set without GATES_REMOTE_DB_URL (.prepush.env). Not running the gates on this machine."
    win_route gate "$RIMG" || :  # THE WINDOWS PC, scripts/gates-remote.sh
    # Mark the tree as in use before anything is synced into it (SYNCED TREES NOBODY USES, gates-remote.sh).
    ssh -o ConnectTimeout=5 -o BatchMode=yes "$GATES_REMOTE" "docker image inspect $RIMG >/dev/null 2>&1 && { mkdir -p $RWORK && touch $RWORK/.sl-last-use; :; }" 2>/dev/null \
        || fail "$GATES_REMOTE is unreachable, or has no $RIMG image. Not running the gates on this machine (GATES_REMOTE is set) — try again when it is up, or SKIP_PREPUSH=1 git push."
    echo "$P: on $GATES_REMOTE ($RWORK) — this machine only syncs and waits"
    T_SYNC=$(date +%s)
    remote_sync || fail "could not rsync this tree to $GATES_REMOTE:$RWORK"
    # Each side's change list (its own base) and their union.
    { printf '%s\n' "$CHANGED_BE" | ssh -o BatchMode=yes "$GATES_REMOTE" "cat > $RWORK/.sl-changed-backend" \
        && printf '%s\n' "$CHANGED_JS" | ssh -o BatchMode=yes "$GATES_REMOTE" "cat > $RWORK/.sl-changed-js" \
        && printf '%s\n' "$CHANGED" | ssh -o BatchMode=yes "$GATES_REMOTE" "cat > $RWORK/.sl-changed"; } \
        || fail "could not hand the change list to $GATES_REMOTE"
    echo "    (synced in $(( $(date +%s) - T_SYNC ))s)"
    RFLAGS="--prepush"; [ "$MODE" = full ] && RFLAGS="$RFLAGS --full"; [ "$REAL_PG" = 1 ] && RFLAGS="$RFLAGS --real-pg"
    RNAME="sl-gates-$RID-$$"
    # THE LIMIT FOLLOWS THE REAL SIZE: --full, or a backend that resolves to its whole suite, gets 90 minutes.
    BE_WHOLE=""
    if [ "$FULL_RUN" = 1 ]; then
        BE_WHOLE="--full"
    elif [ "$RUN_BACKEND" = 1 ] && [ ! -f "$HERE/select-backend-tests.py" ]; then
        BE_WHOLE="no select-backend-tests.py next to this script"
    elif [ "$RUN_BACKEND" = 1 ]; then
        backend_selection python3 2>/dev/null && SEL="$BE_SEL" || SEL="FULL	select-backend-tests.py failed"
        case "$SEL" in FULL*) BE_WHOLE="${SEL#FULL	}" ;; esac
    fi
    if [ -n "$BE_WHOLE" ]; then RLIMIT="${GATES_REMOTE_FULL_TIMEOUT:-90m}"; RLIMIT_VAR=GATES_REMOTE_FULL_TIMEOUT
        echo "    (time limit $RLIMIT: the backend runs its whole suite — $BE_WHOLE)"
    else RLIMIT="${GATES_REMOTE_TIMEOUT:-30m}"; RLIMIT_VAR=GATES_REMOTE_TIMEOUT; fi
    remote_limit "$RLIMIT" "$RLIMIT_VAR"
    RLOG=$(mktemp "${TMPDIR:-/tmp}/gates-remote.XXXXXX")
    trap 'ssh -o BatchMode=yes "$GATES_REMOTE" "docker rm -f $RNAME" >/dev/null 2>&1' EXIT
    trap 'exit 130' INT TERM
    # TMPDIR is OUTSIDE the tree (/sl-tmp, §13.12).
    ssh -o BatchMode=yes "$GATES_REMOTE" "mkdir -p $RDIR/tmp/$RID" || fail "could not create $RDIR/tmp/$RID on $GATES_REMOTE"
    # The slot lock (remote_slots) is the only lock there: GATE_LOCK=0 turns gate-lock.sh off inside the
    # container (§13.12). Workers, the lock and the time limit: scripts/gates-remote.sh.
    remote_gate_run "$RNAME" "$RLIMIT" "export PREPUSH_CHANGED=\"\$(cat .sl-changed)\" PREPUSH_CHANGED_BACKEND=\"\$(cat .sl-changed-backend)\" PREPUSH_CHANGED_JS=\"\$(cat .sl-changed-js)\"
          exec bash scripts/run-gates.sh $RFLAGS" | tee "$RLOG"
    RSTATUS=${PIPESTATUS[0]}
    trap - EXIT
    remote_verdict "$RSTATUS" "$RLIMIT" "$RLIMIT_VAR"
    # Each side's verdict, from the line the run there ends with (TWO SIDES AT ONCE). No such line (it stopped
    # before the sides, or hit the time limit): both sides take the run's status.
    SIDES_LINE="$(grep -E '^gates-sides: backend=[0-9]+ js=[0-9]+$' "$RLOG" | tail -1)"
    rm -f "$RLOG"
    BE_RC="$RSTATUS"; JS_RC="$RSTATUS"
    if [ -n "$SIDES_LINE" ]; then BE_RC="${SIDES_LINE#*backend=}"; BE_RC="${BE_RC%% *}"; JS_RC="${SIDES_LINE##*js=}"; fi
    record_side backend "$BE_RC"
    record_side js "$JS_RC"
    # Logs it names as /sl-tmp/… are kept there: $RDIR/tmp/$RID/ on $GATES_REMOTE (a day).
    [ "$RSTATUS" -eq 0 ] || fail "the gates failed on $GATES_REMOTE (exit $RSTATUS) — see above; a log named /sl-tmp/… is $GATES_REMOTE:$RDIR/tmp/$RID/…"
    echo "$P: ok on $GATES_REMOTE ($(( $(date +%s) - T_SYNC ))s)"
    exit 0
fi

# One heavy gate at a time across every worktree and session (gate-lock.sh,
# next to this script — the hook's installed copy carries its own).
if [ -f "$HERE/gate-lock.sh" ]; then
    . "$HERE/gate-lock.sh"
    gate_lock "$P $(git rev-parse --abbrev-ref HEAD)"
fi
T_GATES=$(date +%s)   # after the lock: the time below is the gates', not the queue's

need() { command -v "$1" >/dev/null 2>&1 || fail "\`$1\` not found, so this check cannot run. Refusing rather than skipping — a check that did not run is not a check that passed."; }

# STATIC CHECKS FIRST: every type check and linter before any test runner (§13.11). Here: static_js,
# static_backend, then the tests; in the remote run each side starts with its own (TWO SIDES AT ONCE).
# A red check returns non-zero and the side goes on (FAIL LATE); a check that cannot run (`need`) stops it.
static_js() {
STATIC_RED=0
if [ "$RUN_CORE" = 1 ]; then
    need npm
    cd "$ROOT" || exit 1
    echo "  → core tsc"  # this tsconfig is the boundary; nothing else runs it automatically
    npm run --workspace packages/core typecheck --silent \
        || static_fail "@soulledger/core typecheck failed. This compiles under lib:[\"ES2020\"] with no DOM — a \`document\`/\`window\`/\`localStorage\` reference here is a host capability that belongs behind a PlatformAdapter port, not a type error to widen the lib for."
    echo "  → core eslint"
    npm run --workspace packages/core lint --silent \
        || static_fail "@soulledger/core lint failed. Note this config refuses \`process.env\` and \`import.meta.env\`: Expo and Tauri define neither of the ones Next does, and the fallback fails silently."
fi
if [ "$RUN_FRONTEND" = 1 ]; then
    need npx
    cd "$ROOT/frontend" || fail "frontend/ missing"
    echo "  → tsc";   npx tsc --noEmit          || static_fail "tsc failed"
    echo "  → eslint"; npm run lint --silent    || static_fail "eslint failed"
    cd "$ROOT" || exit 1
fi
if [ "$RUN_MOBILE" = 1 ]; then
    need npm
    cd "$ROOT" || exit 1
    echo "  → mobile tsc"
    npm run --workspace mobile typecheck --silent || static_fail "mobile typecheck failed"
    echo "  → mobile eslint"
    npm run --workspace mobile lint --silent || static_fail "mobile lint failed"
fi
if [ "$RUN_OFFICER" = 1 ]; then
    need npm
    cd "$ROOT" || exit 1
    echo "  → officer tsc"
    npm run --workspace mobile-officer typecheck --silent || static_fail "officer typecheck failed"
    echo "  → officer eslint"
    npm run --workspace mobile-officer lint --silent || static_fail "officer lint failed"
fi
[ "$STATIC_RED" = 0 ]
}  # static_js

# The interpreter and ruff, chosen in the run's own shell before either side starts.
if [ "$RUN_BACKEND" = 1 ] || [ -n "$BACKEND_READERS" ]; then
    cd "$ROOT/backend" || fail "backend/ missing"
    # THE INTERPRETER IS THE PROJECT VENV, `backend/.venv` (the lock the image and CI install); no PATH
    # fallback (§13.5). A worktree uses the main checkout's; its own wins. PYTHON_BIN / RUFF_BIN override,
    # and the run says so.
    VENV_BIN=""
    for r in "$ROOT" "$MAIN_ROOT"; do
        if [ -n "$r" ] && [ -x "$r/backend/.venv/bin/python" ]; then VENV_BIN="$r/backend/.venv/bin"; break; fi
    done
    MAKE_VENV="cd backend && uv venv --python 3.11 .venv && uv pip install --python .venv/bin/python --no-deps -r requirements.lock -r requirements-dev.txt"
    if [ -n "${PYTHON_BIN:-}" ]; then
        PY="$PYTHON_BIN"; echo "    python: $PY (PYTHON_BIN override; backend/.venv not used)"
    elif [ -n "$VENV_BIN" ]; then
        PY="$VENV_BIN/python"; echo "    python: $PY (backend/.venv)"
    else
        fail "no backend/.venv (looked under $ROOT${MAIN_ROOT:+ and $MAIN_ROOT}). Create it, from the repository root:  $MAKE_VENV"
    fi
    if [ -n "${RUFF_BIN:-}" ]; then
        RUFF="$RUFF_BIN"; echo "    ruff:   $RUFF (RUFF_BIN override)"
    elif [ -n "$VENV_BIN" ] && [ -x "$VENV_BIN/ruff" ]; then
        RUFF="$VENV_BIN/ruff"; echo "    ruff:   $RUFF (backend/.venv)"
    else
        fail "no ruff in backend/.venv — it is pinned in backend/requirements-dev.txt, which CI installs too. From the repository root:  $MAKE_VENV"
    fi
    command -v "$PY" >/dev/null 2>&1 || fail "\`$PY\` not found or not executable."
    command -v "$RUFF" >/dev/null 2>&1 || fail "\`$RUFF\` not found or not executable."
    cd "$ROOT" || exit 1
fi

static_backend() {
STATIC_RED=0
if [ "$RUN_BACKEND" = 1 ] || [ -n "$BACKEND_READERS" ]; then
    cd "$ROOT/backend" || fail "backend/ missing"
    if [ "$RUN_BACKEND" = 1 ]; then
        echo "  → ruff";  "$RUFF" check .          || static_fail "ruff failed"
        # makemigrations --check catches what the suite does not (a `choices` member dropped). Call it a
        # missing migration only when its output says so (§13.13).
        echo "  → makemigrations --check"
        MM_OUT="$("$PY" manage.py makemigrations --check --dry-run 2>&1)"
        MM_STATUS=$?
        if [ "$MM_STATUS" -ne 0 ]; then
            echo "$MM_OUT" | tail -15 | sed 's/^/    /'
            if echo "$MM_OUT" | grep -q "^Migrations for '"; then
                static_fail "makemigrations --check: a model changed without a migration. Run \`manage.py makemigrations\` and read what it generated before committing it."
            else
                static_fail "makemigrations --check could not run (exit $MM_STATUS) — see the output above. This is not a missing migration. Interpreter: $PY"
            fi
        fi
    else
        echo "  → ruff, makemigrations: skipped — nothing under backend/ changed"
    fi
    cd "$ROOT" || exit 1
fi
[ "$STATIC_RED" = 0 ]
}  # static_backend

# pytest_finish — a progress line every GATES_PROGRESS_EVERY (30) seconds until pytest exits, each followed by
# the tests that failed since the last one (pytest -v), then the verdict. With SHARDED_PID / SHARDED_LOG set
# it follows both runs and both exit codes decide. The line also says what each worker runs and what is left
# (<log>.status, backend/config/gate_progress.py), because the percentage counts tests, not time (§13.14).
pytest_summary() {  # <log> <status>
    sed -n '/slowest [0-9]* *durations/,/^$/p' "$1" | sed 's/^/    /'  # the thirty slowest over 5 s
    # The root conftest's COLD / HOT template line, named here: `tail -4` may not reach it.
    grep -m1 '^test template: ' "$1" | sed 's/^/    /'
    tail -4 "$1"
    rm -f "$1.status" "$1.status.tmp"
    if [ "$2" -eq 0 ]; then rm -f "$1"; else echo "    full log: $1"; fi
}
pytest_finish() {
    local every="${GATES_PROGRESS_EVERY:-30}" shown_main="" shown_sharded="" main_on sharded_on main_s="" sharded_s=""
    T0=$(date +%s); NEXT=$every; SHARDED_STATUS=0
    while :; do
        main_on=0; sharded_on=0
        EL=$(( $(date +%s) - T0 ))
        if kill -0 "$PYTEST_PID" 2>/dev/null; then main_on=1; else main_s="${main_s:-$EL}"; fi
        if [ -n "${SHARDED_PID:-}" ]; then
            if kill -0 "$SHARDED_PID" 2>/dev/null; then sharded_on=1; else sharded_s="${sharded_s:-$EL}"; fi
        fi
        [ "$main_on$sharded_on" = 00 ] && break
        sleep 1
        EL=$(( $(date +%s) - T0 ))
        if [ "$EL" -ge "$NEXT" ]; then
            NEXT=$(( NEXT + every ))
            [ "$main_on" = 1 ] && pytest_progress pytest "$PYTEST_LOG" shown_main
            [ "$sharded_on" = 1 ] && pytest_progress "pytest (sharded group)" "$SHARDED_LOG" shown_sharded
        fi
    done
    wait "$PYTEST_PID"; PYTEST_STATUS=$?
    if [ -n "${SHARDED_PID:-}" ]; then
        wait "$SHARDED_PID"; SHARDED_STATUS=$?
        echo "  → pytest: sharded group, exit $SHARDED_STATUS in ${sharded_s}s"
        pytest_summary "$SHARDED_LOG" "$SHARDED_STATUS"
        echo "  → pytest: suite, exit $PYTEST_STATUS in ${main_s}s"
    fi
    pytest_summary "$PYTEST_LOG" "$PYTEST_STATUS"
    # Stop the throwaway before deciding, so a failure does not leak a daemon.
    [ -n "$RPORT" ] && redis-cli -p "$RPORT" shutdown nosave >/dev/null 2>&1
    local why=""
    [ "$PYTEST_STATUS" -eq 0 ] || why="pytest failed"
    [ "$SHARDED_STATUS" -eq 0 ] || why="${why:+$why; }pytest (sharded group, --ds=config.settings_sharded -m sharded) failed"
    [ -z "$why" ] || fail "$why"
    cd "$ROOT" || exit 1
}

# pg_only_tests — node ids of every test SQLite skips, from the scanner test_concurrency.py pins the set with.
# How a test file says it holds `sharded` tests: the decorator, the mark, or a module-level pytestmark
# (tests/test_backend_test_selection.py checks it against what pytest collects).
SHARDED_MARK='^[[:space:]]*@([[:alnum:]_]+\.)?sharded([^[:alnum:]_]|$)|mark\.sharded|^pytestmark.*[^[:alnum:]_]sharded([^[:alnum:]_]|$)|= sharded\('
# sharded_breadth <file> — how many apps it names; the comparisons of every endpoint name few and ask all of them.
sharded_breadth() {
    case "$1" in *equal_single_db*) echo 99; return ;; esac
    grep -oE '\bapps[./][a-z_]+' "$1" | sort -u | wc -l | tr -d ' '
}
pg_only_tests() {
    # GATES_PG_ONLY_TESTS is the test seam (the gate tests' stand-in python has no Django).
    [ -n "${GATES_PG_ONLY_TESTS:-}" ] && { printf '%s\n' "$GATES_PG_ONLY_TESTS"; return 0; }
    (cd "$ROOT/backend" && SECRET_KEY="$CI_SECRET_KEY" DATABASE_URL="sqlite:///:memory:" "$PY" "$HERE/gates_services.py" pg-only) 2>/dev/null
}

# backend_services — PROBE THE SERVICES THAT WILL ACTUALLY BE USED, THEN SAY WHICH ONES RAN. A dead database
# falls back to SQLite, announced (--real-pg refuses); the cache is a throwaway redis-server whenever one is
# installed; no redis-server and no reachable cache is a refusal (§13.15).
backend_services() {
    RPORT=""
    # --real-pg: backend/.env's PostgreSQL (a worktree's falls back to the main checkout's), never
    # .prepush.env's SQLite override. A delegated run is handed its PostgreSQL in GATES_PG_URL.
    if [ "$REAL_PG" = 1 ]; then
        unset DATABASE_URL
        PG_URL="${GATES_PG_URL:-}"
        for f in "$ROOT/backend/.env" "${MAIN_ROOT:+$MAIN_ROOT/backend/.env}"; do
            [ -n "$PG_URL" ] && break
            [ -n "$f" ] && [ -f "$f" ] || continue
            PG_URL=$(sed -nE "s/^DATABASE_URL=[\"']?([^\"']*)[\"']?\$/\\1/p" "$f" | tail -1)
            [ -n "$PG_URL" ] && break
        done
        case "$PG_URL" in
            postgres://*|postgresql://*) export DATABASE_URL="$PG_URL" ;;
            "") fail "--real-pg: no DATABASE_URL in backend/.env (looked under $ROOT${MAIN_ROOT:+ and $MAIN_ROOT})" ;;
            *) fail "--real-pg: backend/.env's DATABASE_URL is not PostgreSQL (${PG_URL%%:*}://…)" ;;
        esac
    fi
    PROBE=$(ENV_FILE="$ROOT/backend/.env" DB_URL="${DATABASE_URL:-}" RD_URL="${REDIS_URL:-}" "$PY" -I "$HERE/gates_services.py" probe)
    DB_STATE=$(echo "$PROBE" | awk '$1=="db"{print $2" "$3}')
    RD_STATE=$(echo "$PROBE" | awk '$1=="redis"{print $2" "$3}')
    echo "    db: $DB_STATE | redis: $RD_STATE"

    case "$DB_STATE" in
        ok*) ;;
        *)  [ "$REAL_PG" = 1 ] && fail "--real-pg: PostgreSQL unreachable ($DB_STATE). Not falling back to SQLite: that is the run this one exists to complement."
            echo "    → database unreachable, using in-memory SQLite"
            echo "      NOTE: SQLite ignores varchar(n) and does not abort a"
            echo "            transaction on a failed statement. Two shipped"
            echo "            bugs needed PostgreSQL to surface. Weaker run."
            export DATABASE_URL="sqlite:///:memory:" ;;
    esac
    if command -v redis-server >/dev/null 2>&1; then
        echo "    → starting a throwaway redis-server (configured cache is never used when this is possible)"
        RPORT=$("$PY" -c "import socket; s=socket.socket(); s.bind(('127.0.0.1',0)); p=s.getsockname()[1]; s.close(); print(p)")
        redis-server --port "$RPORT" --daemonize yes --save '' --appendonly no >/dev/null 2>&1 \
            || fail "could not start a throwaway redis-server on port $RPORT"
        # Stopped on an interrupt too, chaining the gate lock's EXIT trap; inside a side (IN_SIDE) the parent
        # keeps the lock for the other side.
        trap 'redis-cli -p "$RPORT" shutdown nosave >/dev/null 2>&1; [ -z "${IN_SIDE:-}" ] && type gate_unlock >/dev/null 2>&1 && gate_unlock' EXIT
        trap 'exit 130' INT TERM
        export REDIS_URL="redis://127.0.0.1:$RPORT/0"
        export CELERY_BROKER_URL="redis://127.0.0.1:$RPORT/1"
        export CELERY_RESULT_BACKEND="redis://127.0.0.1:$RPORT/2"
    else
        case "$RD_STATE" in
            ok*) echo "    → redis-server not installed — using the configured cache ($RD_STATE)"
                 echo "      NOTE: this run writes permission-cache keys into it and"
                 echo "            invalidates that cache's perm:* keys. Install redis-server to isolate." ;;
            *)   fail "redis-server not found and the configured cache is unreachable ($RD_STATE). Refusing rather than running without one: the permission-cache tests degrade silently and report a false red, which is exactly the failure this probe exists to prevent." ;;
        esac
    fi
}

# backend_paths — PYTEST_PATHS (empty: the whole suite) and META_IGNORE; RUN_BACKEND=0 when nothing is selected.
# BY APP (select-backend-tests.py, or the whole suite when it says so), plus the readers of what changed and
# the suite-about-the-suite tests this run owes, named outright (§13.16).
backend_paths() {
    PYTEST_PATHS=""
    META_IGNORE=""
    if [ -n "$META_SKIP" ]; then
        META_IGNORE=$(echo "$META_SKIP" | sed 's|^backend/|--ignore=|' | tr '\n' ' ')
        echo "    (without $(echo "$META_SKIP" | grep -c .) of the 2 suite-about-the-suite tests: nothing they guard changed — $(echo "$META_SKIP" | sed 's|.*/||' | paste -sd' ' -))"
    fi
    if [ "$RUN_BACKEND" = 0 ]; then
        # Readers are relative to backend/; an empty list here means run nothing, never "the whole suite".
        PYTEST_PATHS="$BACKEND_READERS"
        [ -n "$META_SKIP" ] && PYTEST_PATHS=$(echo "$PYTEST_PATHS" | grep -vxF "$(echo "$META_SKIP" | sed 's|^backend/||')" || true)
        echo "    (only the $(echo "$PYTEST_PATHS" | grep -c . || true) test files that read what changed — backend/tests/reads-outside-backend.txt)"
    fi
    if [ "$RUN_BACKEND" = 1 ] && [ "$FULL_RUN" = 0 ] && [ ! -f "$HERE/select-backend-tests.py" ]; then
        echo "    (whole suite: no select-backend-tests.py next to this script)"
    elif [ "$RUN_BACKEND" = 1 ] && [ "$FULL_RUN" = 0 ]; then
        backend_selection "$PY" || fail "select-backend-tests.py failed"
        SELECTED="$BE_SEL"
        case "$SELECTED" in
            FULL*) echo "    (whole suite: ${SELECTED#FULL	})" ;;
            *)
                READERS=$(readers_for "$ROOT/backend/tests/reads-outside-backend.txt") || fail "could not read backend/tests/reads-outside-backend.txt"
                META_RUN=$(echo "$META_TESTS" | grep -vxF "${META_SKIP:-(none skipped)}" | sed 's|^backend/||' || true)
                PYTEST_PATHS=$(printf '%s\n%s\n%s\n' "$SELECTED" "$READERS" "$META_RUN" | grep -v '^$' | sort -u)
                [ -n "$META_SKIP" ] && PYTEST_PATHS=$(echo "$PYTEST_PATHS" | grep -vxF "$(echo "$META_SKIP" | sed 's|^backend/||')" || true)
                if [ "$REAL_PG" = 1 ] || [ "${GATES_IN_REMOTE:-0}" = 1 ]; then
                    PG_ONLY=$(pg_only_tests) || fail "--real-pg: could not list the PostgreSQL-only tests"
                    [ -n "$PG_ONLY" ] || fail "--real-pg: the PostgreSQL-only test list came back empty — the scanner in tests/test_concurrency.py is broken, not the set"
                    PYTEST_PATHS=$(printf '%s\n%s\n' "$PYTEST_PATHS" "$PG_ONLY" | grep -v '^$' | sort -u)
                    echo "    (plus the $(echo "$PG_ONLY" | grep -c .) PostgreSQL-only tests — tests/test_concurrency.py pins the set)"
                fi
                echo "    (by app: $(echo "$PYTEST_PATHS" | grep -c . || true) test files — scripts/select-backend-tests.py; --full runs all)"
                [ -z "$PYTEST_PATHS" ] && RUN_BACKEND=0
                ;;
        esac
    fi
}

# RUN_BACKEND: the selected suite; BACKEND_READERS only: the readers. pytest: --no-cov, always the test key,
# -n $PYTEST_WORKERS --dist worksteal with xdist, a per-test limit that ends its worker (§13.17).
run_backend_tests() {
if [ "$RUN_BACKEND" = 1 ] || [ -n "$BACKEND_READERS" ]; then
    cd "$ROOT/backend" || fail "backend/ missing"

    echo "  → pytest"
    # PYTEST_PREPUSH_ARGS: one machine's exclusions, shown rather than hidden in the hook.
    [ -n "${PYTEST_PREPUSH_ARGS:-}" ] && echo "    (with ${PYTEST_PREPUSH_ARGS})"
    backend_services
    SKIP_MIGRATION=""
    if [ "$RUN_MIGRATION" = 1 ]; then
        echo "    (with the migration round trips: the push touches migrations or their tests)"
    else
        SKIP_MIGRATION=1
        echo "    (-m 'not migration': nothing the 26 round-trip tests exercise changed)"
    fi
    XDIST=""
    if [ "$PYTEST_WORKERS" != "0" ] && "$PY" -c "import xdist" 2>/dev/null; then
        XDIST="-n $PYTEST_WORKERS --dist worksteal"  # no --ff
        echo "    (pytest-xdist: $XDIST)"
    fi
    # A full run migrates for real and checks the cached SQLite template against it (config/sqlite_template.py).
    if [ "$FULL_RUN" = 1 ]; then
        export SOULLEDGER_SQLITE_TEMPLATE=0
        echo "    (SQLite: real migrate + template check, SOULLEDGER_SQLITE_TEMPLATE=0)"
    fi
    # The remote run keeps its PostgreSQL template between runs (config/testdb.py); say which it uses.
    if [ "${GATES_IN_REMOTE:-0}" = 1 ]; then
        [ "$RUN_MIGRATION" = 1 ] && export SOULLEDGER_SQLITE_TEMPLATE=0
        if [ "${SOULLEDGER_SQLITE_TEMPLATE:-}" = 0 ]; then
            echo "    (PostgreSQL: real migrate, checked against the kept template of the same input hash)"
        else
            echo "    (PostgreSQL: the kept template of this input hash, if there is one — config/testdb.py)"
        fi
    fi
    PYTEST_LOG=$(mktemp "${TMPDIR:-/tmp}/prepush-pytest.XXXXXX")
    # PER-TEST DURATIONS BETWEEN RUNS (config/gate_progress.py, config/worksteal.py): one file per database kind,
    # under the synced tree's node_modules/.cache remotely, the git common dir here. GATES_TEST_DURATIONS overrides.
    if [ "${GATES_IN_REMOTE:-0}" = 1 ]; then DUR_DIR="$ROOT/node_modules/.cache"
    else DUR_DIR="$(git -C "$ROOT" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)"; fi
    DUR_KIND=sqlite; { [ "$REAL_PG" = 1 ] || [ "${GATES_IN_REMOTE:-0}" = 1 ]; } && DUR_KIND=pg
    mkdir -p "${DUR_DIR:-.}" 2>/dev/null
    export SOULLEDGER_TEST_DURATIONS="${GATES_TEST_DURATIONS:-${DUR_DIR:-.}/soulledger-test-durations-$DUR_KIND.json}"
    # Round-trip start states (tests/migration_roundtrip.py): same place.
    if [ -n "$DUR_DIR" ]; then export SOULLEDGER_RT_START_CACHE="${SOULLEDGER_RT_START_CACHE:-$DUR_DIR/soulledger-rt-start-cache}"; fi
    backend_paths
    # Nothing selected: no pytest, and the checks after this one still run.
    PYTEST_SKIP=0
    if [ "$RUN_BACKEND" = 0 ] && [ -z "$PYTEST_PATHS" ]; then
        echo "    nothing to run"
        [ -n "$RPORT" ] && redis-cli -p "$RPORT" shutdown nosave >/dev/null 2>&1
        PYTEST_SKIP=1
    fi
    if [ "$PYTEST_SKIP" = 0 ]; then
    TEST_TIMEOUT="${PYTEST_TEST_TIMEOUT:-300}"
    # PostgreSQL: a fresh per-run test database, and 600 s for the network round trips.
    REAL_PG_ARGS=""
    if [ "$REAL_PG" = 1 ] || [ "${GATES_IN_REMOTE:-0}" = 1 ]; then REAL_PG_ARGS="--create-db"; TEST_TIMEOUT="${PYTEST_TEST_TIMEOUT:-600}"; fi
    # SHARDED GROUP BESIDE THE SUITE (`--real-pg --full`): the four civilization shards exist only under
    # settings_sharded, so the suite skips the group and it runs at the same time, GATES_SHARDED_WORKERS of the
    # PYTEST_WORKERS (default a sixth, rounded up) and the suite the rest, its own log (§13.18).
    # A selective run on PostgreSQL runs the group too, but only the `sharded` files the selection picked
    # (2026-12-29, user decision): before, a change that broke a shard was first seen by the daily CI. A whole
    # suite the selector asked for has no file list; its group stays with `--real-pg --full` and the daily CI.
    SHARDED_PID=""; SHARDED_PATHS=""
    if [ "$FULL_RUN" = 0 ] && [ "$RUN_BACKEND" = 1 ] && [ -n "$REAL_PG_ARGS" ] && [ -n "$PYTEST_PATHS" ]; then
        # shellcheck disable=SC2086
        SHARDED_PATHS=$(grep -lE "$SHARDED_MARK" $PYTEST_PATHS 2>/dev/null)
        # Only what the change is about (2026-12-30, user decision; before, the group outlived the suite: 18 minutes for
        # a souls change, 16 for two help articles). A file that changed always runs. The rest run when the change
        # has code under backend/ that is not a test, and only the files that name at most 7 apps: the broad ones
        # (*_equal_single_db, *_write_cut_hall ...) import most of the backend and are the daily CI's.
        SHARDED_CODE=$(echo "$CHANGED_BE" | grep -E '^backend/.*\.py$' | grep -vE '^backend/tests/|/tests?(_[^/]*)?\.py$|/tests/')
        for f in $SHARDED_PATHS; do
            echo "$CHANGED_BE" | grep -qxF "backend/$f" && continue
            [ -n "$SHARDED_CODE" ] && [ "$(sharded_breadth "$f")" -le 7 ] && continue
            SHARDED_PATHS=$(echo "$SHARDED_PATHS" | grep -vxF "$f")
        done
    fi
    if [ -n "$SHARDED_PATHS" ] || { [ "$REAL_PG" = 1 ] && [ "$FULL_RUN" = 1 ]; }; then
        SHARDED_XDIST=""
        if [ -n "$XDIST" ]; then
            SHARDED_WORKERS="${GATES_SHARDED_WORKERS:-$(( (PYTEST_WORKERS + 5) / 6 ))}"
            MAIN_WORKERS=$(( PYTEST_WORKERS - SHARDED_WORKERS )); [ "$MAIN_WORKERS" -ge 1 ] || MAIN_WORKERS=1
            SHARDED_XDIST="-n $SHARDED_WORKERS --dist worksteal"
            XDIST="-n $MAIN_WORKERS --dist worksteal"
        fi
        echo "  → pytest: sharded group${SHARDED_PATHS:+, the $(echo "$SHARDED_PATHS" | grep -c .) selected files} (--ds=config.settings_sharded -m sharded, ${SHARDED_XDIST:-serial}) beside the suite (${XDIST:-serial})"
        SHARDED_LOG=$(mktemp "${TMPDIR:-/tmp}/prepush-pytest-sharded.XXXXXX")
        # shellcheck disable=SC2086
        SECRET_KEY="$CI_SECRET_KEY" SOULLEDGER_GATE_STATUS="$SHARDED_LOG.status" "$PY" -m pytest -v --no-header --no-cov --durations=30 --durations-min=5 \
            $SHARDED_XDIST -o faulthandler_timeout="$TEST_TIMEOUT" -o faulthandler_exit_on_timeout=true \
            $REAL_PG_ARGS --ds=config.settings_sharded -m sharded $SHARDED_PATHS >"$SHARDED_LOG" 2>&1 &
        SHARDED_PID=$!
    fi
    PYARGS=(-v --no-header --no-cov --durations=30 --durations-min=5 $XDIST
        -o faulthandler_timeout="$TEST_TIMEOUT" -o faulthandler_exit_on_timeout=true $REAL_PG_ARGS
        ${SKIP_MIGRATION:+-m "not migration"} $META_IGNORE ${PYTEST_PREPUSH_ARGS:-} $PYTEST_PATHS)
    SECRET_KEY="$CI_SECRET_KEY" SOULLEDGER_GATE_STATUS="$PYTEST_LOG.status" "$PY" -m pytest "${PYARGS[@]}" >"$PYTEST_LOG" 2>&1 &
    PYTEST_PID=$!
    pytest_finish
    fi  # PYTEST_SKIP = 0
    cd "$ROOT" || exit 1
fi
}  # run_backend_tests

# The JS test runners, in order. A function for the same reason as run_backend_tests.
run_js_tests() {
# Core first: the frontend's dependency, fast, and its boundary failure is the one to read.
if [ "$RUN_CORE" = 1 ]; then
    need npm
    cd "$ROOT" || exit 1
    # vitest runs domBoundary.test.ts, the part of the boundary `typecheck` cannot catch; no coverage floor
    # here: core's is the frontend jest's coverageThreshold (§13.19).
    echo "  → core vitest"
    npm run --workspace packages/core test --silent -- --maxWorkers="$VITEST_WORKERS" \
        || fail "@soulledger/core tests failed. If it is domBoundary.test.ts: a DOM or Node global reached the platform-independent package. That is a host capability and belongs behind a PlatformAdapter port — do not widen \`lib\` to make it compile."
fi

# RUN_FRONTEND already folds in TOUCHES_CORE (scripts/gates_classify.py).
if [ "$RUN_FRONTEND" = 1 ]; then
    need npx
    cd "$ROOT/frontend" || fail "frontend/ missing"
    # On failure, name the failing files and tests and keep the whole log (§13.20).
    echo "  → jest"
    ALWAYS_LIST="$ROOT/frontend/jest.always-run.txt"
    [ -z "$FULL_F" ] && [ ! -f "$ALWAYS_LIST" ] && full "no frontend/jest.always-run.txt in this checkout"
    JEST_PATHS=""
    if [ -z "$FULL_F" ]; then
        # `--roots` adds packages/core, outside jest.config.js's roots: without it a changed core file
        # silently selects nothing (§13.20).
        SRC=$(echo "$CHANGED_JS" | grep -E '^(frontend|packages/core)/' | while IFS= read -r f; do [ -f "$ROOT/$f" ] && echo "$ROOT/$f"; done)
        RELATED=""
        if [ -n "$SRC" ]; then
            # shellcheck disable=SC2086
            RELATED=$(npx jest --roots '<rootDir>/frontend' --roots '<rootDir>/packages/core' \
                --listTests --findRelatedTests $SRC 2>/dev/null) \
                || full "jest --findRelatedTests failed, so the selection is unknown"
            RELATED=$(echo "$RELATED" | grep '^/' || true)
        fi
    fi
    if [ -z "$FULL_F" ]; then
        ALWAYS=$(awk '!/^[[:space:]]*(#|$)/ { print $1 }' "$ALWAYS_LIST" | sed "s|^|$ROOT/frontend/|")
        JEST_PATHS=$(printf '%s\n%s\n' "$RELATED" "$ALWAYS" | grep -v '^$' | sort -u)
        n() { [ -n "$1" ] && echo "$1" | wc -l | tr -d ' ' || echo 0; }
        # No "of <total>": counting it started a second jest just to list files.
        echo "    affected: $(n "$JEST_PATHS") test files ($(n "$RELATED") related to the change, $(n "$ALWAYS") always-run)"
    else
        echo "    FULL, because:"; printf '%s' "$FULL_F" | sed 's/^/      /'
    fi
    JEST_LOG=$(mktemp "${TMPDIR:-/tmp}/prepush-jest.XXXXXX")
    T_JEST=$(date +%s)
    # COVERAGE ON --full ONLY: each coverageThreshold is an aggregate a selective run cannot judge.
    JEST_COV=--coverage=false
    [ "$FULL_RUN" = 1 ] && { JEST_COV=--coverage; echo "    with coverage: --full checks jest.config.js's coverageThreshold"; }
    # shellcheck disable=SC2086
    npx jest $JEST_COV --silent ${JEST_PATHS:+--runTestsByPath $JEST_PATHS} >"$JEST_LOG" 2>&1
    JEST_STATUS=$?
    tail -4 "$JEST_LOG"
    echo "    jest took $(( $(date +%s) - T_JEST ))s"
    if [ "$JEST_STATUS" -ne 0 ]; then
        grep -E '^(FAIL |  ● |Jest: .*coverage threshold)' "$JEST_LOG" | awk '!seen[$0]++' | head -20
        echo "    full jest log: $JEST_LOG"
        fail "jest failed"
    fi
    rm -f "$JEST_LOG"
    cd "$ROOT" || exit 1
fi

# The frontend is not running, so its file readers do.
if [ "$RUN_JEST_READERS" = 1 ]; then
    need npx
    cd "$ROOT/frontend" || fail "frontend/ missing"
    ALWAYS=$(echo "$JEST_READERS" | sed "s|^|$ROOT/frontend/|")
    echo "  → jest: the $(echo "$ALWAYS" | grep -c . || true) tests that read what changed (frontend/jest.always-run.txt)"
    JEST_LOG=$(mktemp "${TMPDIR:-/tmp}/prepush-jest.XXXXXX")
    T_JEST=$(date +%s)
    # shellcheck disable=SC2086
    npx jest --coverage=false --silent --runTestsByPath $ALWAYS >"$JEST_LOG" 2>&1
    JEST_STATUS=$?
    tail -4 "$JEST_LOG"
    echo "    jest took $(( $(date +%s) - T_JEST ))s"
    if [ "$JEST_STATUS" -ne 0 ]; then
        grep -E '^(FAIL |  ● )' "$JEST_LOG" | head -20
        echo "    full jest log: $JEST_LOG"
        fail "jest (file readers) failed"
    fi
    rm -f "$JEST_LOG"
    cd "$ROOT" || exit 1
fi

# app_jest <dir> <changed-path regex> <extra --roots> <failure message> — the full-run reasons are APP_FULL_F (scripts/gates_classify.py).
app_jest() {
    local dir="$1" re="$2" roots="$3" msg="$4" paths="" related="" readers src log status
    echo "  → $dir jest"
    if [ -z "$APP_FULL_F" ]; then
        src=$(echo "$CHANGED_JS" | grep -E "$re" | while IFS= read -r f; do [ -f "$ROOT/$f" ] && echo "$ROOT/$f"; done)
        if [ -n "$src" ]; then
            # shellcheck disable=SC2086
            related=$(cd "$ROOT/$dir" && npx jest --roots '<rootDir>/src' $roots --listTests --findRelatedTests $src 2>/dev/null) \
                || APP_FULL_F="jest --findRelatedTests failed, so the selection is unknown"$'\n'
            related=$(echo "$related" | grep "^$ROOT/$dir/src/" || true)
        fi
    fi
    if [ -z "$APP_FULL_F" ]; then
        readers=$(git ls-files "$dir/src/*.test.ts" "$dir/src/*.test.tsx" | while IFS= read -r f; do
            grep -lE "$READS_FILES_RE" "$ROOT/$f" 2>/dev/null
        done)
        paths=$(printf '%s\n%s\n' "$related" "$readers" | grep -v '^$' | sort -u)
        echo "    affected: $(echo "$paths" | grep -c . || true) test files ($(echo "$related" | grep -c . || true) related to the change, $(echo "$readers" | grep -c . || true) that read files)"
        # Empty here means "nothing affected", never "everything": no --runTestsByPath would run the suite.
        [ -z "$paths" ] && { echo "    nothing to run"; return 0; }
    else
        echo "    FULL, because:"; printf '%s' "$APP_FULL_F" | sed 's/^/      /'
    fi
    # Kept to a file and named on failure, as the web jest above (§13.20).
    log=$(mktemp "${TMPDIR:-/tmp}/prepush-$dir-jest.XXXXXX")
    # --full runs the app's `test:coverage` when it has one (its thresholds), as CI's job does; else `test`.
    local script=test
    [ "$FULL_RUN" = 1 ] && grep -q '"test:coverage"' "$ROOT/$dir/package.json" && { script=test:coverage; echo "    with coverage: npm run test:coverage"; }
    # shellcheck disable=SC2086
    npm run --workspace "$dir" "$script" --silent -- --silent ${paths:+--runTestsByPath $paths} >"$log" 2>&1
    status=$?
    tail -4 "$log"
    if [ "$status" -ne 0 ]; then
        grep -E '^(FAIL |  ● |Jest: .*coverage threshold)' "$log" | awk '!seen[$0]++' | head -20
        echo "    full $dir jest log: $log"
        fail "$msg"
    fi
    rm -f "$log"
}

if [ "$RUN_MOBILE" = 1 ]; then
    need npm
    cd "$ROOT" || exit 1
    app_jest mobile "^(mobile|packages/core|packages/mobile-ui)/" "--roots <rootDir>/../packages/core --roots <rootDir>/../packages/mobile-ui/src" \
        "mobile jest failed. If it is theme.test.ts: frontend/app/globals.css changed an ink-layer token that packages/mobile-ui/src/theme.ts copies — copy the new triple, do not delete the check."
fi

if [ "$RUN_OFFICER" = 1 ]; then
    need npm
    cd "$ROOT" || exit 1
    app_jest mobile-officer "^(mobile-officer|mobile|packages/core|packages/mobile-ui)/" "--roots <rootDir>/../packages/core --roots <rootDir>/../packages/mobile-ui/src" \
        "officer jest failed. The officer app shares packages/mobile-ui with the soul app (mobile-officer/src/shared.ts): a failure here after a change there is that change reaching the officer app."
fi

if [ -n "$MOBILE_READERS" ]; then
    need npm
    cd "$ROOT" || exit 1
    echo "  → mobile jest: the $(echo "$MOBILE_READERS" | wc -l | tr -d ' ') tests that read files"
    MOBILE_LOG=$(mktemp "${TMPDIR:-/tmp}/prepush-mobile-readers.XXXXXX")
    # shellcheck disable=SC2046
    npm run --workspace mobile test --silent -- --silent --runTestsByPath $(echo "$MOBILE_READERS" | sed "s|^|$ROOT/|") >"$MOBILE_LOG" 2>&1
    MOBILE_STATUS=$?
    tail -4 "$MOBILE_LOG"
    if [ "$MOBILE_STATUS" -ne 0 ]; then
        grep -E '^(FAIL |  ● )' "$MOBILE_LOG" | awk '!seen[$0]++' | head -20
        echo "    full mobile jest log: $MOBILE_LOG"
        fail "mobile jest (file readers) failed"
    fi
    rm -f "$MOBILE_LOG"
fi
}  # run_js_tests

# ── TWO SIDES AT ONCE (the remote run; serial here). Each step in a subshell marked IN_SIDE, so a `fail`
# ends only its side. Then `gates-sides:` (read by a delegating machine), the ledgers, every red step.
NOTES_BE=$(mktemp "${TMPDIR:-/tmp}/gates-notes-backend.XXXXXX"); NOTES_JS=$(mktemp "${TMPDIR:-/tmp}/gates-notes-js.XXXXXX")
for side in backend js; do
    side_on "$side" || echo "  → $side side skipped (GATES_SIDES=$GATES_SIDES): nothing run, nothing recorded"
done
if [ "${GATES_IN_REMOTE:-0}" = 1 ]; then
    BE_LOG=$(mktemp "${TMPDIR:-/tmp}/gates-backend.XXXXXX"); JS_LOG=$(mktemp "${TMPDIR:-/tmp}/gates-js.XXXXXX")
    echo "  → backend (ruff, makemigrations, pytest) and JS (tsc, eslint, tests) side by side"
    ( IN_SIDE=1; NOTES="$NOTES_BE"; side_on backend || exit 0; static_backend; st=$?; run_backend_tests; exit "$st" ) >"$BE_LOG" 2>&1 &
    BE_PID=$!
    ( IN_SIDE=1; NOTES="$NOTES_JS"; side_on js || exit 0; static_js; st=$?; run_js_tests; exit "$st" ) >"$JS_LOG" 2>&1 &
    JS_PID=$!
    T0=$(date +%s); NEXT=60
    while kill -0 "$BE_PID" 2>/dev/null || kill -0 "$JS_PID" 2>/dev/null; do
        sleep 2
        if [ $(( $(date +%s) - T0 )) -ge "$NEXT" ]; then
            NEXT=$(( NEXT + 60 ))
            echo "    … $(( ($(date +%s) - T0) / 60 ))m · backend: $(grep -E '^ +(→|…)' "$BE_LOG" | tail -1 | sed 's/^ *//') · js: $(grep -E '^ +(→|…)' "$JS_LOG" | tail -1 | sed 's/^ *//')"
        fi
    done
    wait "$BE_PID"; BE_RC=$?
    wait "$JS_PID"; JS_RC=$?
    echo "  ── backend (exit $BE_RC) ──"; cat "$BE_LOG"
    echo "  ── JS (exit $JS_RC) ──"; cat "$JS_LOG"
    rm -f "$BE_LOG" "$JS_LOG"
else
    ( IN_SIDE=1; NOTES="$NOTES_JS"; side_on js || exit 0; static_js ); JS_ST=$?
    ( IN_SIDE=1; NOTES="$NOTES_BE"; side_on backend || exit 0; static_backend ); BE_ST=$?
    ( IN_SIDE=1; NOTES="$NOTES_BE"; side_on backend || exit 0; run_backend_tests ); BE_RC=$?
    ( IN_SIDE=1; NOTES="$NOTES_JS"; side_on js || exit 0; run_js_tests ); JS_RC=$?
    [ "$BE_ST" = 0 ] || BE_RC="$BE_ST"
    [ "$JS_ST" = 0 ] || JS_RC="$JS_ST"
fi
echo "gates-sides: backend=$BE_RC js=$JS_RC"

# Record each green side: only outside the hook, and only when what was tested IS HEAD's tree (record_side).
record_side backend "$BE_RC"
record_side js "$JS_RC"
if [ "$BE_RC" -ne 0 ] || [ "$JS_RC" -ne 0 ]; then
    echo ""
    sed 's/^/  backend: /' "$NOTES_BE"
    sed 's/^/  JS:      /' "$NOTES_JS"
    rm -f "$NOTES_BE" "$NOTES_JS"
    fail "checks or tests failed (backend exit $BE_RC, JS exit $JS_RC) — both sides ran to the end, logs above"
fi
rm -f "$NOTES_BE" "$NOTES_JS"
echo "$P: ok ($(( $(date +%s) - T_GATES ))s, not counting any wait for the gate lock)"
