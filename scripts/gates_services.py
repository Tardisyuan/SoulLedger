"""What run-gates.sh asks Python about the services a backend run uses (moved out of its heredocs, 2026-12-26).

    python3 -I scripts/gates_services.py probe     one line per service: "<db|redis> <ok|down|unknown> <detail>"
                                                   from DB_URL / RD_URL, else ENV_FILE's DATABASE_URL / REDIS_URL
    $PY scripts/gates_services.py pg-only          (cwd backend/, Django importable) the node id of every test
                                                   SQLite skips, from the scanner tests/test_concurrency.py pins

Why the probe exists and why the cache is always a throwaway: docs/engineering-notes/README.md §13.15.
"""

import os
import socket
import sys
from urllib.parse import urlsplit


def from_env_file(key):
    # ENV_FILE is an absolute path: the caller has already cd-ed into backend/, where a relative
    # "backend/.env" would silently find nothing.
    try:
        with open(os.environ.get("ENV_FILE", ""), encoding="utf-8") as f:
            for line in f:
                if line.lstrip().startswith("#") or "=" not in line:
                    continue
                k, _, v = line.partition("=")
                if k.strip() == key:
                    return v.strip().strip('"').strip("'")
    except OSError:
        pass
    return ""


def check(name, url):
    if url.startswith("sqlite"):  # in-memory needs no socket
        print(f"{name} ok in-memory")
        return
    # urlsplit, not a regex: "word:digits" matched "user:6…" when a password began with a digit.
    try:
        u = urlsplit(url)
        host, port = u.hostname, u.port or {"postgres": 5432, "postgresql": 5432, "redis": 6379}.get(u.scheme)
    except ValueError:
        host = port = None
    if not host or not port:
        print(f"{name} unknown {'(set)' if url else '(unset)'}")
        return
    s = socket.socket()
    s.settimeout(3)
    try:
        s.connect((host, port))
        print(f"{name} ok {host}:{port}")
    except OSError:
        print(f"{name} down {host}:{port}")
    finally:
        s.close()


def probe():
    check("db", os.environ.get("DB_URL") or from_env_file("DATABASE_URL"))
    check("redis", os.environ.get("RD_URL") or from_env_file("REDIS_URL"))


def pg_only():
    import ast
    from pathlib import Path

    os.environ.setdefault("DJANGO_SETTINGS_MODULE", "config.settings")
    sys.path.insert(0, ".")
    import django

    django.setup()
    from tests.test_concurrency import _sqlite_skipped_tests

    for p in sorted(Path(".").rglob("*.py")):
        if {".venv", "node_modules"} & set(p.parts):
            continue
        if p.name.startswith("test_") or p.name == "tests.py":
            for name in _sqlite_skipped_tests(ast.parse(p.read_text(encoding="utf-8"))):
                print(f"{p.as_posix()}::{name}")


if __name__ == "__main__":
    {"probe": probe, "pg-only": pg_only}[sys.argv[1]]()
