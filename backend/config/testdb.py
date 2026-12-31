"""Per-run PostgreSQL test database name, and the run's resilience to a dropped
database connection. Used by the root conftest.py; also loaded as a pytest
plugin from pytest.ini (`-p config.testdb`) for the two hooks at the bottom.

pytest-django names the test database `test_<NAME>` and suffixes it only for
xdist workers / tox. So two sessions running `pytest --create-db` against the
shared PostgreSQL at once both want `test_soulledger`, and the second fails
every test at setup with `DuplicateDatabase` / `ObjectInUse ... 1 other
session` (2026-09-29). Each run now gets its own name.

SQLite is left alone: its test database is `:memory:` or a local file, so two
runs never meet.

`SOULLEDGER_TEST_DB_SUFFIX` fixes the suffix (e.g. to find the database by
name, or with `--reuse-db`, which a random suffix would defeat). Leftovers
still match `datname like 'test_soulledger%'`.
"""
import contextlib
import os
import re
import secrets

import pytest

ENV_VAR = "SOULLEDGER_TEST_DB_SUFFIX"
_SAFE = re.compile(r"[a-z0-9_]{1,20}")


def run_suffix() -> str:
    """The env override if set, else 8 random hex chars."""
    value = os.environ.get(ENV_VAR, "")
    if not value:
        return secrets.token_hex(4)
    # It ends up in CREATE/DROP DATABASE; keep it a plain lowercase identifier.
    if not _SAFE.fullmatch(value):
        raise ValueError(f"{ENV_VAR} must match [a-z0-9_]{{1,20}}, got {value!r}")
    return value


def suffix_postgres_test_databases(databases: dict, suffix: str) -> None:
    """Append `_<suffix>` to each PostgreSQL alias's TEST NAME, in place.

    Runs after pytest-django's xdist suffix, so a worker gets
    `test_soulledger_gw0_<suffix>`.
    """
    for db in databases.values():
        if "postgresql" not in db.get("ENGINE", ""):
            continue
        base = db.get("TEST", {}).get("NAME") or f"test_{db['NAME']}"
        db.setdefault("TEST", {})["NAME"] = f"{base}_{suffix}"


# --- One migration per run: clone worker databases from a template ----------
#
# Under `pytest -n 4` on PostgreSQL every xdist worker used to create its own
# database and replay all ~389 migrations against 115, four times over the
# network. Now the xdist controller (the process with no `workerinput`) builds
# `test_soulledger_tpl_<suffix>` once and migrates it; each worker's database is
# `CREATE DATABASE ... TEMPLATE` that (Django's own TEST["TEMPLATE"]), and its
# migrate finds nothing to apply. The controller drops the template at session
# end, or straight away if building it failed. Wiring: root conftest.py.

def postgres_aliases(databases: dict) -> list:
    """Aliases that get a database of their own on PostgreSQL (mirrors don't)."""
    return [
        alias for alias, db in databases.items()
        if "postgresql" in db.get("ENGINE", "") and not db.get("TEST", {}).get("MIRROR")
    ]


def template_names(databases: dict, suffix: str) -> dict:
    """{alias: template database name}, e.g. `test_soulledger_tpl_<suffix>`."""
    out = {}
    for alias in postgres_aliases(databases):
        db = databases[alias]
        base = db.get("TEST", {}).get("NAME") or f"test_{db['NAME']}"
        out[alias] = f"{base}_tpl_{suffix}"
    return out


def wants_template(databases: dict, *, distributing: bool, reuse_db: bool, nomigrations: bool) -> bool:
    """Build a template only when it saves work and cannot change behaviour.

    Not without xdist (one database, nothing to share), not with `--reuse-db`
    (workers keep their databases; a clone would be wasted or ignored), not with
    `--nomigrations` (workers then build tables with syncdb, which fails on a
    clone that already has them), and never for SQLite.
    """
    return distributing and not reuse_db and not nomigrations and bool(postgres_aliases(databases))


def use_templates(databases: dict, templates: dict) -> None:
    """Point each alias's TEST TEMPLATE at its template, in place (worker side)."""
    for alias, name in templates.items():
        if alias in databases:
            databases[alias].setdefault("TEST", {})["TEMPLATE"] = name


# --- A dropped connection costs one test, not the rest of the worker ---------
#
# 2026-10-19, real PostgreSQL, `-n 4`: gw2's connection to 115 died mid-test
# (`OperationalError: could not receive data from server: Operation timed out`)
# and every later test on gw2 failed with `InterfaceError: connection already
# closed` -- 150 failures and errors from one drop. Django replaces a dead
# connection by itself only when the error surfaces while it rolls back the
# outermost atomic block (it closes and reconnects there). Anywhere else -- a
# transactional test's flush, the next test's atomic.__enter__ -- it keeps the
# dead connection object, and ensure_connection() never reconnects a non-None one.
#
# So: when any phase of a test raised a connection-level error, close every
# connection after its teardown (pytest-django's per-test atomics are exited by
# then) and the next test's setup connects afresh to the same worker database.
# The failing test still fails; nothing is retried or rewritten.

KEEPALIVES = {
    # libpq: probe an idle link after 30 s, every 10 s, give up after 3 misses,
    # so a dead link becomes an error in about a minute instead of the OS default
    # (two hours on macOS). connect_timeout: a reconnect to an unreachable box
    # fails in 10 s instead of hanging. Test runs only; settings.py is untouched.
    "keepalives": 1,
    "keepalives_idle": 30,
    "keepalives_interval": 10,
    "keepalives_count": 3,
    "connect_timeout": 10,
}

_CONNECTION_LOST = (
    "connection already closed",
    "the connection is closed",  # psycopg 3's words for it
    "could not receive data",
    "server closed the connection",
    "operation timed out",
    "terminating connection",
)


def add_keepalives(databases: dict) -> None:
    """Add KEEPALIVES to each PostgreSQL alias's OPTIONS, in place; options already set win.
    SQLite is skipped: sqlite3.connect() rejects these keywords."""
    for db in databases.values():
        if "postgresql" in db.get("ENGINE", ""):
            options = db.setdefault("OPTIONS", {})
            for key, value in KEEPALIVES.items():
                options.setdefault(key, value)


def is_connection_lost(exc) -> bool:
    """InterfaceError / OperationalError (Django's or psycopg's) whose message
    says the link is gone, anywhere along the cause/context chain."""
    from django.db import InterfaceError, OperationalError

    kinds = (InterfaceError, OperationalError)
    with contextlib.suppress(ImportError):
        import psycopg

        kinds += (psycopg.InterfaceError, psycopg.OperationalError)
    seen = set()
    while exc is not None and id(exc) not in seen:
        seen.add(id(exc))
        if isinstance(exc, kinds) and any(s in str(exc).lower() for s in _CONNECTION_LOST):
            return True
        exc = exc.__cause__ or exc.__context__
    return False


def _close_all_connections() -> None:
    from django.db import connections

    for conn in connections.all(initialized_only=True):
        # An exception out of a pytest hook ends the whole session; never let one out.
        with contextlib.suppress(Exception):
            conn.close()


def close_connections() -> None:
    """This thread's connections, and those of asgiref's one ORM thread, where
    async tests run their queries (see the root conftest's django_db_setup)."""
    from asgiref.sync import SyncToAsync

    _close_all_connections()
    with contextlib.suppress(Exception):
        SyncToAsync.single_thread_executor.submit(_close_all_connections).result(timeout=10)


_connection_lost = pytest.StashKey[bool]()


def pytest_configure(config):
    from django.conf import settings

    add_keepalives(settings.DATABASES)


@pytest.hookimpl(tryfirst=True)
def pytest_runtest_makereport(item, call):
    """Note a connection-level error in setup, call or teardown; after teardown,
    close the connections. Returns None: the report and the failure stand."""
    if call.excinfo is not None and is_connection_lost(call.excinfo.value):
        item.stash[_connection_lost] = True
    if call.when == "teardown" and item.stash.get(_connection_lost, False):
        close_connections()


# --- Teardown: a worker database must not outlive its run --------------------

_DISPOSABLE = re.compile(r"test_soulledger_[a-z0-9_]+")


def is_disposable_test_db(name) -> bool:
    return bool(_DISPOSABLE.fullmatch(name or ""))


def terminate_other_sessions(cursor, name: str) -> None:
    """Terminate every other session on test database `name`, waiting up to 5 s each (PG 14+).

    After the 2026-10-19 drop the server still held gw2's session as idle, and
    pytest-django's plain `DROP DATABASE` (no FORCE) refused, leaving the database
    on 115. Refuses any name that is not `test_soulledger_...`.
    """
    if not is_disposable_test_db(name):
        raise ValueError(f"refusing to terminate sessions on {name!r}: not a test_soulledger_ database")
    cursor.execute(
        "SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity "
        "WHERE datname = %s AND pid <> pg_backend_pid()",
        [name],
    )


# --- Remote gate runs keep the template, keyed by what migrating reads -------
#
# Every delegated run on the gate box (GATES_IN_REMOTE=1, scripts/run-gates.sh) built and migrated a fresh
# template before the first test: ~100 s of a ~300 s selective run (2026-10-28). There, and only there, the
# template is named after the input hash the SQLite template uses (config/sqlite_template.py, plus the
# server version): `test_soulledger_tpl_h<hash>`. A run whose hash already has one clones it and migrates
# nothing; the template outlives the run; the newest KEEP_TEMPLATES by last use (the database's comment, an
# epoch) are kept and older ones dropped. A run that migrates for real (--full, GATES_FULL=1, round trips in
# the run -> SOULLEDGER_SQLITE_TEMPLATE=0, i.e. sqlite_template.mode() == "verify") still builds a fresh
# template, runs on it, and compares it with the kept one: a difference means the hash missed an input, so
# the kept template is dropped and the run fails (TemplateDriftError), as the SQLite check does.
# This machine, CI and every run without GATES_IN_REMOTE=1 are unchanged: a per-run template, dropped at the end.

KEEP_TEMPLATES = 3
_HASH_LEN = 20
# SL_GATE_SLOT (run-gates.sh: 1 / 2 = the gate slot holding the lock) puts the slot in the name,
# `_tpl_s<slot>_h<hash>`, and a slot prunes only its own: two slots on one server used to drop each other's
# templates under a running clone (exit 3 at setup, 2026-11-17). Unset = the unslotted name, as before.
_KEPT_SUFFIX = re.compile(rf"_tpl_(s[a-z0-9]{{1,8}}_)?h[0-9a-f]{{{_HASH_LEN}}}$")


def gate_slot(env) -> str:
    slot = env.get("SL_GATE_SLOT", "")
    return f"s{slot}_" if re.fullmatch(r"[a-z0-9]{1,8}", slot) else ""


def keeps_templates(env) -> bool:
    return env.get("GATES_IN_REMOTE") == "1"


def kept_template_names(databases: dict, hashes: dict, slot: str = "") -> dict:
    """{alias: `<test name>_tpl_[s<slot>_]h<hash>`} for the aliases in `hashes`; `slot` is gate_slot(env)."""
    out = {}
    for alias, digest in hashes.items():
        db = databases[alias]
        base = db.get("TEST", {}).get("NAME") or f"test_{db['NAME']}"
        out[alias] = f"{base}_tpl_{slot}h{digest[:_HASH_LEN]}"
    return out


def database_exists(cursor, name: str) -> bool:
    cursor.execute("SELECT 1 FROM pg_database WHERE datname = %s", [name])
    return cursor.fetchone() is not None


def _quoted(name: str) -> str:
    if not is_disposable_test_db(name):
        raise ValueError(f"refusing to touch {name!r}: not a test_soulledger_ database")
    return f'"{name}"'


def touch_template(cursor, name: str, now: float) -> None:
    """Record the last use in the database's comment (COMMENT ON DATABASE does not connect to it)."""
    cursor.execute(f"COMMENT ON DATABASE {_quoted(name)} IS %s", [str(int(now))])


def _slot_of(name: str) -> str:
    return (_KEPT_SUFFIX.search(name).group(1)) or ""


def in_use(cursor, name: str) -> bool:
    """A session connected to `name`, or a CREATE DATABASE ... TEMPLATE naming it in flight. Any doubt = in use."""
    try:
        cursor.execute(
            "SELECT 1 FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND (datname = %s OR"
            " (state = 'active' AND query ILIKE %s AND query LIKE %s)) LIMIT 1",
            [name, "%create database%template%", f"%{name}%"],
        )
        return cursor.fetchone() is not None
    except Exception:  # noqa: BLE001
        return True


def stale_templates(rows, kept: str, keep: int = KEEP_TEMPLATES) -> list:
    """Of `rows` = [(name, comment)], the kept templates of `kept`'s base beyond the newest `keep` by last
    use. Never `kept` itself (this run's), never a name of any other shape (a per-run `_tpl_<suffix>`)."""
    shape = re.compile(re.escape(_KEPT_SUFFIX.sub("", kept) + "_tpl_" + _slot_of(kept)) + rf"h[0-9a-f]{{{_HASH_LEN}}}$")

    def last_use(comment):
        return int(comment) if (comment or "").isdigit() else 0

    others = [n for _, n in sorted(((last_use(c), n) for n, c in rows if shape.match(n)), reverse=True) if n != kept]
    return others[max(keep - 1, 0):]


def prune_templates(cursor, kept: str, keep: int = KEEP_TEMPLATES) -> list:
    """Drop the stale kept templates of `kept`'s base. Plain DROP (no FORCE): one in use stays, harmlessly."""
    base = _KEPT_SUFFIX.sub("", kept)
    cursor.execute(
        "SELECT datname, shobj_description(oid, 'pg_database') FROM pg_database WHERE datname LIKE %s",
        [(base + "_tpl_" + _slot_of(kept) + "h").replace("_", "\\_") + "%"],
    )
    dropped = []
    for name in stale_templates(cursor.fetchall(), kept, keep):
        if in_use(cursor, name):
            continue
        try:
            cursor.execute(f"DROP DATABASE IF EXISTS {_quoted(name)}")
            dropped.append(name)
        except Exception:  # noqa: BLE001 -- in use by a concurrent run: the next run's prune gets it
            pass
    return dropped


# The drift check: a real migrate against the kept template of the same hash. Datetimes are masked
# (django_migrations.applied, created/updated times of seeded rows): on SQLite they were the only
# difference between two real migrates of one tree (config/sqlite_template.py, measured 2026-10-19).
_DATETIME_IN_TEXT = re.compile(r"\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d+)?([+-]\d{2}(:\d{2})?|Z)?")

_SCHEMA_QUERIES = (
    "SELECT 'column:' || table_name || '.' || column_name, concat_ws('|', ordinal_position, data_type, udt_name,"
    " is_nullable, column_default, character_maximum_length, numeric_precision, numeric_scale)"
    " FROM information_schema.columns WHERE table_schema = 'public'",
    "SELECT 'index:' || indexname, indexdef FROM pg_indexes WHERE schemaname = 'public'",
    "SELECT 'constraint:' || conrelid::regclass::text || '.' || conname, pg_get_constraintdef(oid)"
    " FROM pg_constraint WHERE connamespace = 'public'::regnamespace",
    "SELECT 'extension:' || extname, extversion FROM pg_extension",
)


def database_digests(cursor) -> dict:
    """{object: digest} for the schema (columns, indexes, constraints, extensions) and every table's rows."""
    import hashlib

    out = {}
    for query in _SCHEMA_QUERIES:
        cursor.execute(query)
        for key, value in cursor.fetchall():
            out[key] = hashlib.sha256(repr(value).encode()).hexdigest()
    cursor.execute("SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename")
    for (table,) in cursor.fetchall():
        cursor.execute(f'SELECT t::text FROM public."{table}" t')
        h = hashlib.sha256()
        for row in sorted(_DATETIME_IN_TEXT.sub("<datetime>", r) for (r,) in cursor.fetchall()):
            h.update(row.encode() + b"\0")
        out[f"rows:{table}"] = h.hexdigest()
    return out


def objects_that_differ(a: dict, b: dict) -> list:
    return sorted(k for k in set(a) | set(b) if a.get(k) != b.get(k))


# --- Several aliases migrate at once ------------------------------------------
#
# `setup_databases` migrates its aliases one after another. The sharded group (`--ds=config.settings_sharded`)
# builds five templates -- default and four civilization shards, each its own input hash -- and every one
# replays the ~600 migrations: on the Windows gate PC 111 + 103 + 104 + 104 + 104 = 526 s of the controller's
# sessionstart, before any worker started (2026-11-19, measured; the workers' own clones took 5 s). The same
# five again on every run that migrates for real (--full). So on Linux each alias migrates in a forked child
# of its own, all at once: wall time is the slowest alias, not the sum. A child does exactly what
# setup_databases does for that alias (create_test_db: same name, same migrate), so no template's contents
# change. Elsewhere (macOS: fork after Django and libpq is unsafe), or for one alias, it stays serial here.
# SOULLEDGER_TEMPLATE_BUILD_SERIAL=1 forces serial.

#: A child still migrating after this many seconds is killed and the build fails (a serial migrate measured 111 s).
BUILD_TIMEOUT = 1800


def parallel_build_ok(env, platform: str) -> bool:
    return platform.startswith("linux") and env.get("SOULLEDGER_TEMPLATE_BUILD_SERIAL") != "1"


def build_test_databases(aliases, *, parallel=None) -> None:
    """create_test_db (migrate) every alias in `aliases` into its TEST NAME, as setup_databases would; in
    forked children at once when `parallel` (default: Linux and more than one alias). Raises if any failed."""
    import sys

    from django.db import connections

    def build(alias):
        connections[alias].creation.create_test_db(verbosity=0, autoclobber=True, serialize=False)

    aliases = sorted(aliases)
    if parallel is None:
        parallel = parallel_build_ok(os.environ, sys.platform) and len(aliases) > 1
    if not parallel:
        for alias in aliases:
            build(alias)
        return
    run_in_children(aliases, build)


# --- Setting up the test databases is not the first test's time ---------------
#
# pytest's faulthandler_timeout (600 s in the gates) is armed around each test's whole protocol, so the
# session fixtures that build test databases ran on the first test's clock: a cold sharded SQLite setup
# (~860 s, five serial migrates) killed gw0 before its first test ran (2026-11-19, unRAID). The root
# conftest pauses the clock when django_db_modify_db_settings starts and re-arms it, with the full limit,
# when django_db_setup has finished. A build that hangs is still bounded: BUILD_TIMEOUT for the forked
# builds, the gate's own time limit for everything.

def pause_test_clock(config) -> bool:
    """Cancel the faulthandler timer of the running test; True when there was one to re-arm."""
    import faulthandler

    try:  # -p no:faulthandler: no such ini, and no timer to pause
        if not float(config.getini("faulthandler_timeout") or 0):
            return False
    except ValueError:
        return False
    faulthandler.cancel_dump_traceback_later()
    return True


def resume_test_clock(config) -> None:
    """Re-arm it as pytest's faulthandler plugin does, from now."""
    import faulthandler

    from _pytest.faulthandler import fault_handler_stderr_fd_key

    faulthandler.dump_traceback_later(float(config.getini("faulthandler_timeout")),
                                      file=config.stash[fault_handler_stderr_fd_key],
                                      exit=bool(config.getini("faulthandler_exit_on_timeout")))


def run_in_children(aliases, build) -> None:
    """`build(alias)` for every alias, each in a forked child, all at once (Linux). A child that raises, or
    is still running BUILD_TIMEOUT seconds after the start (then killed), fails the call, naming its alias."""
    import multiprocessing
    import time
    import traceback

    from django.db import connections

    connections.close_all()  # a child must not share the parent's sockets
    ctx = multiprocessing.get_context("fork")

    def child(alias):
        status = 1
        try:
            build(alias)
            status = 0
        except BaseException:  # noqa: BLE001 -- reported by the exit status; the traceback goes to stderr
            traceback.print_exc()
        finally:
            with contextlib.suppress(Exception):
                connections.close_all()
            os._exit(status)  # never the parent's pytest finalizers or atexit handlers in a child

    procs = {alias: ctx.Process(target=child, args=(alias,), name=f"build-{alias}") for alias in sorted(aliases)}
    for p in procs.values():
        p.start()
    deadline = time.monotonic() + BUILD_TIMEOUT
    for p in procs.values():
        p.join(max(deadline - time.monotonic(), 0))
    for p in procs.values():
        if p.is_alive():  # hung: kill it; its half-built database is dropped by the caller's cleanup
            p.kill()
            p.join(10)
    failed = sorted(a for a, p in procs.items() if p.exitcode != 0)
    if failed:
        raise RuntimeError(f"building test databases failed for {failed} (tracebacks on stderr)")
