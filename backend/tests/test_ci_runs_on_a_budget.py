"""GitHub Actions 跑在额度上(上线前缺口 19,用户 2026-10-30 定)。

额度曾经耗尽,而这里几乎每次推送都是推 main。所以 workflow 只许按钟点(最多每天一次)、
按 tag、按手动触发;不许在分支推送上自动跑。每个 job 必须有 `timeout-minutes`
(默认 360 分钟,一条挂住的测试就能吃掉一个月额度的几分之一),同一 ref 的旧运行被取消。

没有例外:PR 上跑的 `pr-checks.yml`(2026-11-14 加)一次也没触发过,2026-11-26 删了。
"""
import importlib.util
import json
import re
from pathlib import Path
from types import SimpleNamespace

import pytest
import yaml

WORKFLOWS = Path(__file__).resolve().parents[2] / ".github" / "workflows"
SETUP_PYTHON = WORKFLOWS.parent / "actions" / "setup-python-locked"


def _load(name):
    data = yaml.safe_load((WORKFLOWS / name).read_text())
    # PyYAML (YAML 1.1) reads the bare key `on` as boolean True.
    return data, data.get("on", data.get(True))


# Every workflow, not a named list: ios-sim-build.yml (2026-11-07) would otherwise be outside the guard.
@pytest.mark.parametrize("name", sorted(p.name for p in WORKFLOWS.glob("*.yml")))
def test_triggers_stay_on_the_budget(name):
    data, on = _load(name)
    assert set(on) <= {"workflow_dispatch", "schedule", "push"}, f"{name}: {sorted(on)}"
    assert "pull_request" not in on and "pull_request_target" not in on
    if "push" in on:
        push = on["push"] or {}
        assert set(push) == {"tags"}, f"{name}: push runs on more than tags: {push}"
    for entry in on.get("schedule") or []:
        minute, hour, dom, month, dow = entry["cron"].split()
        # At most once a day: a fixed minute and hour (daily, or one weekday).
        assert minute.isdigit() and hour.isdigit() and dom == month == "*", entry
        assert dow == "*" or dow.isdigit(), entry
    assert data["concurrency"]["cancel-in-progress"] is True
    for job_name, job in data["jobs"].items():
        assert isinstance(job.get("timeout-minutes"), int), f"{name}: {job_name} has no timeout-minutes"


def test_a_manual_run_does_not_cancel_the_daily_one():
    """The CI timing audit of 2026-11-20 (not in this repo, §5.3): `ci-${{ github.ref }}` alone put a manual
    run on main in the daily run's group, and `cancel-in-progress` threw away two ~2-hour daily runs (11-15, 11-16)."""
    data, _ = _load("ci.yml")
    assert "github.event_name" in data["concurrency"]["group"], data["concurrency"]


def test_the_full_suite_still_does_not_run_on_pull_requests():
    """ci.yml and security.yml by name: test_triggers_stay_on_the_budget walks every workflow, and an empty glob
    (a moved directory) would pass it."""
    for name in ("ci.yml", "security.yml"):
        _, on = _load(name)
        assert "pull_request" not in on and "pull_request_target" not in on, name


def test_ci_does_run_on_its_own():
    """The opposite failure: back to dispatch-only, CI never runs at all."""
    _, on = _load("ci.yml")
    assert on.get("schedule"), "ci.yml has no schedule"
    assert "workflow_dispatch" in on


def test_the_daily_run_skips_a_day_with_no_new_commit():
    """User 2026-10-30: no change, no daily run. The `changes` job decides; every other job waits on it (directly or
    through `needs` on a job that does), so a skipped `changes` gate skips the whole run."""
    data, _ = _load("ci.yml")
    jobs = data["jobs"]
    check = " ".join(step.get("run", "") for step in jobs["changes"]["steps"])
    assert "schedule" in check and "86400" in check, "the changes job no longer limits only the daily run"

    def gated(name, seen=()):
        job = jobs[name]
        needs = job.get("needs") or []
        needs = [needs] if isinstance(needs, str) else needs
        if "changes" in needs:
            return "needs.changes.outputs.run" in str(job.get("if", ""))
        return bool(needs) and all(n not in seen and gated(n, (*seen, name)) for n in needs)

    ungated = [name for name in jobs if name != "changes" and not gated(name)]
    assert ungated == [], f"jobs that run even on a day with no commit: {ungated}"


def test_the_backend_suite_runs_in_parallel():
    """2026-10-30 (user decision): CI's backend suite ran serially on minutes it pays for. pytest-xdist is in
    requirements-dev.txt, so that file is installed before the tests, not only for ruff after them."""
    data, _ = _load("ci.yml")
    steps = data["jobs"]["backend"]["steps"]
    runs = [step.get("run", "") for step in steps]
    # The install lives in the composite action (2026-11-27), so the step that uses it is the install.
    assert "-r requirements-dev.txt" in (SETUP_PYTHON / "action.yml").read_text()
    install = next(i for i, s in enumerate(steps) if s.get("uses") == f"./.github/actions/{SETUP_PYTHON.name}")
    tests = next(i for i, r in enumerate(runs) if "python -m pytest" in r)
    assert install < tests
    # The command line itself, not the comment above it in the same `run:` block.
    (command,) = [ln for ln in runs[tests].splitlines() if ln.strip().startswith("python -m pytest")]
    assert "-n auto" in command, command


def _runs(job):
    data, _ = _load("ci.yml")
    return [step.get("run", "") for step in data["jobs"][job]["steps"]]


def test_the_sharded_group_runs_in_its_own_job_on_postgresql():
    """Sharding stage 2: a `sharded` test skips unless the four civilization shards exist, and they exist only
    under config.settings_sharded. The command runs the whole group, not a file list that a new test misses.
    It replaced the multi-database guard (review C21, 2026-10-31), whose settings are gone. Its own job beside
    the suite since 2026-11-21 (it ran after it, the CI timing audit of 2026-11-20 (not in this repo) §5.2), on the same
    PostgreSQL image, and a green run still needs it (`stats`)."""
    data, _ = _load("ci.yml")
    job = data["jobs"]["backend-sharded"]
    assert job["services"]["postgres"]["image"] == data["jobs"]["backend"]["services"]["postgres"]["image"]
    assert job["env"]["DATABASE_URL"].startswith("postgres://"), job["env"]
    assert "backend-sharded" in data["jobs"]["stats"]["needs"]
    assert not [ln for r in _runs("backend") for ln in r.splitlines() if "settings_sharded" in ln]
    (command,) = [ln.strip() for r in _runs("backend-sharded") for ln in r.splitlines()
                  if ln.strip().startswith("python -m pytest") and "--ds=config.settings_sharded" in ln]
    args = command.split()
    assert args[args.index("-m", 2) + 1] == "sharded", command
    assert not [a for a in args if a.startswith("tests/")], command
    # Under xdist (2026-11-16): serially the group took 35+ minutes on PostgreSQL.
    assert args[args.index("-n") + 1] == "auto" and "worksteal" in args, command
    # Five databases a worker: the default 64 lock slots ran out ("out of shared memory", 2026-12-30).
    steps = _runs("backend-sharded")
    (raised,) = [i for i, r in enumerate(steps) if "max_locks_per_transaction = 1024" in r and "docker restart" in r]
    assert raised < steps.index(next(r for r in steps if command in r))


def test_the_synapse_integration_runs_against_a_started_synapse_and_a_skip_fails_it():
    """Review C21: test_chat_synapse_integration.py skips without SYNAPSE_TEST_URL. The job starts a disposable
    Synapse, sets the variables both of its skips read, and turns any skip into a red job."""
    data, _ = _load("ci.yml")
    job = data["jobs"]["synapse"]
    env = job["env"]
    assert env["SYNAPSE_TEST_URL"] and env["SYNAPSE_TEST_PUSH"], env
    runs = _runs("synapse")
    up = next(i for i, r in enumerate(runs) if "scripts/synapse-test.sh up" in r)
    test = next(i for i, r in enumerate(runs) if "tests/test_chat_synapse_integration.py" in r)
    assert up < test
    assert "--liveserver 0.0.0.0:18099" in runs[test] and "! grep -q SKIPPED" in runs[test], runs[test]
    assert (WORKFLOWS.parents[1] / "scripts" / "synapse-test.sh").is_file()


def test_the_synapse_job_uses_three_distinct_keys_and_the_script_writes_each_into_the_module():
    """Audit A2-07: login (JWT), speaking grant and push hook each have their own key. With the grant and hook
    unset the script falls back to the JWT key, so a code path that signs with the wrong one would stay green."""
    env = _load("ci.yml")[0]["jobs"]["synapse"]["env"]
    keys = [env.get(k) for k in ("SYNAPSE_TEST_JWT_SECRET", "SYNAPSE_TEST_GRANT_SECRET", "SYNAPSE_TEST_HOOK_SECRET")]
    assert all(keys) and len(set(keys)) == 3, keys
    script = (WORKFLOWS.parents[1] / "scripts" / "synapse-test.sh").read_text()
    assert "${MATRIX_GRANT_SECRET}|${SYNAPSE_TEST_GRANT_SECRET" in script
    assert "${MATRIX_HOOK_SECRET}|${SYNAPSE_TEST_HOOK_SECRET" in script
    conf = (WORKFLOWS.parents[1] / "config" / "synapse" / "homeserver.soulledger.yaml").read_text()
    assert 'grant_secret: "${MATRIX_GRANT_SECRET}"' in conf and 'hook_secret: "${MATRIX_HOOK_SECRET}"' in conf


@pytest.mark.parametrize("job,app", [("mobile", "mobile"), ("officer", "mobile-officer")])
def test_the_app_jobs_run_test_coverage_once_the_app_defines_it(job, app):
    """Review C22: the apps get coverage thresholds through a `test:coverage` script. The step runs it when the
    package defines it and plain `test` otherwise — never neither."""
    (command,) = [r for r in _runs(job) if "package.json" in r]
    assert f"require('./{app}/package.json').scripts['test:coverage'] ? 'test:coverage' : 'test'" in command, command


def test_the_demo_build_is_checked_against_its_recording():
    """演示版答的是录制数据:页面开始读录制里没有的东西时,只有这个 job 会红(用户 2026-11-02)。"""
    job = yaml.safe_load((WORKFLOWS / "ci.yml").read_text(encoding="utf-8"))["jobs"]["e2e-demo"]
    assert job["env"]["NEXT_PUBLIC_DEMO_MODE"] == "1"
    assert any("playwright.demo.config.ts" in step.get("run", "") for step in job["steps"])


def test_the_daily_e2e_still_runs_all_three_engines():
    """Firefox runs only here since 2026-11-12 (user decision): before main, the gates run chromium +
    mobile-chrome (CLAUDE.md, E2E). Dropping firefox from this matrix would leave it run nowhere."""
    data, _ = _load("ci.yml")
    projects = {leg["project"] for leg in data["jobs"]["e2e"]["strategy"]["matrix"]["include"]}
    assert projects == {"chromium", "firefox", "mobile-chrome"}, projects


def test_a_green_main_run_uploads_its_suite_counts_and_only_the_stats_job_may_write_them_back():
    """A10 (2026-11-13): the `stats` job turns the suites' own reports into landing-stats.json's shape, uploads it,
    and (user decision 2026-11-13) commits that one file to main. It is the only job with write access, it touches
    only that file, never forces, and its commit must not count as a change for tomorrow's daily run."""
    data, _ = _load("ci.yml")
    assert data["permissions"] == {"contents": "read"}
    writers = [n for n, j in data["jobs"].items() if "contents" in (j.get("permissions") or {}) and j["permissions"]["contents"] == "write"]
    assert writers == ["stats"], writers
    stats = data["jobs"]["stats"]
    assert stats["permissions"] == {"contents": "write"}
    commit = " ".join(step.get("run", "") for step in stats["steps"])
    assert "git add frontend/src/config/landing-stats.json" in commit and commit.count("git add") == 1
    assert "[skip ci]" in commit and "github-actions[bot]" in commit
    assert "--force" not in commit and "push -f" not in commit and "+HEAD" not in commit
    assert commit.count("git push") == 1 and "git push origin HEAD:main" in commit
    others = " ".join(step.get("run", "") for n, j in data["jobs"].items() if n != "stats" for step in j["steps"])
    assert "git push" not in others and "git commit" not in others
    # the bot commit is not "a commit in the last 24 h"
    check = " ".join(step.get("run", "") for step in data["jobs"]["changes"]["steps"])
    assert "--invert-grep" in check and "skip ci" in check
    assert {"backend", "frontend", "mobile", "officer"} <= set(stats["needs"])
    assert "refs/heads/main" in stats["if"]
    uses = [step.get("uses", "") for step in stats["steps"]]
    assert any(u.startswith("actions/download-artifact@") for u in uses)
    assert any(u.startswith("actions/upload-artifact@") for u in uses)
    # every count the script reads is uploaded by the job that produces it
    artifacts = {(s.get("with") or {}).get("name") for j in data["jobs"].values() for s in j["steps"]}
    assert {"count-backend", "count-web", "count-soul_app", "count-officer_app"} <= artifacts


def test_the_e2e_jobs_run_in_playwrights_image_at_the_locked_version():
    """User decision 2026-11-21 (the CI timing audit of 2026-11-20 (not in this repo) §5.4): the E2E jobs run in Playwright's own
    image instead of `playwright install --with-deps` (its apt step once took 773 s). The image carries one
    Playwright's browsers; a different @playwright/test looks for other builds and fails to launch, so the tag
    has to follow package-lock.json."""
    lock = json.loads((WORKFLOWS.parents[1] / "package-lock.json").read_text())["packages"]
    versions = {lock[f"node_modules/{name}"]["version"] for name in ("@playwright/test", "playwright", "playwright-core")}
    assert len(versions) == 1, versions
    (version,) = versions
    data, _ = _load("ci.yml")
    e2e = [n for n, j in data["jobs"].items() if any("playwright test" in s.get("run", "") for s in j["steps"])]
    assert {"e2e", "e2e-demo"} <= set(e2e), e2e
    for name in e2e:
        job = data["jobs"][name]
        assert (job.get("container") or {}).get("image") == f"mcr.microsoft.com/playwright:v{version}-noble", name
        assert not [s for s in job["steps"] if "playwright install" in s.get("run", "")], f"{name} installs browsers again"


def test_a_red_scheduled_run_is_not_followed_by_skips_that_read_as_green():
    """2026-12-27: run 50261162918 (12-18) failed on npm audit, and the days after it were skips — which conclude
    `success`, so the Actions page showed green over a red main. With no new commit, `changes` may skip only when the
    last completed scheduled run concluded success; anything else, a failed query included, runs the suite."""
    data, _ = _load("ci.yml")
    changes = data["jobs"]["changes"]
    check = " ".join(step.get("run", "") for step in changes["steps"])
    (query,) = [ln.strip() for ln in check.splitlines() if "gh run list" in ln]
    for part in ("--workflow ci.yml", "--branch main", "--event schedule", "--status completed", "--limit 1", "conclusion"):
        assert part in query, (part, query)
    # run=false only behind an explicit "success"; every other answer runs.
    assert '[ "$last" = "success" ]' in check and check.count("run=false") == 1, check
    assert changes["permissions"] == {"contents": "read", "actions": "read"}, changes["permissions"]
    readers = [n for n, j in data["jobs"].items() if "actions" in (j.get("permissions") or {})]
    assert readers == ["changes"], readers


def _needs(job):
    needs = job.get("needs") or []
    return [needs] if isinstance(needs, str) else needs


def test_a_red_audit_does_not_skip_the_e2e_and_stats_jobs():
    """2026-12-27: npm audit was the last step of `frontend`, so a new advisory failed that job and skipped e2e,
    e2e-demo and stats (`needs: frontend`). The audits are their own jobs now, and no job waits on them."""
    data, _ = _load("ci.yml")
    jobs = data["jobs"]
    auditing = {n for n, j in jobs.items() for s in j["steps"] if re.search(r"npm@11 audit|pip-audit --", s.get("run", ""))}
    assert auditing == {"audit-npm", "audit-pip"}, auditing
    needed = {n for j in jobs.values() for n in _needs(j)}
    assert not auditing & needed, auditing & needed
    (npm,) = [s["run"] for s in jobs["audit-npm"]["steps"] if "audit" in s.get("run", "")]
    assert "--audit-level=high" in npm and "cd frontend" in npm, npm
    (pip,) = [s["run"] for s in jobs["audit-pip"]["steps"] if "pip-audit --" in s.get("run", "")]
    assert "-r requirements.lock" in pip and "--strict" in pip, pip
    for name in auditing:
        assert "continue-on-error" not in str(jobs[name]), name


def test_the_backend_shards_cover_the_suite_and_the_floor_is_checked_on_their_union():
    """2026-12-27: the backend suite runs in matrix shards (.github/ci_shard.py). Every shard number from 0 to
    CI_SHARDS-1 is in the matrix (a missing one drops part of the suite, green), the floor is off per shard and
    backend-coverage applies it to the combined data, at the value pytest.ini's addopts sets."""
    data, _ = _load("ci.yml")
    jobs = data["jobs"]
    backend = jobs["backend"]
    (run,) = [s for s in backend["steps"] if "python -m pytest" in s.get("run", "")]
    total = int(run["env"]["CI_SHARDS"])
    assert backend["strategy"]["matrix"]["shard"] == list(range(total)), backend["strategy"]
    assert backend["strategy"]["fail-fast"] is False
    assert run["env"]["PYTHONPATH"].endswith("/.github") and (WORKFLOWS.parent / "ci_shard.py").is_file()
    (command,) = [ln for ln in run["run"].splitlines() if ln.strip().startswith("python -m pytest")]
    assert "-p ci_shard" in command and "--cov-fail-under=0" in command, command
    cov = jobs["backend-coverage"]
    assert _needs(cov) == ["backend"]
    floor = " ".join(s.get("run", "") for s in cov["steps"])
    assert "grep '^addopts' pytest.ini" in floor and "--cov-fail-under=" in floor
    assert f"-eq {total}" in floor, "backend-coverage counts a different number of shards"
    assert "coverage combine" in floor and 'coverage report --fail-under="$floor"' in floor
    assert re.search(r"^addopts = .*--cov-fail-under=\d", (WORKFLOWS.parents[1] / "pytest.ini").read_text(), re.M)
    assert "backend-coverage" in jobs["stats"]["needs"]
    assert [s for s in cov["steps"] if (s.get("with") or {}).get("name") == "count-backend"]


def test_the_shard_plugin_puts_every_test_file_in_exactly_one_shard():
    spec = importlib.util.spec_from_file_location("ci_shard", WORKFLOWS.parent / "ci_shard.py")
    plugin = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(plugin)
    items = [SimpleNamespace(nodeid=f"backend/tests/test_{f}.py::test_{t}") for f in range(40) for t in range(3)]
    kept = []
    for shard in range(4):
        dropped = []
        config = SimpleNamespace(hook=SimpleNamespace(pytest_deselected=lambda items, d=dropped: d.extend(items)))
        chosen = list(items)
        with pytest.MonkeyPatch.context() as mp:
            mp.setenv("CI_SHARD", str(shard))
            mp.setenv("CI_SHARDS", "4")
            plugin.pytest_collection_modifyitems(config, chosen)
        assert len(chosen) + len(dropped) == len(items)
        files = lambda xs: {x.nodeid.split("::")[0] for x in xs}  # noqa: E731
        assert not files(chosen) & files(dropped), "a file split across shards"
        kept += chosen
    assert sorted(i.nodeid for i in kept) == sorted(i.nodeid for i in items)


def test_the_three_e2e_legs_serve_one_build():
    """2026-12-27: the three legs ran the same `npm run build` three times. e2e-build builds once, in the same image
    and as the same user, and uploads `.next` (a dot-directory, so include-hidden-files); the legs download it."""
    data, _ = _load("ci.yml")
    jobs = data["jobs"]
    build, e2e = jobs["e2e-build"], jobs["e2e"]
    assert build["container"] == e2e["container"], (build["container"], e2e["container"])
    assert build["env"] == e2e["env"]
    assert {"e2e-build", "frontend"} <= set(_needs(e2e))
    assert any("npm run build" in s.get("run", "") for s in build["steps"])
    assert not [s for s in e2e["steps"] if "build" in s.get("run", "")], "an e2e leg builds again"
    (up,) = [s["with"] for s in build["steps"] if s.get("uses", "").startswith("actions/upload-artifact@")]
    (down,) = [s["with"] for s in e2e["steps"] if s.get("uses", "").startswith("actions/download-artifact@")]
    assert up["include-hidden-files"] is True and "frontend/.next/" in up["path"]
    assert down["name"] == up["name"] and down["path"] == "frontend/.next"


def test_no_job_that_runs_outside_code_may_write_to_the_repository():
    """A writing token belongs to a job that installs nothing: npm, CocoaPods and Xcode scripts run other people's code."""
    for path in WORKFLOWS.glob("*.yml"):
        data, _ = _load(path.name)
        assert (data.get("permissions") or {}).get("contents") != "write", path.name
        for name, job in data["jobs"].items():
            if (job.get("permissions") or {}).get("contents") == "write":
                ran = " ".join(step.get("run", "") + step.get("uses", "") for step in job["steps"])
                assert not any(w in ran for w in ("npm ci", "npx ", "pod install", "setup-node-npm11", "pip install")), f"{path.name}: {name}"
