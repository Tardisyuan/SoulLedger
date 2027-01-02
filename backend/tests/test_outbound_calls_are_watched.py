"""Every call to an outside service runs inside `outbound.watched(...)` (apps/core/outbound.py), which counts it and
changes nothing about it.

The guard reads the source. What it knows as a call out: a verb (`post`, `send`, `create`, ...) on an HTTP / mail / model
library, or on a name in the same file that was assigned from one of its clients; and building such a client.
Ceiling: a client handed over from another module under a new name is not recognised.
"""
import ast
import logging
import smtplib
from pathlib import Path

import anthropic
import httpx2
import pytest
import requests

from apps.core import obs, outbound

APPS = Path(__file__).resolve().parents[1] / "apps"

LIBRARIES = ("requests", "urllib.request", "urllib3", "http.client", "httpx", "httpx2", "httpcore2", "aiohttp",
             "websockets", "smtplib", "openai", "anthropic", "boto3", "django.core.mail", "socket.create_connection",
             "apps.core.outbound.session_for", "apps.core.outbound.public_only_session",
             "apps.core.outbound.public_only_http_client")
VERBS = {"get", "post", "put", "patch", "delete", "head", "options", "request", "send", "create", "stream", "urlopen",
         "sendmail", "send_message", "send_messages"}

#: (file, function): why what is inside needs no `watched` of its own.
BUILDS_A_CLIENT = {
    ("chat/matrix.py", "__init__"): "the Session; its one use is _request",
    ("soul_assist/providers.py", "__init__"): "the SDK clients; used in answer / stream",
    ("soul_assist/providers.py", "_http_client"): "the guarded connection pool those clients are given",
    ("authentication/mail.py", "send_neutral_mail"): "the message; only .send() connects",
}
#: The same, but the function does call out: each of its callers in that file must be inside `watched`.
CALLER_WATCHES = {
    ("soul_assist/providers.py", "_request"): "picks the SDK method for answer and stream",
}


def _dotted(node):
    """`self.client.with_options(...).chat` → "self.client.with_options.chat"; "" when it starts from something else."""
    parts = []
    while not isinstance(node, ast.Name):
        if isinstance(node, ast.Call):
            node = node.func
        elif isinstance(node, ast.Attribute):
            parts.append(node.attr)
            node = node.value
        else:
            return ""
    return ".".join([node.id, *reversed(parts)])


def _under(name, roots):
    return any(name == r or name.startswith(r + ".") for r in roots)


def unwatched(source, file="x.py"):
    """["file:line function what"] of the calls out that no `watched` encloses."""
    tree = ast.parse(source)
    imported = {}
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            imported.update({a.asname or a.name.split(".")[0]: a.name if a.asname else a.name.split(".")[0]
                             for a in node.names})
        elif isinstance(node, ast.ImportFrom) and not node.level:
            imported.update({a.asname or a.name: f"{node.module}.{a.name}" for a in node.names})

    def full(node):
        """With the import followed; "" for a local name (`requests = []` is not the library)."""
        root, _, rest = _dotted(node).partition(".")
        return ".".join(filter(None, [imported[root], rest])) if root in imported else ""

    clients = set()

    def holds_a_client(node):
        if isinstance(node, ast.IfExp):
            return holds_a_client(node.body) or holds_a_client(node.orelse)
        if _dotted(node).rsplit(".", 1)[-1] in VERBS and isinstance(node, ast.Call):
            return False  # the answer of a call, not a client
        return _under(_dotted(node), clients) or isinstance(node, ast.Call) and _under(full(node), LIBRARIES)

    size = -1
    while size != len(clients):  # until `self.client = client` has followed `client = OpenAI(...)`
        size = len(clients)
        for node in ast.walk(tree):
            pairs = ([(t, node.value) for t in node.targets] if isinstance(node, ast.Assign)
                     else [(node.optional_vars, node.context_expr)] if isinstance(node, ast.withitem) else [])
            clients |= {_dotted(t) for t, v in pairs if t is not None and holds_a_client(v)} - {""}

    found = []

    def visit(node, function, inside):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
            # Its body runs when it is called, not here.
            function, inside = getattr(node, "name", function), False
        what = None
        if isinstance(node, ast.Call) and _under(full(node), LIBRARIES):
            what = "builds"
        if isinstance(node, ast.Attribute) and node.attr in VERBS and (
                _under(full(node), LIBRARIES) or _under(_dotted(node.value), clients)):
            what = "calls"
        if isinstance(node, ast.Call) and _dotted(node).rsplit(".", 1)[-1] in {f for p, f in CALLER_WATCHES if p == file}:
            what = "calls"
        allowed = (file, function) in CALLER_WATCHES or what == "builds" and (file, function) in BUILDS_A_CLIENT
        if what and not inside and not allowed:
            found.append(f"{file}:{node.lineno} {function} {_dotted(node)}")
        if isinstance(node, (ast.With, ast.AsyncWith)):
            for item in node.items:
                visit(item, function, inside)
                inside = inside or full(item.context_expr) == "apps.core.outbound.watched"
            for child in node.body:
                visit(child, function, inside)
            return
        for child in ast.iter_child_nodes(node):
            visit(child, function, inside)

    visit(tree, "<module>", False)
    return found


def _sources():
    for path in sorted(APPS.rglob("*.py")):
        rel = path.relative_to(APPS).as_posix()
        if not ({"tests", "migrations"} & set(path.parts) or path.name.startswith("test") or rel == "core/outbound.py"):
            yield rel, path.read_text(encoding="utf-8")


def test_every_outside_call_is_watched():
    assert [hit for rel, source in _sources() for hit in unwatched(source, rel)] == []


def test_every_exemption_still_exempts_something(monkeypatch):
    sources = dict(_sources())
    for table in (BUILDS_A_CLIENT, CALLER_WATCHES):
        for entry in list(table):
            with monkeypatch.context() as m:
                m.delitem(table, entry)
                assert unwatched(sources[entry[0]], entry[0]), f"{entry} exempts nothing any more"


@pytest.mark.parametrize("file", ["soul_push/expo.py", "judgment/verdict_pdf.py", "scheduler/services.py", "chat/matrix.py",
                                  "events/tasks.py", "soul_assist/providers.py", "soul_assist/vectors.py",
                                  "soul_assist/platforms.py", "authentication/mail.py"])
def test_the_guard_sees_each_real_call_site(file):
    """Take `watched` away from the real file: the guard goes red."""
    source = dict(_sources())[file]
    assert "watched(" in source
    assert unwatched(source.replace("watched(", "not_watched("), file)


@pytest.mark.parametrize("snippet", [
    "import requests\ndef f():\n    requests.get('u')",
    "import requests as r\nr.post('u')",
    "from requests import post\npost('u')",
    "import requests\ns = requests.Session()",
    "from urllib.request import urlopen\nurlopen('u')",
    "import urllib.request\nurllib.request.urlopen('u')",
    "import smtplib\nsmtplib.SMTP('h')",
    "from django.core.mail import send_mail\nsend_mail('s', 'b', None, [])",
    "import openai\nopenai.OpenAI().chat.completions.create()",
    "from apps.core import outbound\nwith outbound.session_for('u') as s:\n    s.get('u')",
    # a function defined inside the block runs later, outside it
    "import requests\nfrom apps.core import outbound\nwith outbound.watched('expo'):\n    f = lambda: requests.get('u')",
])
def test_the_guard_goes_red_on(snippet):
    assert unwatched(snippet)


@pytest.mark.parametrize("snippet", [
    "import requests\nfrom apps.core import outbound\nwith outbound.watched('expo'):\n    requests.get('u')",
    "import requests\nfrom apps.core.outbound import watched\nwith watched('expo') as c, requests.Session() as s:\n    s.get('u')",
    "requests = []\nrequests.post(1)",
    "from apps.sentence_plan import requests\nrequests.create('not the library')",
    "import requests\ntry:\n    pass\nexcept requests.RequestException:\n    pass",
])
def test_the_guard_stays_green_on(snippet):
    assert unwatched(snippet) == []


# ── the counter ─────────────────────────────────────────────────────────


@pytest.fixture(autouse=True)
def _fresh_counters():
    obs._reset_for_tests()
    yield
    obs._reset_for_tests()


def _http_error(status):
    response = requests.Response()
    response.status_code = status
    return requests.HTTPError("https://host/?token=hunter2", response=response)


def _sdk(cls, **kwargs):
    return cls(request=httpx2.Request("POST", "https://host/hunter2"), **kwargs)


@pytest.mark.parametrize("exc, outcome", [
    (requests.ReadTimeout("hunter2"), "timeout"),
    (requests.ConnectTimeout("hunter2"), "timeout"),  # a ConnectionError too
    (requests.ConnectionError("hunter2"), "connection"),
    (requests.exceptions.MissingSchema("hunter2"), "other"),
    (_http_error(404), "http_4xx"),
    (_http_error(503), "http_5xx"),
    (_sdk(anthropic.APITimeoutError), "timeout"),
    (_sdk(anthropic.APIConnectionError, message="hunter2"), "connection"),
    (httpx2.ReadTimeout("hunter2"), "timeout"),
    (httpx2.ReadError("hunter2"), "connection"),
    (TimeoutError("hunter2"), "timeout"),
    (ConnectionRefusedError("hunter2"), "connection"),
    (smtplib.SMTPAuthenticationError(535, b"hunter2"), "other"),
    (smtplib.SMTPServerDisconnected("hunter2"), "connection"),
    (smtplib.SMTPRecipientsRefused({}), "ok"),
    (ValueError("hunter2"), "other"),
])
def test_an_exception_passes_through_unchanged_and_is_counted(exc, outcome, caplog):
    with caplog.at_level(logging.WARNING), pytest.raises(type(exc)) as raised, outbound.watched("expo"):
        raise exc
    assert raised.value is exc and exc.__cause__ is None and exc.__context__ is None
    assert obs.pending()[f"outbound|expo|{outcome}"] == 1 and "outbound_ms|expo" in obs.pending()
    lines = [r.getMessage() for r in caplog.records if r.name == outbound.__name__]
    assert len(lines) == (outcome != "ok")
    assert all(f"service=expo outcome={outcome} ms=" in line for line in lines)
    assert "hunter2" not in caplog.text and "host" not in caplog.text


@pytest.mark.parametrize("status, outcome", [(None, "ok"), (204, "ok"), (302, "other"), (429, "http_4xx"), (502, "http_5xx")])
def test_a_status_that_raises_nothing_is_counted_by_its_class(status, outcome):
    with outbound.watched("gotenberg") as call:
        call.status = status
    assert obs.pending()[f"outbound|gotenberg|{outcome}"] == 1


def test_the_time_is_added_up_in_milliseconds(monkeypatch):
    clock = iter([10.0, 10.25, 20.0, 21.0])
    monkeypatch.setattr(outbound.time, "perf_counter", lambda: next(clock))
    for _ in range(2):
        with outbound.watched("smtp"):
            pass
    assert obs.pending() == {"outbound|smtp|ok": 2, "outbound_ms|smtp": 1250}


def test_a_reader_who_stops_a_stream_is_not_the_services_failure():
    def stream():
        with outbound.watched("assistant"):
            yield "a"
            yield "b"

    reading = stream()
    next(reading)
    reading.close()
    assert obs.pending()["outbound|assistant|ok"] == 1


def test_an_unknown_service_is_refused():
    with pytest.raises(ValueError, match="unknown outside service"):
        outbound.watched("nobody")
