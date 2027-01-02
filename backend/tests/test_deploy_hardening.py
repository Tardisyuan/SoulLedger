"""Deployment hardening from the 2026-10-31 review, section B (items 13-19).

B13 TLS out of the box: nginx's listener comes from scripts/nginx-entrypoint.sh, which
    turns HTTPS on only when the certificate exists, so a missing one never stops nginx.
B14 alerts / off-site required (check-deploy-env.sh; the script side is test_backup_scripts.py).
B15 every service's docker log is size-capped.
B16/B17 backup encryption and the wider restore drill: test_backup_scripts.py.
B18/B19 Redis keeps its queue across a recreate, its healthcheck authenticates, every
    *_RETENTION_DAYS settings.py reads reaches the containers, the worker pool is sized.
"""
import json
import os
import re
import subprocess
from pathlib import Path

import pytest
import yaml

REPO_ROOT = Path(__file__).resolve().parents[2]
BASE = REPO_ROOT / "docker-compose.yml"
PROD = REPO_ROOT / "docker-compose.production.yml"
COMPOSE_FILES = [BASE, PROD, REPO_ROOT / "docker-compose.override.yml", REPO_ROOT / "docker-compose.staging.yml"]
NGINX_CONF = REPO_ROOT / "nginx.conf"
ENTRY = REPO_ROOT / "scripts" / "nginx-entrypoint.sh"
CHECK = REPO_ROOT / "scripts" / "check-deploy-env.sh"
SETTINGS = REPO_ROOT / "backend" / "config" / "settings.py"
DEPLOYMENT_DOC = REPO_ROOT / "docs" / "DEPLOYMENT.md"


def _yaml(path):
    return yaml.safe_load(path.read_text())


def _live_lines(text):
    return [line for line in text.splitlines() if not line.strip().startswith("#")]


# -- B13 ---------------------------------------------------------------------

def _render(tmp_path, domain="example.com", cert=True):
    le = tmp_path / "le"
    if cert:
        (le / "live" / domain).mkdir(parents=True)
        for name in ("fullchain.pem", "privkey.pem"):
            (le / "live" / domain / name).write_text("pem\n")
    out = tmp_path / "tls"
    env = {"PATH": "/usr/bin:/bin", "LETSENCRYPT_DIR": str(le), "NGINX_TLS_DIR": str(out),
           "NGINX_RENDER_ONLY": "1", "TLS_DOMAIN": domain}
    p = subprocess.run(["sh", str(ENTRY)], env=env, capture_output=True, text=True)
    assert p.returncode == 0, p.stderr
    return p, (out / "listen.conf").read_text(), (out / "redirect.conf").read_text(), le


def test_with_a_certificate_nginx_listens_on_443_and_port_80_only_redirects(tmp_path):
    p, listen, redirect, le = _render(tmp_path)
    assert "nginx: https" in p.stdout
    assert "listen 443 ssl;" in listen
    assert f"ssl_certificate     {le}/live/example.com/fullchain.pem;" in listen
    assert f"ssl_certificate_key {le}/live/example.com/privkey.pem;" in listen
    assert "listen 80" not in listen
    assert re.search(r"listen 80;.*location /\.well-known/acme-challenge/ \{\s*root /var/www/certbot;"
                     r".*location / \{\s*return 301 https://\$host\$request_uri;", redirect, re.S)


@pytest.mark.parametrize("domain,cert", [("example.com", False), ("", False)])
def test_without_a_certificate_nginx_still_starts_on_plain_80(tmp_path, domain, cert):
    p, listen, redirect, _ = _render(tmp_path, domain=domain, cert=cert)
    assert "nginx: http" in p.stdout and "WARNING" in p.stderr
    assert listen.strip() == "listen 80;"
    assert "443" not in listen and "ssl_certificate" not in listen
    assert redirect == ""


def test_nginx_conf_takes_its_listeners_from_the_rendered_files_only():
    """No hand-edited `listen` left to forget: both are includes the entrypoint writes,
    and the redirect server sits outside the one app server block."""
    live = "\n".join(_live_lines(NGINX_CONF.read_text()))
    assert not re.search(r"^\s*listen\b", live, re.M)
    assert "ssl_certificate" not in live
    assert live.index("include /etc/nginx/tls/redirect.conf;") < live.index("server {")
    first_server = live[live.index("server {"):]
    assert first_server.splitlines()[1].strip() == "include /etc/nginx/tls/listen.conf;"
    assert live.count("server {") == 1


def test_production_nginx_runs_the_entrypoint_with_the_domain():
    nginx = _yaml(PROD)["services"]["nginx"]
    assert nginx["command"] == ["/bin/sh", "/nginx-entrypoint.sh"]
    assert "./scripts/nginx-entrypoint.sh:/nginx-entrypoint.sh:ro" in nginx["volumes"]
    assert "/etc/letsencrypt:/etc/letsencrypt:ro" in nginx["volumes"]
    assert nginx["environment"]["TLS_DOMAIN"] == "${TLS_DOMAIN:-}"
    assert {"0.0.0.0:80:80", "0.0.0.0:443:443"} <= set(nginx["ports"])
    # renewal reload still keyed on the marker certbot's deploy-hook touches
    code = _shell_code(ENTRY.read_text())
    assert '"$LE/.deployed" -nt /tmp/.reloaded' in code
    assert "nginx -s reload" in code


def _shell_code(text):
    """The script with its `#` comments removed (a `#` at line start or after whitespace), so a
    commented-out command does not count as one (审计 2026-11-11 G-05)."""
    return "\n".join(re.sub(r"(^|\s)#.*$", "", line) for line in text.splitlines())


def test_a_commented_out_reload_is_not_a_reload():
    """什么改动会让上一条红:把 entrypoint 里 `nginx -s reload` 那一行注释掉(或删掉,只在注释里提到它)。"""
    assert "nginx -s reload" not in _shell_code("#   nginx -s reload && touch /tmp/.reloaded\n  : # nginx -s reload")
    assert "nginx -s reload" in _shell_code("    nginx -s reload && touch /tmp/.reloaded  # renewed")


def _check(tmp_path, env, cert=True, **process_env):
    f = tmp_path / "check.env"
    f.write_text("".join(f"{k}={v}\n" for k, v in env.items()))
    le = tmp_path / "le-check"
    if cert:
        (le / "live" / "example.com").mkdir(parents=True, exist_ok=True)
        (le / "live" / "example.com" / "fullchain.pem").write_text("pem\n")
    p = subprocess.run(["bash", str(CHECK), str(f)], capture_output=True, text=True,
                       env={"PATH": os.environ["PATH"], "LETSENCRYPT_DIR": str(le), **process_env})
    return p.returncode, p.stdout


def _good():
    from cryptography.fernet import Fernet
    return {
        "SECRET_KEY": "s" * 40, "ALLOWED_HOSTS": "example.com", "DESK_URL": "https://example.com",
        "ENCRYPTION_KEY": Fernet.generate_key().decode(), "DB_PASSWORD": "d", "REDIS_PASSWORD": "r",
        "NEXT_PUBLIC_API_URL": "https://example.com/api/v1", "TLS_DOMAIN": "example.com",
        "OPS_ALERT_WEBHOOK_URL": "https://hooks.example/o", "BACKUP_OFFSITE_REMOTE": "box:sl",
        "BACKUP_AGE_RECIPIENT": "age1" + "q" * 58,
    }


def _lines(out, kind):
    return [line for line in out.splitlines() if line.startswith(kind)]


def test_check_passes_a_complete_production_env(tmp_path):
    code, out = _check(tmp_path, _good())
    assert code == 0, out
    assert not _lines(out, "FAIL") and not _lines(out, "WARN  no certificate")
    assert any("certificate found" in line for line in _lines(out, "PASS"))


def test_check_refuses_https_redirect_without_a_domain_or_a_certificate(tmp_path):
    env = _good()
    del env["TLS_DOMAIN"]
    code, out = _check(tmp_path, env)
    assert code == 1 and "FAIL  TLS_DOMAIN is missing" in out
    sub = tmp_path / "nocert"
    sub.mkdir()
    code, out = _check(sub, _good(), cert=False)
    assert code == 1, out
    assert any("no certificate at" in line for line in _lines(out, "FAIL"))


def test_check_allows_the_first_issuance_bring_up_and_staging(tmp_path):
    code, out = _check(tmp_path, {**_good(), "ALLOW_NO_TLS_CERT": "1"}, cert=False)
    assert code == 0, out
    assert any("ALLOW_NO_TLS_CERT=1" in line for line in _lines(out, "WARN"))
    env = {**_good(), "SECURE_SSL_REDIRECT": "false"}
    del env["TLS_DOMAIN"]
    code, out = _check(tmp_path, env, cert=False)
    assert code == 0, out
    assert "WARN  SECURE_SSL_REDIRECT is off" in out


# -- B14 ---------------------------------------------------------------------

@pytest.mark.parametrize("var,flag", [("OPS_ALERT_WEBHOOK_URL", "ALLOW_NO_ALERTS"),
                                      ("BACKUP_OFFSITE_REMOTE", "ALLOW_NO_OFFSITE")])
def test_check_refuses_no_alerts_or_no_offsite_unless_waived(tmp_path, var, flag):
    env = _good()
    del env[var]
    if var == "BACKUP_OFFSITE_REMOTE":
        del env["BACKUP_AGE_RECIPIENT"]
    code, out = _check(tmp_path, env)
    assert code == 1, out
    assert any(line.startswith(f"FAIL  {var} is empty") for line in out.splitlines()), out
    for waived in ({**env, flag: "1"}, env):  # in the file, or on the command line
        code, out = _check(tmp_path, waived, **({} if flag in waived else {flag: "1"}))
        assert code == 0, out
        assert any(line.startswith(f"WARN  {var} is empty and {flag}=1") for line in out.splitlines()), out


def test_check_refuses_an_unencrypted_offsite_unless_waived_and_a_malformed_key(tmp_path):
    env = _good()
    del env["BACKUP_AGE_RECIPIENT"]
    code, out = _check(tmp_path, env)
    assert code == 1 and any("BACKUP_AGE_RECIPIENT is empty" in line for line in _lines(out, "FAIL")), out
    code, out = _check(tmp_path, {**env, "ALLOW_PLAINTEXT_OFFSITE": "1"})
    assert code == 0 and any("off-site backups are unencrypted" in line for line in _lines(out, "WARN")), out
    code, out = _check(tmp_path, {**_good(), "BACKUP_AGE_RECIPIENT": "AGE-SECRET-KEY-1ABC"})
    assert code == 1 and any("BACKUP_AGE_RECIPIENT is not" in line for line in _lines(out, "FAIL")), out
    assert "AGE-SECRET-KEY-1ABC" not in out


def test_production_backup_is_strict_and_its_health_needs_a_clean_run():
    backup = _yaml(PROD)["services"]["backup"]
    env = backup["environment"]
    assert env["BACKUP_STRICT"] == "1"
    for name in ("ALLOW_NO_ALERTS", "ALLOW_NO_OFFSITE", "BACKUP_AGE_RECIPIENT", "ALLOW_PLAINTEXT_OFFSITE"):
        assert env[name] == f"${{{name}:-}}"
    assert "test -f /backups/.backup-ok" in backup["healthcheck"]["test"][1]
    cmd = backup["command"][0]
    assert "/scripts/backup-db.sh /backups || [ $$? -eq 3 ]" in cmd  # exit 3 still starts cron
    assert "apk add --no-cache age" in cmd


# -- B15 ---------------------------------------------------------------------

@pytest.mark.parametrize("path", COMPOSE_FILES, ids=lambda p: p.name)
def test_every_service_logs_with_a_size_cap(path):
    base = _yaml(BASE)["services"]
    data = _yaml(path)
    for name, svc in data["services"].items():
        logging = svc.get("logging") or base.get(name, {}).get("logging")
        assert logging, f"{path.name}: {name} has no logging (and none from the base file)"
        assert logging["driver"] == "json-file"
        assert logging["options"]["max-size"] and int(logging["options"]["max-file"]) >= 1
    # the anchors are the only definition, so the two copies cannot drift apart
    if path in (BASE, PROD):
        assert data["x-logging"] == _yaml(BASE)["x-logging"]


# -- B18 / B19 -----------------------------------------------------------------

def test_redis_persists_its_queue_and_its_healthcheck_needs_a_pong():
    base, prod = _yaml(BASE), _yaml(PROD)
    redis = base["services"]["redis"]
    assert "redis_data:/data" in redis["volumes"] and "redis_data" in base["volumes"]
    assert "--appendonly yes" in redis["command"]
    assert "--appendonly yes" in prod["services"]["redis"]["command"]
    assert "--requirepass" in prod["services"]["redis"]["command"]
    assert redis["healthcheck"]["test"] == ["CMD-SHELL", "redis-cli ping | grep -qx PONG"]
    assert prod["services"]["redis"]["environment"]["REDISCLI_AUTH"].startswith("${REDIS_PASSWORD")


def test_every_retention_setting_reaches_the_containers_with_settings_default():
    read = dict(re.findall(r'os\.getenv\("([A-Z_]+_RETENTION_DAYS)", "(\d+)"\)', SETTINGS.read_text()))
    assert len(read) >= 10
    env = _yaml(BASE)["x-django-env"]
    for name, default in read.items():
        assert env.get(name) == f"${{{name}:-{default}}}", name
    # and nothing in the app reads one that settings.py does not define
    app_reads = set()
    for py in (REPO_ROOT / "backend" / "apps").rglob("*.py"):
        app_reads |= set(re.findall(r'getenv\("([A-Z_]+_RETENTION_DAYS)"', py.read_text()))
    assert app_reads <= set(read)


def test_the_worker_pool_is_sized_for_its_memory_limit():
    cmd = _yaml(BASE)["services"]["celery"]["command"]
    m = re.search(r"--concurrency=(\d+)", cmd)
    assert m and 1 <= int(m.group(1)) <= 2
    assert "--max-memory-per-child=" in cmd
    assert _yaml(PROD)["services"]["celery"]["deploy"]["resources"]["limits"]["memory"] == "512m"


# -- B16 docs: the keys that make an encrypted backup readable ---------------------

def test_deployment_doc_says_the_keys_live_apart_from_the_backups():
    doc = DEPLOYMENT_DOC.read_text()
    section = doc[doc.index("### 备份加密"):]
    section = section[:section.index("\n### ", 1)]
    for name in ("ENCRYPTION_KEY", "ENCRYPTION_KEY_FALLBACKS", "SECRET_KEY", "SECRET_KEY_FALLBACKS",
                 "BACKUP_AGE_RECIPIENT", "BACKUP_AGE_IDENTITY"):
        assert name in section, name


def test_nginx_answers_for_the_grabs_waiting_room_with_its_code():
    """What is over the rate on the grab's exact path never reaches Django: the App waits on this code all the same."""
    from django.urls import reverse

    from apps.core.problem_codes import PROBLEM_CODES

    conf = NGINX_CONF.read_text()
    block = conf[conf.index(f"location = {reverse('me-rebirth-seat')} {{"):]
    # nginx does not count an empty key. 20 a second for each daphne process (one answers about 32).
    replicas = _yaml(PROD)["services"]["backend"]["deploy"]["replicas"]
    assert 'limit_req_zone "grab" zone=grab_limit' in conf
    assert re.search(rf"zone=grab_limit:\S+ rate={20 * replicas}r/s;", conf)
    assert re.search(rf"limit_req zone=grab_limit burst={40 * replicas}\b", block[:block.index("}")])
    assert "error_page 429 = @grab_busy;" in block[:block.index("}")]
    answer = json.loads(re.search(r"location @grab_busy \{.*?return 409 '(.*?)';", conf, re.S).group(1))
    assert answer["code"] == "rebirth_grab_busy" and answer["code"] in PROBLEM_CODES and answer["retry_after"] > 0


# -- 2027-01-02: one nginx worker, and processes killed in the middle of their work --------------------------

def test_nginx_uses_every_core_and_has_the_descriptors_for_its_connections():
    conf = "\n".join(_live_lines(NGINX_CONF.read_text()))
    assert re.search(r"^worker_processes auto;", conf, re.M)
    files = int(re.search(r"worker_rlimit_nofile (\d+);", conf)[1])
    # A proxied request holds the client's connection and the backend's.
    assert files >= 2 * int(re.search(r"worker_connections (\d+);", conf)[1])


def test_daphne_is_the_process_docker_stops():
    """Under `sh -c` without exec the shell is pid 1, never passes SIGTERM on, and daphne is killed after 10 s."""
    assert _yaml(BASE)["services"]["backend"]["command"].startswith("daphne ")
    assert "command" not in _yaml(PROD)["services"]["backend"]


def test_the_workers_get_time_to_finish_and_the_batch_one_takes_one_job():
    services = _yaml(BASE)["services"]
    assert services["celery"]["stop_grace_period"] == "2m"
    assert services["celery-batch"]["stop_grace_period"] == "5m"
    assert "--disable-prefetch" in services["celery-batch"]["command"]


# -- 2027-01-02: migrations are a step of their own; several backends ------------------------------------------


def test_only_the_migrate_service_migrates_and_every_django_process_waits_for_it():
    services = _yaml(BASE)["services"]
    for path in COMPOSE_FILES:
        for name, service in _yaml(path)["services"].items():
            if "manage.py" in str(service.get("command")):
                assert name == "migrate", f"{path.name}: {name} runs manage.py at every start"
    assert services["migrate"]["restart"] == "no"
    django = [n for n, s in services.items() if s.get("image") == "soulledger-backend" and n != "migrate"]
    assert len(django) == 5
    for name in django:
        assert services[name]["depends_on"]["migrate"] == {"condition": "service_completed_successfully"}, name


def test_production_runs_the_same_steps_and_seeds_only_an_empty_database():
    def steps(path):
        return re.findall(r"manage\.py ([^&\"]+?)\s*(?:&&|\"|$)", _yaml(path)["services"]["migrate"]["command"])

    assert [s.replace(" --if-empty", "") for s in steps(PROD)] == steps(BASE)
    assert "seed_mythology --if-empty" in steps(PROD) and "sync_permissions" in steps(PROD)


def test_the_health_check_asks_by_an_allowed_name():
    """`127.0.0.1` is in no real ALLOWED_HOSTS: 400, and the backend was unhealthy for good."""
    assert "'Host': os.environ['ALLOWED_HOSTS']" in _yaml(BASE)["services"]["backend"]["healthcheck"]["test"][-1]


def test_nginx_follows_the_containers_behind_a_name():
    conf = "\n".join(_live_lines(NGINX_CONF.read_text()))
    for name, port in (("backend", 8000), ("frontend", 3000)):
        assert re.search(rf"upstream {name} \{{\s*zone \S+ \S+;\s*server {name}:{port} resolve;", conf), name
    assert "proxy_connect_timeout 1s;" in conf
    major, minor = map(int, re.match(r"nginx:(\d+)\.(\d+)-", _yaml(PROD)["services"]["nginx"]["image"]).groups())
    assert (major, minor) >= (1, 28)  # `resolve` in an upstream: 1.27.3


def _deploy(tmp_path, *, running, fail=""):
    """scripts/deploy.sh production with a `docker` that records its calls."""
    root, bin_ = tmp_path / "repo", tmp_path / "bin"
    (root / "scripts").mkdir(parents=True)
    bin_.mkdir()
    (root / "scripts" / "deploy.sh").write_text((REPO_ROOT / "scripts" / "deploy.sh").read_text())
    (root / "scripts" / "check-deploy-env.sh").write_text("#!/bin/sh\n")
    (root / "scripts" / "check-deploy-env.sh").chmod(0o755)
    (root / ".env.production").write_text("A=1\n")
    (root / "nginx.conf").write_text("conf\n")
    log = tmp_path / "calls"
    (bin_ / "sleep").write_text("#!/bin/sh\n")
    (bin_ / "docker").write_text(f"""#!/bin/bash
args="$*"; args="${{args#compose -f docker-compose.yml -f docker-compose.production.yml }}"
echo "$args" >> {log}
[ -n "{fail}" ] && [[ "$args" == {fail or "-"}* ]] && exit 1
case "$args" in
  "ps -aq backend") echo old1; echo new1;;
  "ps -q"*) [ "{running}" = 1 ] && echo old1;;
  "config --services") printf 'db\\nmigrate\\nbackend\\nnginx\\n';;
  *Health.Status*) echo healthy;;
  *Config.Image*) echo soulledger-backend;;
  "exec -T nginx cat"*) echo conf;;
esac
exit 0
""")
    for f in bin_.iterdir():
        f.chmod(0o755)
    p = subprocess.run(["bash", str(root / "scripts" / "deploy.sh"), "production"], capture_output=True, text=True,
                       env={"PATH": f"{bin_}:{os.environ['PATH']}"})
    return p, log.read_text().splitlines()


def _at(calls, start):
    return next(i for i, c in enumerate(calls) if c.startswith(start))


def test_deploy_backs_up_then_migrates_then_replaces_the_backend_then_the_rest(tmp_path):
    p, calls = _deploy(tmp_path, running=1)
    assert p.returncode == 0, p.stderr
    order = [_at(calls, s) for s in ("tag ", "build", "exec -T backup", "run --rm -T migrate", "up -d --no-deps --no-recreate",
                                     "stop old1", "up -d --no-deps db backend nginx", "exec -T backend python manage.py post_deploy")]
    assert order == sorted(order)
    assert "stop new1" not in calls


@pytest.mark.parametrize("fail", ["exec -T backup", "run --rm -T migrate"])
def test_a_failed_backup_or_migration_leaves_what_runs_alone(tmp_path, fail):
    p, calls = _deploy(tmp_path, running=1, fail=fail.replace(" ", "\\ "))
    assert p.returncode == 1
    assert not [c for c in calls if c.startswith(("up ", "stop ", "rm ", "restart "))]


def test_the_first_deploy_has_nothing_to_back_up_or_replace(tmp_path):
    p, calls = _deploy(tmp_path, running=0)
    assert not [c for c in calls if c.startswith(("exec -T backup", "stop ", "tag "))]
    assert _at(calls, "run --rm -T migrate") < _at(calls, "up -d --no-deps db backend nginx")


def _watch(tmp_path, rows, *, disk=10):
    """scripts/watch-stack.sh against `docker compose ps` rows; what it told and what it did."""
    root, bin_ = tmp_path / "repo", tmp_path / "bin"
    (root / "scripts").mkdir(parents=True, exist_ok=True)
    bin_.mkdir(exist_ok=True)
    for name in ("watch-stack.sh", "ops-alert.sh"):
        (root / "scripts" / name).write_text((REPO_ROOT / "scripts" / name).read_text())
    calls = tmp_path / "calls"
    calls.write_text("")
    (bin_ / "docker").write_text(f"""#!/bin/bash
case "$*" in
  *"config --services") printf 'db\nredis\nmigrate\nbackend\ncelery\nbackup\n';;
  *" ps -a "*) printf '{rows}';;
  *) echo "$*" >> {calls};;
esac
""")
    (bin_ / "curl").write_text(f'#!/bin/bash\necho "told $*" >> {calls}\n')
    (bin_ / "pgrep").write_text("#!/bin/sh\nexit 1\n")
    (bin_ / "df").write_text(f"#!/bin/sh\nprintf 'h\\n/d 1 1 1 {disk}%% /\\n'\n")
    for f in bin_.iterdir():
        f.chmod(0o755)
    p = subprocess.run(["bash", str(root / "scripts" / "watch-stack.sh")], capture_output=True, text=True,
                       env={"PATH": f"{bin_}:{os.environ['PATH']}", "WATCH_STATE_DIR": str(tmp_path / "state"),
                            "OPS_ALERT_WEBHOOK_URL": "https://alerts.test/x"})
    assert p.returncode == 0, p.stderr
    lines = calls.read_text().splitlines()
    return [c for c in lines if c.startswith("restart")], [c for c in lines if c.startswith("told")]


_UP = {"db": "running healthy d1", "redis": "running healthy r1", "migrate": "exited m1",
       "backend": "running healthy b1", "celery": "running healthy c1", "backup": "running healthy k1"}


def _rows(**changed):
    return "".join(f"{name} {state}\\n" for name, state in {**_UP, **changed}.items())


def test_the_watch_is_silent_while_all_is_well(tmp_path):
    assert _watch(tmp_path, _rows()) == ([], [])


def test_the_watch_restarts_what_hangs_once_and_tells_once_a_day_and_when_it_is_over(tmp_path):
    hung = _rows(celery="running unhealthy c1")
    restarts, told = _watch(tmp_path, hung)
    assert restarts == ["restart c1"]
    assert len(told) == 1 and "hung (unhealthy); restarted" in told[0]
    assert _watch(tmp_path, hung) == ([], [])  # two minutes later: still coming up
    mark = tmp_path / "state" / "celery.restarted"
    ten_minutes_ago = mark.stat().st_mtime - 600
    os.utime(mark, (ten_minutes_ago, ten_minutes_ago))
    restarts, told = _watch(tmp_path, hung)
    assert restarts == [] and len(told) == 1 and "still unhealthy after a restart" in told[0]
    restarts, told = _watch(tmp_path, _rows())
    assert restarts == [] and len(told) == 2 and all("recovered" in t for t in told)


def test_the_watch_restarts_nothing_while_the_database_is_down_and_never_the_database(tmp_path):
    restarts, told = _watch(tmp_path, _rows(db="running unhealthy d1", backend="running unhealthy b1"))
    assert restarts == []
    assert len(told) == 2


@pytest.mark.parametrize(("rows", "disk", "word"), [
    (_rows(backup="running unhealthy k1"), 10, "backup: unhealthy"),
    (_rows(celery="exited c1"), 10, "celery: not running (exited)"),
    (_rows(), 93, "disk: 93 % full"),
])
def test_the_watch_tells_what_it_cannot_mend(tmp_path, rows, disk, word):
    restarts, told = _watch(tmp_path, rows, disk=disk)
    assert restarts == [] and len(told) == 1 and word in told[0]
    assert _watch(tmp_path, rows, disk=disk) == ([], [])  # once a day, not every two minutes


def test_a_starting_container_is_asked_again_within_seconds():
    """With `interval: 30s` alone the first answer came at second 30, and a deploy waited for it."""
    services = yaml.safe_load((REPO_ROOT / "docker-compose.yml").read_text())["services"]
    for name in ("backend", "frontend", "celery", "celery-batch", "celery-outbound", "celery-beat"):
        assert services[name]["healthcheck"]["start_interval"] in ("2s", "10s"), name
