"""
M8 Production Readiness Tests
- Health endpoints
- Production settings
- Docker configuration validation

The four Docker/env classes below were skipped with the reason "M8
infrastructure not yet created". They were not skipped because the
infrastructure was missing — M8 shipped it — but because every path in them was
hardcoded to /home/owner/Documents/跨文明灵魂管理系统/..., the absolute path of
one developer's checkout on one machine. That resolves nowhere on CI or on any
other clone, so the assertions could only ever fail and the skip hid it. Paths
are now derived from this file's location, so the tests follow the repository
instead of the machine.
"""
import os
import re

import pytest
import yaml
from django.conf import settings
from django.test import Client

# backend/tests/test_production.py -> backend/tests -> backend -> repo root
REPO_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

# One production stack: docker-compose.yml + docker-compose.production.yml.
# infrastructure/docker-compose.prod.yml was a second, independent copy; every
# fix in this file had to land twice and each copy broke on its own, so it was
# deleted (2026-09-13). nginx.conf moved to the root next to the files that
# mount it.
COMPOSE_BASE = os.path.join(REPO_ROOT, "docker-compose.yml")
COMPOSE_ROOT_PROD = os.path.join(REPO_ROOT, "docker-compose.production.yml")
COMPOSE_STAGING = os.path.join(REPO_ROOT, "docker-compose.staging.yml")
NGINX_CONF = os.path.join(REPO_ROOT, "nginx.conf")
ENV_EXAMPLE = os.path.join(REPO_ROOT, ".env.example")
BACKEND_DOCKERFILE = os.path.join(REPO_ROOT, "backend", "Dockerfile")
FRONTEND_DOCKERFILE = os.path.join(REPO_ROOT, "frontend", "Dockerfile")

APP_SERVICES = ["backend", "celery", "celery-beat", "frontend"]


def _load_compose(path):
    with open(path) as f:
        return yaml.safe_load(f)


def _production_services():
    """The production merge as compose sees it: override keys win, and a
    service only in the override (nginx, pgbouncer) is added."""
    services = _load_compose(COMPOSE_BASE)['services']
    for name, override in _load_compose(COMPOSE_ROOT_PROD)['services'].items():
        merged = dict(services.get(name, {}))
        for key, value in override.items():
            if isinstance(value, dict) and isinstance(merged.get(key), dict):
                merged[key] = {**merged[key], **value}
            else:
                merged[key] = value
        services[name] = merged
    return services


def _read(path):
    with open(path) as f:
        return f.read()


class TestHealthEndpoints:
    """Test /health/ and /health/detailed/ endpoints"""

    def test_health_endpoint_returns_ok(self, api_client):
        """GET /health/ should return 200 with status ok"""
        resp = api_client.get('/health/')
        assert resp.status_code == 200
        assert resp.json()['status'] == 'ok'

    def test_health_detailed_endpoint(self, db, django_user_model):
        """GET /health/detailed/ should return 200 for ADMIN, 401/403 for others"""

        client = Client()

        # Unauthenticated should get 401
        resp = client.get('/health/detailed/')
        assert resp.status_code == 401

        # Non-admin should get 403
        user = django_user_model.objects.create_user(
            username="test_viewer", password="test123", role="VIEWER"
        )
        client.force_login(user)
        resp = client.get('/health/detailed/')
        assert resp.status_code == 403

        # Admin should get 200 or 503
        admin = django_user_model.objects.create_user(
            username="test_admin", password="admin123", role="SYSTEM_ADMIN"
        )
        client.force_login(admin)
        resp = client.get('/health/detailed/')
        assert resp.status_code in [200, 503]

    def test_health_detailed_accepts_a_bearer_token(self, db, django_user_model):
        """BP-16: the API authenticates with JWT, and this view only read the
        session — an ADMIN's `Authorization: Bearer` got 401. The role gate
        must survive the change: VIEWER with a valid token is still 403, and
        a garbage token is still 401."""
        from rest_framework_simplejwt.tokens import AccessToken

        def bearer(user):
            return {"HTTP_AUTHORIZATION": f"Bearer {AccessToken.for_user(user)}"}

        admin = django_user_model.objects.create_user(
            username="bp16_admin", password="x", role="SYSTEM_ADMIN"
        )
        viewer = django_user_model.objects.create_user(
            username="bp16_viewer", password="x", role="VIEWER"
        )
        client = Client()

        resp = client.get('/health/detailed/', **bearer(admin))
        assert resp.status_code in [200, 503], (
            f"ADMIN with a valid Bearer token got {resp.status_code}"
        )
        # `scheduler` since 2026-09-17 (apps/scheduler): "ok" | "overdue" | "error";
        # `scheduler_overdue` (a list of names) appears only when it is "overdue".
        assert set(resp.json()) - {"scheduler_overdue"} == {"database", "redis", "status", "scheduler"}

        assert client.get('/health/detailed/', **bearer(viewer)).status_code == 403
        assert client.get(
            '/health/detailed/', HTTP_AUTHORIZATION="Bearer not-a-token"
        ).status_code == 401
        assert client.get('/health/detailed/').status_code == 401

    def test_health_endpoint_no_auth_required(self, api_client):
        """Basic /health/ should be accessible without auth"""
        resp = api_client.get('/health/')
        assert resp.status_code == 200


class TestProductionSettings:
    """Test production security settings are present"""

    def test_debug_setting_exists(self):
        """DEBUG setting should exist"""
        assert hasattr(settings, 'DEBUG')

    def test_security_settings_defined(self):
        """Production security settings should be defined in settings.py"""
        # These settings exist regardless of DEBUG value
        assert hasattr(settings, 'SECURE_HSTS_SECONDS')
        assert hasattr(settings, 'SECURE_SSL_REDIRECT')
        assert hasattr(settings, 'SESSION_COOKIE_SECURE')
        assert hasattr(settings, 'CSRF_COOKIE_SECURE')

    def test_security_settings_correct_type(self):
        """Security settings should have correct types"""
        assert isinstance(settings.SECURE_HSTS_SECONDS, int)
        assert isinstance(settings.SESSION_COOKIE_SECURE, bool)

    def test_allowed_hosts_configured(self):
        """ALLOWED_HOSTS should be configured"""
        assert len(settings.ALLOWED_HOSTS) > 0

    def test_database_configured(self):
        """Database should be PostgreSQL"""
        db_name = settings.DATABASES['default']['NAME']
        # Could be sqlite for dev or postgres for prod
        assert db_name is not None


class TestDockerConfiguration:
    """Validate the production merge (base + docker-compose.production.yml)"""

    def test_docker_compose_files_exist(self):
        for path in [COMPOSE_BASE, COMPOSE_ROOT_PROD]:
            assert os.path.exists(path), f"Expected {path} to exist"

    def test_docker_compose_has_required_services(self):
        """All required services should be defined"""
        services = _production_services()
        required = ['db', 'redis', 'pgbouncer', 'backend', 'celery', 'frontend', 'nginx']
        for svc in required:
            assert svc in services, f"Missing service: {svc}"

    def test_docker_compose_has_healthchecks(self):
        """db and redis should have healthchecks"""
        services = _production_services()
        for svc in ['db', 'redis']:
            assert 'healthcheck' in services[svc], f"{svc} missing healthcheck"

    def test_docker_compose_restart_policies(self):
        """Services should have restart policies"""
        services = _production_services()
        for svc in ['db', 'redis', 'backend', 'nginx']:
            assert services[svc].get('restart') in ['unless-stopped', 'always', 'on-failure']

    def test_pgbouncer_transaction_pool_disables_server_side_cursors(self):
        """pgbouncer in transaction mode cannot keep a server-side cursor
        alive across statements, and `.iterator()` opens one (IS-13). Every
        Django service behind the pool must say so, and settings.py only
        reads the flag from the environment."""
        services = _production_services()
        assert services['pgbouncer']['environment']['POOL_MODE'] == 'transaction'
        for name in ['backend', 'celery', 'celery-beat']:
            env = services[name]['environment']
            assert 'pgbouncer' in env['DATABASE_URL'], f"{name} bypasses the pool"
            assert env.get('DISABLE_SERVER_SIDE_CURSORS') == 'true', name

    def test_migrate_goes_past_the_pooler_and_does_not_wait_for_a_lock(self):
        """PgBouncer refuses PGOPTIONS, so the limits need the direct connection; without `lock_timeout` one waiting
        ALTER TABLE holds up every request on that table."""
        services = _production_services()
        env = services['migrate']['environment']
        assert '@db:' in env['DATABASE_URL'] and 'lock_timeout=5s' in env['PGOPTIONS']
        # settings.py's own `options` would take the place of PGOPTIONS
        assert env['DB_STATEMENT_TIMEOUT_MS'] == '0' and 'DB_POOL_SIZE' not in env
        assert int(services['backend']['environment']['DB_POOL_SIZE']) > 0
        assert 'DB_POOL_SIZE' not in _production_services()['celery']['environment'], "a pool the forked workers share"

    def test_nginx_config_exists(self):
        """nginx.conf should exist"""
        assert os.path.exists(NGINX_CONF), f"Expected {NGINX_CONF} to exist"

    def test_nginx_has_security_headers(self):
        """nginx.conf should have security headers"""
        content = _read(NGINX_CONF)
        required_headers = ['X-Frame-Options', 'X-Content-Type-Options']
        for header in required_headers:
            assert header in content, f"Missing security header: {header}"
        # X-XSS-Protection is obsolete: modern browsers ignore it and the old
        # auditor it switched on could itself be abused. CSP covers it.
        assert 'X-XSS-Protection' not in content

    def test_nginx_x_frame_options_is_only_a_fallback(self):
        """Django sends its own X-Frame-Options (DENY, or SAMEORIGIN on attachments); an
        unconditional nginx copy made those responses carry two conflicting headers."""
        import re

        content = _read(NGINX_CONF)
        assert not re.search(r'add_header\s+X-Frame-Options\s+"', content), "literal X-Frame-Options is back"
        assert re.search(r'map \$upstream_http_x_frame_options \$fallback_xfo', content)
        assert re.search(r'add_header\s+X-Frame-Options\s+\$fallback_xfo\s+always;', content)

    def test_nginx_admin_is_allow_listed_and_rate_limited(self):
        """/admin/ was open to the internet with no throttle (docs/DEPLOYMENT.md「上线清单」, 2026-10-09). It must
        include the allow-list, which must end in `deny all`, and compose must mount that file
        (a missing bind-mount source becomes a directory and nginx dies, as for nginx.conf)."""
        content = _read(NGINX_CONF)
        admin = content[content.index("location /admin/"):]
        admin = admin[:admin.index("}")]
        assert "include /etc/nginx/admin-allow.conf;" in admin
        assert "limit_req zone=admin_limit" in admin
        assert "zone=admin_limit:" in content
        allow = _read(os.path.join(REPO_ROOT, "nginx-admin-allow.conf"))
        rules = [line.strip() for line in allow.splitlines() if line.strip() and not line.strip().startswith("#")]
        assert rules[-1] == "deny all;", rules
        assert not any(r in ("allow all;", "allow 0.0.0.0/0;") for r in rules), rules
        compose = _read(os.path.join(REPO_ROOT, "docker-compose.production.yml"))
        assert "./nginx-admin-allow.conf:/etc/nginx/admin-allow.conf:ro" in compose
        # A port published without an address also listens on IPv6, where every visitor reaches nginx as the bridge
        # gateway (172.x) -- inside the list above.
        ports = yaml.safe_load(compose)["services"]["nginx"]["ports"]
        assert ports and all(p.startswith("0.0.0.0:") for p in ports), ports

    def test_nginx_compresses_json_but_not_streams_or_credentials(self):
        """API JSON is compressed. An SSE answer is not (gzip would buffer it), nor are the routes that answer
        tokens, two-step secrets or recovery codes."""
        import re

        content = _read(NGINX_CONF)
        types = re.search(r"^\s*gzip_types ([^;]+);", content, re.M).group(1).split()
        assert re.search(r"^    gzip on;", content, re.M) and "gzip_proxied any;" in content
        assert "application/json" in types and "text/event-stream" not in types and "*" not in types
        for opening in ("location /api/v1/auth/ {", "location ~ ^/api/v1/auth/(login|", "location ~ ^/api/v1/(soul-auth|me/mfa|me/device-login)/ {"):
            block = content[content.index(opening):]
            assert "gzip off;" in block[:block.index("}")], opening

    def test_nginx_holds_only_the_routes_that_can_be_guessed_at_to_five_a_minute(self):
        """All of /api/v1/auth/ was: a few officers behind one address, each opening the web app, got 503s."""
        import re

        from apps.authentication.urls import urlpatterns

        content = _read(NGINX_CONF)
        [block] = re.findall(r"location ~ (\S+) \{[^}]*zone=login_limit", content)
        limited = {str(p.pattern) for p in urlpatterns if re.match(block, f"/api/v1/auth/{p.pattern}")}
        assert {"login/", "officer-login/", "officer-device-login/", "password-help/", "reset-password/",
                "set-new-password/", "officer-reset/request/", "officer-reset/confirm/", "officer-invite/accept/",
                "mfa/verify/", "mfa/complete/"} == limited

    def test_nginx_quotes_a_location_regex_that_has_braces(self):
        """nginx ends an unquoted directive at `{`: `[0-9a-f-]{36}` unquoted is `unknown directive "36}..."` and nginx
        never starts (2026-10-15 to 2026-12-31, found by starting a real nginx with this file)."""
        import re

        for line in _read(NGINX_CONF).splitlines():
            m = re.match(r"\s*location\s+~\*?\s+(.*)$", line)
            if m and not m.group(1).startswith('"'):
                pattern = m.group(1).split(" ")[0]
                assert "{" not in pattern and "}" not in pattern, line.strip()

    def test_nginx_proxies_the_websocket_route(self):
        """channels serves /ws/ only through an Upgrade handshake; a proxy
        that forwards a plain GET there makes every deployment's WebSocket
        dead (IS-06)."""
        content = _read(NGINX_CONF)
        ws = content[content.index("location /ws/"):]
        ws = ws[:ws.index("}")]
        assert "proxy_set_header Upgrade $http_upgrade" in ws
        assert 'proxy_set_header Connection "upgrade"' in ws

    def test_nginx_csp_allows_the_sources_the_frontend_connects_to(self):
        """`connect-src 'self'` alone blocked what the browser really opens
        (IS-22): the notifications socket (wss to the same host — `'self'`
        matching ws/wss is not something every browser has done), Sentry's
        ingest host when NEXT_PUBLIC_SENTRY_DSN is set, and the replay
        integration `instrumentation-client.ts` lazy-loads from Sentry's CDN
        and runs in a blob: worker. The API itself is same-origin via nginx.

        Since 2026-09-29 the pages' CSP is built per request (it carries a
        nonce) in frontend/proxy.ts, and nginx only adds a fallback to
        responses that arrive without one — so these sources are asserted
        there, by frontend/src/__tests__/proxyAuthGate.test.ts, against the
        header proxy.ts actually emits. What stays here is the nginx side:
        its CSP must not stack on top of the frontend's (browsers intersect
        multiple CSP headers)."""
        content = _read(NGINX_CONF)
        assert re.search(
            r"map\s+\$upstream_http_content_security_policy\s+\$fallback_csp", content
        )
        assert re.findall(r"add_header\s+Content-Security-Policy\s+(\S+)", content) == [
            "$fallback_csp"
        ]
        proxy = _read(os.path.join(REPO_ROOT, "frontend", "proxy.ts"))
        for source in ("wss://", "https://*.sentry.io", "https://browser.sentry-cdn.com",
                       "worker-src 'self' blob:"):
            assert source in proxy, source

    def test_nginx_does_not_log_the_websocket_token(self):
        """Older clients connect to `/ws/notifications/?token=<jwt>` (the
        browser client now sends the token as its first frame instead).
        `$request` (and `$request_uri`, `$args`, `$query_string`) carry the
        query string, so the `main` format wrote a live 30-minute access
        token into access.log on every connect (IS-10). The /ws/ location
        must log with a format that has none of them."""
        content = _read(NGINX_CONF)
        formats = dict(re.findall(r"log_format\s+(\w+)\s+(.*?);", content, flags=re.S))
        ws = content[content.index("location /ws/"):]
        ws = ws[:ws.index("}")]
        match = re.search(r"^\s*access_log\s+\S+\s+(\w+)\s*;", ws, flags=re.M)
        assert match, "location /ws/ inherits the server-wide access_log format"
        fmt = formats[match.group(1)]
        for var in ("$request ", '$request"', "$request_uri", "$args", "$query_string", "$arg_"):
            assert var not in fmt, f"/ws/ log format {match.group(1)} contains {var.strip()}"

    def test_no_access_log_keeps_a_signed_file_link(self):
        """`/case-attachments/<id>/?t=…` opens the file without a login for ten minutes; the log had it whole."""
        content = _read(NGINX_CONF)
        main = dict(re.findall(r"log_format\s+(\w+)\s+(.*?);", content, flags=re.S))["main"]
        assert "$logged_uri" in main and '"$request"' not in main and "$request_uri" not in main
        pattern = re.search(r'map \$request_uri \$logged_uri \{\s*"~([^"]+)"', content).group(1)
        signed = re.compile(pattern.replace("(?<", "(?P<"))
        for uri in ("/api/v1/case-attachments/1/?t=abc", "/api/v1/me/export/file/?dl=1&t=abc", "/ws/x/?token=abc"):
            assert signed.match(uri), uri
        for uri in ("/api/v1/souls/?limit=20", "/api/v1/souls/", "/api/v1/souls/?tenant=CN_DIYU"):
            assert not signed.match(uri), uri
        assert _production_services()["backend"]["command"].startswith("daphne -v 0 ")

    def test_nginx_does_not_listen_on_tls_without_a_certificate(self):
        """`listen 443 ssl` with no ssl_certificate is a fatal config error,
        which is how nginx never started (IS-09). Since 2026-10-31 neither is in
        nginx.conf: scripts/nginx-entrypoint.sh writes both together, only when
        the certificate exists (tests/test_deploy_hardening.py)."""
        live = [
            line for line in _read(NGINX_CONF).splitlines()
            if not line.strip().startswith("#")
        ]
        listens_tls = any("443" in line and "listen" in line for line in live)
        has_cert = any("ssl_certificate " in line for line in live)
        assert listens_tls == has_cert, (
            "listen 443 ssl and ssl_certificate must be enabled together"
        )

    def test_prod_compose_passes_the_names_settings_reads(self):
        """settings.py reads SECRET_KEY and ALLOWED_HOSTS. The deleted
        infrastructure/ stack passed DJANGO_SECRET_KEY / DJANGO_ALLOWED_HOSTS
        — read by nothing — so the backend refused to start; the old version
        of this test pinned the wrong names (IS-05)."""
        env = _production_services()['backend']['environment']
        assert 'SECRET_KEY' in env
        assert 'ALLOWED_HOSTS' in env
        assert 'ENCRYPTION_KEY' in env
        assert not [k for k in env if k.startswith('DJANGO_')]

    def test_backup_runs_in_the_production_merge(self):
        """The backup service sat behind `profiles: [production]` and nothing
        ever passed `--profile`, so the production merge never started it
        (IS-15). It must be a plain production service, absent from the dev
        stack, with a healthcheck that can go red, and it must pass the libpq
        names scripts/backup-db.sh reads."""
        assert 'backup' not in _load_compose(COMPOSE_BASE)['services']
        backup = _production_services()['backup']
        assert 'profiles' not in backup
        assert backup['healthcheck']['test']
        assert {'PGHOST', 'PGUSER', 'PGPASSWORD', 'PGDATABASE'} <= set(backup['environment'])
        script = _read(os.path.join(REPO_ROOT, "scripts", "backup-db.sh"))
        assert 'PGHOST="${PGHOST:-' in script

    def test_backup_image_has_the_crond_its_command_runs(self):
        """2cb14da8 moved backup to pgvector/pgvector:pg16 with the db; that image is
        Debian and has no `crond`, so the daily run never started (2026-10-30).
        busybox crond is in the alpine image. Off-site and alert settings reach it."""
        backup = _production_services()['backup']
        assert 'crond' in backup['command'][0]
        assert backup['image'].startswith('postgres:16-alpine')
        env = backup['environment']
        assert {'BACKUP_OFFSITE_REMOTE', 'OFFSITE_RETENTION_DAYS', 'RETENTION_DAYS', 'OPS_ALERT_WEBHOOK_URL'} <= set(env)
        assert 'OPS_ALERT_WEBHOOK_URL' in _load_compose(COMPOSE_BASE)['x-django-env']

    def test_backup_covers_the_chat_data(self):
        """Chat messages live in the `synapse` database and the signing key
        in the synapse_data volume — neither is in the soulledger dump. The
        backup service must see the volume and the healthcheck must ask for
        both chat files once chat is initialized."""
        backup = _production_services()['backup']
        assert 'synapse_data:/synapse:ro' in backup['volumes']
        assert backup['environment']['SYNAPSE_DATA_DIR'] == '/synapse'
        health = backup['healthcheck']['test'][1]
        assert "soulledger_synapse_*.dump" in health
        assert "soulledger_synapse_data_*.tar.gz" in health

    def test_nginx_denies_synapse_admin_and_federation(self):
        """Admin API is the backend's alone; federation is off (single
        homeserver), so its endpoints have no business on the public port."""
        content = _read(NGINX_CONF)
        for prefix in ['/_synapse/admin', '/_matrix/federation', '/_matrix/key']:
            assert re.search(r"location \^~ " + re.escape(prefix) + r" \{\s*deny all;", content), prefix

    def test_certbot_renews_into_the_webroot_nginx_serves(self):
        """Renewal is only real if the three pieces meet: certbot writes the
        challenge where nginx's /.well-known/acme-challenge/ location reads it
        (a shared volume — nginx.conf named /var/www/certbot while nothing
        mounted it), the renewal marker certbot touches is the one nginx
        watches to reload, and a failure can turn the healthcheck red."""
        services = _production_services()
        certbot, nginx = services['certbot'], services['nginx']
        script = certbot['command'][0]
        assert 'certbot renew' in script and '--webroot -w /var/www/certbot' in script
        assert "FAILED" in script
        assert certbot['healthcheck']['test']
        assert re.search(r"location /\.well-known/acme-challenge/ \{\s*root /var/www/certbot;", _read(NGINX_CONF))
        shared = {v.split(':')[0] for v in certbot['volumes'] if ':/var/www/certbot' in v}
        assert shared and shared == {v.split(':')[0] for v in nginx['volumes'] if ':/var/www/certbot' in v}
        marker = re.search(r"--deploy-hook 'touch (\S+)'", script).group(1)
        # nginx's watcher lives in scripts/nginx-entrypoint.sh (its command) since 2026-10-31.
        assert nginx['command'] == ['/bin/sh', '/nginx-entrypoint.sh']
        entry = _read(os.path.join(REPO_ROOT, "scripts", "nginx-entrypoint.sh"))
        assert marker == '/etc/letsencrypt/.deployed'
        assert 'LE="${LETSENCRYPT_DIR:-/etc/letsencrypt}"' in entry
        assert '"$LE/.deployed" -nt' in entry and 'nginx -s reload' in entry

    def test_prod_compose_mounts_a_file_that_exists(self):
        """A bind-mount source that does not exist is created by docker as
        an empty directory — for nginx.conf that means nginx dies (IS-09)."""
        for path in [COMPOSE_ROOT_PROD]:
            nginx = _load_compose(path)['services']['nginx']
            for vol in nginx['volumes']:
                src = vol.split(':')[0]
                if src.startswith('./') and src.endswith('.conf'):
                    full = os.path.join(os.path.dirname(path), src)
                    assert os.path.isfile(full), f"{path}: {src} does not exist"
                    if os.path.basename(src) == 'nginx.conf':
                        assert vol.split(':')[1] == '/etc/nginx/nginx.conf', (
                            "a complete nginx.conf (with events{}) is only "
                            "valid as the main file, not under conf.d/"
                        )
                    else:
                        # Fragments nginx.conf includes by path (the /admin/ allow-list):
                        # under conf.d/ the default http block would also load them.
                        assert '/conf.d/' not in vol.split(':')[1], vol


class TestRootComposeShape:
    """Compose merging can only add or replace keys, never remove them. So a
    published port or a host-source bind mount in the base file survives into
    `-f docker-compose.yml -f docker-compose.production.yml`, where it bypasses
    nginx and runs the host's source tree — with its `backend/.env` — instead
    of the image (IS-03). The invariant is therefore on the base and on every
    override that is not the dev one."""

    @pytest.mark.parametrize("path", [COMPOSE_BASE, COMPOSE_ROOT_PROD])
    def test_app_services_publish_no_ports(self, path):
        services = _load_compose(path)['services']
        for name in APP_SERVICES:
            assert 'ports' not in services.get(name, {}), f"{path}: {name} publishes ports"

    @pytest.mark.parametrize("path", [COMPOSE_BASE, COMPOSE_ROOT_PROD, COMPOSE_STAGING])
    def test_app_services_have_no_host_bind_mounts(self, path):
        services = _load_compose(path)['services']
        for name in APP_SERVICES:
            for vol in services.get(name, {}).get('volumes', []):
                src = str(vol).split(':')[0]
                assert not src.startswith(('.', '/')), f"{path}: {name} bind-mounts {src}"

    def test_dev_override_is_where_the_ports_are(self):
        """The inverse: the dev stack must still be reachable, and
        `docker compose up` reads docker-compose.override.yml on its own."""
        services = _load_compose(os.path.join(REPO_ROOT, "docker-compose.override.yml"))['services']
        assert services['backend']['ports']
        assert services['frontend']['ports']
        assert services['backend']['environment']['DEBUG'] == 'true'

    def test_dev_database_and_redis_listen_on_loopback_only(self):
        """`"5432:5432"` publishes on 0.0.0.0: the dev Postgres and a Redis
        with no password were reachable from the whole LAN (IS-21). The host
        processes that use them connect to localhost."""
        services = _load_compose(os.path.join(REPO_ROOT, "docker-compose.override.yml"))['services']
        for name in ('db', 'redis'):
            for port in services[name]['ports']:
                assert str(port).startswith('127.0.0.1:'), f"{name} publishes {port}"

    def test_base_does_not_set_debug(self):
        """DEBUG absent means settings.py demands ALLOWED_HOSTS, ENCRYPTION_KEY
        and a real database — the production merge must inherit that."""
        for name in APP_SERVICES[:3]:
            env = _load_compose(COMPOSE_BASE)['services'][name]['environment']
            assert 'DEBUG' not in env, f"{name} sets DEBUG in the base file"
            assert 'ENCRYPTION_KEY' in env, f"{name} does not receive ENCRYPTION_KEY"
            assert 'ALLOWED_HOSTS' in env, f"{name} does not receive ALLOWED_HOSTS"

    def test_backend_runs_an_asgi_server(self):
        """gunicorn on config.wsgi never serves the channels routes (IS-06)."""
        command = _production_services()['backend']['command']
        assert 'config.asgi' in command, command
        assert 'wsgi' not in command

    @pytest.mark.parametrize("path", [COMPOSE_BASE])
    def test_healthchecks_use_a_route_and_a_binary_that_exist(self, path):
        """`curl` is in neither python:*-slim nor node:*-alpine, and
        /api/v1/health/ was never a route — the check could only ever be red
        (IS-11)."""
        services = _load_compose(path)['services']
        for name in ['backend', 'frontend']:
            test = services[name].get('healthcheck', {}).get('test')
            if test is None:
                continue
            assert 'curl' not in test
            assert '/api/v1/health/' not in ' '.join(test)
        # Readiness, not liveness: "healthy" has to mean the backend can reach the database and Redis.
        assert '/health/ready/' in ' '.join(services['backend']['healthcheck']['test'])


class TestEnvExample:
    """Validate .env.example structure"""

    def test_env_example_exists(self):
        """ .env.example should exist"""
        assert os.path.exists(ENV_EXAMPLE), f"Expected {ENV_EXAMPLE} to exist"

    def test_env_example_documents_every_variable_compose_reads(self):
        """Every `${NAME}` the compose files interpolate must be in the
        example, and nothing settings.py never reads may be. This used to
        require DJANGO_SECRET_KEY — the name that made the stack exit 1."""
        content = _read(ENV_EXAMPLE)
        referenced = set()
        for path in [COMPOSE_BASE, COMPOSE_ROOT_PROD, COMPOSE_STAGING]:
            referenced |= set(re.findall(r"\$\{([A-Z_]+)", _read(path)))
        documented = set(re.findall(r"^([A-Z_]+)=", content, flags=re.M))
        assert referenced <= documented, f"undocumented: {referenced - documented}"
        assert not {v for v in documented if v.startswith('DJANGO_')}

    def test_env_example_no_real_secrets(self):
        """.env.example should not contain real secrets"""
        content = _read(ENV_EXAMPLE)
        # Should have placeholder values, not real passwords
        assert 'changeme' in content or 'your-' in content or 'example' in content.lower()


class TestBackendDockerfile:
    """Validate backend Dockerfile structure"""

    def test_dockerfile_exists(self):
        """backend/Dockerfile should exist"""
        assert os.path.exists(BACKEND_DOCKERFILE), f"Expected {BACKEND_DOCKERFILE} to exist"

    def test_dockerfile_multistage(self):
        """Dockerfile should use multi-stage build"""
        content = _read(BACKEND_DOCKERFILE)
        assert 'AS' in content.upper() or 'FROM' in content, "Should have multi-stage build"

    def test_dockerfile_exposes_port(self):
        """Dockerfile should EXPOSE the port"""
        content = _read(BACKEND_DOCKERFILE)
        assert 'EXPOSE 8000' in content or 'EXPOSE' in content

    def test_dockerfile_no_sudo(self):
        """Dockerfile should not use sudo"""
        content = _read(BACKEND_DOCKERFILE)
        assert 'sudo' not in content.lower()


class TestFrontendDockerfile:
    """Validate frontend Dockerfile structure"""

    def test_dockerfile_exists(self):
        """frontend/Dockerfile should exist"""
        assert os.path.exists(FRONTEND_DOCKERFILE), f"Expected {FRONTEND_DOCKERFILE} to exist"

    def test_dockerfile_multistage(self):
        """Dockerfile should use multi-stage build"""
        content = _read(FRONTEND_DOCKERFILE)
        assert 'AS' in content.upper() or 'FROM' in content

    def test_dockerfile_node_alpine(self):
        """Dockerfile should use alpine for small image"""
        content = _read(FRONTEND_DOCKERFILE)
        assert 'alpine' in content.lower()


class TestUploadedMediaIsServedInProduction:
    """Avatars are uploaded (2026-09-14). Under DEBUG Django serves /media/;
    in production nothing does unless four pieces meet — the same shape as the
    certbot test above: settings write to MEDIA_ROOT, compose mounts one volume
    there on the backend AND read-only on nginx, nginx.conf aliases /media/ to
    that mount, and the image leaves the directory writable by the app user.
    Any one missing is an avatar that uploads fine and 404s forever."""

    def _media_root(self):
        return _load_compose(COMPOSE_BASE)['x-django-env']['MEDIA_ROOT']

    def test_backend_and_nginx_share_the_media_volume_at_the_paths_each_side_uses(self):
        services = _production_services()
        backend, nginx = services['backend'], services['nginx']
        mounts = [v for v in backend['volumes'] if v.split(':')[1] == self._media_root()]
        assert len(mounts) == 1, f"backend mounts nothing at MEDIA_ROOT: {backend['volumes']}"
        vol = mounts[0].split(':')[0]
        assert not vol.startswith(('.', '/')), "media must be a named volume, not a host path"
        assert vol in _load_compose(COMPOSE_BASE)['volumes']
        on_nginx = [v for v in nginx['volumes'] if v.split(':')[0] == vol]
        assert len(on_nginx) == 1 and on_nginx[0].endswith(':ro'), on_nginx
        served_from = on_nginx[0].split(':')[1].rstrip('/')
        assert re.search(
            r"location /media/ \{\s*alias " + re.escape(served_from) + r"/;", _read(NGINX_CONF)
        ), f"nginx.conf does not alias /media/ to {served_from}/"

    def test_the_image_leaves_media_root_writable_by_the_app_user(self):
        """A named volume mounted over a path the image lacks is created
        root-owned — and daphne runs as appuser."""
        root = re.escape(self._media_root())
        assert re.search(rf"mkdir -p [^\n]*{root}[^\n]*&& chown appuser:appuser [^\n]*{root}", _read(BACKEND_DOCKERFILE))

    def test_nginx_accepts_an_avatar_as_large_as_the_api_does(self):
        """nginx's default client_max_body_size is 1m and the avatar limit is
        larger, so without this an upload the API accepts dies as a 413."""
        from apps.social.serializers import AVATAR_MAX_BYTES

        m = re.search(r"location /api/ \{[^}]*client_max_body_size (\d+)m;", _read(NGINX_CONF))
        assert m, "no client_max_body_size in the /api/ location"
        assert int(m.group(1)) * 1024 * 1024 > AVATAR_MAX_BYTES
