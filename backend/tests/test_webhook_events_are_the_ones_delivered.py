"""The webhook checklist (`WEBHOOK_EVENTS`) is what the code publishes into the domains webhooks hear.

It used to be the whole of `EventType`: most of those are timeline events (domain "soul") no webhook ever receives,
so an integration could tick "soul registered" and wait forever (walk-through 2026-12-30).

Every publish into a webhook domain goes through one of `PUBLISHERS`. This reads their call sites with `ast`, takes
the event names, and compares. A new publisher, or a call whose event name is not written at the call, fails here.
"""
import ast
from pathlib import Path

from apps.events.event_bus import configure_default_handlers
from apps.events.handlers.registry import handler_registry
from apps.events.handlers.webhook_handler import WEBHOOK_DOMAINS, WEBHOOK_EVENTS, WEBHOOK_TYPES, WebhookHandler
from apps.events.models import EventType

APPS = Path(__file__).resolve().parents[1] / "apps"

#: Functions that publish into a webhook domain -> position of their event name (None: the name is in their body).
PUBLISHERS = {
    "record_event": 1,         # sentence_plan/services.py
    "_log": None,              # dispatch/services.py: always STATE_CHANGED
    "publish_deathsync": 0,    # events/event_bus.py
    "_announce": 0,            # social/views.py
    "_announce_follow": 0,     # social/views.py
    "publish_event": 0,        # social/soul_circle.py: SOCIAL_*, no `EventType` members
}


def _name(call):
    return getattr(call.func, "attr", getattr(call.func, "id", None))


def _events(node):
    """The event names written in an expression: "X", EventType.X, EventType.X.value, either branch of an `if`."""
    if isinstance(node, ast.IfExp):
        return _events(node.body) | _events(node.orelse)
    if isinstance(node, ast.Constant):
        return {node.value}
    if isinstance(node, ast.Attribute):
        return _events(node.value) if node.attr == "value" else {node.attr}
    return set()


def _read():
    """(event names, places that publish into a webhook domain outside PUBLISHERS or without a readable name)."""
    found, unread = set(), []
    for path in sorted(APPS.rglob("*.py")):
        if "migrations" in path.parts or path.name.startswith("test"):
            continue
        tree = ast.parse(path.read_text(encoding="utf-8"))
        inside = {}
        for fn in ast.walk(tree):  # outer functions first, so the innermost name wins
            if isinstance(fn, ast.FunctionDef):
                inside.update({id(n): fn.name for n in ast.walk(fn)})
        for call in (n for n in ast.walk(tree) if isinstance(n, ast.Call)):
            name, place = _name(call), f"{path.relative_to(APPS)}:{call.lineno}"
            if name in ("publish", "publish_soul_event"):
                domain = next((k.value for k in call.keywords if k.arg == "domain"), None)
                if not isinstance(domain, ast.Constant) or domain.value not in WEBHOOK_DOMAINS:
                    continue
                if inside.get(id(call)) not in PUBLISHERS:
                    unread.append(place)
                elif name == "publish_soul_event" and PUBLISHERS[inside[id(call)]] is None:
                    found |= _events(call.args[1])
            elif PUBLISHERS.get(name) is not None and inside.get(id(call)) not in PUBLISHERS:
                names = _events(call.args[PUBLISHERS[name]])
                found |= names
                if not names:
                    unread.append(place)
    return found, unread


def test_the_checklist_is_what_the_code_publishes():
    found, unread = _read()
    assert unread == [], "publishes into a webhook domain in a way this test cannot read; see PUBLISHERS"
    # Registered by type. None of them may also be published in a webhook domain: it would be delivered twice.
    assert not found & set(WEBHOOK_TYPES)
    assert set(WEBHOOK_TYPES) <= set(EventType.values)
    assert set(WEBHOOK_EVENTS) == (found & set(EventType.values)) | set(WEBHOOK_TYPES)
    assert len(WEBHOOK_EVENTS) == len(set(WEBHOOK_EVENTS))
    assert not {"SOUL_CREATED", "DISPATCH_CREATED"} & found


def test_the_webhook_handler_listens_where_the_test_looks():
    configure_default_handlers()

    def hears(event, domain):
        return any(isinstance(h, WebhookHandler) for h in handler_registry.get_handlers(event, domain))

    assert all(hears("X", d) for d in WEBHOOK_DOMAINS)
    assert not any(hears("X", d) for d in ("soul", "notification", "scheduler"))
    assert WEBHOOK_TYPES == ("SCHEDULER_RUN_FAILED", "REINCARNATION_TRIGGERED", "REINCARNATION_COMPLETED", "REBIRTH_ARRIVED")
    assert {e for e in EventType.values if hears(e, "scheduler")} == set(WEBHOOK_TYPES)
