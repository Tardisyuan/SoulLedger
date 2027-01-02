"""The pre-push hook must run the gates a change can break — including changes at
the repository root.

Why this file exists
--------------------
`.git/hooks/pre-push` is the only gate in this repository that runs on a push:
neither GitHub Actions workflow runs on pushes (since 2026-10-30 `ci.yml` runs daily
and on `v*` tags, `security.yml` weekly, both also by hand). It decides what to
run from the paths a push touches — `frontend/`, `backend/`, `packages/` — and
until 2026-09-11 nothing tested that decision at all.

Nothing at the repository root matched any of the three prefixes. Two
consecutive pushes that day were blind: a regenerated `package-lock.json`
(`e85a2f5` — 182 packages moved, one of them `nwsapi`, which turned eight jest
tests into timeouts and one file from about a second into 262 s) and the
`nwsapi` pin in the root `package.json` (`cf5534a`). For both the hook printed

    frontend:0 backend:0 core:0 changed files

and ran nothing. The gates were run by hand both times; that is the only reason
the slowdown was caught before it landed.

The same blind spot covered the backend: `pytest.ini` and `conftest.py` live at
the root too. `pytest.ini`'s own comment explains that its bare `tests.py`
pattern is the only reason `apps/*/tests.py` is collected at all, and
`test_collection_scope.py` fails if that pattern goes — but only if something
runs the backend suite, and for a `pytest.ini`-only push nothing did.

What is tested, and against which file
--------------------------------------
The hook body is read out of `scripts/install-hooks.sh`, the generator, rather
than `.git/hooks/pre-push`. The installed copy only exists on machines that ran
the installer, and a test that reads it would pass on one machine and error on
the next; the generator is what every install writes, and it is in git.

The hook's `PREPUSH_CHANGED` / `PREPUSH_CLASSIFY_ONLY` seam makes it print the
gate decisions and exit before running any gate. Those decisions are the exact
`RUN_CORE` / `RUN_FRONTEND` / `RUN_BACKEND` variables the gates' own `if`s read —
computed once in the hook, so this file asserts what actually decides, not a
second copy of the rule.

What "would really fail" means here
-----------------------------------
Each case was checked by breaking the hook, before being trusted green
(2026-09-11, one mutation at a time, 18 tests):

* `package-lock.json` out of `JS_ROOT_RE` → 2 red: the lockfile-only test (the
  exact `e85a2f5` push) and the mixed README + lockfile one;
* `pytest.ini` out of `BACKEND_ROOT_RE` → 1 red, the pytest.ini case;
* the unknown-root branch replaced with `if false` → 1 red,
  `test_an_unrecognised_root_file_runs_every_gate` — the one that keeps the NEXT
  root-level file from inheriting this blind spot;
* `INERT_ROOT_RE` made to match everything → 1 red, the same unknown-root test,
  and only that one. The known lists are counted independently of the inert
  filter, so an over-broad "safe" list can swallow unrecognised files but not
  package-lock.json or pytest.ini. That is by construction, not by luck: keep
  it that way if the classifier is ever restructured;
* the backend gate changed to re-derive `TOUCHES_BACKEND -gt 0` instead of
  reading `RUN_BACKEND` → 1 red, the seam test. Without it the classify line
  could stay right while the gate it describes quietly drifted.

From a worktree (`TestFromAWorktree`)
-------------------------------------
Also 2026-09-11: a push from `.claude/worktrees/*` was refused twice as "a model
changed without a migration" by a commit that touched no model. The hook read
`.prepush.env` from the worktree, where the gitignored file does not exist, so
PYTHON_BIN fell back to a bare `python` without Django; the worktree has no
`backend/.env` either, so no SECRET_KEY; and the makemigrations output went to
/dev/null, so both read as a migration problem. These run the real hook body in
a throwaway repository with a real worktree and a fake interpreter — no Django,
no network, and git isolated from this machine's config (the hook runs pytest
itself, and git may export GIT_DIR into it).

The hook and scripts/run-gates.sh (2026-09-30)
----------------------------------------------
The gate logic moved out of the heredoc into `scripts/run-gates.sh`, so a
session can run what a push would. The heredoc now only turns git's stdin into
PREPUSH_CHANGED and execs the runner; every test above still goes through the
heredoc, so the seam is unchanged. `TestJestSelection` pins what sends jest to a
full run instead of `--findRelatedTests` + `frontend/jest.always-run.txt`.
"""

import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
GENERATOR = REPO_ROOT / "scripts" / "install-hooks.sh"
RUNNER = REPO_ROOT / "scripts" / "run-gates.sh"
# The remote executor run-gates.sh sources (2026-11-21): routing, the Windows PC, locks, sync, containers.
REMOTE = REPO_ROOT / "scripts" / "gates-remote.sh"
COMMON = REPO_ROOT / "scripts" / "remote-common.sh"
# The decision rules run-gates.sh asks (2026-11-26): unit tests in test_gates_classify.py.
CLASSIFIER = REPO_ROOT / "scripts" / "gates_classify.py"
# The service probe and the PostgreSQL-only test list run_backend_tests asks (2026-12-26).
SERVICES = REPO_ROOT / "scripts" / "gates_services.py"
READERS = REPO_ROOT / "backend" / "tests" / "reads-outside-backend.txt"


def _hook_body() -> str:
    """The pre-push heredoc, exactly as the installer would write it."""
    src = GENERATOR.read_text(encoding="utf-8")
    m = re.search(
        r"^cat > \"\$HOOKS_DIR/pre-push\" << 'EOF'\n(.*?)^EOF$",
        src,
        re.S | re.M,
    )
    assert m, f"could not find the pre-push heredoc in {GENERATOR}"
    return m.group(1)


@pytest.fixture(scope="module")
def hook(tmp_path_factory):
    path = tmp_path_factory.mktemp("hook") / "pre-push"
    path.write_text(_hook_body(), encoding="utf-8")
    path.chmod(0o755)
    return path


def _classify(hook, changed: list[str]) -> dict[str, int]:
    env = {k: v for k, v in os.environ.items() if k not in ("SKIP_PREPUSH",)}
    env["PREPUSH_CHANGED"] = "\n".join(changed)
    env["PREPUSH_CLASSIFY_ONLY"] = "1"
    proc = subprocess.run(
        ["bash", str(hook)],
        cwd=REPO_ROOT,
        env=env,
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert proc.returncode == 0, f"hook exited {proc.returncode}\n{proc.stdout}\n{proc.stderr}"
    m = re.search(r"^classify: core=(\d) frontend=(\d) backend=(\d)$", proc.stdout, re.M)
    assert m, f"no classify line in hook output:\n{proc.stdout}"
    return {"core": int(m.group(1)), "frontend": int(m.group(2)), "backend": int(m.group(3))}


NONE = {"core": 0, "frontend": 0, "backend": 0}
JS = {"core": 1, "frontend": 1, "backend": 0}
BACKEND = {"core": 0, "frontend": 0, "backend": 1}
ALL = {"core": 1, "frontend": 1, "backend": 1}


class TestTheSeamIsReal:
    def test_the_generator_has_a_pre_push_hook(self):
        """Non-vacuity: every test below is meaningless over an empty body."""
        body = _hook_body()
        assert "scripts/run-gates.sh" in body and "PREPUSH_CHANGED" in body
        # That the runner behind it decides at all is every _classify() below: no `classify:` line is red.

    @pytest.mark.parametrize("changed", [["packages/core/src/a.ts"], ["frontend/app.tsx"], ["backend/x.py"]])
    def test_the_gates_that_run_are_the_ones_the_classifier_prints(self, checkouts, tmp_path, fake_backend, changed):
        """If a gate re-derived its own condition, this file would be testing a copy of the rule rather than
        the rule. So the classify-only line and the tools the same run invokes must agree, area by area.
        (It used to grep run-gates.sh for `if [ "$RUN_CORE" = 1 ]`: a rename turned it red, a gate reading
        another variable with the same name in a comment kept it green.)"""
        main, _ = checkouts
        proc, calls = TestStaticChecksRunBeforeAnyTests()._gates(checkouts, tmp_path, remote=False, changed=changed)
        assert proc.returncode == 0, proc.stdout + proc.stderr
        env = _clean_env(PREPUSH_CHANGED="\n".join(changed), PREPUSH_CLASSIFY_ONLY="1")
        out = subprocess.run(["bash", str(main / "scripts" / "run-gates.sh"), "--prepush"], cwd=main, env=env,
                             capture_output=True, text=True, timeout=60).stdout
        m = re.search(r"^classify: core=(\d) frontend=(\d) backend=(\d)$", out, re.M)
        assert m, out
        ran = {
            "core": any(c.startswith("npm run --workspace packages/core typecheck") for c in calls),
            "frontend": any(c.startswith("npx tsc --noEmit") for c in calls),
            "backend": any(c.startswith("ruff check") for c in calls),
        }
        assert ran == {"core": m.group(1) == "1", "frontend": m.group(2) == "1", "backend": m.group(3) == "1"}, (m.group(0), calls)
        assert any(ran.values()), "the change ran nothing: the comparison would be vacuous"


class TestRootLevelFiles:
    def test_a_lockfile_only_push_runs_the_js_gates(self, hook):
        """The 2026-09-11 push, exactly."""
        assert _classify(hook, ["package-lock.json"]) == JS

    @pytest.mark.parametrize("name", ["package.json", ".nvmrc"])
    def test_the_other_js_tree_files_run_the_js_gates(self, hook, name):
        assert _classify(hook, [name]) == JS

    @pytest.mark.parametrize("name", ["pytest.ini", "conftest.py"])
    def test_a_pytest_config_change_runs_the_backend_gate(self, hook, name):
        assert _classify(hook, [name]) == BACKEND

    def test_an_unrecognised_root_file_runs_every_gate(self, hook):
        """Fail closed. A root file nobody has classified cannot be assumed inert."""
        assert _classify(hook, ["tsconfig.base.json"]) == ALL

    @pytest.mark.parametrize(
        "name",
        ["README.md", "CLAUDE.md", ".dockerignore", "docker-compose.yml", ".gitignore"],
    )
    def test_documentation_and_deployment_files_run_nothing(self, hook, name):
        """The inverse assertion. A hook that runs ten minutes of tests for a
        README edit is a hook people learn to skip."""
        assert _classify(hook, [name]) == NONE

    def test_an_inert_file_does_not_hide_a_real_one_beside_it(self, hook):
        """`cf84b3d` pushed README.md, README.en.md and package-lock.json
        together. An inert file in the set must not carry the rest with it."""
        assert _classify(hook, ["README.md", "package-lock.json"]) == JS


class TestTheExistingPrefixesStillWork:
    """The three prefix rules predate this file; pin them so the refactor that
    folded them into RUN_* variables cannot have changed them."""

    def test_frontend(self, hook):
        assert _classify(hook, ["frontend/app/page.tsx"]) == {
            "core": 0, "frontend": 1, "backend": 0,
        }

    def test_core_implies_frontend(self, hook):
        assert _classify(hook, ["packages/core/src/index.ts"]) == JS

    def test_backend(self, hook):
        assert _classify(hook, ["backend/apps/souls/models.py"]) == BACKEND

    def test_top_level_directories_outside_the_code_roots_are_not_gated(self, hook):
        """Deliberate — see the hook's comment. docs/ must not trigger a full run."""
        assert _classify(hook, ["docs/README.md", "scripts/status.sh"]) == NONE

    @pytest.mark.parametrize(
        "name", ["scripts/run-gates.sh", "scripts/gates-remote.sh", "scripts/remote-common.sh", "scripts/install-hooks.sh",
                 "scripts/gate-lock.sh", "scripts/gates_services.py"]
    )
    def test_the_gate_machinery_runs_the_backend_suite_that_tests_it(self, hook, name):
        """This file is the machinery's only test, and it reads the scripts
        rather than importing them. Until 2026-09-30 a push that changed only
        the hook generator ran no gate at all."""
        assert _classify(hook, [name]) == BACKEND


# Everything the hook reads from the environment, plus git's own variables:
# none of this machine's settings may leak into the throwaway repository.
_STRIPPED = (
    "SKIP_PREPUSH", "PREPUSH_CHANGED", "PREPUSH_CLASSIFY_ONLY", "SECRET_KEY",
    "DEBUG", "PYTHON_BIN", "RUFF_BIN", "DATABASE_URL", "REDIS_URL", "PYTEST_PREPUSH_ARGS",
    # The hook's own hand-off to run-gates.sh. These tests run inside a push, and
    # a push to main must not make every "selective" assertion here read full.
    "PREPUSH_RANGE", "PREPUSH_TO_MAIN", "GATES_FULL",
    # Exported by a full run to the pytest that runs these very tests.
    "SOULLEDGER_SQLITE_TEMPLATE",
    # Exported by every gate run since 2026-11-19 (round-trip start states); an inherited value would win over
    # the throwaway gate's own default, so the RTCACHE assertion read the outer run's path on the gate hosts.
    "SOULLEDGER_RT_START_CACHE",
    # The remote container is started with -e PYTEST_WORKERS / JEST_WORKERS / VITEST_WORKERS (11 on unRAID);
    # inherited, they replaced the throwaway gate's default of 2 (2026-12-27 real-PG full run).
    "PYTEST_WORKERS", "JEST_WORKERS", "VITEST_WORKERS",
)


def _clean_env(**extra) -> dict[str, str]:
    # GATES_*: the outer run's settings (a delegated run sets GATES_IN_REMOTE, GATES_PG_URL …) must not
    # reach the throwaway gates these tests start — inside one, they took the PostgreSQL path (2026-10-28).
    env = {k: v for k, v in os.environ.items()
           if k not in _STRIPPED and not k.startswith(("GIT_", "GATES_"))}
    env.update(GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1", **extra)
    return env


def _git(cwd: Path, *args: str) -> None:
    subprocess.run(
        ["git", "-c", "user.name=t", "-c", "user.email=t@t", *args],
        cwd=cwd, env=_clean_env(), check=True, capture_output=True, text=True, timeout=60,
    )


@pytest.fixture
def checkouts(tmp_path):
    """A throwaway repository and one worktree of it — the .claude/worktrees/* shape."""
    main = tmp_path / "main"
    (main / "backend").mkdir(parents=True)
    (main / "backend" / "manage.py").write_text("")
    (main / "scripts").mkdir()
    for name in ("install-hooks.sh", "run-gates.sh", "gates-remote.sh", "remote-common.sh", "gates_classify.py", "gates_services.py",
                 "gate-lock.sh"):
        (main / "scripts" / name).write_text((GENERATOR.parent / name).read_text(encoding="utf-8"))
    (main / "backend" / "tests").mkdir()
    (main / "backend" / "tests" / READERS.name).write_text(READERS.read_text(encoding="utf-8"))
    (main / ".gitignore").write_text(".prepush.env\nbackend/.env\n")
    _git(main, "init", "-q", "-b", "main")
    _git(main, "add", "-A")
    _git(main, "commit", "-q", "-m", "init")
    wt = tmp_path / "wt"
    _git(main, "worktree", "add", "-q", str(wt), "-b", "wt")
    assert (wt / ".git").is_file(), "precondition: a worktree's .git is a file"
    return main, wt


def _fake_python(tmp_path: Path, body: str) -> str:
    """Stands in for PYTHON_BIN. The hook's first use of it is makemigrations."""
    path = tmp_path / "fake-python"
    path.write_text("#!/bin/bash\n" + body)
    path.chmod(0o755)
    return str(path)


def _run(hook, cwd: Path, changed: list[str], **extra) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["bash", str(hook)],
        cwd=cwd, env=_clean_env(PREPUSH_CHANGED="\n".join(changed), **extra),
        capture_output=True, text=True, timeout=60,
    )


def _backend_gate(hook, cwd: Path, python: str, **extra) -> subprocess.CompletedProcess:
    return _run(
        hook, cwd, ["backend/x.py"], PYTHON_BIN=python, RUFF_BIN=shutil.which("true"), **extra,
    )


class TestFromAWorktree:
    def test_the_main_checkouts_prepush_env_is_loaded(self, hook, checkouts):
        """The file is gitignored, so a worktree never has its own copy."""
        main, wt = checkouts
        (main / ".prepush.env").write_text('echo "MARK: main copy sourced"\n')
        proc = _run(hook, wt, ["docs/x.md"], PREPUSH_CLASSIFY_ONLY="1")
        assert proc.returncode == 0, proc.stdout + proc.stderr
        assert "MARK: main copy sourced" in proc.stdout, (
            f"a worktree push did not load the main checkout's .prepush.env:\n{proc.stdout}"
        )

    def test_a_worktrees_own_copy_still_wins(self, hook, checkouts):
        main, wt = checkouts
        (main / ".prepush.env").write_text('echo "MARK: main copy sourced"\n')
        (wt / ".prepush.env").write_text('echo "MARK: worktree copy sourced"\n')
        proc = _run(hook, wt, ["docs/x.md"], PREPUSH_CLASSIFY_ONLY="1")
        assert "MARK: worktree copy sourced" in proc.stdout
        assert "MARK: main copy sourced" not in proc.stdout

    def test_without_backend_env_the_gates_get_cis_secret_key(self, hook, checkouts, tmp_path):
        """No backend/.env → settings.py refuses to load. CI has no .env either."""
        _, wt = checkouts
        py = _fake_python(tmp_path, 'echo "SEEN SECRET_KEY=${SECRET_KEY:-unset}"; exit 1\n')
        proc = _backend_gate(hook, wt, py)
        assert "SEEN SECRET_KEY=ci-test-key-not-for-production-32-bytes-min" in proc.stdout, proc.stdout

    def test_a_checkout_with_backend_env_is_left_to_it(self, hook, checkouts, tmp_path):
        """The inverse: settings.py loads backend/.env itself, so nothing is exported."""
        main, _ = checkouts
        (main / "backend" / ".env").write_text("SECRET_KEY=from-dotenv\n")
        py = _fake_python(tmp_path, 'echo "SEEN SECRET_KEY=${SECRET_KEY:-unset}"; exit 1\n')
        proc = _backend_gate(hook, main, py)
        assert "SEEN SECRET_KEY=unset" in proc.stdout, proc.stdout

    def test_a_secret_key_already_set_is_not_replaced(self, hook, checkouts, tmp_path):
        _, wt = checkouts
        py = _fake_python(tmp_path, 'echo "SEEN SECRET_KEY=${SECRET_KEY:-unset}"; exit 1\n')
        proc = _backend_gate(hook, wt, py, SECRET_KEY="mine")
        assert "SEEN SECRET_KEY=mine" in proc.stdout, proc.stdout

    def test_an_interpreter_without_django_is_not_called_a_missing_migration(
        self, hook, checkouts, tmp_path
    ):
        """The 2026-09-11 refusal, exactly."""
        main, _ = checkouts
        py = _fake_python(
            tmp_path, "echo \"ModuleNotFoundError: No module named 'django'\" >&2; exit 1\n"
        )
        proc = _backend_gate(hook, main, py)
        assert proc.returncode == 1
        assert "a model changed" not in proc.stdout, (
            f"a failure to run was reported as a missing migration:\n{proc.stdout}"
        )
        assert "could not run" in proc.stdout
        assert "ModuleNotFoundError" in proc.stdout, "the actual error was not shown"

    def test_a_real_missing_migration_is_still_named_as_one(self, hook, checkouts, tmp_path):
        """The inverse: the gate this replaced must still say what it said when true."""
        main, _ = checkouts
        py = _fake_python(
            tmp_path,
            "printf \"Migrations for 'souls':\\n  souls/migrations/0099_auto.py\\n\"; exit 1\n",
        )
        proc = _backend_gate(hook, main, py)
        assert proc.returncode == 1
        assert "a model changed without a migration" in proc.stdout, proc.stdout
        assert "souls/migrations/0099_auto.py" in proc.stdout

    def test_the_installer_runs_from_a_worktree(self, checkouts):
        """`.git` is a file there, so `$ROOT_DIR/.git/hooks` is not a directory."""
        main, wt = checkouts
        proc = subprocess.run(
            ["bash", str(wt / "scripts" / "install-hooks.sh")],
            cwd=wt, env=_clean_env(), capture_output=True, text=True, timeout=60,
        )
        assert proc.returncode == 0, proc.stdout + proc.stderr
        installed = main / ".git" / "hooks" / "pre-push"
        assert installed.read_text(encoding="utf-8") == _hook_body()
        assert os.access(installed, os.X_OK)
        # The copy a branch without scripts/run-gates.sh falls back to.
        copy = main / ".git" / "hooks" / "soulledger-gates" / "run-gates.sh"
        assert copy.read_text(encoding="utf-8") == RUNNER.read_text(encoding="utf-8")
        # ... and the remote executor that copy sources from beside itself.
        assert (copy.parent / REMOTE.name).read_text(encoding="utf-8") == REMOTE.read_text(encoding="utf-8")
        assert (copy.parent / COMMON.name).read_text(encoding="utf-8") == COMMON.read_text(encoding="utf-8")
        assert (copy.parent / CLASSIFIER.name).read_text(encoding="utf-8") == CLASSIFIER.read_text(encoding="utf-8")
        assert (copy.parent / SERVICES.name).read_text(encoding="utf-8") == SERVICES.read_text(encoding="utf-8")


def _fake_venv(checkout: Path, python_body: str) -> Path:
    """A `backend/.venv` whose python prints a marker; its ruff always passes."""
    bin_dir = checkout / "backend" / ".venv" / "bin"
    bin_dir.mkdir(parents=True)
    (bin_dir / "python").write_text("#!/bin/bash\n" + python_body)
    (bin_dir / "ruff").write_text("#!/bin/bash\nexit 0\n")
    for exe in ("python", "ruff"):
        (bin_dir / exe).chmod(0o755)
    return bin_dir


def _path_with_a_bare_python(tmp_path: Path) -> str:
    """PATH with a `python` on it that announces itself — the interpreter the
    hook used to fall back to, and must not reach for any more."""
    bare = tmp_path / "bare-bin"
    bare.mkdir()
    (bare / "python").write_text('#!/bin/bash\necho "BARE PYTHON USED"; exit 1\n')
    (bare / "python").chmod(0o755)
    return f"{bare}:{os.environ.get('PATH', '')}"


class TestTheProjectVenv:
    """The backend gates run in `backend/.venv` (user decision, 2026-09-14).

    Before, the interpreter was `PYTHON_BIN` from `.prepush.env`, else a bare
    `python` on PATH. On this machine that was the shared conda `vision`
    environment — Python 3.12 and the dependency versions from before
    `84876ad` — while the image and CI install `requirements.lock` on 3.11. A
    green push measured a different dependency set from the one that ships;
    and the bare-`python` fallback is the 2026-09-11 refusal above.
    """

    def test_the_checkouts_venv_is_used_without_any_setting(self, hook, checkouts, tmp_path):
        main, _ = checkouts
        _fake_venv(main, 'echo "SEEN VENV PYTHON"; exit 1\n')
        proc = _run(hook, main, ["backend/x.py"], PATH=_path_with_a_bare_python(tmp_path))
        assert "SEEN VENV PYTHON" in proc.stdout, proc.stdout + proc.stderr
        assert "BARE PYTHON USED" not in proc.stdout
        assert "backend/.venv" in proc.stdout, "the run does not say which interpreter it used"

    def test_a_worktree_uses_the_main_checkouts_venv(self, hook, checkouts, tmp_path):
        """`.venv` is gitignored, so a worktree has none — same as `.prepush.env`."""
        main, wt = checkouts
        _fake_venv(main, 'echo "SEEN MAIN VENV PYTHON"; exit 1\n')
        proc = _run(hook, wt, ["backend/x.py"], PATH=_path_with_a_bare_python(tmp_path))
        assert "SEEN MAIN VENV PYTHON" in proc.stdout, proc.stdout + proc.stderr

    def test_a_worktrees_own_venv_wins(self, hook, checkouts, tmp_path):
        main, wt = checkouts
        _fake_venv(main, 'echo "SEEN MAIN VENV PYTHON"; exit 1\n')
        _fake_venv(wt, 'echo "SEEN WORKTREE VENV PYTHON"; exit 1\n')
        proc = _run(hook, wt, ["backend/x.py"])
        assert "SEEN WORKTREE VENV PYTHON" in proc.stdout, proc.stdout
        assert "SEEN MAIN VENV PYTHON" not in proc.stdout

    def test_python_bin_still_overrides_the_venv_and_says_so(self, hook, checkouts, tmp_path):
        main, _ = checkouts
        _fake_venv(main, 'echo "SEEN VENV PYTHON"; exit 1\n')
        py = _fake_python(tmp_path, 'echo "SEEN OVERRIDE PYTHON"; exit 1\n')
        proc = _backend_gate(hook, main, py)
        assert "SEEN OVERRIDE PYTHON" in proc.stdout, proc.stdout
        assert "SEEN VENV PYTHON" not in proc.stdout
        assert "PYTHON_BIN" in proc.stdout, "an override that is not announced is invisible"

    def test_no_venv_and_no_override_refuses_with_the_command_that_builds_one(
        self, hook, checkouts, tmp_path
    ):
        main, _ = checkouts
        proc = _run(hook, main, ["backend/x.py"], PATH=_path_with_a_bare_python(tmp_path))
        assert proc.returncode == 1, proc.stdout
        assert "BARE PYTHON USED" not in proc.stdout, (
            f"the hook fell back to whatever `python` is on PATH:\n{proc.stdout}"
        )
        assert "backend/.venv" in proc.stdout
        assert "uv venv --python 3.11" in proc.stdout
        assert "requirements.lock" in proc.stdout


# ── The migration round trips, and what pytest is actually invoked with ─────
#
# 2026-09-29: the 26 tests carrying the `migration` marker cost 813 s of a
# 23-minute backend run. Pre-push now runs `-m "not migration"` unless the push
# touches something those tests exercise, and `--no-cov` always (the coverage
# floor is CI's). Mutation-checked when written: see the report of that change.


def _classify_migration(hook, changed: list[str]) -> int:
    env = {k: v for k, v in os.environ.items() if k not in ("SKIP_PREPUSH",)}
    env["PREPUSH_CHANGED"] = "\n".join(changed)
    env["PREPUSH_CLASSIFY_ONLY"] = "1"
    proc = subprocess.run(
        ["bash", str(hook)], cwd=REPO_ROOT, env=env, capture_output=True, text=True, timeout=60,
    )
    assert proc.returncode == 0, proc.stdout + proc.stderr
    m = re.search(r"^classify-migration: migration=(\d)$", proc.stdout, re.M)
    assert m, f"no classify-migration line in hook output:\n{proc.stdout}"
    return int(m.group(1))


class TestMigrationRoundTripsRunOnlyWhenRelevant:
    @pytest.mark.parametrize(
        "changed",
        [
            ["backend/apps/realms/migrations/0018_split_greek_from_european.py"],
            ["backend/tests/migration_roundtrip.py"],
            ["backend/tests/conftest.py"],
            ["conftest.py"],
            ["pytest.ini"],
            ["backend/requirements.lock"],
            # A file holding a round-trip test, found by its content: the
            # fixture user and the hand-marked module.
            ["backend/tests/test_greek_civilization.py"],
            ["backend/tests/test_migration_reverse_scope.py"],
            # Fail closed on a root file nobody has classified.
            ["tsconfig.base.json"],
            # One relevant file among irrelevant ones still counts.
            ["backend/apps/souls/views.py", "backend/apps/souls/migrations/0001_initial.py"],
        ],
    )
    def test_a_change_the_round_trips_exercise_runs_them(self, hook, changed):
        assert _classify_migration(hook, changed) == 1

    @pytest.mark.parametrize(
        "changed",
        [
            ["backend/apps/souls/views.py"],
            ["backend/apps/souls/models.py"],
            ["backend/tests/test_audit_assertions_are_not_vacuous.py"],
            # No backend gate at all -> no migration tests either.
            ["frontend/app/page.tsx"],
            ["README.md"],
        ],
    )
    def test_a_change_they_cannot_see_skips_them(self, hook, changed):
        """The inverse: without it, a rule that always says 1 passes the test above."""
        assert _classify_migration(hook, changed) == 0

    def test_the_marker_names_the_tests_the_rule_is_about(self):
        """The hook finds round-trip tests by `migration_round_trip` or
        `mark.migration` in the file. If every such test were not actually
        marked, `-m "not migration"` would keep running it and the rule above
        would be about nothing; if the marker reached tests outside those
        files, the grep would miss a file whose tests are being skipped."""
        tests_dir = REPO_ROOT / "backend" / "tests"
        holders = {
            p.name for p in tests_dir.glob("test_*.py")
            if re.search(r"migration_round_trip|mark\.migration", p.read_text(encoding="utf-8"))
        }
        proc = subprocess.run(
            [sys.executable, "-m", "pytest", "--collect-only", "-qq", "--no-cov",
             "-p", "no:cacheprovider", "-m", "migration",
             "-c", str(REPO_ROOT / "pytest.ini"), str(tests_dir)],
            cwd=REPO_ROOT, capture_output=True, text=True, timeout=300,
            env={**os.environ, "PYTHONPATH": str(REPO_ROOT / "backend")},
        )
        assert proc.returncode == 0, proc.stdout + proc.stderr
        marked = [line for line in proc.stdout.splitlines() if "::" in line]
        marked_files = {line.split("::")[0].rsplit("/", 1)[-1] for line in marked}
        assert len(marked) >= 26, f"only {len(marked)} tests carry the marker:\n{proc.stdout}"
        assert marked_files <= holders, f"marked outside the files the hook greps: {marked_files - holders}"
        assert "test_migration_roundtrip.py" in marked_files


def _classify_meta(hook, changed: list[str], **extra) -> int:
    env = {k: v for k, v in os.environ.items() if k not in ("SKIP_PREPUSH", "GATES_FULL")}
    env.update(PREPUSH_CHANGED="\n".join(changed), PREPUSH_CLASSIFY_ONLY="1", **extra)
    proc = subprocess.run(
        ["bash", str(hook)], cwd=REPO_ROOT, env=env, capture_output=True, text=True, timeout=60,
    )
    assert proc.returncode == 0, proc.stdout + proc.stderr
    m = re.search(r"^classify-meta: meta=(\d)$", proc.stdout, re.M)
    assert m, f"no classify-meta line in hook output:\n{proc.stdout}"
    return int(m.group(1))


class TestSuiteAboutTheSuiteRunsOnlyWhenRelevant:
    """test_collection_scope.py and test_audit_assertions_are_not_vacuous.py each
    start a second pytest. They are skipped unless what they guard changed."""

    @pytest.mark.parametrize(
        "changed",
        [
            ["pytest.ini"],
            ["conftest.py"],
            ["backend/tests/conftest.py"],
            ["backend/apps/social/tests/conftest.py"],
            ["backend/requirements.lock"],
            ["backend/config/settings.py"],
            ["backend/apps/audit/signals.py"],
            ["backend/apps/audit/models.py"],
            ["backend/apps/tenants/models.py"],
            ["backend/apps/core/lock_join_guard.py"],
            ["backend/apps/souls/tests.py"],
            ["backend/tests/test_collection_scope.py"],
            ["backend/tests/test_audit_assertions_are_not_vacuous.py"],
            ["tsconfig.base.json"],
            ["backend/apps/souls/views.py", "pytest.ini"],
        ],
    )
    def test_a_change_they_guard_runs_them(self, hook, changed):
        assert _classify_meta(hook, changed) == 1

    @pytest.mark.parametrize(
        "changed",
        [
            ["backend/apps/souls/views.py"],
            ["backend/apps/souls/models.py"],
            ["backend/tests/test_auth_account.py"],
            ["frontend/app/page.tsx"],
            ["README.md"],
        ],
    )
    def test_a_change_they_cannot_see_skips_them(self, hook, changed):
        """The inverse: without it, a rule that always says 1 passes the test above."""
        assert _classify_meta(hook, changed) == 0

    def test_a_full_run_runs_them(self, hook):
        assert _classify_meta(hook, ["backend/apps/souls/views.py"], GATES_FULL="1") == 1

    def test_a_push_to_main_alone_does_not(self, hook):
        """2026-10-24: a push to main is selective like any other."""
        assert _classify_meta(hook, ["backend/apps/souls/views.py"], PREPUSH_TO_MAIN="1") == 0

    # ── test_collection_scope.py alone also runs when a test file changed (2026-11-13) ──

    @staticmethod
    def _scope(hook, changed: list[str], **extra) -> tuple[int, int]:
        """→ (the collection-scope test runs, both suite-about-the-suite tests run)."""
        env = {k: v for k, v in os.environ.items() if k not in ("SKIP_PREPUSH", "GATES_FULL")}
        env.update(PREPUSH_CHANGED="\n".join(changed), PREPUSH_CLASSIFY_ONLY="1", **extra)
        proc = subprocess.run(["bash", str(hook)], cwd=REPO_ROOT, env=env, capture_output=True, text=True, timeout=60)
        assert proc.returncode == 0, proc.stdout + proc.stderr
        scope = re.search(r"^classify-collection-scope: scope=(\d)$", proc.stdout, re.M)
        meta = re.search(r"^classify-meta: meta=(\d)$", proc.stdout, re.M)
        assert scope and meta, proc.stdout
        return int(scope.group(1)), int(meta.group(1))

    @pytest.mark.parametrize(
        "changed",
        [
            ["backend/tests/test_a_brand_new_file.py"],           # added: the path is all the hook is told
            ["backend/tests/test_one_that_was_deleted.py"],       # deleted or renamed away: the same
            ["backend/tests/test_auth_account.py"],               # edited — it may have lost its last test
            ["backend/apps/souls/tests/test_new.py"],
            ["backend/apps/souls/tests/api/test_deeper.py"],
            ["backend/apps/souls/views.py", "backend/tests/test_new.py"],
        ],
    )
    def test_a_changed_test_file_runs_the_collection_scope_test_alone(self, hook, changed):
        """A test file pytest does not collect cannot fail; test_collection_scope.py is what would say so,
        and it did not run when one was added. The nested-pytest test stays skipped."""
        assert self._scope(hook, changed) == (1, 0)

    @pytest.mark.parametrize(
        "changed",
        [
            ["backend/apps/souls/views.py"],
            ["backend/tests/tenancy_unscoped_sites.py"],          # a helper under tests/, not a test file
            ["backend/tests/reads-outside-backend.txt"],
            ["backend/apps/souls/migrations/0099_test_data.py"],
            ["frontend/src/__tests__/test_x.py"],                 # not the backend's
            ["backend/scripts/test_tool.py"],                     # outside the two trees pytest is pointed at
            ["README.md"],
        ],
    )
    def test_a_change_that_is_no_test_file_leaves_it_skipped(self, hook, changed):
        assert self._scope(hook, changed) == (0, 0)

    def test_whatever_runs_both_runs_it(self, hook):
        assert self._scope(hook, ["pytest.ini"]) == (1, 1)
        assert self._scope(hook, ["backend/apps/souls/tests.py"]) == (1, 1)
        assert self._scope(hook, ["backend/apps/souls/views.py"], GATES_FULL="1") == (1, 1)



@pytest.fixture
def fake_backend(tmp_path):
    """PYTHON_BIN whose `-m pytest` prints its argv and SECRET_KEY and passes;
    `manage.py` passes; anything else (the service probe, the port picker) is
    the real python3, so the hook reaches its pytest line for real."""
    py = tmp_path / "fake-python"
    py.write_text(
        "#!/bin/bash\n"
        'case "$1" in\n'
        "  manage.py) exit 0 ;;\n"
        # One line: the hook keeps only pytest's last four.
        '  -m) if [ "$2" = pytest ]; then shift 2; '
        'echo "PYTEST TEMPLATE=${SOULLEDGER_SQLITE_TEMPLATE:-unset} SECRET_KEY=$SECRET_KEY ARGS=$(printf \'[%s]\' "$@")"; exit 0; fi ;;\n'
        "esac\n"
        'exec python3 "$@"\n'
    )
    py.chmod(0o755)
    if not shutil.which("redis-server") and not os.environ.get("REDIS_URL"):
        pytest.skip("the hook refuses without redis-server or a reachable REDIS_URL")
    return str(py)


def _with_xdist(python):
    """`python` that also answers yes to the gates' `-c "import xdist"` probe (the stand-in has no xdist)."""
    py = Path(python).with_name("fake-python-xdist")
    py.write_text(f'#!/bin/bash\n[ "$1 $2" = "-c import xdist" ] && exit 0\nexec "{python}" "$@"\n')
    py.chmod(0o755)
    return str(py)


def _pytest_line(hook, cwd, python, changed):
    proc = _run(
        hook, cwd, changed, PYTHON_BIN=python, RUFF_BIN=shutil.which("true"),
        REDIS_URL=os.environ.get("REDIS_URL", ""),
    )
    assert proc.returncode == 0, proc.stdout + proc.stderr
    m = re.search(r"^PYTEST TEMPLATE=\S* SECRET_KEY=(\S*) ARGS=(.*)$", proc.stdout, re.M)
    assert m, f"pytest was never invoked:\n{proc.stdout}"
    return re.findall(r"\[([^\]]*)\]", m.group(2)), m.group(1)


def _template_switch(hook, cwd, python, changed, **extra):
    proc = _run(
        hook, cwd, changed, PYTHON_BIN=python, RUFF_BIN=shutil.which("true"),
        REDIS_URL=os.environ.get("REDIS_URL", ""), **extra,
    )
    assert proc.returncode == 0, proc.stdout + proc.stderr
    m = re.search(r"^PYTEST TEMPLATE=(\S*) ", proc.stdout, re.M)
    assert m, f"pytest was never invoked:\n{proc.stdout}"
    return m.group(1)


class TestWhatPytestIsInvokedWith:
    def test_a_selection_by_app_adds_the_readers_of_the_other_changes(self, hook, checkouts, fake_backend):
        """2026-12-28: the list's variable had gone in a refactor and `2>/dev/null` hid it, so for a month a push with
        backend and other changes ran without its readers, green. Mutations: an unset variable for the path, or no
        `|| fail` -> red."""
        main, _ = checkouts
        (main / "scripts" / "select-backend-tests.py").write_text("print('tests/test_souls.py')\n")
        args, _ = _pytest_line(hook, main, fake_backend, ["backend/apps/souls/views.py", "docs/x.md"])
        want = {p for p, e in _listed_readers().items() if "docs" in e or "*" in e}
        listed = set(_listed_readers()) & {word for arg in args for word in arg.split()}
        assert want and want <= listed, args
        assert "apps/ledger/test_readings.py" not in listed, args  # reads packages/ only

        (main / "backend" / "tests" / READERS.name).unlink()
        proc = _run(hook, main, ["backend/apps/souls/views.py"], PYTHON_BIN=fake_backend,
                    RUFF_BIN=shutil.which("true"), REDIS_URL=os.environ.get("REDIS_URL", ""))
        assert proc.returncode != 0 and "reads-outside-backend.txt" in proc.stdout + proc.stderr

    def test_each_test_has_a_time_limit_that_ends_its_worker(self, hook, checkouts, fake_backend):
        """2026-10-19 a run hung for hours holding the gate lock, and every session waited."""
        main, _ = checkouts
        args, _ = _pytest_line(hook, main, fake_backend, ["backend/apps/souls/views.py"])
        joined = " ".join(args)
        assert "-o faulthandler_timeout=300" in joined, args
        assert "-o faulthandler_exit_on_timeout=true" in joined, args

    def test_the_tests_keep_their_order_and_the_slowest_are_named(self, hook, checkouts, fake_backend):
        """No --ff. --dist worksteal is on (2026-10-29): plain -n left the slow migration round trips on one
        worker at the end; the order dependence that made it red on 10-28 was fixed in the root conftest."""
        main, _ = checkouts
        args, _ = _pytest_line(hook, main, fake_backend, ["backend/apps/souls/views.py"])
        assert "--ff" not in args and "--failed-first" not in args, args
        assert "--durations=30" in args and "--durations-min=5" in args, args
        # With xdist installed: PYTEST_WORKERS workers (2 by default), worksteal.
        args, _ = _pytest_line(hook, main, _with_xdist(fake_backend), ["backend/apps/souls/views.py"])
        assert " ".join(args).count("-n 2 --dist worksteal") == 1, args
        assert "--ff" not in args, args

    def test_the_cold_or_hot_template_line_is_shown(self, hook, checkouts, fake_backend):
        """Telemetry (2026-11-13): the root conftest prints `test template: COLD|HOT <hash> <seconds>`; the
        gate shows pytest's last four lines only, so it names that line itself."""
        _, wt = checkouts
        py = Path(fake_backend)
        body = py.read_text()
        marked = body.replace(
            'echo "PYTEST TEMPLATE',
            'echo "test template: HOT abcdef12 0.5s (probe)"; printf \'summary line %s\\n\' 1 2 3 4 5; echo "PYTEST TEMPLATE')
        assert marked != body, "precondition: the stand-in pytest still prints its PYTEST line"
        py.write_text(marked)
        proc = _run(hook, wt, ["backend/x.py"], PYTHON_BIN=str(py), RUFF_BIN=shutil.which("true"),
                    REDIS_URL=os.environ.get("REDIS_URL", ""))
        assert proc.returncode == 0, proc.stdout + proc.stderr
        # five lines below it: `tail -4` alone would not show it. mutation: drop the grep in pytest_finish -> red
        assert proc.stdout.count("test template: HOT abcdef12 0.5s (probe)") == 1, proc.stdout
        assert "summary line 1" not in proc.stdout and "summary line 5" in proc.stdout, proc.stdout

    def test_an_ordinary_run_reuses_the_sqlite_template(self, hook, checkouts, fake_backend):
        main, _ = checkouts
        assert _template_switch(hook, main, fake_backend, ["backend/apps/souls/views.py"]) == "unset"

    def test_a_full_run_migrates_for_real_and_checks_the_template(self, hook, checkouts, fake_backend):
        main, _ = checkouts
        assert _template_switch(hook, main, fake_backend, ["backend/apps/souls/views.py"], GATES_FULL="1") == "0"

    def test_a_push_to_main_reuses_the_template(self, hook, checkouts, fake_backend):
        main, _ = checkouts
        assert _template_switch(hook, main, fake_backend, ["backend/apps/souls/views.py"], PREPUSH_TO_MAIN="1") == "unset"

    def test_an_ordinary_backend_change_skips_the_round_trips_and_coverage(
        self, hook, checkouts, fake_backend
    ):
        main, _ = checkouts
        args, _ = _pytest_line(hook, main, fake_backend, ["backend/apps/souls/views.py"])
        assert "--no-cov" in args
        i = args.index("-m")
        assert args[i + 1] == "not migration", args

    def test_a_migration_change_runs_the_round_trips(self, hook, checkouts, fake_backend):
        main, _ = checkouts
        args, _ = _pytest_line(
            hook, main, fake_backend, ["backend/apps/souls/migrations/0099_x.py"]
        )
        assert "-m" not in args and "not migration" not in args, args
        assert "--no-cov" in args

    def test_an_ordinary_backend_change_leaves_out_the_suite_about_the_suite(
        self, hook, checkouts, fake_backend
    ):
        main, _ = checkouts
        args, _ = _pytest_line(hook, main, fake_backend, ["backend/apps/souls/views.py"])
        ignored = [a.removeprefix("--ignore=") for a in args if a.startswith("--ignore=")]
        assert sorted(ignored) == ["tests/test_audit_assertions_are_not_vacuous.py", "tests/test_collection_scope.py"], args
        # A renamed test would be silently 'ignored' by a path that no longer exists, and run on every push again.
        for name in ignored:
            assert (REPO_ROOT / "backend" / name).is_file(), name

    def test_a_changed_test_file_keeps_the_collection_scope_test_and_drops_the_other(
        self, hook, checkouts, fake_backend
    ):
        """2026-11-13: a new test file is what test_collection_scope.py exists to look at. The throwaway
        checkout has no select-backend-tests.py, so the whole suite runs: it is in unless ignored."""
        main, _ = checkouts
        args, _ = _pytest_line(hook, main, fake_backend, ["backend/tests/test_a_new_file.py"])
        assert [a for a in args if a.startswith("--ignore=")] == ["--ignore=tests/test_audit_assertions_are_not_vacuous.py"], args

    def test_with_the_selection_a_changed_test_file_still_reaches_the_collection_scope_test(
        self, hook, checkouts, fake_backend
    ):
        """By app, the suite is a list of paths: the `*` readers are on it, and the skipped tests are taken
        off — test_collection_scope.py must survive that, and the nested-pytest test must not."""
        main, _ = checkouts
        shutil.copy(REPO_ROOT / "scripts" / "select-backend-tests.py", main / "scripts" / "select-backend-tests.py")
        (main / "backend" / "apps" / "souls").mkdir(parents=True)
        (main / "backend" / "apps" / "souls" / "tests.py").write_text("def test_y():\n    pass\n")
        (main / "backend" / "config").mkdir()
        (main / "backend" / "config" / "urls.py").write_text("urlpatterns = []\n")
        for name in ("test_collection_scope.py", "test_audit_assertions_are_not_vacuous.py", "test_souls_x.py"):
            (main / "backend" / "tests" / name).write_text("def test_x():\n    pass\n")
        _git(main, "add", "-A")
        _git(main, "commit", "-q", "-m", "a selectable backend")
        args, _ = _pytest_line(hook, main, fake_backend, ["backend/tests/test_souls_x.py"])
        assert "tests/test_collection_scope.py" in args and "tests/test_souls_x.py" in args, args
        assert "tests/test_audit_assertions_are_not_vacuous.py" not in args, args
        args, _ = _pytest_line(hook, main, fake_backend, ["backend/apps/souls/views.py"])
        assert "tests/test_collection_scope.py" not in args, args
        # The same for the older rule: a changed apps/*/tests.py owes both, and the selection names neither.
        args, _ = _pytest_line(hook, main, fake_backend, ["backend/apps/souls/tests.py"])
        assert "tests/test_collection_scope.py" in args and "tests/test_audit_assertions_are_not_vacuous.py" in args, args

    def test_a_change_outside_backend_drops_them_from_the_readers_too(
        self, hook, checkouts, fake_backend
    ):
        """test_collection_scope.py is a `*` reader: it used to run on every push.
        (A docs change: the throwaway checkout has no frontend/ for jest to run in.)"""
        main, _ = checkouts
        args, _ = _pytest_line(hook, main, fake_backend, ["docs/notes.md"])
        assert "tests/test_collection_scope.py" not in args, args
        assert any(a.startswith("tests/") for a in args), f"no reader ran at all: {args}"

    def test_a_pytest_config_change_keeps_them(self, hook, checkouts, fake_backend):
        main, _ = checkouts
        args, _ = _pytest_line(hook, main, fake_backend, ["pytest.ini"])
        assert not [a for a in args if a.startswith("--ignore=")], args

    def test_pytest_gets_the_long_test_key_even_over_backend_env(
        self, hook, checkouts, fake_backend
    ):
        """backend/.env may hold a short key (the main checkout's was 20 bytes);
        pytest.ini makes PyJWT's short-key warning an error."""
        main, _ = checkouts
        (main / "backend" / ".env").write_text("SECRET_KEY=short\n")
        _, key = _pytest_line(hook, main, fake_backend, ["backend/apps/souls/views.py"])
        assert key == "ci-test-key-not-for-production-32-bytes-min"
        assert len(key.encode()) >= 32


# ── jest: selective unless a rule says full (2026-09-30) ────────────────────
#
# The runner prints `classify-jest: full=<0|1>` and one `full because:` line per
# rule that matched. Mutation-checked when written: see the report of that change.


def _classify_jest(hook, changed: list[str], **extra) -> tuple[int, str]:
    env = {k: v for k, v in os.environ.items() if k not in _STRIPPED}
    env.update(PREPUSH_CHANGED="\n".join(changed), PREPUSH_CLASSIFY_ONLY="1", **extra)
    proc = subprocess.run(
        ["bash", str(hook)], cwd=REPO_ROOT, env=env, capture_output=True, text=True, timeout=60,
    )
    assert proc.returncode == 0, proc.stdout + proc.stderr
    m = re.search(r"^classify-jest: full=(\d)$", proc.stdout, re.M)
    assert m, f"no classify-jest line in hook output:\n{proc.stdout}"
    return int(m.group(1)), proc.stdout


class TestJestSelection:
    @pytest.mark.parametrize(
        "changed",
        [
            ["frontend/app/page.tsx"],
            ["packages/core/src/index.ts"],
            ["frontend/src/__tests__/suiteShape.test.ts"],
            ["backend/apps/souls/views.py"],
            # 2026-10-27: a language pack is traced through its static imports.
            ["packages/core/messages/en.json"],
            ["frontend/app/page.tsx", "packages/core/messages/egy.json"],
            # 2026-11-12: imported by their jest readers, or read by always-run tests, or reached by none.
            ["frontend/src/__tests__/support/egyPendingKeys.json"],
            ["frontend/src/__tests__/support/egyVocabulary.json"],
            ["frontend/demo/data/judge.zh/boot.json", "frontend/demo/data/home-preview.json"],
            # 2026-11-13: no jest test imports the generated schema; its readers are always-run, vitest, pytest.
            ["packages/core/openapi/schema.yml"],
            ["backend/apps/souls/serializers.py", "packages/core/openapi/schema.yml", "packages/core/src/api/generated/schema.ts"],
            # 2026-11-14: the tokens JSON's reader (designTokensAreGenerated) is always-run; its outputs are read or traced.
            ["packages/core/tokens/semantic.tokens.json"],
            ["packages/core/tokens/primitive.tokens.json", "frontend/app/globals.css", "packages/mobile-ui/src/theme.generated.ts"],
            # 2026-11-15: middleware and Next's runtime hooks are code at frontend/'s top level, not config.
            ["frontend/proxy.ts"],
            ["frontend/instrumentation.ts", "frontend/instrumentation-client.ts"],
        ],
    )
    def test_an_ordinary_source_change_is_selective(self, hook, changed):
        """The inverse of everything below: a rule set that always said full
        would pass every other test in this class."""
        assert _classify_jest(hook, changed)[0] == 0

    @pytest.mark.parametrize(
        "changed",
        [
            ["frontend/jest.config.js"],
            ["frontend/tsconfig.json"],
            # The 2026-11-15 exemption is those two names, not every .ts beside them.
            ["frontend/sentry.server.config.ts"],
            ["frontend/proxy.ts", "frontend/next.config.js"],
            ["packages/core/package.json"],
            ["package-lock.json"],
            # The 2026-11-12 exemption is those three names, not every data file next to them.
            ["frontend/src/__tests__/support/egyVocabulary.json", "frontend/src/config/landing-stats.json"],
            ["frontend/src/__tests__/support/egyOffLexicon.json"],  # exists: not the deleted-file rule
            # The 2026-11-14 exemption is the tokens directory, not every JSON under packages/core.
            ["packages/core/src/config/creditsOss.json"],  # exists: not the deleted-file rule
            ["packages/core/tokens/semantic.tokens.json", "packages/core/src/config/creditsLiterature.json"],
            ["scripts/run-gates.sh"],
            ["scripts/install-hooks.sh"],
            # A path that no longer exists: deleted, or the old half of a rename.
            ["frontend/src/components/NoSuchComponent.tsx"],
            ["tsconfig.base.json"],
            # One matching file among ordinary ones still counts.
            ["frontend/app/page.tsx", "frontend/src/config/landing-stats.json"],
        ],
    )
    def test_what_jest_cannot_trace_forces_a_full_run_and_says_why(self, hook, changed):
        full, out = _classify_jest(hook, changed)
        assert full == 1, out
        assert "full because:" in out

    def test_gates_full_forces_it(self, hook):
        assert _classify_jest(hook, ["frontend/app/page.tsx"], GATES_FULL="1")[0] == 1

    def test_nothing_jest_sets_up_loads_the_middleware_or_the_instrumentation(self):
        """Why frontend/proxy.ts and instrumentation*.ts may be selective (2026-11-15): a module the setup file
        loads runs before every test and no test imports it for that (frontend/lib/platform/web is a full-run
        rule for exactly this). If jest's setup ever loads one of these, the exemption is wrong."""
        config = (REPO_ROOT / "frontend" / "jest.config.js").read_text(encoding="utf-8")
        setups = re.findall(r"<rootDir>/(frontend/[\w./-]+)", config.split("setupFiles", 1)[1].split("]", 1)[0])
        assert setups == ["frontend/jest.setup.js"], setups
        for f in setups:
            loaded = re.findall(r"""(?:require\(|from\s+)['"]([^'"]+)['"]""", (REPO_ROOT / f).read_text(encoding="utf-8"))
            assert loaded and not [m for m in loaded if re.search(r"proxy|instrumentation", m)], loaded

    def test_a_module_the_setup_file_runs_before_every_test_forces_it(self, hook):
        """2026-11-13: jest.setup.js requires it, so every test runs it and no import edge says so."""
        assert "require('./lib/platform/web')" in (REPO_ROOT / "frontend" / "jest.setup.js").read_text()
        full, out = _classify_jest(hook, ["frontend/lib/platform/web.ts"])
        assert full == 1 and re.search(r"full because: a module frontend/jest\.setup\.js runs .*: frontend/lib/platform/web\.ts$",
                                       out, re.M), out
        # its neighbour is ordinary code
        assert (REPO_ROOT / "frontend/lib/platform").is_dir()
        assert _classify_jest(hook, ["frontend/lib/platform/index.ts"])[1].count("jest.setup.js runs") == 0

    def test_gates_full_0_does_not_force_selective(self, hook):
        """There is no way to force a selective run. GATES_FULL=0 is not one."""
        full, out = _classify_jest(
            hook, ["frontend/tsconfig.json"], GATES_FULL="0"
        )
        assert full == 1, out
        full, _ = _classify_jest(hook, ["frontend/app/page.tsx"], GATES_FULL="0", PREPUSH_TO_MAIN="1")
        assert full == 0  # 2026-10-24: main is selective too

    def test_the_runner_names_the_file_that_forced_it(self, hook):
        _, out = _classify_jest(hook, ["frontend/app/page.tsx", "frontend/src/config/landing-stats.json"])
        assert "data file" in out and "frontend/src/config/landing-stats.json" in out

    def test_a_schema_change_still_runs_everything_that_reads_the_schema(self, hook):
        """What makes leaving the full jest out safe (2026-11-13): the area gates still run, and the tests
        that read schema.yml are picked by something other than a full run."""
        full, out = _classify_jest(hook, ["backend/apps/souls/serializers.py", "packages/core/openapi/schema.yml"])
        assert full == 0, out
        # core (vitest: generatedSchemaIsCurrent) and the frontend (tsc, eslint, jest with its always-run list)
        assert "classify: core=1 frontend=1 backend=1" in out, out
        always = (REPO_ROOT / "frontend" / "jest.always-run.txt").read_text()
        assert "src/__tests__/apiEndpointContract.test.ts" in always
        assert "openapi/schema.yml" in (REPO_ROOT / "frontend/src/__tests__/apiEndpointContract.test.ts").read_text()
        readers = _listed_readers()
        for name in ("tests/test_committed_schema_matches_the_backend.py", "tests/test_e2e_fixtures_match_the_serializers.py"):
            assert "packages" in readers[name], name
        # The exemption is that one file, not its directory or every yml: a neighbour is still a data file
        # (the path does not exist, so the reason is matched by name — the deleted-file rule fires as well).
        _, out = _classify_jest(hook, ["packages/core/openapi/other.yml"])
        assert re.search(r"full because: a data file .*: packages/core/openapi/other\.yml$", out, re.M), out


def _classify_app_jest(hook, changed: list[str], **extra) -> tuple[int, str]:
    _, out = _classify_jest(hook, changed, **extra)
    m = re.search(r"^classify-app-jest: full=(\d)$", out, re.M)
    assert m, f"no classify-app-jest line in hook output:\n{out}"
    return int(m.group(1)), out


class TestAppJestSelection:
    """mobile/ and mobile-officer/ jest: selective like the web one (2026-10-27)."""

    @pytest.mark.parametrize(
        "changed",
        [
            ["mobile/src/navigation.tsx"],
            ["mobile-officer/src/shared.ts"],
            ["packages/mobile-ui/src/ui.tsx"],
            ["packages/core/messages/en.json"],
            ["packages/core/src/index.ts"],
            ["frontend/app/globals.css"],
        ],
    )
    def test_code_in_the_graph_is_selective(self, hook, changed):
        assert _classify_app_jest(hook, changed)[0] == 0

    @pytest.mark.parametrize(
        "changed",
        [
            ["mobile/jest.config.js"],
            ["mobile-officer/package.json"],
            ["packages/mobile-ui/package.json"],
            ["mobile/app.json"],
            ["mobile/plugins/withBuildTuning.js"],
            ["mobile/src/locales.json"],
            ["mobile/src/NoSuchScreen.tsx"],
            ["package-lock.json"],
            ["scripts/run-gates.sh"],
            ["mobile/src/navigation.tsx", "mobile/app.json"],
        ],
    )
    def test_what_the_app_graph_cannot_trace_forces_a_full_run(self, hook, changed):
        full, out = _classify_app_jest(hook, changed)
        assert full == 1, out

    @pytest.mark.parametrize("changed, setup, needle", [
        ("packages/mobile-ui/src/platform.ts", "mobile/jest.setup.js", 'require("@soulledger/mobile-ui/src/platform")'),
        ("packages/mobile-ui/src/platform.ts", "mobile-officer/jest.setup.js", 'require("@soulledger/mobile-ui/src/platform")'),
        ("mobile-officer/src/keptText.ts", "mobile-officer/jest.setup.js", 'require("./src/keptText")'),
    ])
    def test_a_module_the_apps_setup_file_loads_forces_a_full_run(self, hook, changed, setup, needle):
        """2026-11-13: code under src/, so the rule above calls it traceable — but the setup file runs it
        around every test."""
        assert (REPO_ROOT / changed).is_file() and needle in (REPO_ROOT / setup).read_text()
        full, out = _classify_app_jest(hook, [changed])
        assert full == 1 and f"jest.setup.js loads for every test changed: {changed}" in out, out
        # web jest is not forced by an app's module
        assert "classify-jest: full=0" in out, out
        assert "app full because:" in out

    def test_gates_full_forces_it(self, hook):
        assert _classify_app_jest(hook, ["mobile/src/navigation.tsx"], GATES_FULL="1")[0] == 1


class TestCoverageOnFull:
    """A3 (2026-10-31): jest's coverageThreshold (frontend/jest.config.js: global and packages/core/src) is
    evaluated only under --coverage, and every local run passed --coverage=false — so only CI saw core's
    branches fall to 70.58% against 74. `--full` now runs web jest with coverage, and each app's
    `test:coverage` when the app defines one. A selective run stays without: a threshold is an aggregate
    over every file under its key, and the related tests leave most of those unexecuted."""

    CHANGED = "frontend/app.tsx\nmobile/src/a.ts\nmobile-officer/src/b.ts"

    def _calls(self, checkouts, tmp_path, fake_backend, *args) -> list[str]:
        main, _ = checkouts
        for d in ("frontend", "mobile/src", "mobile-officer/src"):
            (main / d).mkdir(parents=True, exist_ok=True)
        (main / "frontend" / "jest.always-run.txt").write_text("")
        for f in self.CHANGED.split("\n"):
            (main / f).write_text("")
        (main / "mobile" / "package.json").write_text('{"scripts": {"test": "jest", "test:coverage": "jest --coverage"}}\n')
        (main / "mobile-officer" / "package.json").write_text('{"scripts": {"test": "jest"}}\n')
        _git(main, "add", "-A")
        _git(main, "commit", "-q", "-m", "js areas")
        b = tmp_path / "bin"
        b.mkdir()
        log = tmp_path / "calls"
        for tool in ("npx", "npm"):
            (b / tool).write_text(f'#!/bin/bash\necho "{tool} $*" >> "{log}"\n')
            (b / tool).chmod(0o755)
        env = _clean_env(PREPUSH_CHANGED=self.CHANGED, PYTHON_BIN=fake_backend, RUFF_BIN=shutil.which("true"),
                         DATABASE_URL="sqlite:///:memory:", REDIS_URL=os.environ.get("REDIS_URL", ""))
        env["PATH"] = f"{b}:{env['PATH']}"
        proc = subprocess.run(["bash", str(main / "scripts" / "run-gates.sh"), "--prepush", *args], cwd=main,
                              env=env, capture_output=True, text=True, timeout=120)
        assert proc.returncode == 0, proc.stdout + proc.stderr
        return log.read_text().splitlines()

    def test_full_runs_web_jest_with_coverage_and_the_apps_coverage_script(self, checkouts, tmp_path, fake_backend):
        calls = self._calls(checkouts, tmp_path, fake_backend, "--full")
        (jest,) = [c for c in calls if c.startswith("npx jest ") and "--listTests" not in c]
        assert " --coverage " in f"{jest} " and "--coverage=false" not in jest, jest
        assert any(c.startswith("npm run --workspace mobile test:coverage ") for c in calls), calls
        # The officer app has no test:coverage: its plain `test` still runs, it is not skipped.
        assert any(c.startswith("npm run --workspace mobile-officer test ") for c in calls), calls

    def test_a_selective_run_stays_without_coverage(self, checkouts, tmp_path, fake_backend):
        calls = self._calls(checkouts, tmp_path, fake_backend)
        (jest,) = [c for c in calls if c.startswith("npx jest ") and "--listTests" not in c]
        assert "--coverage=false" in jest, jest
        assert not any("test:coverage" in c for c in calls), calls




def _push(hook, cwd: Path, remote_ref: str) -> subprocess.CompletedProcess:
    """Run the hook the way git does: the pushed refs on stdin, no seam."""
    head = subprocess.run(
        ["git", "rev-parse", "HEAD"], cwd=cwd, env=_clean_env(), capture_output=True, text=True,
    ).stdout.strip()
    base = subprocess.run(
        ["git", "rev-parse", "HEAD~1"], cwd=cwd, env=_clean_env(), capture_output=True, text=True,
    ).stdout.strip()
    env = _clean_env(PREPUSH_CLASSIFY_ONLY="1")
    return subprocess.run(
        ["bash", str(hook)], cwd=cwd, env=env, input=f"refs/heads/wt {head} {remote_ref} {base}\n",
        capture_output=True, text=True, timeout=60,
    )


class TestWhatTheHookHandsTheRunner:
    def _commit_a_frontend_file(self, wt: Path):
        (wt / "frontend" / "app").mkdir(parents=True)
        (wt / "frontend" / "app" / "page.tsx").write_text("export default 1\n")
        _git(wt, "add", "-A")
        _git(wt, "commit", "-q", "-m", "page")

    def test_a_push_to_main_is_selective_too(self, hook, checkouts):
        """2026-10-24 user decision: main no longer forces the full set (it cost ~15-20 min a push)."""
        _, wt = checkouts
        self._commit_a_frontend_file(wt)
        proc = _push(hook, wt, "refs/heads/main")
        assert proc.returncode == 0, proc.stdout + proc.stderr
        assert "classify: core=0 frontend=1 backend=0" in proc.stdout, proc.stdout
        assert "classify-jest: full=0" in proc.stdout

    def test_a_push_to_a_feature_branch_is_selective(self, hook, checkouts):
        _, wt = checkouts
        self._commit_a_frontend_file(wt)
        proc = _push(hook, wt, "refs/heads/feature")
        assert proc.returncode == 0, proc.stdout + proc.stderr
        assert "classify-jest: full=0" in proc.stdout, proc.stdout

    def _push_lines(self, hook, cwd: Path, lines: str) -> subprocess.CompletedProcess:
        return subprocess.run(
            ["bash", str(hook)], cwd=cwd, env=_clean_env(PREPUSH_CLASSIFY_ONLY="1"), input=lines,
            capture_output=True, text=True, timeout=60,
        )

    def _rev(self, cwd: Path, rev: str) -> str:
        return subprocess.run(
            ["git", "rev-parse", rev], cwd=cwd, env=_clean_env(), capture_output=True, text=True, check=True,
        ).stdout.strip()

    def test_a_range_git_cannot_diff_refuses_the_push(self, hook, checkouts):
        """2026-11-13: the remote's commit is not in this clone (someone pushed, nobody fetched). `git diff`
        failed, its empty output was the change list, and run-gates.sh said "no file changes", exit 0."""
        _, wt = checkouts
        self._commit_a_frontend_file(wt)
        missing = "1234567890123456789012345678901234567890"
        proc = self._push_lines(hook, wt, f"refs/heads/wt {self._rev(wt, 'HEAD')} refs/heads/wt {missing}\n")
        assert proc.returncode != 0, proc.stdout + proc.stderr
        assert "push refused" in proc.stdout and missing in proc.stdout, proc.stdout
        # absence too: the runner was never reached, with an empty list or any other
        assert "no file changes" not in proc.stdout and "classify:" not in proc.stdout, proc.stdout

    def test_every_pushed_ref_counts_not_only_the_last(self, hook, checkouts):
        _, wt = checkouts
        (wt / "backend" / "x.py").write_text("X = 1\n")
        _git(wt, "add", "-A")
        _git(wt, "commit", "-q", "-m", "backend")
        self._commit_a_frontend_file(wt)
        c0, c1, c2 = (self._rev(wt, r) for r in ("HEAD~2", "HEAD~1", "HEAD"))
        # the last line alone is the backend commit; the first carries the frontend one
        proc = self._push_lines(hook, wt, f"refs/heads/a {c2} refs/heads/a {c1}\nrefs/heads/b {c1} refs/heads/b {c0}\n")
        assert proc.returncode == 0, proc.stdout + proc.stderr
        assert "classify: core=0 frontend=1 backend=1" in proc.stdout, proc.stdout
        # no `<base>..<pushed>` for the runner to take ONE pushed tree from: "this tree already passed"
        # must not vouch for several refs
        assert f"{c1} to {c2}, {c0} to {c1} " in proc.stdout and ".." not in proc.stdout.split(" — ")[0], proc.stdout
        # and one of several refs failing to diff refuses the whole push
        missing = "1234567890123456789012345678901234567890"
        proc = self._push_lines(hook, wt, f"refs/heads/a {c2} refs/heads/a {missing}\nrefs/heads/b {c1} refs/heads/b {c0}\n")
        assert proc.returncode != 0 and "push refused" in proc.stdout and "classify:" not in proc.stdout, proc.stdout

    def test_two_refs_with_one_range_are_one_range(self, hook, checkouts):
        """2026-12-29: `git push origin S:main S:demo` sends one range twice. It was written as two, so "this
        tree already passed" was off and every such push ran the gates again (538 s that day)."""
        _, wt = checkouts
        self._commit_a_frontend_file(wt)
        old, new = self._rev(wt, "HEAD~1"), self._rev(wt, "HEAD")
        both = f"refs/heads/wt {new} refs/heads/demo {old}\nrefs/heads/wt {new} refs/heads/main {old}\n"
        proc = self._push_lines(hook, wt, both)
        assert proc.returncode == 0, proc.stdout + proc.stderr
        assert f"{old}..{new} " in proc.stdout and " to " not in proc.stdout.split(" — ")[0], proc.stdout
        assert "classify: core=0 frontend=1 backend=0" in proc.stdout, proc.stdout

    def test_a_checkout_without_the_runner_uses_the_installed_copy(self, hook, checkouts):
        main, wt = checkouts
        subprocess.run(
            ["bash", str(main / "scripts" / "install-hooks.sh")],
            cwd=main, env=_clean_env(), check=True, capture_output=True, timeout=60,
        )
        (wt / "scripts" / "run-gates.sh").unlink()
        proc = _run(hook, wt, ["frontend/app/page.tsx"], PREPUSH_CLASSIFY_ONLY="1")
        assert proc.returncode == 0, proc.stdout + proc.stderr
        assert "using the copy installed with the hook" in proc.stdout
        assert "classify: core=0 frontend=1 backend=0" in proc.stdout


class TestRunGatesOutsideAPush:
    def test_it_sees_committed_and_untracked_changes_since_base(self, checkouts):
        _, wt = checkouts
        base = subprocess.run(
            ["git", "rev-parse", "HEAD"], cwd=wt, env=_clean_env(), capture_output=True, text=True,
        ).stdout.strip()
        (wt / "backend" / "x.py").write_text("")
        _git(wt, "add", "-A")
        _git(wt, "commit", "-q", "-m", "x")
        (wt / "frontend" / "app").mkdir(parents=True)
        (wt / "frontend" / "app" / "untracked.tsx").write_text("")
        proc = subprocess.run(
            ["bash", str(wt / "scripts" / "run-gates.sh"), "--base", base],
            cwd=wt, env=_clean_env(PREPUSH_CLASSIFY_ONLY="1"),
            capture_output=True, text=True, timeout=60,
        )
        assert proc.returncode == 0, proc.stdout + proc.stderr
        assert "classify: core=0 frontend=1 backend=1" in proc.stdout, proc.stdout
        assert "classify-jest: full=0" in proc.stdout

    def test_full_flag(self, checkouts):
        _, wt = checkouts
        (wt / "frontend" / "app").mkdir(parents=True)
        (wt / "frontend" / "app" / "untracked.tsx").write_text("")
        proc = subprocess.run(
            ["bash", str(wt / "scripts" / "run-gates.sh"), "--full", "--base", "HEAD"],
            cwd=wt, env=_clean_env(PREPUSH_CLASSIFY_ONLY="1"),
            capture_output=True, text=True, timeout=60,
        )
        assert proc.returncode == 0, proc.stdout + proc.stderr
        assert "classify-jest: full=1" in proc.stdout
        assert "--full" in proc.stdout


# ── tests that read another area's files (2026-10-02) ───────────────────────
#
# The A1 workflow redesign changed only frontend/ and broke
# tests/test_workflow_preset_case_types.py, which parses WorkflowEditor.tsx;
# no frontend-only push ran it. The runner prints `classify-readers:` and one
# `backend reader:` line per selected backend test file.


def _readers(changed: list[str]) -> tuple[dict[str, int], list[str], str]:
    env = _clean_env(PREPUSH_CHANGED="\n".join(changed), PREPUSH_CLASSIFY_ONLY="1")
    proc = subprocess.run(
        ["bash", str(RUNNER)], cwd=REPO_ROOT, env=env, capture_output=True, text=True, timeout=60,
    )
    assert proc.returncode == 0, proc.stdout + proc.stderr
    m = re.search(r"^classify-readers: jest=(\d) mobile=(\d) backend=(\d+)$", proc.stdout, re.M)
    assert m, f"no classify-readers line:\n{proc.stdout}"
    files = re.findall(r"^  backend reader: (\S+)$", proc.stdout, re.M)
    assert len(files) == int(m.group(3)), proc.stdout
    return {"jest": int(m.group(1)), "mobile": int(m.group(2))}, files, proc.stdout


def _listed_readers() -> dict[str, list[str]]:
    out = {}
    for line in READERS.read_text(encoding="utf-8").splitlines():
        if line.strip() and not line.lstrip().startswith("#"):
            path, *entries = line.split()
            out[path] = entries
    return out


class TestReadersOfAnotherArea:
    def test_a_frontend_only_change_runs_the_backend_tests_that_read_it(self):
        """The 2026-10-02 miss, exactly."""
        _, files, out = _readers(["frontend/src/components/workflow/WorkflowEditor.tsx"])
        assert "tests/test_workflow_preset_case_types.py" in files, out
        assert "classify: core=0 frontend=1 backend=0" in out, "the whole backend suite must not run"

    def test_the_selection_is_exactly_the_matching_lines(self):
        """Absence as well as presence: a selector that took every line would
        pass the test above."""
        _, files, _ = _readers(["frontend/app/page.tsx"])
        want = sorted(p for p, e in _listed_readers().items() if "frontend" in e or "*" in e)
        assert sorted(files) == want
        assert "apps/ledger/test_readings.py" not in files  # reads packages/ only

    def test_a_star_line_runs_on_any_change_outside_backend(self):
        stars = sorted(p for p, e in _listed_readers().items() if e == ["*"])
        assert stars, "precondition: the list has a `*` line"
        _, files, _ = _readers(["README.md"])
        assert sorted(files) == sorted(
            p for p, e in _listed_readers().items() if "*" in e or "README.md" in e
        )
        assert set(stars) <= set(files)

    def test_a_backend_change_runs_the_whole_suite_not_the_readers(self):
        _, files, out = _readers(["backend/apps/perm/checker.py"])
        assert files == [] and "backend=1" in out

    def test_a_backend_change_runs_the_frontend_and_mobile_tests_that_read_files(self):
        """The mirror: roleForbiddenCodenamesMatchBackend reads
        backend/apps/perm/checker.py; mobile's assist test reads soul_assist."""
        areas, _, _ = _readers(["backend/apps/perm/checker.py"])
        assert areas == {"jest": 1, "mobile": 1}

    def test_an_area_running_in_full_does_not_also_run_its_readers(self):
        areas, _, _ = _readers(["frontend/app/page.tsx", "mobile/src/App.tsx"])
        assert areas == {"jest": 0, "mobile": 0}


# ── The officer app (mobile-officer/, 灵魂簿 · 官员) ────────────────────────────────
#
# A new top-level workspace is invisible to this hook until it is named: before it was, a push that
# changed only mobile-officer/ printed `core:0 frontend:0 backend:0` and ran nothing (the same hole mobile/
# once had, see run-gates.sh). The runner prints `classify-officer: officer=<0|1>`. mobile-officer/ also
# uses the soul app's jest setup, Metro config, plugins and native modules, so a change under mobile/ must run it
# too; the code both apps share is packages/mobile-ui, which `^packages/` runs.


class TestMobileReadersFollowWhatChanged:
    """2026-11-13: with the mobile app not running, its file-reading tests ran on every push — all 14, whole
    rendered screens among them. Now only those that read something the push changed (run-gates.sh,
    reader_follows_change)."""

    def _mobile_readers(self, changed):
        _, _, out = _readers(changed)
        m = re.search(r"^classify-mobile-readers: (\d+)$", out, re.M)
        assert m, out
        files = re.findall(r"^  mobile reader: (\S+)$", out, re.M)
        assert len(files) == int(m.group(1)), out
        return files

    ASSIST = "mobile/src/__tests__/assist.test.tsx"     # reads backend/apps/soul_assist
    THEME = "mobile/src/__tests__/theme.test.ts"        # reads frontend/app/globals.css
    VISUAL = "mobile/src/__tests__/visual.test.tsx"     # reads the fonts (packages/mobile-ui/assets)

    def test_the_examples_read_what_this_class_says(self):
        assert '"backend"' in (REPO_ROOT / self.ASSIST).read_text() or "/backend/" in (REPO_ROOT / self.ASSIST).read_text()
        assert "frontend/" in (REPO_ROOT / self.THEME).read_text()
        visual = (REPO_ROOT / self.VISUAL).read_text()
        assert re.search(r"readFileSync|readdirSync|existsSync|statSync|['\"](node:)?fs['\"]", visual)
        assert "backend" not in visual and "frontend" not in visual

    def test_a_backend_change_runs_the_readers_of_backend_only(self):
        files = self._mobile_readers(["backend/apps/soul_assist/prompts.py"])
        # mutation: drop `&& reader_follows_change "$f"` -> THEME and VISUAL come back -> red
        assert self.ASSIST in files and self.THEME not in files and self.VISUAL not in files, files

    def test_a_frontend_change_runs_the_readers_of_frontend(self):
        files = self._mobile_readers(["frontend/app/page.tsx"])
        assert self.THEME in files and self.ASSIST not in files and self.VISUAL not in files, files

    def test_a_docs_change_runs_no_test_that_stays_inside_the_app(self):
        assert self.VISUAL not in self._mobile_readers(["docs/ARCHITECTURE.md"])

    def test_a_reader_that_cannot_be_placed_runs(self, checkouts):
        """Fail open: a subprocess, or a climb to the repository root that names nothing."""
        main, _ = checkouts
        tests = main / "mobile" / "src" / "__tests__"
        tests.mkdir(parents=True)
        (tests / "spawns.test.ts").write_text('import { execSync } from "child_process";\n')
        (tests / "climbs.test.ts").write_text('import { readFileSync } from "fs";\nconst ROOT = "../../..";\n')
        (tests / "own.test.ts").write_text('import { readFileSync } from "fs";\nreadFileSync("../theme.ts");\n')
        (tests / "names.test.ts").write_text('import { readFileSync } from "fs";\nreadFileSync("../../../backend/x.py");\n')
        _git(main, "add", "-A")
        _git(main, "commit", "-q", "-m", "readers")

        def readers(changed):
            proc = subprocess.run(["bash", str(main / "scripts" / "run-gates.sh"), "--prepush"], cwd=main,
                                  env=_clean_env(PREPUSH_CHANGED=changed, PREPUSH_CLASSIFY_ONLY="1"),
                                  capture_output=True, text=True, timeout=60)
            assert proc.returncode == 0, proc.stdout + proc.stderr
            return sorted(Path(f).name for f in re.findall(r"^  mobile reader: (\S+)$", proc.stdout, re.M))

        assert readers("docs/x.md") == ["climbs.test.ts", "spawns.test.ts"]
        assert readers("backend/x.py") == ["climbs.test.ts", "names.test.ts", "spawns.test.ts"]

    def test_a_red_reader_is_named(self, checkouts, tmp_path, fake_backend):
        """`| tail -4` showed jest's totals and not which test (2026-11-13: as app_jest, to a log and grep)."""
        main, _ = checkouts
        tests = main / "mobile" / "src" / "__tests__"
        tests.mkdir(parents=True)
        (tests / "names.test.ts").write_text('import { readFileSync } from "fs";\nreadFileSync("../../../backend/x.py");\n')
        _git(main, "add", "-A")
        _git(main, "commit", "-q", "-m", "reader")
        b = tmp_path / "bin"
        b.mkdir()
        (b / "npm").write_text(
            "#!/bin/bash\n"
            "echo 'FAIL src/__tests__/names.test.ts'; echo '  ● names › reads the backend file'\n"
            "printf 'filler %s\\n' 1 2 3 4 5 6\nexit 1\n")
        (b / "npm").chmod(0o755)
        env = _clean_env(PREPUSH_CHANGED="backend/x.py", PYTHON_BIN=fake_backend, RUFF_BIN=shutil.which("true"),
                         DATABASE_URL="sqlite:///:memory:", REDIS_URL=os.environ.get("REDIS_URL", ""))
        env["PATH"] = f"{b}:{env['PATH']}"
        proc = subprocess.run(["bash", str(main / "scripts" / "run-gates.sh"), "--prepush"], cwd=main,
                              env=env, capture_output=True, text=True, timeout=120)
        assert proc.returncode == 1 and "mobile jest (file readers) failed" in proc.stdout, proc.stdout + proc.stderr
        # six lines of output below them. mutation: drop the grep after MOBILE_STATUS -> red
        assert "FAIL src/__tests__/names.test.ts" in proc.stdout and "● names › reads the backend file" in proc.stdout, proc.stdout


def _classify_officer(hook, changed: list[str]) -> int:
    env = {k: v for k, v in os.environ.items() if k not in ("SKIP_PREPUSH",)}
    env["PREPUSH_CHANGED"] = "\n".join(changed)
    env["PREPUSH_CLASSIFY_ONLY"] = "1"
    proc = subprocess.run(
        ["bash", str(hook)], cwd=REPO_ROOT, env=env, capture_output=True, text=True, timeout=60,
    )
    assert proc.returncode == 0, proc.stdout + proc.stderr
    m = re.search(r"^classify-officer: officer=(\d)$", proc.stdout, re.M)
    assert m, f"no classify-officer line in hook output:\n{proc.stdout}"
    return int(m.group(1))


class TestTheOfficerAppIsGated:
    @pytest.mark.parametrize(
        "changed",
        [
            ["mobile-officer/src/shell.tsx"],
            ["mobile-officer/package.json"],
            # The shared package: its ui / theme / i18n are the officer app's too.
            ["packages/mobile-ui/src/ui.tsx"],
            # It consumes packages/core's sources, and the root JS files decide every install.
            ["packages/core/src/api/officer-app.ts"],
            ["package-lock.json"],
        ],
    )
    def test_these_changes_run_the_officer_gates(self, hook, changed):
        assert _classify_officer(hook, changed) == 1

    @pytest.mark.parametrize(
        "changed",
        [["backend/apps/souls/models.py"], ["frontend/app/page.tsx"], ["docs/README.md"]],
    )
    def test_unrelated_changes_do_not(self, hook, changed):
        assert _classify_officer(hook, changed) == 0

    def test_every_workspace_the_runner_names_exists(self):
        """`--workspace officer` named no workspace: npm refused, and the hook read that as a failed
        typecheck. This pin used to assert that very string, so it was green while every push was red."""
        import json
        import re

        runner = (REPO_ROOT / "scripts" / "run-gates.sh").read_text(encoding="utf-8")
        declared = json.loads((REPO_ROOT / "package.json").read_text(encoding="utf-8"))["workspaces"]
        dirs = {d for d in declared if "*" not in d}
        dirs |= {str(p.relative_to(REPO_ROOT)) for d in declared if "*" in d for p in REPO_ROOT.glob(d) if p.is_dir()}
        names = {
            json.loads((REPO_ROOT / d / "package.json").read_text(encoding="utf-8"))["name"]
            for d in dirs if (REPO_ROOT / d / "package.json").exists()
        }
        named = set(re.findall(r"--workspace[ =]([^\s\"']+)", runner))
        named |= set(re.findall(r"^\s*app_jest (\S+) ", runner, re.M))
        assert named, "the runner names no workspace at all"
        assert named <= dirs | names, sorted(named - dirs - names)


def _both_sides(stamp: Path, line: str) -> None:
    """One ledger line into each side's ledger ($STAMP-backend, $STAMP-js): a pass of both sides."""
    for side in ("backend", "js"):
        Path(f"{stamp}-{side}").write_text(line)


class TestATreeThatAlreadyPassedFull:
    """A push of a tree `run-gates.sh --full` already passed is let through (2026-10-19, user decision).

    The push to main runs the full set; running it again right after a full pass of the very same
    files cost ~22 minutes a push. Only an exact tree match skips — the second case is the guard.
    A full pass is `*` in each side's ledger since 2026-11-15; the whole-tree ledger it used to be ($STAMP
    itself) is no longer read (2026-11-21, user decision) — the third case.
    """

    def _push(self, hook, wt: Path, stamp: Path) -> subprocess.CompletedProcess:
        sha = subprocess.run(["git", "rev-parse", "HEAD"], cwd=wt, env=_clean_env(),
                             capture_output=True, text=True, check=True).stdout.strip()
        return _run(hook, wt, ["backend/x.py"], PREPUSH_RANGE=f"{'0' * 40}..{sha}",
                    GATES_STAMP_FILE=str(stamp), PREPUSH_CLASSIFY_ONLY="1")

    def _tree(self, wt: Path) -> str:
        return subprocess.run(["git", "rev-parse", "HEAD^{tree}"], cwd=wt, env=_clean_env(),
                              capture_output=True, text=True, check=True).stdout.strip()

    def test_the_same_tree_is_not_run_again(self, hook, checkouts, tmp_path):
        _, wt = checkouts
        stamp = tmp_path / "passed"
        _both_sides(stamp, f"{self._tree(wt)}\t2026-10-19 12:00, abc1234\t*\n")
        proc = self._push(hook, wt, stamp)
        assert proc.returncode == 0, proc.stdout + proc.stderr
        assert "already passed `scripts/run-gates.sh --full`" in proc.stdout, proc.stdout
        assert "classify:" not in proc.stdout, "the gates were classified (would have run) for a tree that passed"

    def test_a_different_tree_runs_as_before(self, hook, checkouts, tmp_path):
        _, wt = checkouts
        stamp = tmp_path / "passed"
        _both_sides(stamp, f"{'f' * 40}\t2026-10-19 12:00, abc1234\t*\n")
        proc = self._push(hook, wt, stamp)
        assert proc.returncode == 0, proc.stdout + proc.stderr
        assert "already passed" not in proc.stdout
        assert re.search(r"^classify: ", proc.stdout, re.M), proc.stdout

    def test_the_whole_tree_ledgers_from_before_the_sides_are_not_read(self, hook, checkouts, tmp_path):
        """$STAMP itself (a --full pass) and $STAMP-selective, written until 2026-11-15, vouch for nothing now."""
        _, wt = checkouts
        stamp = tmp_path / "passed"
        stamp.write_text(f"{self._tree(wt)}\t2026-10-19 12:00, abc1234\n")
        (tmp_path / "passed-selective").write_text(f"{self._tree(wt)}\t2026-10-27 12:00, abc1234\tbackend/x.py\n")
        proc = self._push(hook, wt, stamp)
        assert proc.returncode == 0, proc.stdout + proc.stderr
        assert "already passed" not in proc.stdout and "vouch" not in proc.stdout, proc.stdout
        assert re.search(r"^classify: ", proc.stdout, re.M), proc.stdout


class TestASelectivePassIsNotRunAgain:
    """A green selective run is recorded with the files it covered; a push of that tree changing
    only those files is let through (2026-10-27, user decision). A session ran the gates and then
    pushed, and the hook ran the same tests again."""

    def _env(self, stamp: Path, python: str, **extra) -> dict:
        return _clean_env(PYTHON_BIN=python, RUFF_BIN=shutil.which("true"), GATES_STAMP_FILE=str(stamp),
                          REDIS_URL=os.environ.get("REDIS_URL", ""), **extra)

    def _head(self, repo: Path, what: str = "HEAD") -> str:
        return subprocess.run(["git", "rev-parse", what], cwd=repo, env=_clean_env(),
                              capture_output=True, text=True, check=True).stdout.strip()

    def _push(self, hook, repo: Path, stamp: Path, changed: list[str], **extra):
        return _run(hook, repo, changed, PREPUSH_RANGE=f"{'0' * 40}..{self._head(repo)}",
                    GATES_STAMP_FILE=str(stamp), PREPUSH_CLASSIFY_ONLY="1", **extra)

    def test_a_green_selective_run_is_recorded_and_its_push_skips(self, hook, checkouts, fake_backend, tmp_path):
        main, _ = checkouts
        (main / "backend" / "x.py").write_text("X = 1\n")
        _git(main, "add", "-A")
        _git(main, "commit", "-q", "-m", "x")
        stamp = tmp_path / "passed"
        run = subprocess.run(["bash", str(main / "scripts" / "run-gates.sh"), "--base", "HEAD~1"], cwd=main,
                             env=self._env(stamp, fake_backend), capture_output=True, text=True, timeout=120)
        assert run.returncode == 0, run.stdout + run.stderr
        assert "recorded a selective pass (backend)" in run.stdout and "recorded a selective pass (js)" in run.stdout, run.stdout
        for side in ("backend", "js"):
            line = (tmp_path / f"passed-{side}").read_text()
            assert line.startswith(self._head(main, "HEAD^{tree}") + "\t") and line.rstrip().endswith("\tbackend/x.py"), line
        assert not (tmp_path / "passed-selective").exists(), "the whole-tree ledger is neither written nor read any more"
        push = self._push(hook, main, stamp, ["backend/x.py"])
        assert push.returncode == 0, push.stdout + push.stderr
        assert "for these changes" in push.stdout, push.stdout
        assert "classify:" not in push.stdout, "the gates were classified (would have run) for changes that passed"

    def _stamp_for(self, main: Path, tmp_path: Path, files: str) -> Path:
        stamp = tmp_path / "passed"
        _both_sides(stamp, f"{self._head(main, 'HEAD^{tree}')}\t2026-10-27 12:00, abc1234\t{files}\n")
        return stamp

    def test_a_push_changing_a_file_the_run_did_not_cover_runs(self, hook, checkouts, tmp_path):
        main, _ = checkouts
        stamp = self._stamp_for(main, tmp_path, "backend/a.py")
        push = self._push(hook, main, stamp, ["backend/a.py", "backend/b.py"])
        assert "for these changes" not in push.stdout
        assert re.search(r"^classify: ", push.stdout, re.M), push.stdout

    def test_a_subset_of_the_covered_files_skips(self, hook, checkouts, tmp_path):
        main, _ = checkouts
        stamp = self._stamp_for(main, tmp_path, "backend/a.py|backend/b.py")
        assert "for these changes" in self._push(hook, main, stamp, ["backend/b.py"]).stdout

    def test_another_tree_runs(self, hook, checkouts, tmp_path):
        main, _ = checkouts
        stamp = tmp_path / "passed"
        _both_sides(stamp, f"{'f' * 40}\t2026-10-27 12:00, abc1234\tbackend/a.py\n")
        assert "for these changes" not in self._push(hook, main, stamp, ["backend/a.py"]).stdout

    def test_gates_full_at_push_time_still_runs(self, hook, checkouts, tmp_path):
        main, _ = checkouts
        stamp = self._stamp_for(main, tmp_path, "backend/a.py")
        assert "for these changes" not in self._push(hook, main, stamp, ["backend/a.py"], GATES_FULL="1").stdout


class TestTheBaseIsTheLastTreeThatPassed:
    """With no --base, the gates compare against the latest commit whose tree passed (2026-11-14, user
    decision), not the merge-base with origin/main: a long branch's diff against main hit a force-full rule
    on every run. origin/main = init; then a migration, then backend/a.py, then backend/b.py (HEAD)."""

    def _repo(self, checkouts) -> tuple[Path, dict[str, str]]:
        main, _ = checkouts
        _git(main, "update-ref", "refs/remotes/origin/main", "HEAD")
        sha = {}
        for name, rel in (("mig", "backend/apps/souls/migrations/0002_x.py"), ("a", "backend/a.py"),
                          ("b", "backend/b.py")):
            (main / rel).parent.mkdir(parents=True, exist_ok=True)
            (main / rel).write_text("X = 1\n")
            _git(main, "add", "-A")
            _git(main, "commit", "-q", "-m", name)
            sha[name] = subprocess.run(["git", "rev-parse", "HEAD"], cwd=main, env=_clean_env(),
                                       capture_output=True, text=True, check=True).stdout.strip()
        return main, sha

    def _tree(self, main: Path, rev: str) -> str:
        return subprocess.run(["git", "rev-parse", f"{rev}^{{tree}}"], cwd=main, env=_clean_env(),
                              capture_output=True, text=True, check=True).stdout.strip()

    def _gates(self, main: Path, tmp_path: Path, *args: str) -> str:
        proc = subprocess.run(["bash", str(main / "scripts" / "run-gates.sh"), *args], cwd=main,
                              env=_clean_env(GATES_STAMP_FILE=str(tmp_path / "passed"), PREPUSH_CLASSIFY_ONLY="1"),
                              capture_output=True, text=True, timeout=60)
        assert proc.returncode == 0, proc.stdout + proc.stderr
        return proc.stdout

    def test_a_commit_whose_tree_passed_full_is_the_base(self, checkouts, tmp_path):
        main, sha = self._repo(checkouts)
        _both_sides(tmp_path / "passed", f"{self._tree(main, sha['a'])}\t2026-11-14 12:00, x\t*\n")
        out = self._gates(main, tmp_path)
        assert f"base: {sha['a'][:7]}" in out and "(last tree that passed, full) — 1 commits since" in out, out
        assert "merge-base with origin/main" not in out
        # The migration came before the base, so its round trips do not run again.
        assert "classify-migration: migration=0" in out, out

    def test_no_record_means_the_merge_base(self, checkouts, tmp_path):
        main, _ = checkouts
        init = subprocess.run(["git", "rev-parse", "--short", "HEAD"], cwd=main, env=_clean_env(),
                              capture_output=True, text=True, check=True).stdout.strip()
        self._repo(checkouts)
        out = self._gates(main, tmp_path)
        assert f"base: {init} (merge-base with origin/main; no pass recorded)" in out, out
        assert "last tree that passed" not in out
        assert "classify-migration: migration=1" in out, out

    def test_a_selective_pass_counts_only_when_it_covered_its_commit(self, checkouts, tmp_path):
        main, sha = self._repo(checkouts)
        mig = "backend/apps/souls/migrations/0002_x.py"
        stamp = tmp_path / "passed"
        _both_sides(stamp, f"{self._tree(main, sha['a'])}\t2026-11-14 12:00, x\tbackend/a.py\n")
        out = self._gates(main, tmp_path)
        assert "merge-base with origin/main; none of the last 300" in out, out
        _both_sides(stamp, f"{self._tree(main, sha['a'])}\t2026-11-14 12:00, x\tbackend/a.py|{mig}\n")
        out = self._gates(main, tmp_path)
        assert f"base: {sha['a'][:7]} (last tree that passed, selective)" in out, out

    def test_a_pass_on_that_base_records_the_whole_branch_as_covered(self, checkouts, fake_backend, tmp_path):
        main, sha = self._repo(checkouts)
        _both_sides(tmp_path / "passed", f"{self._tree(main, sha['a'])}\t2026-11-14 12:00, x\t*\n")
        run = subprocess.run(["bash", str(main / "scripts" / "run-gates.sh")], cwd=main,
                             env=_clean_env(PYTHON_BIN=fake_backend, RUFF_BIN=shutil.which("true"),
                                            GATES_STAMP_FILE=str(tmp_path / "passed"),
                                            REDIS_URL=os.environ.get("REDIS_URL", "")),
                             capture_output=True, text=True, timeout=120)
        assert run.returncode == 0, run.stdout + run.stderr
        assert "recorded a selective pass (backend)" in run.stdout, run.stdout
        line = (tmp_path / "passed-backend").read_text().splitlines()[-1].split("\t")  # the line this run appended
        assert line[0] == self._tree(main, "HEAD"), line
        assert line[2].split("|") == sorted(["backend/apps/souls/migrations/0002_x.py", "backend/a.py",
                                             "backend/b.py"]), line
        # ... so the next commit takes HEAD as its base, a selective link in the chain.
        (main / "backend" / "c.py").write_text("")
        _git(main, "add", "-A")
        _git(main, "commit", "-q", "-m", "c")
        out = self._gates(main, tmp_path)
        assert out.count("(last tree that passed, selective) — 1 commits since") == 2, out

    def test_full_and_an_explicit_base_ignore_the_ledger(self, checkouts, tmp_path):
        main, sha = self._repo(checkouts)
        _both_sides(tmp_path / "passed", f"{self._tree(main, sha['a'])}\t2026-11-14 12:00, x\t*\n")
        assert "last tree that passed" not in self._gates(main, tmp_path, "--full")
        assert "last tree that passed" not in self._gates(main, tmp_path, "--base", sha["mig"])


class TestStaticChecksRunBeforeAnyTests:
    """2026-10-27: a ruff error used to surface only after the web and app jest had run.

    This class used to compare where the `echo "  → …"` strings sit in run-gates.sh. The checks and the test
    runners are functions now, so the order in the file is not the order of the run: calling a test function
    ahead of the static checks left that comparison green (2026-11-13, test review 3.5). It runs the gates
    instead, over stand-in tools that write down each invocation, and reads the order from that.

    On this machine: every type check and linter of every area, then the tests. In the remote run the two
    sides overlap, each beginning with its own static checks — the order holds inside a side.

    FAIL LATE (2026-11-15, user decision): a red static check no longer ends its side. The side's other checks
    and its tests run, every red step is listed at the end, and the run exits non-zero. Until then r31–r38
    took eight rounds, each showing only the first red tsc of a side."""

    CHANGED = ["packages/core/src/a.ts", "frontend/app.tsx", "mobile/src/a.ts", "mobile-officer/src/b.ts", "backend/x.py"]
    JS_STATIC = [
        "npm run --workspace packages/core typecheck", "npm run --workspace packages/core lint",
        "npx tsc --noEmit", "npm run lint",
        "npm run --workspace mobile typecheck", "npm run --workspace mobile lint",
        "npm run --workspace mobile-officer typecheck", "npm run --workspace mobile-officer lint",
    ]
    JS_TESTS = ["npm run --workspace packages/core test", "npx jest", "npm run --workspace mobile test",
                "npm run --workspace mobile-officer test"]
    BE_STATIC = ["ruff check .", "python manage.py makemigrations --check --dry-run"]
    BE_TESTS = ["python -m pytest"]

    def _gates(self, checkouts, tmp_path, remote: bool, fail_on: str = "", changed=None):
        """→ (the finished run, every tool invocation in the order it happened)."""
        main, _ = checkouts
        changed = changed or self.CHANGED
        for d in ("packages/core/src", "frontend", "mobile/src", "mobile-officer/src"):
            (main / d).mkdir(parents=True, exist_ok=True)
        (main / "frontend" / "jest.always-run.txt").write_text("")
        for f in self.CHANGED:
            (main / f).write_text("")
        for app in ("mobile", "mobile-officer"):  # a test that reads files: each app's jest has something to run
            (main / app / "src" / "r.test.ts").write_text("import fs from 'fs'; fs.readFileSync('../../backend/x.py');\n")
        _git(main, "add", "-A")
        _git(main, "commit", "-q", "-m", "every area")
        b = tmp_path / "bin"
        b.mkdir()
        log = tmp_path / "calls"
        # FAIL_ON: the invocations that exit 1, `|`-separated. One `echo >>` per call: the two sides append to
        # the same file.
        red = ('IFS="|"; for r in $FAIL_ON; do '
               '[[ "$call " == "$r "* ]] && exit 1; done; unset IFS; ')
        tool = '#!/bin/bash\ncall="{name} $*"\necho "$call" >> "{log}"\n' + red + 'exit 0\n'
        for name in ("npm", "npx", "ruff"):
            (b / name).write_text(tool.format(name=name, log=log))
        (b / "fake-python").write_text(
            "#!/bin/bash\n"
            f'if [ "$1" = manage.py ] || [ "$1 $2" = "-m pytest" ]; then call="python $1 $2 $3 $4"; call="${{call%% -q*}}"; '
            f'call="$(echo $call)"; echo "$call" >> "{log}"; ' + red + 'exit 0; fi\n'
            'exec python3 "$@"\n')
        for f in b.iterdir():
            f.chmod(0o755)
        env = _clean_env(PREPUSH_CHANGED="\n".join(changed), PYTHON_BIN=str(b / "fake-python"), RUFF_BIN=str(b / "ruff"),
                         DATABASE_URL="sqlite:///:memory:", REDIS_URL=os.environ.get("REDIS_URL", ""), FAIL_ON=fail_on,
                         **({"GATES_IN_REMOTE": "1"} if remote else {}))
        env["PATH"] = f"{b}:{env['PATH']}"
        proc = subprocess.run(["bash", str(main / "scripts" / "run-gates.sh"), "--prepush"], cwd=main, env=env,
                              capture_output=True, text=True, timeout=120)
        return proc, log.read_text().splitlines()

    @staticmethod
    def _at(calls: list[str], wanted: list[str]) -> list[int]:
        """Where each wanted invocation happened (`npm run lint` is not `npm run lint-something`)."""
        return [i for i, c in enumerate(calls) if any(f"{c} ".startswith(f"{w} ") for w in wanted)]

    def _every_check_ran_once(self, calls):
        for check in self.JS_STATIC + self.BE_STATIC:
            assert len(self._at(calls, [check])) == 1, f"{check!r} ran {len(self._at(calls, [check]))} times:\n" + "\n".join(calls)
        for runner in self.JS_TESTS + self.BE_TESTS:
            assert self._at(calls, [runner]), f"{runner!r} never ran:\n" + "\n".join(calls)

    def test_here_every_type_check_and_linter_comes_before_the_first_test_runner(self, checkouts, tmp_path, fake_backend):
        proc, calls = self._gates(checkouts, tmp_path, remote=False)
        assert proc.returncode == 0, proc.stdout + proc.stderr
        self._every_check_ran_once(calls)
        last_static = max(self._at(calls, self.JS_STATIC + self.BE_STATIC))
        first_test = min(self._at(calls, self.JS_TESTS + self.BE_TESTS))
        assert last_static < first_test, "\n".join(calls)
        assert "side by side" not in proc.stdout

    def test_in_the_remote_run_each_side_runs_its_static_checks_before_its_tests(self, checkouts, tmp_path, fake_backend):
        proc, calls = self._gates(checkouts, tmp_path, remote=True)
        assert proc.returncode == 0, proc.stdout + proc.stderr
        self._every_check_ran_once(calls)
        assert max(self._at(calls, self.JS_STATIC)) < min(self._at(calls, self.JS_TESTS)), "\n".join(calls)
        assert max(self._at(calls, self.BE_STATIC)) < min(self._at(calls, self.BE_TESTS)), "\n".join(calls)
        # The checks are inside the sides (each side's output is printed under its own heading), not ahead of both.
        head, rest = proc.stdout.split("  ── backend (exit 0) ──", 1)
        backend, js = rest.split("  ── JS (exit 0) ──", 1)
        assert "side by side" in head and "→ ruff" not in head and "→ core tsc" not in head, head
        assert "→ ruff" in backend and "→ makemigrations --check" in backend and "→ pytest" in backend, backend
        for line in ("→ core tsc", "→ core eslint", "→ tsc", "→ eslint", "→ mobile tsc", "→ officer eslint", "→ core vitest"):
            assert line in js and line not in backend, (line, proc.stdout)

    @pytest.mark.parametrize("failing, said", [
        ("npm run --workspace packages/core typecheck", "@soulledger/core typecheck failed"),
        ("npm run --workspace mobile-officer lint", "officer lint failed"),
    ])
    def test_a_red_js_check_there_does_not_stop_the_js_side_and_fails_the_run(
            self, checkouts, tmp_path, fake_backend, failing, said):
        proc, calls = self._gates(checkouts, tmp_path, remote=True, fail_on=failing)
        assert proc.returncode != 0, proc.stdout
        self._every_check_ran_once(calls)  # every other check, and every test runner, of both sides
        assert said in proc.stdout and "backend exit 0, JS exit 1" in proc.stdout, proc.stdout
        assert f"  JS:      {said}" in proc.stdout, "the summary does not name the red check:\n" + proc.stdout

    @pytest.mark.parametrize("failing, said", [
        ("ruff check .", "ruff failed"),
        ("python manage.py makemigrations", "makemigrations --check could not run"),
    ])
    def test_a_red_backend_check_there_does_not_stop_pytest_and_fails_the_run(
            self, checkouts, tmp_path, fake_backend, failing, said):
        proc, calls = self._gates(checkouts, tmp_path, remote=True, fail_on=failing)
        assert proc.returncode != 0, proc.stdout
        self._every_check_ran_once(calls)
        assert said in proc.stdout and "backend exit 1, JS exit 0" in proc.stdout, proc.stdout
        assert f"  backend: {said}" in proc.stdout, proc.stdout

    def test_here_a_red_check_fails_the_run_after_every_check_and_test_ran(self, checkouts, tmp_path, fake_backend):
        proc, calls = self._gates(checkouts, tmp_path, remote=False, fail_on="ruff check .")
        assert proc.returncode != 0 and "ruff failed" in proc.stdout, proc.stdout
        self._every_check_ran_once(calls)
        last_static = max(self._at(calls, self.JS_STATIC + self.BE_STATIC))
        assert last_static < min(self._at(calls, self.JS_TESTS + self.BE_TESTS)), "\n".join(calls)
        assert "backend exit 1, JS exit 0" in proc.stdout, proc.stdout

    def test_every_red_check_of_a_side_is_listed_at_the_end(self, checkouts, tmp_path, fake_backend):
        """Mutation: `|| fail "tsc failed"` back in static_js → the side stops there, mobile lint never runs."""
        proc, calls = self._gates(checkouts, tmp_path, remote=True,
                                  fail_on="npx tsc --noEmit|npm run --workspace mobile lint|ruff check .")
        assert proc.returncode != 0, proc.stdout
        self._every_check_ran_once(calls)
        summary = proc.stdout.rsplit("  ── JS (exit", 1)[1]
        for line in ("  JS:      tsc failed", "  JS:      mobile lint failed", "  backend: ruff failed"):
            assert line in summary, summary
        assert "backend exit 1, JS exit 1" in summary, summary


class TestJestReadersFollowWhatChanged:
    """When the web jest does not run, only the file-reading tests labelled with what changed run
    (2026-10-27). The labels are derived by frontend/src/__tests__/jestAlwaysRunList.test.ts."""

    def _readers(self, hook, changed):
        _, out = _classify_jest(hook, changed)
        m = re.search(r"^classify-jest-readers: (\d+)$", out, re.M)
        assert m, out
        return set(re.findall(r"^  jest reader: (\S+)$", out, re.M))

    def _labelled(self, label):
        lines = (REPO_ROOT / "frontend" / "jest.always-run.txt").read_text(encoding="utf-8").splitlines()
        return {ln.split()[0] for ln in lines if ln.strip() and not ln.startswith("#") and label in ln.split()[1:]}

    def test_a_backend_change_runs_the_backend_readers_and_the_stars_only(self, hook):
        got = self._readers(hook, ["backend/apps/souls/views.py"])
        assert self._labelled("backend") <= got and self._labelled("*") <= got, got
        everything = self._labelled("frontend") | self._labelled("packages") | self._labelled("backend") | self._labelled("*")
        unrelated = everything - self._labelled("backend") - self._labelled("*")
        assert unrelated and not (unrelated & got), "a test that does not read backend/ ran on a backend push"

    def test_a_docs_change_does_not_run_the_backend_readers(self, hook):
        got = self._readers(hook, ["docs/notes.md"])
        assert self._labelled("*") <= got
        only_backend = self._labelled("backend") - self._labelled("docs") - self._labelled("*")
        assert only_backend and not (only_backend & got), got


class TestRealPostgres:
    """`run-gates.sh --real-pg` (2026-10-28, user decision): the by-app selection plus every
    PostgreSQL-only test on backend/.env's PostgreSQL; round trips only when a migration changed;
    `--full` runs everything. Never falls back to SQLite."""

    PG_ONLY = "tests/test_x.py::test_needs_row_locks"

    def _gates(self, repo: Path, python: str, *args, changed=("backend/apps/souls/views.py",), **extra):
        # REDIS_URL is forwarded as `_pytest_line` does (_clean_env strips it). Without it a machine with a
        # Redis but no redis-server binary — the GitHub runner: a redis service, REDIS_URL set — passed the
        # `fake_backend` skip and then had the gates refuse: "redis-server not found and the configured
        # cache is unreachable" (CI, 2026-10-31, review A4).
        extra.setdefault("REDIS_URL", os.environ.get("REDIS_URL", ""))
        env = _clean_env(PREPUSH_CHANGED="\n".join(changed), PYTHON_BIN=python, RUFF_BIN=shutil.which("true"),
                         GATES_PG_ONLY_TESTS=self.PG_ONLY, **extra)
        return subprocess.run(["bash", str(repo / "scripts" / "run-gates.sh"), "--prepush", "--real-pg", *args],
                              cwd=repo, env=env, capture_output=True, text=True, timeout=120)

    def test_only_the_backend_runs_and_round_trips_wait_for_a_migration(self, hook):
        out = _classify_jest(hook, ["backend/apps/souls/views.py", "frontend/app/page.tsx"])[1]
        assert "classify: core=0 frontend=1" in out  # the ordinary run is unchanged
        proc = subprocess.run(
            ["bash", str(REPO_ROOT / "scripts" / "run-gates.sh"), "--prepush", "--real-pg"], cwd=REPO_ROOT,
            env=_clean_env(PREPUSH_CHANGED="backend/apps/souls/views.py\nfrontend/app/page.tsx",
                           PREPUSH_CLASSIFY_ONLY="1"), capture_output=True, text=True, timeout=60)
        assert "classify: core=0 frontend=0 backend=1" in proc.stdout, proc.stdout
        assert "classify-mobile: mobile=0" in proc.stdout and "classify-migration: migration=0" in proc.stdout
        assert "classify-readers: jest=0" in proc.stdout, proc.stdout

    def test_full_includes_the_migration_round_trips(self):
        proc = subprocess.run(
            ["bash", str(REPO_ROOT / "scripts" / "run-gates.sh"), "--prepush", "--real-pg", "--full"], cwd=REPO_ROOT,
            env=_clean_env(PREPUSH_CHANGED="backend/apps/souls/views.py", PREPUSH_CLASSIFY_ONLY="1"),
            capture_output=True, text=True, timeout=60)
        assert "classify-migration: migration=1" in proc.stdout, proc.stdout

    def test_it_refuses_without_a_postgres_url(self, checkouts, fake_backend):
        main, _ = checkouts
        (main / "backend" / ".env").write_text("DATABASE_URL=sqlite:///db.sqlite3\n")
        proc = self._gates(main, fake_backend)
        assert proc.returncode != 0
        assert "is not PostgreSQL" in proc.stdout, proc.stdout
        assert "PYTEST TEMPLATE" not in proc.stdout

    def test_an_unreachable_postgres_is_a_refusal_not_sqlite(self, checkouts, fake_backend):
        main, _ = checkouts
        (main / "backend" / ".env").write_text("DATABASE_URL=postgres://u:p@127.0.0.1:1/x\n")
        proc = self._gates(main, fake_backend)
        assert proc.returncode != 0
        assert "PostgreSQL unreachable" in proc.stdout, proc.stdout
        assert "PYTEST TEMPLATE" not in proc.stdout

    def _reachable(self, main: Path, python: str, *args, **extra) -> tuple[subprocess.CompletedProcess, list[list[str]]]:
        """The gates against a listening stand-in PostgreSQL; returns the run and each pytest's argv."""
        import socket

        listener = socket.socket()
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        try:
            port = listener.getsockname()[1]
            (main / "backend" / ".env").write_text(f'DATABASE_URL="postgres://u:p@127.0.0.1:{port}/x"\n')
            proc = self._gates(main, python, *args, DATABASE_URL="sqlite:///:memory:", **extra)
        finally:
            listener.close()
        assert proc.returncode == 0, proc.stdout + proc.stderr
        runs = re.findall(r"^PYTEST TEMPLATE=\S* SECRET_KEY=\S* ARGS=(.*)$", proc.stdout, re.M)
        return proc, [re.findall(r"\[([^\]]*)\]", r) for r in runs]

    def test_a_reachable_postgres_runs_the_selection_plus_the_postgres_only_tests(
        self, checkouts, fake_backend
    ):
        main, _ = checkouts
        # A stand-in selector, so the by-app branch runs (with none, the whole suite runs — PG-only included).
        (main / "scripts" / "select-backend-tests.py").write_text("print('tests/test_souls.py')\n")
        proc, runs = self._reachable(main, fake_backend)
        assert len(runs) == 1, proc.stdout  # nothing it selected is sharded
        args = runs[0]
        assert "--create-db" in args and "faulthandler_timeout=600" in args, args
        assert self.PG_ONLY in args and "tests/test_souls.py" in args, args
        assert "-m" in args and "not migration" in args, args
        # 2026-11-21: the backend side's static checks run too, so a green run counts for that side.
        assert "→ ruff" in proc.stdout and "→ makemigrations --check" in proc.stdout, proc.stdout

    def test_full_also_runs_the_sharded_group_that_the_suite_skips(self, checkouts, fake_backend):
        """C21 (2026-10-31): a test that exists only under its own settings is skipped by every ordinary run.
        Since sharding stage 2 that is the `sharded` group (--ds=config.settings_sharded, which replaced the
        multi-database guard); `--real-pg --full` runs it, on the same database.
        Since 2026-11-16 (user decision) beside the suite and under xdist, the workers split between the two:
        serially before the suite it took 35+ minutes on PostgreSQL. Mutation: start it in the foreground, or
        give it no -n, or leave the suite all PYTEST_WORKERS -> red."""
        main, _ = checkouts
        fake_backend = _with_xdist(fake_backend)
        proc, runs = self._reachable(main, fake_backend, "--full", PYTEST_WORKERS="12")
        assert len(runs) == 2, proc.stdout
        sharded = next(r for r in runs if "--ds=config.settings_sharded" in r)
        suite = next(r for r in runs if r is not sharded)
        # The whole `sharded` group under the four-shard settings, no file list a new test misses.
        assert sharded[sharded.index("-m") + 1] == "sharded", sharded
        assert "--create-db" in sharded and not [a for a in sharded if a.startswith("tests/")], sharded
        assert not [a for a in suite if a.startswith("--ds=")], suite
        assert "settings_multidb" not in proc.stdout, proc.stdout
        # 12 workers: a sixth (2) for the group, the rest (10) for the suite, both work-stealing.
        assert sharded[sharded.index("-n") + 1] == "2" and "worksteal" in sharded, sharded
        assert suite[suite.index("-n") + 1] == "10" and "worksteal" in suite, suite
        assert "beside the suite" in proc.stdout and "sharded group, exit 0" in proc.stdout, proc.stdout
        # GATES_SHARDED_WORKERS overrides the split.
        _, runs = self._reachable(main, fake_backend, "--full", PYTEST_WORKERS="12", GATES_SHARDED_WORKERS="4")
        sharded = next(r for r in runs if "--ds=config.settings_sharded" in r)
        suite = next(r for r in runs if r is not sharded)
        assert (sharded[sharded.index("-n") + 1], suite[suite.index("-n") + 1]) == ("4", "8"), runs

    def test_a_selective_run_also_runs_the_sharded_tests_it_selected(self, checkouts, fake_backend):
        """2026-12-29, user decision: a change that broke a shard was first seen by the daily CI. 2026-12-30: only the
        files the change is about. Those naming more than 7 apps and the two that ask every endpoint both ways stay
        with the CI, unless they are what changed; a change with no backend code runs none.
        Mutation: drop the SHARDED_PATHS branch -> one run; drop the loop -> the broad ones are in the first run."""
        main, _ = checkouts
        tests = main / "backend" / "tests"
        (tests / "test_plain.py").write_text("from tests.shard_support import _sync  # not sharded\n")
        (tests / "test_on_a_shard.py").write_text("@sharded\ndef test_x(): ...\n")
        broad = "tests/test_broad_on_a_shard.py"
        (main / "backend" / broad).write_text("@sharded\ndef test_z(): ...\n" + "".join(f"import apps.{c}.x\n" for c in "bcdefghi"))
        big = "tests/test_sharded_reads_equal_single_db.py"
        (main / "backend" / big).write_text("@sharded\ndef test_y(): ...\n")
        (main / "scripts" / "select-backend-tests.py").write_text(
            f"print('tests/test_plain.py\\ntests/test_on_a_shard.py\\n{broad}\\n{big}')\n")
        for changed, want in ((("backend/apps/souls/views.py",), ["tests/test_on_a_shard.py"]),
                              (("backend/apps/souls/views.py", f"backend/{broad}"), [broad, "tests/test_on_a_shard.py"]),
                              (("backend/apps/souls/views.py", f"backend/{big}"), ["tests/test_on_a_shard.py", big])):
            proc, runs = self._reachable(main, fake_backend, changed=changed)
            assert len(runs) == 2, proc.stdout
            sharded = next(r for r in runs if "--ds=config.settings_sharded" in r)
            suite = next(r for r in runs if r is not sharded)
            assert [a for a in sharded if a.startswith("tests/")] == want, sharded
            assert sharded[sharded.index("-m") + 1] == "sharded", sharded
            assert "tests/test_plain.py" in suite and "tests/test_on_a_shard.py" in suite, suite
        proc, runs = self._reachable(main, fake_backend, changed=("backend/apps/soul_assist/help/en/a.md",))
        assert len(runs) == 1 and "--ds=config.settings_sharded" not in runs[0], proc.stdout

    def test_both_runs_decide_and_a_red_sharded_group_does_not_stop_the_suite(self, checkouts, fake_backend, tmp_path):
        """Fail late: the group and the suite run at once; either one red makes the run red, and the suite's
        result is still printed. Mutation: drop SHARDED_STATUS from the verdict -> exit 0 -> red."""
        main, _ = checkouts
        red = tmp_path / "red-sharded-python"
        red.write_text(
            "#!/bin/bash\n"
            'case "$*" in *settings_sharded*) echo "1 failed"; exit 1 ;; esac\n'
            f'exec "{fake_backend}" "$@"\n')
        red.chmod(0o755)
        import socket

        listener = socket.socket()
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        try:
            (main / "backend" / ".env").write_text(
                f'DATABASE_URL="postgres://u:p@127.0.0.1:{listener.getsockname()[1]}/x"\n')
            proc = self._gates(main, str(red), "--full", DATABASE_URL="sqlite:///:memory:")
        finally:
            listener.close()
        assert proc.returncode != 0, proc.stdout
        assert "pytest (sharded group, --ds=config.settings_sharded -m sharded) failed" in proc.stdout, proc.stdout
        assert "sharded group, exit 1" in proc.stdout and "PYTEST TEMPLATE=" in proc.stdout, proc.stdout


class TestTheWholeRunOnAnotherMachine:
    """GATES_REMOTE (2026-10-28, user decision): this machine decides what runs, rsyncs the tree and runs
    this same script there in a container; it never falls back to running here."""

    def _bin(self, tmp_path: Path, image_ok=True, remote_status=0) -> Path:
        b = tmp_path / "bin"
        b.mkdir(exist_ok=True)
        (b / "ssh").write_text(
            "#!/bin/bash\n"
            'case "$*" in\n'
            f'  *"docker image inspect"*) exit {0 if image_ok else 1} ;;\n'
            # Before "docker rm -f": the run's own command ends in one (TIME LIMITS ON THE REMOTE MACHINE).
            f'  *"docker run"*) printf "%s" "$*" > "{tmp_path}/remote-run"; echo "pre-push: ok (remote)"; exit {remote_status} ;;\n'
            '  *"docker rm -f"*) exit 0 ;;\n'
            f'  *"cat > "*) cat > "{tmp_path}/changed" ; exit 0 ;;\n'
            "esac\nexit 0\n")
        (b / "rsync").write_text("#!/bin/bash\ncat >/dev/null\nexit 0\n")
        for f in ("ssh", "rsync"):
            (b / f).chmod(0o755)
        return b

    def _run(self, repo, tmp_path, *args, prepush=True, **kw):
        b = self._bin(tmp_path, **{k: kw.pop(k) for k in ("image_ok", "remote_status") if k in kw})
        env = _clean_env(GATES_REMOTE="fake-host", GATES_REMOTE_DB_URL="postgres://sl:x@sl-pg-test:5432/s",
                         GATES_STAMP_FILE=str(tmp_path / "passed"), **kw)
        if prepush:
            env.setdefault("PREPUSH_CHANGED", "backend/apps/souls/views.py")
        env["PATH"] = f"{b}:{env['PATH']}"
        cmd = ["bash", str(repo / "scripts" / "run-gates.sh"), *(["--prepush"] if prepush else []), *args]
        return subprocess.run(cmd, cwd=repo, env=env, capture_output=True, text=True, timeout=120)

    def test_it_runs_there_and_nothing_runs_here(self, checkouts, tmp_path):
        main, _ = checkouts
        proc = self._run(main, tmp_path)
        assert proc.returncode == 0, proc.stdout + proc.stderr
        assert "only syncs and waits" in proc.stdout and "pre-push: ok (remote)" in proc.stdout, proc.stdout
        assert "→ ruff" not in proc.stdout and "PYTEST TEMPLATE" not in proc.stdout, "checks ran here"
        remote = (tmp_path / "remote-run").read_text()
        assert "GATES_IN_REMOTE=1" in remote and "run-gates.sh --prepush" in remote, remote
        assert "DATABASE_URL='postgres://sl:x@sl-pg-test:5432/s'" in remote and "flock" in remote, remote
        assert "GATE_LOCK=0" in remote, "the container's own gate lock must be off: pids repeat across containers"
        assert "TMPDIR=/sl-tmp" in remote and "TMPDIR=/app" not in remote, "temp files inside the tree load its conftest twice"
        assert (tmp_path / "changed").read_text().strip() == "backend/apps/souls/views.py"

    def test_full_and_real_pg_are_handed_over(self, checkouts, tmp_path):
        main, _ = checkouts
        self._run(main, tmp_path, "--full", "--real-pg")
        assert "run-gates.sh --prepush --full --real-pg" in (tmp_path / "remote-run").read_text()

    def test_an_unreachable_machine_stops_the_run_instead_of_running_here(self, checkouts, tmp_path):
        """2026-10-28 user decision: no fallback to this machine — running here is what froze it."""
        main, _ = checkouts
        proc = self._run(main, tmp_path, image_ok=False)
        assert proc.returncode != 0
        assert "unreachable" in proc.stdout and "SKIP_PREPUSH=1" in proc.stdout, proc.stdout
        assert "→ ruff" not in proc.stdout and not (tmp_path / "remote-run").exists()

    def test_a_red_run_there_is_a_red_run_here(self, checkouts, tmp_path):
        main, _ = checkouts
        proc = self._run(main, tmp_path, remote_status=1)
        assert proc.returncode != 0
        assert "the gates failed on fake-host" in proc.stdout, proc.stdout

    def test_a_side_green_there_is_recorded_here_when_the_other_is_red(self, checkouts, tmp_path):
        """2026-11-15: the run there ends with `gates-sides: backend=… js=…`; this machine records each green side.
        Mutation: drop `record_side backend "$BE_RC"` from the delegated branch → nothing recorded, red."""
        main, _ = checkouts
        (main / "backend" / "x.py").write_text("X = 1\n")
        _git(main, "add", "-A")
        _git(main, "commit", "-q", "-m", "x")
        b = self._bin(tmp_path, remote_status=1)
        ssh = (b / "ssh").read_text().replace('echo "pre-push: ok (remote)"', 'echo "gates-sides: backend=0 js=1"')
        (b / "ssh").write_text(ssh)
        env = _clean_env(GATES_REMOTE="fake-host", GATES_REMOTE_DB_URL="postgres://sl:x@h:5432/s",
                         GATES_STAMP_FILE=str(tmp_path / "passed"))
        env["PATH"] = f"{b}:{env['PATH']}"
        proc = subprocess.run(["bash", str(main / "scripts" / "run-gates.sh"), "--base", "HEAD~1"], cwd=main, env=env,
                              capture_output=True, text=True, timeout=120)
        assert proc.returncode != 0 and "the gates failed on fake-host" in proc.stdout, proc.stdout
        assert "recorded a selective pass (backend)" in proc.stdout, proc.stdout
        assert (tmp_path / "passed-backend").read_text().rstrip().endswith("\tbackend/x.py")
        assert not (tmp_path / "passed-js").exists(), "the red side was recorded"

    def test_each_sides_change_list_is_handed_over(self, checkouts, tmp_path):
        main, _ = checkouts
        self._run(main, tmp_path)
        remote = (tmp_path / "remote-run").read_text()
        assert 'PREPUSH_CHANGED_BACKEND="$(cat .sl-changed-backend)"' in remote, remote
        assert 'PREPUSH_CHANGED_JS="$(cat .sl-changed-js)"' in remote, remote

    def test_a_green_run_there_is_recorded_here(self, checkouts, tmp_path):
        main, _ = checkouts
        (main / "backend" / "x.py").write_text("X = 1\n")
        _git(main, "add", "-A")
        _git(main, "commit", "-q", "-m", "x")
        proc = self._run(main, tmp_path, "--base", "HEAD~1", prepush=False)
        assert proc.returncode == 0, proc.stdout + proc.stderr
        assert "recorded a selective pass (backend)" in proc.stdout, proc.stdout
        assert (tmp_path / "passed-backend").read_text().rstrip().endswith("\tbackend/x.py")
        assert (tmp_path / "passed-js").read_text().rstrip().endswith("\tbackend/x.py")

    def test_a_green_real_pg_run_is_recorded_for_the_backend_side(self, checkouts, tmp_path):
        """2026-11-20: a hook reads `-realpg` before a whole real-PG run (is it needed?). 2026-11-21: the run also
        does the backend side's ruff and makemigrations, so it is that side's pass too (`-backend`), never the JS
        side's. Mutation: drop `files+=("$STAMP-realpg")` or write only `-realpg` → red."""
        main, _ = checkouts
        (main / "backend" / "x.py").write_text("X = 1\n")
        _git(main, "add", "-A")
        _git(main, "commit", "-q", "-m", "x")
        proc = self._run(main, tmp_path, "--real-pg", "--base", "HEAD~1", prepush=False)
        assert proc.returncode == 0, proc.stdout + proc.stderr
        assert (tmp_path / "passed-realpg").read_text().rstrip().endswith("\tbackend/x.py"), proc.stdout
        assert (tmp_path / "passed-backend").read_text().rstrip().endswith("\tbackend/x.py"), proc.stdout
        assert not (tmp_path / "passed-js").exists(), proc.stdout

    def _push_of_head(self, main, tmp_path, changed):
        head = subprocess.run(["git", "rev-parse", "HEAD"], cwd=main, env=_clean_env(), capture_output=True,
                              text=True, check=True).stdout.strip()
        (tmp_path / "remote-run").unlink(missing_ok=True)
        return self._run(main, tmp_path, PREPUSH_CHANGED=changed, PREPUSH_RANGE=f"{'0' * 40}..{head}")

    def test_a_js_pass_and_a_real_pg_pass_of_the_pushed_tree_let_the_push_through(self, checkouts, tmp_path):
        """2026-11-21: `GATES_SIDES=js run-gates.sh` then `run-gates.sh --real-pg`, both green on one clean tree, then
        the push of that tree ran both sides again: the real-PG pass went only to `-realpg`, which no push reads,
        and one unproven side reran the other too. Mutation: record a real-PG pass only in `-realpg` → the push
        runs (red); make the push all-or-nothing again → the JS-only case below runs JS too (red)."""
        main, _ = checkouts
        (main / "backend" / "x.py").write_text("X = 1\n")
        _git(main, "add", "-A")
        _git(main, "commit", "-q", "-m", "x")
        js = self._run(main, tmp_path, "--base", "HEAD~1", prepush=False, GATES_SIDES="js")
        assert "recorded a selective pass (js)" in js.stdout and not (tmp_path / "passed-backend").exists(), js.stdout
        # One side proven: only the other runs there.
        push = self._push_of_head(main, tmp_path, "backend/x.py")
        assert push.returncode == 0 and "running the backend side only" in push.stdout, push.stdout
        assert "GATES_SIDES=backend" in (tmp_path / "remote-run").read_text(), push.stdout
        pg = self._run(main, tmp_path, "--real-pg", "--base", "HEAD~1", prepush=False)
        assert "recorded a selective pass (backend)" in pg.stdout, pg.stdout
        push = self._push_of_head(main, tmp_path, "backend/x.py")
        assert push.returncode == 0 and "already passed" in push.stdout, push.stdout
        assert not (tmp_path / "remote-run").exists(), "the push ran the gates for a tree both sides passed"
        # Sound: a pushed file neither pass covered still runs both sides.
        push = self._push_of_head(main, tmp_path, "backend/x.py\nfrontend/y.ts")
        assert "already passed" not in push.stdout and "side only" not in push.stdout, push.stdout
        assert "GATES_SIDES=both" in (tmp_path / "remote-run").read_text(), push.stdout


class TestEndToEndOnAnotherMachine:
    """`run-gates.sh --e2e` (2026-10-28, user decision): Playwright runs on GATES_REMOTE, never here."""

    def _bin(self, tmp_path: Path, image_ok=True, remote_status=0) -> Path:
        b = tmp_path / "bin"
        b.mkdir(exist_ok=True)
        (b / "ssh").write_text(
            "#!/bin/bash\n"
            'case "$*" in\n'
            f'  *"docker image inspect"*) exit {0 if image_ok else 1} ;;\n'
            f'  *"docker run"*) printf "%s" "$*" > "{tmp_path}/remote-run"; exit {remote_status} ;;\n'
            '  *"docker rm -f"*) exit 0 ;;\n'
            "esac\nexit 0\n")
        (b / "rsync").write_text("#!/bin/bash\ncat >/dev/null\nexit 0\n")
        for f in ("ssh", "rsync"):
            (b / f).chmod(0o755)
        return b

    def _run(self, repo, tmp_path, *args, remote="fake-host", **kw):
        b = self._bin(tmp_path, **{k: kw.pop(k) for k in ("image_ok", "remote_status") if k in kw})
        env = _clean_env(**({"GATES_REMOTE": remote} if remote else {}), **kw)
        env["PATH"] = f"{b}:{env['PATH']}"
        return subprocess.run(["bash", str(repo / "scripts" / "run-gates.sh"), *args], cwd=repo, env=env,
                              capture_output=True, text=True, timeout=120)

    def test_without_a_remote_machine_it_refuses(self, checkouts, tmp_path):
        main, _ = checkouts
        proc = self._run(main, tmp_path, "--e2e", remote=None)
        assert proc.returncode == 2 and "never on this one" in proc.stdout, proc.stdout

    def test_e2e_runs_chromium_there(self, checkouts, tmp_path):
        main, _ = checkouts
        proc = self._run(main, tmp_path, "--e2e")
        assert proc.returncode == 0, proc.stdout + proc.stderr
        remote = (tmp_path / "remote-run").read_text()
        assert "PROJECTS='chromium'" in remote and "playwright test" in remote and "--retries=1" in remote, remote
        assert "npm run build" in remote and "sl-gates-e2e:2" in remote and "flock" in remote, remote
        assert "$(echo $PROJECTS" in remote, "the loop must reach the remote unexpanded"

    def test_all_projects_run_in_one_playwright_call_summed_from_its_json(self, checkouts, tmp_path):
        """2026-10-30: one `playwright test` (one webServer) for every project; per-project counts and the
        flaky/failed names come from the json reporter, read by scripts/e2e-report.py."""
        main, _ = checkouts
        self._run(main, tmp_path, "--e2e=all")
        remote = (tmp_path / "remote-run").read_text()
        assert remote.count("playwright test") == 1, remote
        assert "--project=$p" not in remote.split("playwright test")[1].split("\n")[0], "still one call per project"
        assert "$PF --reporter=line,json --retries=1" in remote, remote
        assert "PLAYWRIGHT_JSON_OUTPUT_NAME=/sl-tmp/e2e.json" in remote and "scripts/e2e-report.py" in remote, remote

    def test_all_means_the_three_projects(self, checkouts, tmp_path):
        main, _ = checkouts
        self._run(main, tmp_path, "--e2e=all")
        assert "PROJECTS='chromium,firefox,mobile-chrome'" in (tmp_path / "remote-run").read_text()

    def test_an_unreachable_machine_runs_nothing_here(self, checkouts, tmp_path):
        main, _ = checkouts
        proc = self._run(main, tmp_path, "--e2e", image_ok=False)
        assert proc.returncode == 1 and "does not run on this machine" in proc.stdout, proc.stdout
        assert not (tmp_path / "remote-run").exists()


class TestRemoteTimeLimits:
    """Every remote run has a total limit, enforced on that machine (2026-11-12, user decision): selective
    gates 30 min, --full 90, E2E 20, demo 25. `timeout` is the container's own command, so the limit holds
    when this machine's ssh drops; the lock is a subshell's that removes the container before letting go."""

    gates = TestTheWholeRunOnAnotherMachine()
    e2e = TestEndToEndOnAnotherMachine()

    @staticmethod
    def _locked_then_removed(remote: str, inner_end: str, lock: str, name: str, first_fd: int = 9):
        # The fake ssh records "$*": its options and host come first. The lock is tried first without waiting
        # (so a wait can be announced), then waited for; either way nothing runs without it.
        # (The gates' run also prunes unused trees between taking the lock and starting: TestUnusedRemoteTreesAreDeleted.)
        # The gates have two slots (fd 9 run.lock, fd 8 run.2.lock; TestTwoGateSlots): either free one, or a wait for either.
        assert re.search(rf" fake-host \( (flock -n {first_fd} |\{{ flock -n 9 && S=1; \}} \|\| \{{ flock -n 8 && S=2; \}} )\|\| \{{ echo .*; "
                         r"(flock 9|while :; do .*?; sleep 10; \{ \{ flock -n 9 && S=1; \} \|\| \{ flock -n 8 && S=2; \}; \} && break; done); \} \|\| exit 1; "
                         r"(remote_prune \(\).*\n\}; \( flock 7; remote_prune \S+ \S+ \d+ [01] \d+ \) 7>\S+/prune\.lock \|\| exit 75; )?docker run", remote, re.S), remote
        assert remote.rstrip().endswith(f" 9>/srv/appdata/sl-gates/{lock}"), remote
        # The container is removed INSIDE the locked subshell, after the run: the lock goes only with it.
        tail = remote.split(inner_end, 1)[1]
        assert f"docker rm -f {name}" in tail and tail.index("docker rm -f") < re.search(r"\) [89]>", tail).start(), tail

    @staticmethod
    def _with_the_selector(main: Path) -> Path:
        """The backend selection decides the limit (2026-11-15), so the checkout needs the selector and an app."""
        shutil.copy(REPO_ROOT / "scripts" / "select-backend-tests.py", main / "scripts" / "select-backend-tests.py")
        (main / "backend" / "apps" / "souls").mkdir(parents=True)
        (main / "backend" / "apps" / "souls" / "views.py").write_text("")
        return main

    def test_a_selective_gate_run_has_30_minutes(self, checkouts, tmp_path):
        main = self._with_the_selector(checkouts[0])
        proc = self.gates._run(main, tmp_path)
        remote = (tmp_path / "remote-run").read_text()
        assert "sl-gates-all:2 timeout -k 60 30m bash -c" in remote, remote
        assert "whole suite" not in proc.stdout, proc.stdout
        self._locked_then_removed(remote, "exec bash scripts/run-gates.sh --prepush'", "run.lock", "sl-gates-")

    def test_a_full_run_has_90_minutes(self, checkouts, tmp_path):
        main, _ = checkouts
        self.gates._run(main, tmp_path, "--full")
        assert "timeout -k 60 90m bash -c" in (tmp_path / "remote-run").read_text()

    @pytest.mark.parametrize("changed, why", [
        ("backend/config/settings.py", "backend settings / URLconf changed"),
        ("backend/apps/core/models.py", "apps/core changed"),
    ])
    def test_a_backend_that_resolves_to_its_whole_suite_has_90_minutes_too(self, checkouts, tmp_path, changed, why):
        """2026-11-15 (user decision): a run whose backend resolves to the whole suite (a forced-full rule in
        select-backend-tests.py) gets the full run's limit. Mutation: limit by FULL_RUN alone again → 30m here, red."""
        main = self._with_the_selector(checkouts[0])
        proc = self.gates._run(main, tmp_path, PREPUSH_CHANGED=changed)
        assert "timeout -k 60 90m bash -c" in (tmp_path / "remote-run").read_text(), proc.stdout
        assert f"time limit 90m: the backend runs its whole suite — {why}" in proc.stdout, proc.stdout

    def test_the_limits_can_be_overridden_but_not_with_anything(self, checkouts, tmp_path):
        main = self._with_the_selector(checkouts[0])
        self.gates._run(main, tmp_path, GATES_REMOTE_TIMEOUT="45m")
        assert "timeout -k 60 45m bash -c" in (tmp_path / "remote-run").read_text()
        (tmp_path / "remote-run").unlink()
        proc = self.gates._run(main, tmp_path, GATES_REMOTE_TIMEOUT="5; reboot")
        assert proc.returncode == 2 and "is not a time limit" in proc.stdout, proc.stdout
        assert not (tmp_path / "remote-run").exists()

    def test_a_run_that_hit_the_limit_is_red_and_says_so(self, checkouts, tmp_path):
        main = self._with_the_selector(checkouts[0])
        proc = self.gates._run(main, tmp_path, remote_status=124)
        assert proc.returncode != 0
        assert "TIMED OUT" in proc.stdout and "GATES_REMOTE_TIMEOUT" in proc.stdout, proc.stdout

    def test_e2e_has_20_minutes_under_its_own_lock(self, checkouts, tmp_path):
        main, _ = checkouts
        proc = self.e2e._run(main, tmp_path, "--e2e", remote_status=124)
        remote = (tmp_path / "remote-run").read_text()
        assert "sl-gates-e2e:2 timeout -k 60 20m bash -c" in remote, remote
        self._locked_then_removed(remote, "exit $rc'", "e2e.lock", "sl-e2e-")
        assert proc.returncode != 0 and "TIMED OUT" in proc.stdout and "GATES_REMOTE_E2E_TIMEOUT" in proc.stdout

    def _demo(self, main: Path, tmp_path: Path, *args: str, status=0, **env):
        (main / "scripts" / "demo-remote.sh").write_text(
            (GENERATOR.parent / "demo-remote.sh").read_text(encoding="utf-8"))
        (main / ".prepush.env").write_text("GATES_REMOTE=fake-host\nGATES_REMOTE_DB_URL=postgres://sl:x@sl-pg-test:5432/s\n")
        b = self.e2e._bin(tmp_path, remote_status=status)
        e = _clean_env(**env)
        e["PATH"] = f"{b}:{e['PATH']}"
        return subprocess.run(["bash", str(main / "scripts" / "demo-remote.sh"), *args], cwd=main, env=e,
                              capture_output=True, text=True, timeout=120)

    def test_the_demo_e2e_has_25_minutes_under_the_e2e_lock(self, checkouts, tmp_path):
        main, _ = checkouts
        proc = self._demo(main, tmp_path, "scripts/demo-e2e-inner.sh", status=124)
        remote = (tmp_path / "remote-run").read_text()
        assert "sl-gates-e2e:2 timeout -k 60 25m bash /app/scripts/demo-e2e-inner.sh" in remote, remote
        self._locked_then_removed(remote, "demo-e2e-inner.sh;", "e2e.lock", "sl-demo-", first_fd=8)
        # demo-serve.lock first, then e2e.lock: what it shares with a demo server (.next, sl_demo_record).
        assert remote.rstrip().endswith(") 8>/srv/appdata/sl-gates/demo-serve.lock 9>/srv/appdata/sl-gates/e2e.lock"), remote
        assert proc.returncode == 124 and "TIMED OUT" in proc.stdout and "DEMO_TIMEOUT" in proc.stdout, proc.stdout

    def test_the_demo_servers_stay_up_unless_told(self, checkouts, tmp_path):
        main, _ = checkouts
        self._demo(main, tmp_path, "scripts/demo-serve-inner.sh")
        assert "timeout" not in (tmp_path / "remote-run").read_text()
        self._demo(main, tmp_path, "scripts/demo-serve-inner.sh", DEMO_TIMEOUT="2h")
        assert "timeout -k 60 2h bash /app/scripts/demo-serve-inner.sh" in (tmp_path / "remote-run").read_text()

    @pytest.mark.parametrize("server", ["scripts/demo-serve-inner.sh", "scripts/demo-app-backend-inner.sh"])
    def test_a_demo_server_does_not_hold_the_browser_suites_lock(self, checkouts, tmp_path, server):
        """2026-11-13: a server left up (no time limit) held e2e.lock, and every --e2e waited on it in silence.
        It takes demo-serve.lock only, and is still removed inside the subshell that holds that lock."""
        main, _ = checkouts
        self._demo(main, tmp_path, server)
        remote = (tmp_path / "remote-run").read_text()
        assert "e2e.lock" not in remote, remote
        assert " fake-host ( flock -n 8 || { echo " in remote and "; flock 8; } || exit 1; docker run" in remote, remote
        assert remote.rstrip().endswith("docker rm -f sl-demo-{} >/dev/null 2>&1; exit $rc ) 8>/srv/appdata/sl-gates/demo-serve.lock".format(re.search(r"--name sl-demo-(\d+)", remote).group(1))), remote


class TestRemoteLocksSayWhenTheyWait:
    """2026-11-13 (test review 3.5): a remote `flock 9` waited without a word. Each lock is now tried without
    waiting first; when it is taken the run prints who has it (the containers by name) and then waits."""

    @staticmethod
    def _definition() -> str:
        m = re.search(r"^remote_flock\(\) \{\n.*?^\}\n", COMMON.read_text(encoding="utf-8"), re.M | re.S)
        assert m, "no remote_flock in remote-common.sh"
        return m.group(0)

    @pytest.mark.parametrize("script", ["run-gates.sh", "demo-remote.sh", "mobile-remote.sh"])
    def test_each_remote_script_sources_the_common_file(self, script):
        """remote_flock, remote_limit, remote_verdict, ledger_append and prepush_env live in
        scripts/remote-common.sh (2026-11-26); until then demo-remote.sh and mobile-remote.sh carried copies. (The two
        E2E regexes are Python now, in scripts/gates_classify.py, which no shell script can copy.)
        gates-remote.sh is sourced by run-gates.sh after it, so run-gates.sh stands for both. A script that
        defines one of them again has a copy that can drift."""
        text = (GENERATOR.parent / script).read_text(encoding="utf-8")
        assert re.search(r'^\s*\. "\$(HERE|ROOT/scripts)/remote-common\.sh"$', text, re.M), f"{script} does not source remote-common.sh"
        for sh in (script, "gates-remote.sh"):
            body = (GENERATOR.parent / sh).read_text(encoding="utf-8")
            for name in ("remote_flock", "remote_limit", "remote_verdict", "ledger_append", "prepush_env"):
                assert not re.search(rf"^{name}\(\)", body, re.M), f"{sh} defines {name} again"

    def _take(self, tmp_path, free: bool, waits: bool = True):
        """Run the words the remote shell would get, with a flock that finds the lock free or taken."""
        b = tmp_path / "bin"
        b.mkdir()
        (b / "flock").write_text(
            "#!/bin/bash\n"
            f'echo "flock $*" >> "{tmp_path}/flock.log"\n'
            f'[ "$1" = -n ] && exit {0 if free else 1}\n'
            f"exit {0 if waits else 1}\n")
        (b / "docker").write_text(f'#!/bin/bash\necho "docker $*" >> "{tmp_path}/docker.log"\nprintf "sl-gates-A-1 (Up 3 hours)\\nsl-gates-B-2 (Up 1 minute)\\n"\n')
        for f in b.iterdir():
            f.chmod(0o755)
        script = (f"P=gates\n{self._definition()}"
                  f'eval "( $(remote_flock 9 run.lock sl-gates-); echo RAN ) 9>{tmp_path}/lock"\n')
        env = _clean_env()
        env["PATH"] = f"{b}:{env['PATH']}"
        return subprocess.run(["bash", "-c", script], env=env, capture_output=True, text=True, timeout=60)

    def test_a_free_lock_is_taken_without_a_word(self, tmp_path):
        proc = self._take(tmp_path, free=True)
        assert proc.returncode == 0 and proc.stdout == "RAN\n", proc.stdout + proc.stderr
        assert (tmp_path / "flock.log").read_text() == "flock -n 9\n"

    def test_a_taken_lock_names_its_holder_and_is_then_waited_for(self, tmp_path):
        proc = self._take(tmp_path, free=False)
        assert proc.returncode == 0, proc.stdout + proc.stderr
        assert proc.stdout == ("gates: waiting for run.lock on that machine, held by: "
                               "sl-gates-A-1 (Up 3 hours),sl-gates-B-2 (Up 1 minute)\nRAN\n"), proc.stdout
        assert (tmp_path / "flock.log").read_text() == "flock -n 9\nflock 9\n"
        assert "--filter name=sl-gates-" in (tmp_path / "docker.log").read_text()

    def test_without_the_lock_nothing_runs(self, tmp_path):
        proc = self._take(tmp_path, free=False, waits=False)
        assert proc.returncode == 1 and "RAN" not in proc.stdout, proc.stdout


class TestTwoGateSlots:
    """2026-11-16 (user decision): four agents' gates queued behind one run.lock for an hour on a 20-core box. Two
    runs now go at once: slot 1 is fd 9 on run.lock, slot 2 fd 8 on run.2.lock. A free slot is taken without a word;
    both taken, the run names the holders and tries both every 10 s. GATES_REMOTE_SLOTS=1 is the old single lock."""

    @staticmethod
    def _definition(name: str) -> str:
        m = re.search(rf"^{name}\(\) \{{\n.*?^\}}\n", REMOTE.read_text(encoding="utf-8"), re.M | re.S)
        assert m, f"no {name} in gates-remote.sh"
        return m.group(0)

    def _take(self, tmp_path, free: set[str], frees_later: str = "", slots: str = "2", orphaned: bool = False, show: str = ""):
        """`free`: the fds whose `flock -n` succeeds; `frees_later`: an fd that succeeds from its second try on."""
        b = tmp_path / "bin"
        b.mkdir()
        (b / "flock").write_text(
            "#!/bin/bash\n"
            f'echo "flock $*" >> "{tmp_path}/flock.log"\n'
            f'case " {" ".join(sorted(free))} " in *" $2 "*) exit 0 ;; esac\n'
            f'if [ "$2" = "{frees_later}" ]; then [ -e "{tmp_path}/tried" ] && exit 0; touch "{tmp_path}/tried"; fi\n'
            '[ "$1" = -n ] && exit 1\nexit 0\n')
        (b / "sleep").write_text(f'#!/bin/bash\necho "sleep $*" >> "{tmp_path}/flock.log"\n')
        (b / "ps").write_text(f'#!/bin/bash\necho {"1" if orphaned else "4242"}\n')
        (b / "docker").write_text('#!/bin/bash\nprintf "sl-gates-A-1 (Up 3 hours)\\nsl-gates-B-2 (Up 1 minute)\\n"\n')
        for f in b.iterdir():
            f.chmod(0o755)
        script = (f"P=gates\nGATES_REMOTE_SLOTS={slots}\n{TestRemoteLocksSayWhenTheyWait._definition()}"
                  f"{self._definition('remote_slots')}"
                  f'eval "( $(remote_slots sl-gates-); echo RAN{show} ) 8>{tmp_path}/lock2 9>{tmp_path}/lock"\n')
        env = _clean_env()
        env["PATH"] = f"{b}:{env['PATH']}"
        proc = subprocess.run(["bash", "-c", script], env=env, capture_output=True, text=True, timeout=60)
        return proc, (tmp_path / "flock.log").read_text()

    def test_slot_one_free_is_taken_without_a_word(self, tmp_path):
        proc, log = self._take(tmp_path, {"9"})
        assert proc.stdout == "RAN\n" and log == "flock -n 9\n", proc.stdout + log

    def test_slot_one_taken_slot_two_free_runs_at_once(self, tmp_path):
        proc, log = self._take(tmp_path, {"8"})
        assert proc.stdout == "RAN\n" and log == "flock -n 9\nflock -n 8\n", proc.stdout + log

    def test_both_taken_names_the_holders_then_takes_whichever_frees(self, tmp_path):
        proc, log = self._take(tmp_path, set(), frees_later="8")
        assert proc.returncode == 0, proc.stdout + proc.stderr
        assert proc.stdout == ("gates: both gate slots are taken on that machine, held by: "
                               "sl-gates-A-1 (Up 3 hours),sl-gates-B-2 (Up 1 minute)\nRAN\n"), proc.stdout
        # Never a blocking `flock 9`: that would sit behind slot 1 while slot 2 frees.
        assert log == "flock -n 9\nflock -n 8\nsleep 10\nflock -n 9\nflock -n 8\n", log

    def test_the_slot_taken_reaches_the_container_command(self, tmp_path):
        for i, (free, later, want) in enumerate((({"9"}, "", "1"), ({"8"}, "", "2"), (set(), "8", "2"), (set(), "9", "1"))):
            (tmp_path / str(i)).mkdir()
            proc, log = self._take(tmp_path / str(i), free, frees_later=later, show="\\$S")
            assert proc.stdout.endswith(f"RAN{want}\n"), (free, later, proc.stdout, log)

    def test_the_container_is_told_which_slot_it_took(self, checkouts, tmp_path):
        """What reaches the remote shell: $S is expanded there, inside the locked subshell, not here."""
        proc = TestTheWholeRunOnAnotherMachine()._run(checkouts[0], tmp_path)
        assert proc.returncode == 0, proc.stdout + proc.stderr
        remote = (tmp_path / "remote-run").read_text()
        assert " -e SL_GATE_SLOT=${S:-1} " in remote, remote

    def test_a_waiter_whose_ssh_is_gone_gives_up(self, tmp_path):
        # ssh without a tty sends no SIGHUP: the remote shell is re-parented to init and would run when a slot frees.
        proc, log = self._take(tmp_path, set(), frees_later="8", orphaned=True)
        assert proc.returncode == 1 and "RAN" not in proc.stdout, proc.stdout
        assert "sleep" not in log, log

    def test_one_slot_is_the_single_lock_as_it_was(self, tmp_path):
        proc, log = self._take(tmp_path, set(), slots="1")
        assert "waiting for run.lock" in proc.stdout and log == "flock -n 9\nflock 9\n", proc.stdout + log

    def test_a_gate_run_opens_both_slots_and_a_bad_count_is_refused(self, checkouts, tmp_path):
        """Both slots' lock files are opened around the run (the order of the takes: TestRemoteTimeLimits)."""
        gates = TestTheWholeRunOnAnotherMachine()
        for slots, rc, opens in (("2", 0, ") 8>/srv/appdata/sl-gates/run.2.lock 9>/srv/appdata/sl-gates/run.lock"),
                                 ("1", 0, ") 8>/srv/appdata/sl-gates/run.2.lock 9>/srv/appdata/sl-gates/run.lock"),
                                 ("3", 2, None)):
            (tmp_path / slots).mkdir()
            proc = gates._run(checkouts[0], tmp_path / slots, GATES_REMOTE_SLOTS=slots)
            assert proc.returncode == rc, (slots, proc.stdout + proc.stderr)
            if opens:
                assert (tmp_path / slots / "remote-run").read_text().rstrip().endswith(opens), slots
            else:
                assert "GATES_REMOTE_SLOTS=3" in proc.stdout and not (tmp_path / slots / "remote-run").exists(), proc.stdout


class TestTheWindowsPcTakesARunOnlyWhenUnraidIsFull:
    """2026-11-17 (user decisions): a gate run takes unRAID slot 1, else the PC (GATES_REMOTE_WIN, its WSL) when it is
    idle — no game, no job of ours — else unRAID slot 2 or its queue. --e2e: the PC only when unRAID's e2e.lock is held.
    The PC takes one job at a time; a game during the run lowers it (nice 19, fewer CPUs) and never stops it.
    Whenever the PC is not used, the unRAID command is byte-for-byte the one without GATES_REMOTE_WIN."""

    def _bin(self, tmp_path: Path, slots="busy", win="idle") -> Path:
        """`slots`: what unRAID's slot-1 (or e2e.lock) probe prints; `win`: what the PC's win_probe prints, or "down"."""
        b = tmp_path / "bin"
        b.mkdir(exist_ok=True)
        down = "exit 255" if win == "down" else ":"
        (b / "ssh").write_text(
            "#!/bin/bash\n"
            f'echo "$*" >> "{tmp_path}/ssh.log"\n'
            f'case "$*" in *fake-win*) {down} ;; esac\n'
            'case "$*" in\n'
            f'  *"; win_probe "*) echo "$*" > "{tmp_path}/probe"; echo "{win}"; exit 0 ;;\n'
            '  *"cat /etc/sl-gates/pg.url"*) echo "postgres://sl:pcpw@sl-pg-test:5432/soulledger"; exit 0 ;;\n'
            f'  *"&& echo free || echo busy"*) echo "{slots}"; exit 0 ;;\n'
            '  *"docker image inspect"*) exit 0 ;;\n'
            f'  *"docker run"*) printf "%s" "$*" > "{tmp_path}/remote-run"; exit 0 ;;\n'
            "esac\nexit 0\n")
        (b / "rsync").write_text("#!/bin/bash\ncat >/dev/null\nexit 0\n")
        for f in ("ssh", "rsync"):
            (b / f).chmod(0o755)
        return b

    def _run(self, repo, tmp_path, *args, slots="busy", win="idle", use_win=True):
        b = self._bin(tmp_path, slots, win)
        env = _clean_env(GATES_REMOTE="fake-host", GATES_REMOTE_DB_URL="postgres://sl:x@sl-pg-test:5432/s",
                         GATES_STAMP_FILE=str(tmp_path / "passed"), PREPUSH_CHANGED="backend/apps/souls/views.py",
                         FORCE="1", **({"GATES_REMOTE_WIN": "fake-win"} if use_win else {}))
        env["PATH"] = f"{b}:{env['PATH']}"
        cmd = ["bash", str(repo / "scripts" / "run-gates.sh"), *(args or ("--prepush",))]
        proc = subprocess.run(cmd, cwd=repo, env=env, capture_output=True, text=True, timeout=120)
        remote = (tmp_path / "remote-run").read_text() if (tmp_path / "remote-run").exists() else ""
        (tmp_path / "remote-run").unlink(missing_ok=True)
        log = (tmp_path / "ssh.log").read_text() if (tmp_path / "ssh.log").exists() else ""
        (tmp_path / "ssh.log").unlink(missing_ok=True)
        # The container's name ends in this run's pid.
        return proc, re.sub(r"(sl-(?:gates|e2e)-\S+)-\d+\b", r"\1-PID", remote), log

    @pytest.mark.parametrize("args", [(), ("--e2e",)], ids=["gate", "e2e"])
    @pytest.mark.parametrize("slots,win", [("busy", "down"), ("busy", "game: YuanShen.exe"),
                                           ("busy", "already running a job of ours"), ("free", "idle")],
                             ids=["pc-down", "pc-gaming", "pc-busy", "unraid-has-room"])
    def test_when_the_pc_is_not_used_the_unraid_command_is_untouched(self, checkouts, tmp_path, args, slots, win):
        """Mutation: RUN_EXTRA set before the idle check (or win_bg not gated on WIN_WATCH) → the command differs, red."""
        main, _ = checkouts
        p0, before, _ = self._run(main, tmp_path, *args, use_win=False)
        p1, after, log = self._run(main, tmp_path, *args, slots=slots, win=win)
        assert p0.returncode == 0 and p1.returncode == 0, p0.stdout + p1.stdout + p1.stderr
        assert before and before == after, f"{before}\n---\n{after}"
        assert "fake-host" in after and "fake-win" not in after and "win_watch" not in after
        assert "--tmpfs /root" not in after and "/srv/sl-gates" not in after, "the PC's settings leaked into unRAID's run"
        if slots == "free":
            assert "fake-win" not in log, "the PC was asked although unRAID had a free slot"
        else:
            assert "fake-win not used: " + ("unreachable" if win == "down" else win) in p1.stdout, p1.stdout

    def test_the_order_is_unraid_slot_1_then_the_idle_pc_then_unraid_slot_2(self, checkouts, tmp_path):
        """The order guard. Proven red by swapping it (2026-11-17): the PC asked before slot 1 (`[ "$state" != busy ]`
        → `false`) → step 1 red; slot 2 tried before the PC (probe `run.2.lock` too, the earlier rule) → step 2 red."""
        main, _ = checkouts
        # 1. Slot 1 free: unRAID, and the PC is never asked.
        proc, remote, log = self._run(main, tmp_path, slots="free")
        assert "slot: fake-host (fake-host slot 1 free)" in proc.stdout and "fake-win" not in log, proc.stdout + log
        assert "fake-host" in remote and "win_watch" not in remote
        # 2. Slot 1 busy, the PC idle: the PC — slot 2 is not even looked at.
        proc, remote, log = self._run(main, tmp_path, slots="busy")
        assert "slot: fake-win (fake-host slot 1 busy, win idle)" in proc.stdout, proc.stdout
        assert "run.2.lock true" not in log and "flock -n /srv/appdata/sl-gates/run.lock true" in log, log
        assert "win_watch sl-gates-" in remote
        # 3. Slot 1 busy, a game on the PC: unRAID, where remote_slots takes slot 2 or queues; nothing re-asks the PC.
        proc, remote, log = self._run(main, tmp_path, slots="busy", win="game: YuanShen.exe")
        assert "slot: fake-host slot 2, or its queue (fake-host slot 1 busy, fake-win not used: game: YuanShen.exe)" \
            in proc.stdout, proc.stdout
        assert "{ flock -n 9 && S=1; } || { flock -n 8 && S=2; } ||" in remote and remote.rstrip().endswith("9>/srv/appdata/sl-gates/run.lock")
        assert log.count("; win_probe ") == 1, "the PC was asked again"

    def test_a_gate_run_on_the_pc_gets_its_lock_watcher_ram_and_database(self, checkouts, tmp_path):
        main, _ = checkouts
        proc, remote, log = self._run(main, tmp_path)
        assert proc.returncode == 0, proc.stdout + proc.stderr
        assert "win_watch sl-gates-" in remote and " /srv/sl-gates 16 4 YuanShen.exe GenshinImpact.exe" in remote, remote
        assert "--tmpfs /root:rw,exec,size=4g --tmpfs /tmp:rw,exec,size=4g" in remote and "--memory 24g" in remote, remote
        assert "DATABASE_URL='postgres://sl:pcpw@sl-pg-test:5432/soulledger'" in remote, "the PC's own database"
        # A gate takes the whole PC: both its locks (2026-11-20: two --tests runs may share it, a gate may not).
        assert "flock -n 9 || { echo" in remote and "flock -n 8 || { echo" in remote, remote
        assert remote.rstrip().endswith("8>/srv/sl-gates/run.2.lock 9>/srv/sl-gates/run.lock"), remote
        assert "; win_probe whole /srv/sl-gates " in (tmp_path / "probe").read_text()
        assert 'kill $W 2>/dev/null; docker rm -f' in remote, "the watcher outlives the run"

    def test_e2e_goes_to_the_pc_only_when_unraids_e2e_lock_is_held_and_shares_the_gate_lock_there(self, checkouts, tmp_path):
        main, _ = checkouts
        proc, remote, log = self._run(main, tmp_path, "--e2e")
        assert proc.returncode == 0, proc.stdout + proc.stderr
        assert "flock -n /srv/appdata/sl-gates/e2e.lock true" in log, log
        assert "slot: fake-win (fake-host e2e.lock busy, win idle)" in proc.stdout, proc.stdout
        assert "win_watch sl-e2e-" in remote and "sl-gates-e2e:2" in remote, remote
        assert remote.rstrip().endswith("8>/srv/sl-gates/run.2.lock 9>/srv/sl-gates/run.lock"), "E2E on the PC must take both gate locks"
        assert "flock -n 8 || { echo" in remote, remote

    def test_two_test_runs_share_the_pc_each_at_half_and_one_lock(self, checkouts, tmp_path):
        """2026-11-20 (user decision): a --tests run on the PC asks for one free lock, takes either, and runs at
        8 CPUs / 12g. Mutation: route --tests as `gate` → probe asks for `whole` and the run is 16 / 24g, red."""
        main, _ = checkouts
        proc, remote, log = self._run(main, tmp_path, "--tests", "tests/a.py")
        assert proc.returncode == 0, proc.stdout + proc.stderr
        assert "; win_probe one /srv/sl-gates " in (tmp_path / "probe").read_text()
        assert "{ flock -n 9 && S=1; } || { flock -n 8 && S=2; } ||" in remote, remote
        assert "--cpus 8 " in remote and "--memory 12g" in remote and "--memory 24g" not in remote, remote

    @staticmethod
    def _definitions(*names: str) -> str:
        text = REMOTE.read_text(encoding="utf-8")
        out = []
        for n in names:
            m = re.search(rf"^{n}\(\) \{{\n.*?^\}}\n", text, re.M | re.S)
            assert m, f"no {n} in gates-remote.sh"
            out.append(m.group(0))
        return "".join(out)

    def test_a_game_lowers_the_run_and_its_end_restores_it(self, tmp_path):
        """win_watch with a fake docker: pass 1 sees the game (the flag file), pass 2 no game, pass 3 the container
        is gone. Mutation: drop the `docker update --cpus "$lo"` → red; drop the restore branch → red."""
        b = tmp_path / "bin"
        b.mkdir()
        log = tmp_path / "log"
        (b / "docker").write_text(
            "#!/bin/bash\n"
            f'echo "docker $*" >> "{log}"\n'
            f'case "$1" in inspect) [ "$(cat "{tmp_path}/n" 2>/dev/null || echo 0)" -lt 2 ]; exit ;;\n'
            '  top) printf "PID\\n101\\n102\\n" ;; esac\n')
        (b / "renice").write_text(f'#!/bin/bash\necho "renice $*" >> "{log}"\n')
        (b / "sleep").write_text(
            "#!/bin/bash\n"
            f'n=$(( $(cat "{tmp_path}/n" 2>/dev/null || echo 0) + 1 )); echo $n > "{tmp_path}/n"\n'
            f'rm -f "{tmp_path}/game-running"\n')
        for f in b.iterdir():
            f.chmod(0o755)
        (b / "tasklist.exe").write_text('#!/bin/bash\necho \'"svchost.exe","1","Services","0","8 K"\'\n')
        (b / "timeout").write_text('#!/bin/bash\nshift; exec "$@"\n')
        for f in b.iterdir():
            f.chmod(0o755)
        short = Path(tempfile.mkdtemp(dir="/tmp"))  # a socket path is limited to ~104 bytes; tmp_path is longer
        sock = socket.socket(socket.AF_UNIX)
        sock.bind(str(short / "i"))  # stands in for /run/WSL/<n>_interop
        (tmp_path / "game-running").touch()
        script = self._definitions("win_exe", "win_game", "win_watch") + f"win_watch sl-gates-x {tmp_path} 16 4 YuanShen.exe\n"
        env = _clean_env(WSL_INTEROP=str(short / "i"), WIN_TASKLIST=str(b / "tasklist.exe"))
        env["PATH"] = f"{b}:{env['PATH']}"
        proc = subprocess.run(["bash", "-c", script], env=env, capture_output=True, text=True, timeout=60)
        sock.close()
        shutil.rmtree(short)
        assert proc.returncode == 0, proc.stdout + proc.stderr
        calls = [c for c in log.read_text().splitlines() if not c.startswith(("docker inspect", "docker top"))]
        assert calls == ["renice -n 19 -p 101 102", "docker update --cpus 4 sl-gates-x",
                         "renice -n 0 -p 101 102", "docker update --cpus 16 sl-gates-x"], calls
        assert "docker stop" not in log.read_text() and "docker kill" not in log.read_text(), "a game must never stop the run"
        assert "drops to nice 19 and 4 CPUs" in proc.stdout and "back to 16 CPUs" in proc.stdout, proc.stdout

    def test_the_probe_says_why_the_pc_is_not_idle(self, tmp_path):
        """Mutation: drop the lock check from win_probe → the second case prints the game line instead, red."""
        b = tmp_path / "bin"
        b.mkdir()
        (b / "docker").write_text("#!/bin/bash\nexit 0\n")
        # Which lock: the file on fd 9 (each probe opens its lock there); `held` holds both, `held-run.lock` one.
        (b / "flock").write_text(f'#!/bin/bash\n[ -e "{tmp_path}/held" ] && exit 1\n'
                                 f'[ -e "{tmp_path}/held-$(basename "$(readlink /proc/$$/fd/9 2>/dev/null)")" ] && exit 1; exit 0\n')
        for f in b.iterdir():
            f.chmod(0o755)
        script = self._definitions("win_exe", "win_game", "win_probe") + f'win_probe "$WANT" {tmp_path} img YuanShen.exe\n'
        env = _clean_env()
        env["PATH"] = f"{b}:{env['PATH']}"
        def probe(want="whole"):
            return subprocess.run(["bash", "-c", script], env={**env, "WANT": want}, capture_output=True, text=True,
                                  timeout=60).stdout.strip()
        (tmp_path / "game-running").touch()
        assert probe() == "game: game-running flag"
        (tmp_path / "held").touch()
        assert probe() == "already running a job of ours"
        assert probe("one") == "already running two jobs of ours"
        (tmp_path / "held").unlink()
        if Path("/proc/self/fd").exists():  # the fake flock reads which lock from /proc (Linux, the gate hosts)
            (tmp_path / "held-run.lock").touch()  # one --tests run there: a gate may not come, a second --tests may
            assert probe() == "already running a job of ours"
            assert probe("one") == "game: game-running flag"
            (tmp_path / "held-run.lock").unlink()
        (tmp_path / "game-running").unlink()
        # No Windows to ask (this machine, or interop gone): never idle.
        assert probe() == "game: cannot ask Windows"


class TestUnusedRemoteTreesAreDeleted:
    """2026-11-13 (test review 3.5): every checkout left up to four synced trees on the remote machine, each
    with its own node_modules, and nothing removed them. A delegated gate run deletes those no run has used
    for GATES_REMOTE_PRUNE_DAYS (14) days. remote_prune runs in the remote host's shell; here its text is run
    against a directory of this machine, with a `docker` that reports what is mounted."""

    DAY = 86400

    @staticmethod
    def _function() -> str:
        m = re.search(r"^remote_prune\(\) \{.*?^\}\n", REMOTE.read_text(encoding="utf-8"), re.M | re.S)
        assert m, "no remote_prune in gates-remote.sh"
        return m.group(0)

    def _tree(self, rdir: Path, rel: str, used_days_ago: float | None) -> Path:
        t = rdir / rel
        (t / "node_modules").mkdir(parents=True)
        (t / "node_modules" / "x.js").write_text("x")
        if used_days_ago is not None:
            mark = t / ".sl-last-use"
            mark.write_text("")
            when = time.time() - used_days_ago * self.DAY
            os.utime(mark, (when, when))
        return t

    TREE_KB = 400_000  # what the stand-in `df` counts for each synced tree

    def _prune(self, tmp_path, rdir, keep, days="14", dry="0", mounted=(), docker_ok=True, disk_kb=None):
        want = "1100000" if disk_kb is not None else "0"  # KB free the run needs (the default is 3 GB)
        b = tmp_path / "bin"
        b.mkdir(exist_ok=True)
        # A stand-in `df -Pk`: a disk of `disk_kb` on which every synced tree takes TREE_KB, so it frees up as
        # trees are deleted. Without disk_kb the disk is huge (the days rule alone is under test).
        total = disk_kb if disk_kb is not None else 10**12
        (b / "df").write_text(
            "#!/bin/bash\n"
            f'n=$(ls -d "{rdir}"/work/*/ "{rdir}"/android/work/*/ 2>/dev/null | wc -l)\n'
            f'echo "Filesystem 1024-blocks Used Available Capacity Mounted"\n'
            f'echo "tmpfs {total} x $(( {total} - n * {self.TREE_KB} )) 99% /"\n')
        (b / "df").chmod(0o755)
        (b / "docker").write_text(
            "#!/bin/bash\n"
            + ("" if docker_ok else "exit 1\n")
            + 'case "$1" in ps) echo c1 ;; inspect) printf "%s\\n" /somewhere/else '
            + " ".join(f"'{m}'" for m in mounted) + " ;; esac\n")
        (b / "docker").chmod(0o755)
        env = _clean_env()
        env["PATH"] = f"{b}:{env['PATH']}"
        return subprocess.run(["bash", "-c", f'{self._function()}remote_prune "$@"', "prune", str(rdir), str(keep), days, dry, want],
                              env=env, capture_output=True, text=True, timeout=60)

    def _full_host(self, tmp_path):
        """Four trees on a 2 GB stand-in disk: 1.6 GB used, 0.5 GB free; the run needs 1 GB + its own tree."""
        rdir = tmp_path / "sl-gates"
        trees = {
            "oldest": self._tree(rdir, "work/Oldest-1", 5),
            "old": self._tree(rdir, "work/Old-2", 4),
            "newer": self._tree(rdir, "android/work/Newer-3", 2),
            "mine": self._tree(rdir, "work/Mine-4", 100),  # the run's own tree, the oldest mark of all
        }
        return rdir, trees

    def test_a_full_host_deletes_its_least_recently_used_trees_until_there_is_room(self, tmp_path):
        rdir, t = self._full_host(tmp_path)
        proc = self._prune(tmp_path, rdir, t["mine"], disk_kb=2_097_152)  # all within 14 days: the space rule acts
        assert proc.returncode == 0, proc.stdout + proc.stderr
        assert not t["oldest"].exists() and not t["old"].exists(), proc.stdout
        assert t["newer"].is_dir() and t["mine"].is_dir(), "stopped at the first fit, and left this run's tree\n" + proc.stdout
        assert f"(prune: deleted {t['oldest']} — only " in proc.stdout and "MB needed)" in proc.stdout, proc.stdout

    def test_a_roomy_host_deletes_nothing_inside_the_period(self, tmp_path):
        rdir, t = self._full_host(tmp_path)
        proc = self._prune(tmp_path, rdir, t["mine"], disk_kb=100_000_000)
        assert proc.returncode == 0 and all(p.is_dir() for p in t.values()), proc.stdout

    def test_a_full_host_never_deletes_a_tree_a_container_mounts(self, tmp_path):
        rdir, t = self._full_host(tmp_path)
        proc = self._prune(tmp_path, rdir, t["mine"], mounted=[t["oldest"]], disk_kb=2_097_152)
        assert proc.returncode == 0, proc.stdout
        assert t["oldest"].is_dir() and not t["old"].exists() and not t["newer"].exists(), proc.stdout

    def test_a_full_host_never_deletes_the_tree_this_run_is_about_to_use(self, tmp_path):
        rdir, t = self._full_host(tmp_path)
        proc = self._prune(tmp_path, rdir, t["mine"], disk_kb=800_000)  # not even one tree's room is left to make
        assert proc.returncode == 1 and t["mine"].is_dir(), proc.stdout
        assert not t["oldest"].exists() and not t["old"].exists() and not t["newer"].exists(), proc.stdout

    def test_a_host_that_cannot_make_room_refuses_instead_of_failing_mid_install(self, tmp_path):
        rdir, t = self._full_host(tmp_path)
        proc = self._prune(tmp_path, rdir, t["mine"], mounted=[t["oldest"], t["old"], t["newer"]], disk_kb=2_097_152)
        assert proc.returncode == 1 and all(p.is_dir() for p in t.values()), proc.stdout
        assert "(prune: REFUSED — " in proc.stdout and "MB needed" in proc.stdout, proc.stdout
        # Unknown mounts: nothing may go, and it still says why it refuses.
        proc = self._prune(tmp_path, rdir, t["mine"], docker_ok=False, disk_kb=2_097_152)
        assert proc.returncode == 1 and all(p.is_dir() for p in t.values()) and "what is mounted is unknown" in proc.stdout, proc.stdout

    def test_only_a_tree_no_run_has_used_for_the_period_is_deleted(self, tmp_path):
        rdir = tmp_path / "sl-gates"
        old = self._tree(rdir, "work/Old-1", 15)
        old_e2e = self._tree(rdir, "work/Old-1-e2e", 30)
        old_android = self._tree(rdir, "android/work/Old-1", 20)
        recent = self._tree(rdir, "work/Recent-2", 13)
        mine = self._tree(rdir, "work/Mine-3", 40)          # this run's own tree, however old its mark
        mounted = self._tree(rdir, "android/work/Metro-4", 60)  # a Metro left up for two months
        unmarked = self._tree(rdir, "work/Unmarked-5", None)    # from before the rule
        (rdir / "tmp" / "Old-1").mkdir(parents=True)            # not a synced tree: never looked at
        (rdir / "work" / "a-file").write_text("")
        proc = self._prune(tmp_path, rdir, mine, mounted=[mounted])
        assert proc.returncode == 0, proc.stdout + proc.stderr
        assert not old.exists() and not old_e2e.exists() and not old_android.exists(), proc.stdout
        for kept in (recent, mine, mounted, unmarked):
            assert (kept / "node_modules" / "x.js").is_file(), f"{kept} was deleted\n{proc.stdout}"
        assert (rdir / "tmp" / "Old-1").is_dir() and (rdir / "work" / "a-file").is_file()
        # It says what it did, tree by tree.
        for gone in (old, old_e2e, old_android):
            assert f"(prune: deleted {gone} — no run for 14 days)" in proc.stdout, proc.stdout
        assert f"(prune: kept {mounted} — a container mounts it)" in proc.stdout, proc.stdout
        assert f"(prune: {unmarked} had no last-use mark — marked now" in proc.stdout, proc.stdout
        assert "(prune: 1 other synced trees used within 14 days kept" in proc.stdout, proc.stdout
        # The unmarked tree's period starts now.
        assert time.time() - (unmarked / ".sl-last-use").stat().st_mtime < 60

    def test_a_dry_run_deletes_nothing_and_says_what_it_would(self, tmp_path):
        rdir = tmp_path / "sl-gates"
        old = self._tree(rdir, "work/Old-1", 15)
        proc = self._prune(tmp_path, rdir, rdir / "work" / "Mine", dry="1")
        assert old.is_dir() and f"(prune: would delete {old} " in proc.stdout and "deleted /" not in proc.stdout, proc.stdout

    def test_zero_days_turns_it_off_and_another_period_is_honoured(self, tmp_path):
        rdir = tmp_path / "sl-gates"
        old = self._tree(rdir, "work/Old-1", 15)
        proc = self._prune(tmp_path, rdir, rdir / "work" / "Mine", days="0")
        assert old.is_dir() and proc.stdout == "", proc.stdout
        assert self._prune(tmp_path, rdir, rdir / "work" / "Mine", days="30").returncode == 0 and old.is_dir()
        self._prune(tmp_path, rdir, rdir / "work" / "Mine", days="10")
        assert not old.exists()

    def test_when_docker_cannot_say_what_is_mounted_nothing_is_deleted(self, tmp_path):
        rdir = tmp_path / "sl-gates"
        old = self._tree(rdir, "work/Old-1", 15)
        proc = self._prune(tmp_path, rdir, rdir / "work" / "Mine", docker_ok=False)
        assert old.is_dir() and "nothing deleted" in proc.stdout, proc.stdout

    def test_a_symlink_is_not_followed_and_a_relative_root_is_refused(self, tmp_path):
        rdir = tmp_path / "sl-gates"
        target = self._tree(tmp_path, "elsewhere", 100)
        (rdir / "work").mkdir(parents=True)
        (rdir / "work" / "Link-1").symlink_to(target)
        self._prune(tmp_path, rdir, rdir / "work" / "Mine")
        assert (target / "node_modules" / "x.js").is_file() and (rdir / "work" / "Link-1").is_symlink()
        old = self._tree(rdir, "work/Old-1", 15)
        proc = subprocess.run(["bash", "-c", f'{self._function()}cd "$1" && remote_prune . "$1/work/Mine" 14 0', "prune", str(rdir)],
                              env=_clean_env(), capture_output=True, text=True, timeout=60)
        assert old.is_dir() and "not an absolute path" in proc.stdout, proc.stdout

    # ── the wiring: who marks a tree as used, and where the pruning runs ──

    @staticmethod
    def _remote_bin(tmp_path: Path) -> Path:
        """ssh that records every command it is given, one per `<<<` block; rsync that does nothing."""
        b = tmp_path / "bin"
        b.mkdir(exist_ok=True)
        (b / "ssh").write_text(
            f'#!/bin/bash\nprintf "<<<%s\\n" "$*" >> "{tmp_path}/ssh-calls"\n'
            'case "$*" in *"cat > "*) cat >/dev/null ;; esac\nexit 0\n')
        (b / "rsync").write_text("#!/bin/bash\ncat >/dev/null\nexit 0\n")
        (b / "adb").write_text("#!/bin/bash\nexit 0\n")
        for f in b.iterdir():
            f.chmod(0o755)
        return b

    def _gates(self, main: Path, tmp_path: Path, *args: str, **extra):
        env = _clean_env(GATES_REMOTE="fake-host", GATES_REMOTE_DB_URL="postgres://sl:x@sl-pg-test:5432/s",
                         GATES_STAMP_FILE=str(tmp_path / "passed"), PREPUSH_CHANGED="backend/apps/souls/views.py", **extra)
        env["PATH"] = f"{self._remote_bin(tmp_path)}:{env['PATH']}"
        calls = tmp_path / "ssh-calls"
        calls.unlink(missing_ok=True)
        proc = subprocess.run(["bash", str(main / "scripts" / "run-gates.sh"), *args], cwd=main, env=env,
                              capture_output=True, text=True, timeout=120)
        return proc, (calls.read_text().split("<<<")[1:] if calls.exists() else [])

    def test_a_gate_run_marks_its_tree_then_prunes_under_the_lock_before_it_starts(self, checkouts, tmp_path):
        main, _ = checkouts
        proc, calls = self._gates(main, tmp_path, "--prepush")
        assert proc.returncode == 0, proc.stdout + proc.stderr
        tree = re.search(r"-v (/srv/appdata/sl-gates/work/\S+):/app", calls[-1]).group(1)
        # Marked in the first call, before the rsync: a tree being synced into is never an old one.
        assert f"mkdir -p {tree} && touch {tree}/.sl-last-use" in calls[0], calls[0]
        run = calls[-1]
        assert self._function().split("{", 1)[0].strip() == "remote_prune()" and "remote_prune () " in run, run
        call = f"; ( flock 7; remote_prune /srv/appdata/sl-gates {tree} 14 0 3145728 ) 7>/srv/appdata/sl-gates/prune.lock || exit 75; docker run"
        assert call in run and run.index("done; } || exit 1;") < run.index(call) < run.index(") 8>/srv/appdata/sl-gates/run.2.lock 9>/srv/appdata/sl-gates/run.lock"), run
        # What reached the remote shell is the function this file tests, and it parses.
        sent = run[run.index("remote_prune () "):run.index(call)]
        assert "docker ps -aq" in sent and ".sl-last-use" in sent and "rm -rf -- " in sent, sent
        assert subprocess.run(["bash", "-n", "-c", sent], capture_output=True, text=True).returncode == 0

    def test_the_period_and_the_dry_run_are_handed_over_and_a_bad_period_is_refused(self, checkouts, tmp_path):
        main, _ = checkouts
        _, calls = self._gates(main, tmp_path, "--prepush", GATES_REMOTE_PRUNE_DAYS="0", GATES_REMOTE_PRUNE_DRY="1")
        assert re.search(r"; remote_prune \S+ \S+ 0 1 \d+ \) 7>\S+/prune\.lock \|\| exit 75; docker run", calls[-1]), calls[-1]
        proc, calls = self._gates(main, tmp_path, "--prepush", GATES_REMOTE_PRUNE_DAYS="1; rm -rf /")
        assert proc.returncode == 2 and "is not a number of days" in proc.stdout and not calls, proc.stdout

    def test_e2e_the_demo_and_the_android_tree_are_marked_before_they_are_synced(self, checkouts, tmp_path):
        main, _ = checkouts
        _, calls = self._gates(main, tmp_path, "--e2e")
        assert re.search(r"mkdir -p (/srv/appdata/sl-gates/work/\S+-e2e) && touch \1/\.sl-last-use", calls[0]), calls[0]
        for name in ("demo-remote.sh", "mobile-remote.sh"):
            (main / "scripts" / name).write_text((GENERATOR.parent / name).read_text(encoding="utf-8"))
        (main / ".prepush.env").write_text("GATES_REMOTE=fake-host\nGATES_REMOTE_DB_URL=postgres://sl:x@sl-pg-test:5432/s\n")
        env = _clean_env()
        env["PATH"] = f"{self._remote_bin(tmp_path)}:{env['PATH']}"
        (tmp_path / "ssh-calls").unlink()
        subprocess.run(["bash", str(main / "scripts" / "demo-remote.sh"), "scripts/demo-serve-inner.sh"], cwd=main, env=env,
                       capture_output=True, text=True, timeout=120)
        calls = (tmp_path / "ssh-calls").read_text().split("<<<")[1:]
        assert re.search(r"mkdir -p (/srv/appdata/sl-gates/work/demo-\w+) \S+ && touch \1/\.sl-last-use", calls[0]), calls[0]
        (tmp_path / "ssh-calls").unlink()
        subprocess.run(["bash", str(main / "scripts" / "mobile-remote.sh"), "mobile", "metro", "sync"], cwd=main, env=env,
                       capture_output=True, text=True, timeout=120)
        calls = (tmp_path / "ssh-calls").read_text()
        assert re.search(r"mkdir -p (/srv/appdata/sl-gates/android/work/\S+) .* && touch \1/\.sl-last-use", calls), calls


class TestBrowserSuitesRecordAPass:
    """A green E2E / demo E2E run on a clean checkout is recorded, like the gates' passes (2026-11-12, user
    decision): E2E by tree + projects, the demo by tree. The same request again prints "already passed"."""

    e2e = TestEndToEndOnAnotherMachine()
    limits = TestRemoteTimeLimits()

    def _e2e(self, main, tmp_path, *args, **env):
        (tmp_path / "remote-run").unlink(missing_ok=True)
        return self.e2e._run(main, tmp_path, *args, GATES_STAMP_FILE=str(tmp_path / "passed"), **env)

    def test_the_same_tree_and_projects_do_not_run_again(self, checkouts, tmp_path):
        main, _ = checkouts
        first = self._e2e(main, tmp_path, "--e2e=mobile-chrome,chromium")
        assert first.returncode == 0 and "recorded an E2E pass" in first.stdout, first.stdout
        tree = subprocess.run(["git", "rev-parse", "HEAD^{tree}"], cwd=main, env=_clean_env(),
                              capture_output=True, text=True, check=True).stdout.strip()
        assert (tmp_path / "passed-e2e").read_text().startswith(f"{tree}\tchromium,mobile-chrome\t")
        for again in ("--e2e=chromium,mobile-chrome", "--e2e"):  # the same set, and a subset of it
            proc = self._e2e(main, tmp_path, again)
            assert proc.returncode == 0 and "already passed" in proc.stdout, proc.stdout
            assert not (tmp_path / "remote-run").exists(), "E2E ran for a tree and projects that passed"

    def test_another_project_or_force_runs(self, checkouts, tmp_path):
        main, _ = checkouts
        self._e2e(main, tmp_path, "--e2e")
        assert "already passed" not in self._e2e(main, tmp_path, "--e2e=chromium,firefox").stdout
        assert (tmp_path / "remote-run").exists()
        assert "already passed" not in self._e2e(main, tmp_path, "--e2e", FORCE="1").stdout
        assert (tmp_path / "remote-run").exists()

    def test_a_red_run_or_a_dirty_checkout_records_nothing(self, checkouts, tmp_path):
        main, _ = checkouts
        self._e2e(main, tmp_path, "--e2e", remote_status=1)
        assert not (tmp_path / "passed-e2e").exists()
        (main / "frontend").mkdir()
        (main / "frontend" / "x.ts").write_text("export {};\n")
        proc = self._e2e(main, tmp_path, "--e2e")
        assert proc.returncode == 0 and "not recording this E2E pass" in proc.stdout, proc.stdout
        assert not (tmp_path / "passed-e2e").exists()

    def test_the_demo_e2e_records_its_tree(self, checkouts, tmp_path):
        main, _ = checkouts
        (main / "scripts" / "demo-remote.sh").write_text(
            (GENERATOR.parent / "demo-remote.sh").read_text(encoding="utf-8"))
        _git(main, "add", "-A")
        _git(main, "commit", "-q", "-m", "demo")
        env = {"GATES_STAMP_FILE": str(tmp_path / "passed")}
        first = self.limits._demo(main, tmp_path, "scripts/demo-e2e-inner.sh", **env)
        assert first.returncode == 0 and "recorded a demo E2E pass" in first.stdout, first.stdout + first.stderr
        (tmp_path / "remote-run").unlink()
        again = self.limits._demo(main, tmp_path, "scripts/demo-e2e-inner.sh", **env)
        assert "already passed" in again.stdout and not (tmp_path / "remote-run").exists(), again.stdout
        forced = self.limits._demo(main, tmp_path, "scripts/demo-e2e-inner.sh", FORCE="1", **env)
        assert "already passed" not in forced.stdout and (tmp_path / "remote-run").exists()
        # A recording is not the demo E2E, and is never recorded as one.
        (tmp_path / "passed-demo").unlink()
        self.limits._demo(main, tmp_path, "scripts/demo-record-inner.sh", **env)
        assert not (tmp_path / "passed-demo").exists()


class TestBrowserSuitesSkipAChangeTheyCannotSee:
    """`--e2e=auto` / `demo-remote.sh --auto` (2026-11-12, user decision): no browser run for a change that
    cannot reach the frontend build; an explicit project list always runs."""

    e2e = TestEndToEndOnAnotherMachine()
    limits = TestRemoteTimeLimits()

    def _auto(self, main, tmp_path, changed, *args):
        (tmp_path / "remote-run").unlink(missing_ok=True)
        return self.e2e._run(main, tmp_path, *(args or ("--e2e=auto",)), PREPUSH_CHANGED="\n".join(changed))

    @pytest.mark.parametrize("changed", [
        ["backend/apps/souls/views.py"], ["docs/ARCHITECTURE.md"], ["README.md"], ["mobile/src/navigation.tsx"],
        [".github/workflows/ci.yml", "backend/tests/test_x.py"], ["scripts/demo-record.sh"],
        # 2026-11-13: under frontend/ or packages/core/, and still nothing a browser loads
        ["frontend/src/__tests__/SoulPage.test.tsx", "frontend/src/__tests__/support/mocks.ts"],
        ["frontend/app/souls/page.test.tsx"], ["packages/core/src/api/__tests__/client.test.ts"],
        ["packages/core/src/validation.test.ts"], ["frontend/README.md", "packages/core/README.md"],
        ["frontend/jest.config.js", "frontend/jest.setup.js", "frontend/jest.always-run.txt"],
        ["frontend/eslint.config.mjs", "frontend/eslint.design-guard-baseline.json"],
        ["packages/core/vitest.config.ts", "packages/core/eslint.config.mjs"],
        # the demo's own specs and recordings: playwright.config.ts ignores **/demo/**, the demo E2E has them
        ["frontend/e2e/demo/pages.spec.ts"], ["frontend/demo/data/judge.zh.json"],
    ])
    def test_a_change_the_browsers_cannot_see_runs_nothing(self, checkouts, tmp_path, changed):
        main, _ = checkouts
        proc = self._auto(main, tmp_path, changed)
        assert proc.returncode == 0 and "not running E2E" in proc.stdout, proc.stdout
        assert not (tmp_path / "remote-run").exists()

    @pytest.mark.parametrize("changed", [
        ["frontend/app/page.tsx"], ["frontend/e2e/home.spec.ts"], ["frontend/playwright.config.ts"],
        ["packages/core/src/index.ts"], ["package-lock.json"], [".nvmrc"],
        ["scripts/e2e-report.py"], ["scripts/run-gates.sh"],
        # 2026-11-13: the exclusions are those files, not their neighbours
        ["frontend/src/__tests__/SoulPage.test.tsx", "frontend/e2e/fixtures.ts"], ["frontend/next.config.js"],
        ["frontend/tsconfig.json"], ["frontend/demo/tour.ts"], ["frontend/src/testing.ts"],
        ["packages/core/messages/en.json"], ["packages/core/package.json"],
        ["tsconfig.base.json"],  # a root-level file nobody listed: fail closed
        ["backend/apps/souls/views.py", "frontend/app/globals.css"],  # one is enough
    ])
    def test_a_change_they_can_see_runs_chromium_and_mobile_chrome(self, checkouts, tmp_path, changed):
        main, _ = checkouts
        proc = self._auto(main, tmp_path, changed)
        assert proc.returncode == 0, proc.stdout + proc.stderr
        assert "PROJECTS='chromium,mobile-chrome'" in (tmp_path / "remote-run").read_text()

    def test_an_explicit_project_runs_whatever_changed(self, checkouts, tmp_path):
        main, _ = checkouts
        self._auto(main, tmp_path, ["backend/apps/souls/views.py"], "--e2e")
        assert "PROJECTS='chromium'" in (tmp_path / "remote-run").read_text()

    def _demo_auto(self, main, tmp_path, path: str, *args):
        (main / "scripts" / "demo-remote.sh").write_text(
            (GENERATOR.parent / "demo-remote.sh").read_text(encoding="utf-8"))
        _git(main, "add", "-A")
        _git(main, "commit", "-q", "-m", "demo")
        (main / path).parent.mkdir(parents=True, exist_ok=True)
        (main / path).write_text("x\n")
        _git(main, "add", "-A")
        _git(main, "commit", "-q", "-m", "change")
        (tmp_path / "remote-run").unlink(missing_ok=True)
        return self.limits._demo(main, tmp_path, "--auto", *(args or ("scripts/demo-e2e-inner.sh",)),
                                 DEMO_BASE="HEAD~1", GATES_STAMP_FILE=str(tmp_path / "passed"))

    def test_the_demo_skips_a_backend_change(self, checkouts, tmp_path):
        main, _ = checkouts
        proc = self._demo_auto(main, tmp_path, "backend/apps/x.py")
        assert proc.returncode == 0 and "not running the demo E2E" in proc.stdout, proc.stdout
        assert not (tmp_path / "remote-run").exists()

    def test_the_demo_runs_for_its_recordings(self, checkouts, tmp_path):
        main, _ = checkouts
        proc = self._demo_auto(main, tmp_path, "frontend/demo/data/judge.zh.json")
        assert proc.returncode == 0 and "running the demo E2E" in proc.stdout, proc.stdout
        assert "bash /app/scripts/demo-e2e-inner.sh" in (tmp_path / "remote-run").read_text()

    def test_the_demo_skips_a_unit_test(self, checkouts, tmp_path):
        main, _ = checkouts
        proc = self._demo_auto(main, tmp_path, "frontend/src/__tests__/SoulPage.test.tsx")
        assert proc.returncode == 0 and "not running the demo E2E" in proc.stdout, proc.stdout
        assert not (tmp_path / "remote-run").exists()

    def test_the_demo_runs_for_its_own_specs(self, checkouts, tmp_path):
        main, _ = checkouts
        proc = self._demo_auto(main, tmp_path, "frontend/e2e/demo/pages.spec.ts")
        assert proc.returncode == 0 and "running the demo E2E" in proc.stdout, proc.stdout
        assert (tmp_path / "remote-run").exists()

    def test_auto_is_only_for_the_demo_e2e(self, checkouts, tmp_path):
        main, _ = checkouts
        proc = self._demo_auto(main, tmp_path, "frontend/x.ts", "scripts/demo-record-inner.sh")
        assert proc.returncode == 2 and not (tmp_path / "remote-run").exists(), proc.stdout


# ── 2026-10-30 gate speed-ups (user decision): deps hashes, jest cache, two sides at once, e2e report ──


class TestTheRemoteDependencyHashes:
    """B3: node_modules and backend/.venv are reinstalled on the gate box by two hashes decided apart, and
    the venv is synced, never deleted. The hashes reach the container as SL_DEPS_JS / SL_DEPS_PY."""

    def _hashes(self, repo, tmp_path):
        proc = TestTheWholeRunOnAnotherMachine()._run(repo, tmp_path)
        assert proc.returncode == 0, proc.stdout + proc.stderr
        remote = (tmp_path / "remote-run").read_text()
        return re.search(r"SL_DEPS_JS=(\w+)", remote).group(1), re.search(r"SL_DEPS_PY=(\w+)", remote).group(1)

    def _write(self, repo, rel, text):
        (repo / rel).parent.mkdir(parents=True, exist_ok=True)
        (repo / rel).write_text(text)
        _git(repo, "add", "-A")

    def test_each_hash_moves_only_with_its_own_inputs(self, checkouts, tmp_path):
        main, _ = checkouts
        pkg = '{"name": "x", "version": "%s", "scripts": {"t": "%s"}, "dependencies": {"a": "%s"}}'
        self._write(main, "frontend/package.json", pkg % ("1.0.0", "jest", "1"))
        self._write(main, "backend/requirements.lock", "django==5.2\n")
        js, py = self._hashes(main, tmp_path)
        self._write(main, "frontend/package.json", pkg % ("1.0.1", "vitest", "1"))
        assert self._hashes(main, tmp_path) == (js, py), "a version or script change reinstalled something"
        self._write(main, "frontend/package.json", pkg % ("1.0.1", "vitest", "2"))
        js2, py2 = self._hashes(main, tmp_path)
        assert js2 != js and py2 == py
        self._write(main, "backend/requirements.lock", "django==5.2.1\n")
        js3, py3 = self._hashes(main, tmp_path)
        assert js3 == js2 and py3 != py2

    def test_the_venv_is_synced_not_rebuilt(self, checkouts, tmp_path):
        """What the gate run and the E2E run send over ssh: both install the same way, and the command still
        parses (the dependency step is spliced into a single-quoted `bash -c`)."""
        main, _ = checkouts
        (tmp_path / "gates").mkdir()
        (tmp_path / "e2e").mkdir()
        assert TestTheWholeRunOnAnotherMachine()._run(main, tmp_path / "gates").returncode == 0
        TestEndToEndOnAnotherMachine()._run(main, tmp_path / "e2e", "--e2e")
        for run in ("gates", "e2e"):
            remote = (tmp_path / run / "remote-run").read_text()
            assert "rm -rf backend/.venv" not in remote, run
            assert ".sl-deps-js" in remote and ".sl-deps-py" in remote and "venv-extras.py" in remote, (run, remote)
            sent = remote.split(" fake-host ", 1)[1]
            parsed = subprocess.run(["bash", "-n", "-c", sent], capture_output=True, text=True)
            assert parsed.returncode == 0, (run, parsed.stderr)


class TestVenvExtras:
    """scripts/venv-extras.py: what the kept venv has that the requirement files no longer name."""

    def _mod(self):
        import importlib.util

        spec = importlib.util.spec_from_file_location("venv_extras", REPO_ROOT / "scripts" / "venv-extras.py")
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod

    def test_a_dropped_package_is_named_and_kept_ones_are_not(self, tmp_path):
        mod = self._mod()
        lock = tmp_path / "requirements.lock"
        lock.write_text("# comment\nDjango==5.2\nzope.interface==7 ; python_version>'3'\n    # via x\n-r other.txt\n")
        wanted = mod.required([lock])
        assert wanted == {"django", "zope-interface"}
        got = mod.extras(["Django", "zope_interface", "pip", "setuptools", "wheel", "Old_Package"], wanted)
        assert got == ["old-package"]


class TestTheJestCacheSurvivesTheNight:
    """B2: TMPDIR on the gate box is /sl-tmp, emptied daily; the cache lives in node_modules, which the
    rsync protects."""

    @pytest.mark.parametrize("config", ["frontend/jest.config.js", "mobile/jest.config.js",
                                        "mobile-officer/jest.config.js"])
    def test_cache_directory_is_under_node_modules(self, config):
        text = (REPO_ROOT / config).read_text(encoding="utf-8")
        assert re.search(r"cacheDirectory: ['\"]<rootDir>/node_modules/\.cache/jest['\"]", text), config

    def test_the_sync_keeps_node_modules(self, checkouts, tmp_path):
        """What the gate run's rsync is called with (the three syncs share remote_rsync, scripts/remote-common.sh)."""
        main, _ = checkouts
        b = TestTheWholeRunOnAnotherMachine()._bin(tmp_path)
        (b / "rsync").write_text(f'#!/bin/bash\nprintf "%s\\n" "$@" >> "{tmp_path}/rsync-args"\ncat >/dev/null\nexit 0\n')
        env = _clean_env(GATES_REMOTE="fake-host", GATES_REMOTE_DB_URL="postgres://sl:x@sl-pg-test:5432/s",
                         GATES_STAMP_FILE=str(tmp_path / "passed"), PREPUSH_CHANGED="backend/apps/souls/views.py")
        env["PATH"] = f"{b}:{env['PATH']}"
        proc = subprocess.run(["bash", str(main / "scripts" / "run-gates.sh"), "--prepush"], cwd=main, env=env,
                              capture_output=True, text=True, timeout=120)
        assert proc.returncode == 0, proc.stdout + proc.stderr
        args = (tmp_path / "rsync-args").read_text().splitlines()
        assert "--delete" in args and "--filter=P **/node_modules/" in args, args


class TestTwoSidesAtOnce:
    """B4: in the remote run the backend pytest and the JS runners run side by side; one side failing does
    not stop the other, and both exit codes are reported."""

    def _repo(self, checkouts, tmp_path):
        main, _ = checkouts
        (main / "mobile" / "src").mkdir(parents=True)
        (main / "mobile" / "src" / "r.test.ts").write_text(
            # reads what this push changes: a reader that stays inside its app no longer runs (2026-11-13)
            "import fs from 'fs'; fs.readFileSync('../../backend/x.py');\n")
        _git(main, "add", "-A")
        _git(main, "commit", "-q", "-m", "mobile reader")
        b = tmp_path / "bin"
        b.mkdir()
        # The JS side: slower than the backend, and leaves a mark when it ran to the end.
        (b / "npm").write_text(f"#!/bin/bash\nsleep 3\ntouch '{tmp_path}/js-finished'\necho 'Tests: 6 passed'\n")
        (b / "npm").chmod(0o755)
        py = tmp_path / "fake-python"
        py.write_text(
            "#!/bin/bash\n"
            'case "$1" in\n'
            "  manage.py) exit 0 ;;\n"
            f'  -m) if [ "$2" = pytest ]; then touch "{tmp_path}/pytest-started"; echo "1 failed"; exit 1; fi ;;\n'
            "esac\n"
            'exec python3 "$@"\n')
        py.chmod(0o755)
        return main, b, str(py)

    def _run(self, repo, b, py, remote):
        env = _clean_env(PREPUSH_CHANGED="backend/x.py", PYTHON_BIN=py, RUFF_BIN=shutil.which("true"),
                         DATABASE_URL="sqlite:///:memory:", REDIS_URL=os.environ.get("REDIS_URL", ""),
                         **({"GATES_IN_REMOTE": "1"} if remote else {}))
        env["PATH"] = f"{b}:{env['PATH']}"
        return subprocess.run(["bash", str(repo / "scripts" / "run-gates.sh"), "--prepush"], cwd=repo, env=env,
                              capture_output=True, text=True, timeout=120)

    def test_a_red_backend_does_not_stop_the_js_side(self, checkouts, tmp_path, fake_backend):
        repo, b, py = self._repo(checkouts, tmp_path)
        proc = self._run(repo, b, py, remote=True)
        assert proc.returncode != 0
        assert (tmp_path / "pytest-started").exists() and (tmp_path / "js-finished").exists(), proc.stdout
        assert "side by side" in proc.stdout, proc.stdout
        assert "backend exit 1, JS exit 0" in proc.stdout, proc.stdout
        assert "Tests: 6 passed" in proc.stdout, "the JS log was not printed"

    def test_here_it_stays_serial_and_a_red_side_does_not_stop_the_other(self, checkouts, tmp_path, fake_backend):
        """2026-11-15: so that each side can be recorded on its own here too (TestEachSideKeepsItsOwnLedger)."""
        repo, b, py = self._repo(checkouts, tmp_path)
        proc = self._run(repo, b, py, remote=False)
        assert proc.returncode != 0 and "pytest failed" in proc.stdout, proc.stdout
        assert "side by side" not in proc.stdout
        assert (tmp_path / "js-finished").exists(), "the serial run stopped at a red pytest:\n" + proc.stdout
        assert "backend exit 1, JS exit 0" in proc.stdout and "  backend: pytest failed" in proc.stdout, proc.stdout

    @pytest.mark.parametrize("env, cpus, mem, py, js", [
        # Two slots share the box (the default): each half-ish, workers = its CPUs split between the two sides.
        ({}, "10", "20g", "5", "5"),
        ({"GATES_REMOTE_SLOTS": "1"}, "12", "24g", "6", "6"),
        ({"GATES_REMOTE_CPUS": "3", "GATES_REMOTE_MEMORY": "4g", "GATES_REMOTE_PYTEST_WORKERS": "1",
          "GATES_REMOTE_JS_WORKERS": "2"}, "3", "4g", "1", "2"),
    ])
    def test_the_container_splits_its_cpus_between_the_sides(self, checkouts, tmp_path, env, cpus, mem, py, js):
        proc = TestTheWholeRunOnAnotherMachine()._run(checkouts[0], tmp_path, **env)
        assert proc.returncode == 0, proc.stdout + proc.stderr
        remote = (tmp_path / "remote-run").read_text()
        assert f" --cpus {cpus} --memory {mem} " in remote, remote
        assert f" -e JEST_WORKERS={js} -e VITEST_WORKERS={js} -e PYTEST_WORKERS={py} " in remote, remote


class TestTheE2eReport:
    """B5: scripts/e2e-report.py turns one multi-project Playwright JSON report into per-project lines."""

    def _report(self, tmp_path, report):
        import json

        path = tmp_path / "e2e.json"
        path.write_text(json.dumps(report))
        return subprocess.run([sys.executable, "-I", str(REPO_ROOT / "scripts" / "e2e-report.py"), str(path),
                               "chromium", "firefox", "mobile-chrome"], capture_output=True, text=True, timeout=60)

    def test_counts_and_names_per_project(self, tmp_path):
        def spec(title, *tests):
            return {"title": title, "tests": [{"projectName": p, "status": s} for p, s in tests]}

        report = {"suites": [{"title": "souls.spec.ts", "specs": [
            spec("lists souls", ("chromium", "expected"), ("firefox", "unexpected"), ("mobile-chrome", "flaky")),
        ], "suites": [{"title": "detail", "specs": [
            spec("opens one", ("chromium", "expected"), ("firefox", "expected"), ("mobile-chrome", "skipped")),
        ]}]}], "errors": []}
        proc = self._report(tmp_path, report)
        assert proc.returncode == 0, proc.stdout + proc.stderr
        out = proc.stdout
        assert "    chromium: 2 passed\n" in out, out
        assert "    firefox: 1 passed, 1 failed\n" in out, out
        assert "    mobile-chrome: 1 flaky, 1 skipped\n" in out, out
        assert "failed: [firefox] souls.spec.ts › lists souls" in out, out
        assert "flaky: [mobile-chrome] souls.spec.ts › lists souls" in out, out
        assert "[chromium] souls.spec.ts" not in out, "a passing test was named"

    def test_a_missing_report_or_a_run_error_is_exit_1(self, tmp_path):
        missing = subprocess.run([sys.executable, "-I", str(REPO_ROOT / "scripts" / "e2e-report.py"),
                                  str(tmp_path / "none.json")], capture_output=True, text=True, timeout=60)
        assert missing.returncode == 1 and "no readable" in missing.stdout
        proc = self._report(tmp_path, {"suites": [], "errors": [{"message": "Timed out waiting for webServer\nmore"}]})
        assert proc.returncode == 1 and "error: Timed out waiting for webServer" in proc.stdout, proc.stdout
        assert "chromium: no tests" in proc.stdout


# ── scripts/mobile-remote.sh: Metro follows the JS dependencies (2026-10-31, user decision) ─────────


class TestMobileRemoteMetroFollowsTheDependencies:
    """The dependency hash is gates-remote.sh's deps_hash_js (dependency fields + lockfile + image), and a Metro
    started under another hash is restarted by `metro sync` / `metro open` — on 2026-10-31 a dependency change
    followed by only `metro sync` bundled against a node_modules that was gone. ssh and rsync are fakes; the
    fake ssh answers `docker inspect` with the environment in `metro-env` (absent = no Metro running)."""

    def _repo(self, tmp_path):
        repo = tmp_path / "repo"
        (repo / "scripts").mkdir(parents=True)
        shutil.copy(REPO_ROOT / "scripts" / "mobile-remote.sh", repo / "scripts" / "mobile-remote.sh")
        shutil.copy(COMMON, repo / "scripts" / COMMON.name)
        (repo / "package-lock.json").write_text('{"lockfileVersion": 3}\n')
        self._pkg(repo, "1.0.0", "jest", "1")
        _git(repo, "init", "-q")
        _git(repo, "add", "-A")
        return repo

    def _pkg(self, repo, version, script, dep):
        (repo / "mobile").mkdir(exist_ok=True)
        (repo / "mobile" / "package.json").write_text(
            json.dumps({"name": "m", "version": version, "scripts": {"t": script}, "dependencies": {"a": dep}}))

    def _run(self, repo, tmp_path, *args, build_status=0, **extra):
        b = tmp_path / "bin"
        b.mkdir(exist_ok=True)
        log = tmp_path / "ssh.log"
        (b / "ssh").write_text(f'''#!/bin/bash
for a; do cmd="$a"; done
printf '%s\\n' "$cmd" >> {log}
case "$cmd" in *"docker inspect"*) [ -f {tmp_path}/metro-env ] && cat {tmp_path}/metro-env || exit 1 ;; esac
case "$cmd" in *"docker run --rm"*) exit {build_status} ;; esac
exit 0
''')
        (b / "rsync").write_text("#!/bin/bash\ncat >/dev/null\nexit 0\n")
        (b / "adb").write_text(f'#!/bin/bash\nprintf "%s\\n" "$*" >> {tmp_path}/adb.log\nexit 0\n')
        for f in b.iterdir():
            f.chmod(0o755)
        if log.exists():
            log.unlink()
        env = _clean_env(MOBILE_REMOTE="box", MOBILE_REMOTE_IP="gates-host.lan", **extra)
        env["PATH"] = f"{b}:{env['PATH']}"
        proc = subprocess.run(["bash", str(repo / "scripts" / "mobile-remote.sh"), "mobile", *args], cwd=repo,
                              env=env, capture_output=True, text=True, timeout=60)
        return proc, (log.read_text() if log.exists() else "")

    def _deps(self, repo, tmp_path):
        proc, log = self._run(repo, tmp_path, "metro", "start")
        assert proc.returncode == 0, proc.stdout + proc.stderr
        return re.search(r"-e SL_DEPS=(\w+)", log).group(1)

    def test_only_the_dependency_fields_move_the_hash(self, tmp_path):
        repo = self._repo(tmp_path)
        first = self._deps(repo, tmp_path)
        self._pkg(repo, "1.0.1", "vitest", "1")
        assert self._deps(repo, tmp_path) == first, "a version or script edit reinstalled node_modules"
        self._pkg(repo, "1.0.1", "vitest", "2")
        assert self._deps(repo, tmp_path) != first
        (repo / "package-lock.json").write_text('{"lockfileVersion": 3, "x": 1}\n')
        assert self._deps(repo, tmp_path) != first

    def test_sync_restarts_a_metro_started_under_other_dependencies(self, tmp_path):
        repo = self._repo(tmp_path)
        (tmp_path / "metro-env").write_text("PATH=/usr/bin\nSL_DEPS=0123456789abcdef\n")
        proc, log = self._run(repo, tmp_path, "metro", "sync")
        assert proc.returncode == 0, proc.stdout + proc.stderr
        assert "restarting it" in proc.stdout and "docker run -d" in log, proc.stdout + log

    def test_open_restarts_it_too(self, tmp_path):
        repo = self._repo(tmp_path)
        (tmp_path / "metro-env").write_text("SL_DEPS=0123456789abcdef\n")
        (repo / "mobile" / "app.json").write_text('{"expo": {"android": {"package": "x.y"}}}')
        proc, log = self._run(repo, tmp_path, "metro", "open")
        assert proc.returncode == 0, proc.stdout + proc.stderr
        assert "restarting it" in proc.stdout and "docker run -d" in log, proc.stdout + log

    def test_open_cold_starts_the_app_by_deep_link(self, tmp_path):
        """A launcher start left the Huawei on a black screen (2026-11-07): force-stop, then `am start` the
        dev-client link at this app's scheme and Metro port, after the force-stop."""
        repo = self._repo(tmp_path)
        (repo / "mobile" / "app.json").write_text('{"expo": {"android": {"package": "x.y"}}}')
        proc, _ = self._run(repo, tmp_path, "metro", "open")
        assert proc.returncode == 0, proc.stdout + proc.stderr
        calls = (tmp_path / "adb.log").read_text().splitlines()
        stop = next(i for i, c in enumerate(calls) if c.endswith("shell am force-stop x.y"))
        start = next(i for i, c in enumerate(calls) if "am start -a android.intent.action.VIEW" in c)
        assert stop < start, calls
        assert "soulledger://expo-development-client/?url=http%3A%2F%2Fgates-host.lan%3A8081" in calls[start], calls
        assert not any("monkey" in c for c in calls), calls

    def _build(self, tmp_path, **kw):
        proc, log = self._run(self._repo(tmp_path), tmp_path, "build", **kw)
        return proc, [line for line in log.split("\n( ") if "docker run --rm" in line]

    def test_the_build_is_locked_and_limited_like_the_gates(self, tmp_path):
        """2026-11-13: it was `flock <lock> docker run` — a dropped ssh released the lock under a build still
        running — and had no time limit. Now the subshell holds the lock until the container is removed, and
        `timeout` is the container's own command (30 minutes; MOBILE_REMOTE_TIMEOUT overrides)."""
        proc, (build,) = self._build(tmp_path, build_status=124)
        assert build.startswith("flock -n 9 || { echo ") and "; flock 9; } || exit 1; docker run --rm --init --name sl-android-mobile-" in build, build
        assert "sl-mobile-android:2 timeout -k 60 30m bash -c '" in build, build
        name = re.search(r"--name (sl-android-mobile-\S+)", build).group(1)
        assert build.rstrip().endswith(f"; rc=$?; docker rm -f {name} >/dev/null 2>&1; exit $rc ) 9>/srv/appdata/sl-gates/android/build.lock"), build[-300:]
        assert proc.returncode == 1 and "TIMED OUT" in proc.stdout and "MOBILE_REMOTE_TIMEOUT" in proc.stdout, proc.stdout

    def test_the_build_limit_can_be_overridden_but_not_with_anything(self, tmp_path):
        _, (build,) = self._build(tmp_path, build_status=124, MOBILE_REMOTE_TIMEOUT="45m")
        assert "timeout -k 60 45m bash -c" in build
        proc, builds = self._build(tmp_path / "second", MOBILE_REMOTE_TIMEOUT="5; reboot")
        assert proc.returncode == 2 and "is not a time limit" in proc.stdout and not builds, proc.stdout

    def test_an_unchanged_native_side_is_still_no_build(self, tmp_path):
        """The container's `exit 3` must come back through `timeout` and the locked subshell."""
        proc, _ = self._build(tmp_path, build_status=3)
        assert proc.returncode == 0 and "no build needed" in proc.stdout, proc.stdout

    def test_a_current_metro_and_no_metro_are_left_alone(self, tmp_path):
        repo = self._repo(tmp_path)
        deps = self._deps(repo, tmp_path)
        (tmp_path / "metro-env").write_text(f"SL_DEPS={deps}\n")
        proc, log = self._run(repo, tmp_path, "metro", "sync")
        assert proc.returncode == 0 and "docker inspect" in log, proc.stdout + proc.stderr
        assert "docker run" not in log and "restarting" not in proc.stdout, log
        (tmp_path / "metro-env").unlink()
        proc, log = self._run(repo, tmp_path, "metro", "sync")
        assert proc.returncode == 0, proc.stdout + proc.stderr
        assert "docker run" not in log and "restarting" not in proc.stdout, log


class TestAPassVouchesOnlyForTheTreeItTested:
    """2026-11-14: a run started on 4323bdd5f, a commit landed while it ran, and record_pass wrote the new HEAD's tree
    into the ledger — six files no test had seen became "passed". The tree is read when the run starts and a pass is
    recorded only if HEAD still has it."""

    def test_a_commit_landing_while_the_tests_run_is_not_recorded(self, checkouts, fake_backend, tmp_path):
        """pytest itself commits a change mid-run: the checkout is clean afterwards, but HEAD's tree is not the
        one tested, so neither side is recorded. Without the commit the same run records both (the control)."""
        main, _ = checkouts
        (main / "backend" / "x.py").write_text("X = 1\n")
        _git(main, "add", "-A")
        _git(main, "commit", "-q", "-m", "x")
        py = tmp_path / "committing-python"
        py.write_text(
            "#!/bin/bash\n"
            'if [ "$1 $2" = "-m pytest" ] && [ -n "${COMMIT_MID_RUN:-}" ]; then top=$(git rev-parse --show-toplevel); '
            'echo "Y = 1" > "$top/backend/y.py"; git -C "$top" add -A && git -C "$top" -c user.name=t -c user.email=t@t commit -q -m later; fi\n'
            f'exec "{fake_backend}" "$@"\n')
        py.chmod(0o755)
        env = TestASelectivePassIsNotRunAgain()._env(tmp_path / "passed", str(py), COMMIT_MID_RUN="1")
        run = subprocess.run(["bash", str(main / "scripts" / "run-gates.sh"), "--base", "HEAD~1"], cwd=main,
                             env=env, capture_output=True, text=True, timeout=120)
        assert run.returncode == 0, run.stdout + run.stderr
        assert "HEAD moved during the run" in run.stdout, run.stdout
        assert not (tmp_path / "passed-backend").exists() and not (tmp_path / "passed-js").exists(), run.stdout
        env.pop("COMMIT_MID_RUN")
        run = subprocess.run(["bash", str(main / "scripts" / "run-gates.sh"), "--base", "HEAD~1"], cwd=main,
                             env=env, capture_output=True, text=True, timeout=120)
        assert run.returncode == 0 and "recorded a selective pass (backend)" in run.stdout, run.stdout


class TestEachSideKeepsItsOwnLedger:
    """2026-11-15 (user decision): backend (ruff, makemigrations, pytest) and JS (tsc, eslint, vitest, jest)
    record their passes and pick their bases each on their own. r31/r34/r35 re-ran 20–40 minutes of a green
    backend because the JS side of the same run was red. origin/main = init; then backend/a.py, then backend/b.py."""

    def _repo(self, main: Path) -> dict[str, str]:
        _git(main, "update-ref", "refs/remotes/origin/main", "HEAD")
        sha = {"init": self._rev(main, "HEAD")}
        for name in ("a", "b"):
            (main / "backend" / f"{name}.py").write_text("X = 1\n")
            _git(main, "add", "-A")
            _git(main, "commit", "-q", "-m", name)
            sha[name] = self._rev(main, "HEAD")
        return sha

    @staticmethod
    def _rev(main: Path, rev: str) -> str:
        return subprocess.run(["git", "rev-parse", rev], cwd=main, env=_clean_env(),
                              capture_output=True, text=True, check=True).stdout.strip()

    def _classify(self, main: Path, tmp_path: Path, **extra) -> str:
        proc = subprocess.run(["bash", str(main / "scripts" / "run-gates.sh")], cwd=main,
                              env=_clean_env(GATES_STAMP_FILE=str(tmp_path / "passed"), PREPUSH_CLASSIFY_ONLY="1", **extra),
                              capture_output=True, text=True, timeout=60)
        assert proc.returncode == 0, proc.stdout + proc.stderr
        return proc.stdout

    def test_each_side_takes_its_own_base_and_says_why(self, checkouts, tmp_path):
        """Mutation: side_base reads only the whole-tree ledgers (drop "$STAMP-$1") → backend on the merge-base, red."""
        main, _ = checkouts
        sha = self._repo(main)
        (tmp_path / "passed-backend").write_text(f"{self._rev(main, sha['a'] + '^{tree}')}\t2026-11-15 09:00, x\tbackend/a.py\n")
        out = self._classify(main, tmp_path)
        assert f"backend base: {sha['a'][:7]} (last tree that passed, selective) — 1 commits since" in out, out
        assert f"js base: {sha['init'][:7]} (merge-base with origin/main; no pass recorded)" in out, out
        assert f"gates: backend {sha['a'][:7]}.., JS {sha['init'][:7]}..(working tree) — " in out, out
        # The backend decides from its own changes: backend/b.py only, so the round trips etc. follow that.
        assert "classify: core=0 frontend=0 backend=1" in out, out

    def test_a_backend_base_does_not_shrink_the_js_change_list(self, checkouts, tmp_path):
        """The JS side's readers of backend files follow the JS side's own (longer) change list.
        Mutation: compute CHANGED_JS from the backend's base → no reader, red."""
        main, _ = checkouts
        (main / "frontend").mkdir()
        (main / "frontend" / "jest.always-run.txt").write_text("src/__tests__/readsBackend.test.ts backend\n")
        _git(main, "add", "-A")
        _git(main, "commit", "-q", "-m", "a web test that reads backend/")
        self._repo(main)
        (tmp_path / "passed-backend").write_text(f"{self._rev(main, 'HEAD^{tree}')}\t2026-11-15 09:00, x\t*\n")
        out = self._classify(main, tmp_path)
        assert "backend base: " + self._rev(main, "HEAD")[:7] + " (last tree that passed, full) — 0 commits since" in out, out
        # Nothing changed for the backend since its full pass; the JS side still sees backend/a.py and b.py.
        assert "classify: core=0 frontend=0 backend=0" in out, out
        assert "classify-jest-readers: 1" in out and "jest reader: src/__tests__/readsBackend.test.ts" in out, out

    def _run_red_backend(self, main: Path, tmp_path: Path, *args: str, **extra) -> subprocess.CompletedProcess:
        b = tmp_path / "bin"
        b.mkdir()
        (b / "npm").write_text("#!/bin/bash\necho 'Tests: 1 passed'\n")
        (b / "npm").chmod(0o755)
        py = tmp_path / "fake-python"
        py.write_text("#!/bin/bash\n"
                      'case "$1" in manage.py) exit 0 ;; -m) [ "$2" = pytest ] && { echo "1 failed"; exit 1; } ;; esac\n'
                      'exec python3 "$@"\n')
        py.chmod(0o755)
        env = _clean_env(PYTHON_BIN=str(py), RUFF_BIN=shutil.which("true"), DATABASE_URL="sqlite:///:memory:",
                         REDIS_URL=os.environ.get("REDIS_URL", ""), GATES_STAMP_FILE=str(tmp_path / "passed"), **extra)
        env["PATH"] = f"{b}:{env['PATH']}"
        return subprocess.run(["bash", str(main / "scripts" / "run-gates.sh"), *(args or ("--base", "HEAD~1"))],
                              cwd=main, env=env,
                              capture_output=True, text=True, timeout=120)

    def test_a_green_side_is_recorded_when_the_other_is_red(self, checkouts, tmp_path, fake_backend):
        """Mutation: drop `record_side js "$JS_RC"` at the end of the run → no JS record, red."""
        main, _ = checkouts
        (main / "mobile" / "src").mkdir(parents=True)
        (main / "mobile" / "src" / "r.test.ts").write_text("import fs from 'fs'; fs.readFileSync('../../backend/x.py');\n")
        _git(main, "add", "-A")
        _git(main, "commit", "-q", "-m", "a mobile test that reads backend/")
        (main / "backend" / "x.py").write_text("X = 1\n")
        _git(main, "add", "-A")
        _git(main, "commit", "-q", "-m", "a backend change: its tests red, the JS side (the reader) green")
        proc = self._run_red_backend(main, tmp_path)
        assert proc.returncode != 0 and "backend exit 1, JS exit 0" in proc.stdout, proc.stdout
        assert "recorded a selective pass (js)" in proc.stdout, proc.stdout
        line = (tmp_path / "passed-js").read_text().rstrip().split("\t")
        assert line[0] == self._rev(main, "HEAD^{tree}") and line[2] == "backend/x.py", line
        assert not (tmp_path / "passed-backend").exists(), "the red side was recorded"
        # ... and the next run takes that tree as the JS side's base while the backend's stays behind.
        _git(main, "update-ref", "refs/remotes/origin/main", "HEAD~1")
        out = self._classify(main, tmp_path)
        assert "js base: " + self._rev(main, "HEAD")[:7] + " (last tree that passed, selective)" in out, out
        assert "backend base: " + self._rev(main, "HEAD~1")[:7] + " (merge-base with origin/main; no pass recorded)" in out, out

    def _push(self, main: Path, tmp_path: Path, changed: str) -> subprocess.CompletedProcess:
        return subprocess.run(["bash", str(main / "scripts" / "run-gates.sh"), "--prepush"], cwd=main,
                              env=_clean_env(PREPUSH_CHANGED=changed, PREPUSH_RANGE=f"{'0' * 40}..{self._rev(main, 'HEAD')}",
                                             GATES_STAMP_FILE=str(tmp_path / "passed"), PREPUSH_CLASSIFY_ONLY="1"),
                              capture_output=True, text=True, timeout=60)

    def test_a_push_passes_when_each_side_was_proven_in_a_run_of_its_own(self, checkouts, tmp_path):
        """No SKIP_PREPUSH needed when the backend went green in one run and the JS side in the next.
        Mutation: accept the push on the backend's ledger alone → the second half goes red."""
        main, _ = checkouts
        tree = self._rev(main, "HEAD^{tree}")
        (tmp_path / "passed-backend").write_text(f"{tree}\t2026-11-15 09:00, x\tbackend/a.py|frontend/p.tsx\n")
        (tmp_path / "passed-js").write_text(f"{tree}\t2026-11-15 10:00, x\tfrontend/p.tsx\n"
                                           f"{tree}\t2026-11-15 11:00, x\tbackend/a.py\n")
        push = self._push(main, tmp_path, "backend/a.py\nfrontend/p.tsx")
        assert push.returncode == 0 and "already passed `scripts/run-gates.sh` for these changes (backend selective, JS selective)" in push.stdout, push.stdout
        assert "classify:" not in push.stdout
        # A file only the backend's run covered: the JS side has not vouched for it, so the push runs.
        (tmp_path / "passed-js").write_text(f"{tree}\t2026-11-15 10:00, x\tfrontend/p.tsx\n")
        push = self._push(main, tmp_path, "backend/a.py\nfrontend/p.tsx")
        assert "already passed" not in push.stdout and re.search(r"^classify: ", push.stdout, re.M), push.stdout

    def test_a_full_pass_of_each_side_lets_any_push_of_the_tree_through(self, checkouts, tmp_path):
        main, _ = checkouts
        tree = self._rev(main, "HEAD^{tree}")
        for side in ("backend", "js"):
            (tmp_path / f"passed-{side}").write_text(f"{tree}\t2026-11-15 09:00, x\t*\n")
        push = self._push(main, tmp_path, "backend/anything.py\nfrontend/else.tsx")
        assert "already passed `scripts/run-gates.sh --full`" in push.stdout, push.stdout


class TestGatesSidesRunsOneSide:
    """GATES_SIDES (2026-11-15, user decision): js | backend | both. The side left out does not run, says so and
    records nothing -- the main session runs the JS side while a `--real-pg --full` covers the backend."""

    _run_red_backend = TestEachSideKeepsItsOwnLedger._run_red_backend

    def _red_backend_and_a_js_reader(self, main: Path):
        (main / "mobile" / "src").mkdir(parents=True)
        (main / "mobile" / "src" / "r.test.ts").write_text("import fs from 'fs'; fs.readFileSync('../../backend/x.py');\n")
        _git(main, "add", "-A")
        _git(main, "commit", "-q", "-m", "a mobile test that reads backend/")
        (main / "backend" / "x.py").write_text("X = 1\n")
        _git(main, "add", "-A")
        _git(main, "commit", "-q", "-m", "a backend change: its tests red, the JS side (the reader) green")

    def test_js_only_skips_the_red_backend_and_records_only_js(self, checkouts, tmp_path):
        """Mutation: the flag ignored (side_on always true) -> the red backend runs, exit 1, red."""
        main, _ = checkouts
        self._red_backend_and_a_js_reader(main)
        proc = self._run_red_backend(main, tmp_path, GATES_SIDES="js")
        assert proc.returncode == 0, proc.stdout + proc.stderr
        assert "backend side skipped (GATES_SIDES=js): nothing run, nothing recorded" in proc.stdout, proc.stdout
        assert "1 failed" not in proc.stdout and "→ ruff" not in proc.stdout, proc.stdout
        assert (tmp_path / "passed-js").exists() and not (tmp_path / "passed-backend").exists()

    def test_backend_only_records_nothing_for_the_green_js_side(self, checkouts, tmp_path):
        """Mutation: record_side without its side_on check -> the skipped (exit 0) JS side is recorded, red."""
        main, _ = checkouts
        self._red_backend_and_a_js_reader(main)
        proc = self._run_red_backend(main, tmp_path, GATES_SIDES="backend")
        assert proc.returncode != 0 and "backend exit 1, JS exit 0" in proc.stdout, proc.stdout
        assert "js side skipped (GATES_SIDES=backend)" in proc.stdout, proc.stdout
        assert not (tmp_path / "passed-js").exists(), "the skipped side was recorded"

    def test_an_unknown_value_and_js_with_real_pg_are_refused(self, checkouts):
        main, _ = checkouts
        for args, extra, said in (([], "frontend", "GATES_SIDES must be js, backend or both"),
                                  (["--real-pg"], "js", "--real-pg runs only the backend")):
            proc = subprocess.run(["bash", str(main / "scripts" / "run-gates.sh"), *args], cwd=main,
                                  env=_clean_env(GATES_SIDES=extra), capture_output=True, text=True, timeout=30)
            assert proc.returncode == 2 and said in proc.stdout, proc.stdout

    def test_a_push_runs_both_sides_whatever_it_says(self, checkouts, tmp_path):
        """The hook must not let a push through with one side unchecked. Mutation: honour it on --prepush -> red."""
        main, _ = checkouts
        self._red_backend_and_a_js_reader(main)
        proc = self._run_red_backend(main, tmp_path, "--prepush", GATES_SIDES="js", PREPUSH_CHANGED="backend/x.py")
        assert "GATES_SIDES=js ignored on a push — the sides the ledgers do not vouch for run" in proc.stdout, proc.stdout
        assert proc.returncode != 0, proc.stdout


class TestPytestProgressNamesTheFailures:
    """2026-11-15 (user decision): the progress line said "failed so far: 3" for twenty minutes and named them
    only at the end — or never, when the time limit ended the run first. Now each new failure is named by node
    id as it appears. Mutation: drop the line that prints `new` → no FAILED names until the end, red."""

    def test_new_failures_are_named_once_as_they_appear(self, hook, checkouts, tmp_path, fake_backend):
        main, _ = checkouts
        py = tmp_path / "slow-python"
        py.write_text(
            "#!/bin/bash\n"
            'case "$1" in\n'
            "  manage.py) exit 0 ;;\n"
            '  -m) if [ "$2" = pytest ]; then\n'
            '        echo "tests/test_a.py::test_one PASSED [ 25%]"; echo "tests/test_a.py::test_two FAILED [ 50%]"; sleep 3\n'
            '        echo "[gw1] [ 75%] ERROR tests/test_b.py::test_three[x-y]"; echo "[gw0] [100%] PASSED tests/test_b.py::test_failed_name"; sleep 3\n'
            '        echo "FAILED tests/test_a.py::test_two - AssertionError"; exit 1; fi ;;\n'
            "esac\n"
            'exec python3 "$@"\n')
        py.chmod(0o755)
        proc = _run(hook, main, ["backend/x.py"], PYTHON_BIN=str(py), RUFF_BIN=shutil.which("true"),
                    REDIS_URL=os.environ.get("REDIS_URL", ""), GATES_PROGRESS_EVERY="2")
        assert proc.returncode != 0, proc.stdout
        out = proc.stdout
        assert "failed so far: 1" in out and "failed so far: 2" in out, out
        first = out.index("        FAILED tests/test_a.py::test_two")
        assert first < out.index("failed so far: 2") < out.index("        FAILED tests/test_b.py::test_three[x-y]"), out
        assert out.count("        FAILED tests/test_a.py::test_two") == 1, "a failure is named once, not on every line"
        assert "FAILED tests/test_b.py::test_failed_name" not in out, "a PASSED test was named"

    def test_the_line_says_what_each_worker_runs_and_what_is_left(self, hook, checkouts, tmp_path, monkeypatch):
        """2026-11-19: 99% for 10–15 minutes said nothing. The scheduler's status file (<log>.status) is read by
        backend/config/gate_progress.py into the same line; durations go to the git common dir here.
        Mutation: drop `${now:+ · $now}` from the echo → red.
        The outer gate run exports SOULLEDGER_RT_START_CACHE to this very pytest (red in the 2026-11-19 full run
        on the gate hosts): set it here too, so the strip in `_STRIPPED` is checked on every machine."""
        monkeypatch.setenv("SOULLEDGER_RT_START_CACHE", "/the-outer-gate-run/rt-start-cache")
        main, _ = checkouts
        (main / "backend" / "config").mkdir()
        (main / "backend" / "config" / "gate_progress.py").write_text(
            (REPO_ROOT / "backend" / "config" / "gate_progress.py").read_text(encoding="utf-8"))
        py = tmp_path / "status-python"
        py.write_text(
            "#!/bin/bash\n"
            'case "$1" in\n'
            "  manage.py) exit 0 ;;\n"
            '  -m) if [ "$2" = pytest ]; then\n'
            '        now=$(date +%s); echo "tests/test_a.py::test_one PASSED [ 50%]"\n'
            '        printf \'{"workers": 2, "left": 31, "known": true, "queued_s": 600, "running": '
            '[["gw2", "apps/realms/tests.py::test_realms_0015_round_trip", %s, 300]]}\' $((now - 190)) '
            '>"$SOULLEDGER_GATE_STATUS"; sleep 4\n'
            '        echo "DURATIONS=$SOULLEDGER_TEST_DURATIONS RTCACHE=$SOULLEDGER_RT_START_CACHE"; exit 0; fi ;;\n'
            "esac\n"
            'exec python3 "$@"\n')
        py.chmod(0o755)
        if not shutil.which("redis-server") and not os.environ.get("REDIS_URL"):
            pytest.skip("the hook refuses without redis-server or a reachable REDIS_URL")
        proc = _run(hook, main, ["backend/x.py"], PYTHON_BIN=str(py), RUFF_BIN=shutil.which("true"),
                    REDIS_URL=os.environ.get("REDIS_URL", ""), GATES_PROGRESS_EVERY="2")
        assert proc.returncode == 0, proc.stdout
        line = next(ln for ln in proc.stdout.splitlines() if "failed so far" in ln)
        assert " · running: gw2 test_realms_0015_round_trip 3m1" in line, line
        assert line.endswith("~31 tests left, est. 6 min"), line  # (600 + 110) / 2 workers
        assert f"DURATIONS={main / '.git'}/soulledger-test-durations-sqlite.json" in proc.stdout, proc.stdout
        # round-trip start states (tests/migration_roundtrip.py) live next to the durations
        assert f"RTCACHE={main / '.git'}/soulledger-rt-start-cache" in proc.stdout, proc.stdout
        assert ".status" not in proc.stdout

    def test_pytest_runs_with_one_line_per_test(self, hook, checkouts, fake_backend):
        main, _ = checkouts
        args, _ = _pytest_line(hook, main, fake_backend, ["backend/apps/souls/views.py"])
        assert "-v" in args and "-q" not in args, args


class TestHelpSaysWhatTheScriptDoes:
    """2026-11-15: --help still said the backend pytest always runs whole and that a push to main forces a full
    run — both untrue for weeks. Mutation: restore the old header → red."""

    def test_help_describes_the_sides_their_ledgers_and_the_selection(self, checkouts):
        main, _ = checkouts
        proc = subprocess.run(["bash", str(main / "scripts" / "run-gates.sh"), "--help"], cwd=main, env=_clean_env(),
                              capture_output=True, text=True, timeout=30)
        assert proc.returncode == 0, proc.stderr
        out = proc.stdout
        for said in ("soulledger-gates-passed-backend", "Each side picks its own base", "FAIL LATE",
                     "select-backend-tests.py", "A push to main is NOT full", "90 when --full or when the backend",
                     "GATES_SIDES=js", "--ds=config.settings_sharded -m sharded"):
            assert said in out, said
        for stale in ("pytest-testmon", "a push to\nrefs/heads/main", "EVERYTHING ELSE RUNS IN FULL"):
            assert stale not in out, stale
        assert not out.startswith("#!") and "set -u" not in out



class TestTheServiceProbeReadsTheHostFromTheUrl:
    """The backend gates probe the services with `scripts/gates_services.py probe` (a heredoc in run-gates.sh
    until 2026-12-26). A regex for "word:digits" once took "user:6…" from a password that began with a digit
    (the Windows PC, 2026-11-17) and probed host "sl", port 6, so a healthy PostgreSQL read as down."""

    def _probe(self, db_url, env_file="/nonexistent", rd_url="redis://127.0.0.1:9/0"):
        env = {**os.environ, "DB_URL": db_url, "RD_URL": rd_url, "ENV_FILE": env_file}
        out = subprocess.run([sys.executable, "-I", str(SERVICES), "probe"], env=env, capture_output=True, text=True, timeout=30)
        assert out.returncode == 0, out.stderr
        return out.stdout.splitlines()

    def test_sqlite_needs_no_socket_and_an_unset_url_falls_back_to_the_env_file(self, tmp_path):
        env_file = tmp_path / ".env"
        env_file.write_text('# REDIS_URL=redis://commented:1/0\nREDIS_URL="redis://127.0.0.1:9/0"\n')
        assert self._probe("sqlite:///:memory:", str(env_file), rd_url="") == ["db ok in-memory", "redis down 127.0.0.1:9"]
        assert self._probe("", rd_url="") == ["db unknown (unset)", "redis unknown (unset)"]

    def test_the_gates_run_it_and_report_what_it_said(self, hook, checkouts, fake_backend):
        """The wiring: the backend gate prints the probe's verdicts (a broken call would print empty states)."""
        main, _ = checkouts
        proc = _run(hook, main, ["backend/x.py"], PYTHON_BIN=fake_backend, RUFF_BIN=shutil.which("true"),
                    DATABASE_URL="sqlite:///:memory:", REDIS_URL="redis://127.0.0.1:9/0")
        assert "    db: ok in-memory | redis: down 127.0.0.1:9" in proc.stdout, proc.stdout

    def test_a_password_that_starts_with_a_digit_is_not_the_host(self):
        line = self._probe("postgres://sl:6abc123@127.0.0.1:1/soulledger")[0]
        assert line == "db down 127.0.0.1:1", line
        assert "sl:" not in line

    def test_a_url_without_a_port_takes_the_scheme_default_and_never_prints_the_password(self):
        line = self._probe("postgres://sl:9secret@127.0.0.1/soulledger")[0]
        assert line.endswith("127.0.0.1:5432"), line
        assert "9secret" not in line


class TestTestsOnTheGateHosts:
    """`run-gates.sh --tests <pytest args…>` (2026-11-19, user decision): a subagent's chosen tests on the gate
    hosts, in a gate slot, with pytest's exit status — not a gate, so no ledger.
    Mutations, each red (2026-11-19): the arguments written unquoted (`printf '%s\\0' ${TEST_ARGS[@]}`) → the
    pass-through test; `exit "$st"` → `exit 0` in tests_here → the container's exit-status test;
    `exit "$RSTATUS"` → `exit 0` → this machine's exit-status test; `$(remote_slots sl-gates-); ` dropped from
    remote_gate_run → the slot test (and the gates' own lock tests)."""

    PG = "postgres://sl:x@sl-pg-test:5432/s"

    def _bin(self, tmp_path: Path, status=0) -> Path:
        b = tmp_path / "bin"
        b.mkdir(exist_ok=True)
        (b / "ssh").write_text(
            "#!/bin/bash\n"
            'case "$*" in\n'
            '  *"docker image inspect"*) exit 0 ;;\n'
            f'  *"docker run"*) printf "%s" "$*" > "{tmp_path}/remote-run"; echo "tests: pytest exit {status}"; exit {status} ;;\n'
            '  *"docker rm -f"*) exit 0 ;;\n'
            f'  *".sl-tests-"*) cat > "{tmp_path}/args"; exit 0 ;;\n'
            "esac\nexit 0\n")
        (b / "rsync").write_text("#!/bin/bash\ncat >/dev/null\nexit 0\n")
        for f in ("ssh", "rsync"):
            (b / f).chmod(0o755)
        return b

    def _here(self, repo, tmp_path, *args, status=0, **kw):
        env = _clean_env(**{"GATES_REMOTE": "fake-host", "GATES_REMOTE_DB_URL": self.PG,
                            "GATES_STAMP_FILE": str(tmp_path / "passed"), "GATES_QOS": "none", **kw})
        env["PATH"] = f"{self._bin(tmp_path, status)}:{env['PATH']}"
        return subprocess.run(["bash", str(repo / "scripts" / "run-gates.sh"), *args], cwd=repo, env=env,
                              capture_output=True, text=True, timeout=120)

    def test_the_arguments_arrive_intact_and_real_pg_is_handed_over(self, checkouts, tmp_path):
        main, _ = checkouts
        proc = self._here(main, tmp_path, "--tests", "tests/a.py", "-k", "a and b", "--real-pg", "-x")
        assert proc.returncode == 0, proc.stdout + proc.stderr
        assert (tmp_path / "args").read_bytes().split(b"\0") == [b"tests/a.py", b"-k", b"a and b", b"-x", b""]
        remote = (tmp_path / "remote-run").read_text()
        assert re.search(r"exec bash scripts/run-gates\.sh --real-pg --tests-from \.sl-tests-\d+'", remote), remote
        assert f"-e GATES_PG_URL='{self.PG}'" in remote and "GATES_IN_REMOTE=1" in remote, remote
        assert "-e SL_DEPS_JS= " in remote, "a pytest-only run installed node_modules"

    def test_it_takes_a_gate_slot_and_releases_it_with_the_container(self, checkouts, tmp_path):
        main, _ = checkouts
        self._here(main, tmp_path, "--tests", "tests/a.py")
        remote = (tmp_path / "remote-run").read_text()
        assert "sl-gates-all:2 timeout -k 60 20m bash -c" in remote, remote
        pid = re.search(r"--tests-from (\.sl-tests-\d+)'", remote).group(1)
        TestRemoteTimeLimits._locked_then_removed(remote, f"--tests-from {pid}'", "run.lock", "sl-gates-")

    def test_workers_default_to_the_slot_and_the_option_wins(self, checkouts, tmp_path):
        main, _ = checkouts
        self._here(main, tmp_path, "--tests", "tests/", "-k", "x.py", "--deselect", "tests/a.py::t")
        assert "-e PYTEST_WORKERS=5 " in (tmp_path / "remote-run").read_text()
        files = [f"tests/t{i}.py" for i in range(6)]
        self._here(main, tmp_path, "--tests", *files)
        assert "-e PYTEST_WORKERS=5 " in (tmp_path / "remote-run").read_text()
        # Set after win_route, which sizes the PC's workers: a real run on the PC once ignored --workers 0.
        self._here(main, tmp_path, "--workers", "0", "--tests", "tests/a.py", GATES_REMOTE_PYTEST_WORKERS="9")
        assert "-e PYTEST_WORKERS=0 " in (tmp_path / "remote-run").read_text()

    def test_a_few_named_files_get_few_workers_never_none(self, checkouts, tmp_path):
        """Every worker sets up its own databases (five when sharded) before its first test."""
        main, _ = checkouts
        for args, want in ((["tests/a.py"], 1), (["tests/a.py::T::t", "--ds=config.settings_sharded", "tests/b.py"], 1),
                           (["tests/a.py", "tests/b.py", "tests/c.py"], 3),
                           ([f"tests/t{i}.py" for i in range(5)], 5)):
            self._here(main, tmp_path, "--tests", *args, GATES_REMOTE_PYTEST_WORKERS="6")
            assert f"-e PYTEST_WORKERS={want} " in (tmp_path / "remote-run").read_text(), args
        self._here(main, tmp_path, "--workers", "4", "--tests", "tests/a.py")
        assert "-e PYTEST_WORKERS=4 " in (tmp_path / "remote-run").read_text()
        # After --tests too (2026-11-20: it went to pytest, which stopped on the unknown option, exit 4).
        self._here(main, tmp_path, "--tests", "--workers", "1", "tests/a.py", "tests/b.py", "tests/c.py", "--timeout", "9m")
        remote = (tmp_path / "remote-run").read_text()
        assert "-e PYTEST_WORKERS=1 " in remote and " 9m bash -c" in remote, remote
        assert b"--workers" not in (tmp_path / "args").read_bytes(), "run-gates' own option reached pytest"

    def test_pytests_exit_status_is_this_runs(self, checkouts, tmp_path):
        main, _ = checkouts
        proc = self._here(main, tmp_path, "--tests", "tests/a.py", status=3)
        assert proc.returncode == 3, proc.stdout + proc.stderr

    def test_nothing_is_recorded_and_nothing_runs_without_a_remote(self, checkouts, tmp_path):
        main, _ = checkouts
        proc = self._here(main, tmp_path, "--tests", "tests/a.py")
        assert proc.returncode == 0 and "nothing recorded" in proc.stdout, proc.stdout
        assert not list(tmp_path.glob("passed*")), "a --tests run wrote a ledger"
        proc = self._here(main, tmp_path, "--tests", "tests/a.py", GATES_REMOTE="")
        assert proc.returncode == 2 and "Not running here" in proc.stdout, proc.stdout

    def _there(self, repo, tmp_path, args, *flags, status=0):
        """The container's side: run-gates.sh --tests-from, with a stand-in venv python and redis."""
        b = tmp_path / "bin"
        b.mkdir(exist_ok=True)
        for f in ("redis-server", "redis-cli"):
            (b / f).write_text("#!/bin/bash\nexit 0\n")
            (b / f).chmod(0o755)
        py = repo / "backend" / ".venv" / "bin" / "python"
        py.parent.mkdir(parents=True, exist_ok=True)
        py.write_text("#!/bin/bash\n"
                      '[ "$1" = -c ] && exec python3 "$@"\n'
                      f'printf "%s\\0" "$@" > "{tmp_path}/argv"; printf "%s" "$DATABASE_URL" > "{tmp_path}/db"\n'
                      'echo "FAILED tests/a.py::t - boom"; echo "==== 1 failed in 0.1s ===="\n'
                      f"exit {status}\n")
        py.chmod(0o755)
        (repo / ".sl-tests-1").write_bytes(b"".join(a.encode() + b"\0" for a in args))
        env = _clean_env(GATES_IN_REMOTE="1", GATES_QOS="none", GATES_PG_URL=self.PG, PYTEST_WORKERS="0")
        env["PATH"] = f"{b}:{env['PATH']}"
        return subprocess.run(["bash", str(repo / "scripts" / "run-gates.sh"), *flags, "--tests-from", ".sl-tests-1"],
                              cwd=repo, env=env, capture_output=True, text=True, timeout=120)

    def test_the_container_runs_pytest_with_them_and_exits_with_its_status(self, checkouts, tmp_path):
        main, _ = checkouts
        proc = self._there(main, tmp_path, ["tests/a.py", "-k", "a and b"], "--real-pg", status=5)
        assert proc.returncode == 5, proc.stdout + proc.stderr
        argv = (tmp_path / "argv").read_bytes().split(b"\0")
        assert argv[-3:] == [b"-k", b"a and b", b""] and b"--create-db" in argv, argv
        assert (tmp_path / "db").read_text() == self.PG
        assert "FAILED tests/a.py::t - boom" in proc.stdout and "1 failed" in proc.stdout, proc.stdout
        assert not (main / ".sl-tests-1").exists()

    def test_the_container_uses_sqlite_by_default(self, checkouts, tmp_path):
        main, _ = checkouts
        proc = self._there(main, tmp_path, ["tests/a.py"])
        assert proc.returncode == 0, proc.stdout + proc.stderr
        assert (tmp_path / "db").read_text() == "sqlite:///:memory:"
        assert b"--create-db" not in (tmp_path / "argv").read_bytes()
