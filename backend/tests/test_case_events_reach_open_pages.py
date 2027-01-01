"""A case a colleague concludes reaches the other officers' open pages, as ids alone (2027-01-02)."""
import pathlib
import re

import pytest

from apps.events.event_bus import event_bus
from apps.events.handlers.websocket_handler import CASE_EVENTS
from apps.events.models import EventType
from apps.souls.models import Soul

REGISTRY_TS = pathlib.Path(__file__).resolve().parents[2] / "frontend/lib/events/event_registry.ts"


@pytest.fixture
def soul(cn_tenant):
    return Soul.objects.create(name="甲", tenant=cn_tenant)


@pytest.fixture
def sent(monkeypatch):
    frames = []

    class Layer:
        async def group_send(self, group, message):
            frames.append((group, message["data"]))

    monkeypatch.setattr("channels.layers.get_channel_layer", lambda: Layer())
    return frames


def _publish(soul, event_type, django_capture_on_commit_callbacks):
    with django_capture_on_commit_callbacks(execute=True):
        event_bus.publish_soul_event(soul, event_type, {"judgment_id": "7", "verdict": "GUILTY", "reason": "密"})


def test_a_concluded_case_is_told_to_the_hall_without_its_contents(soul, sent, django_capture_on_commit_callbacks):
    _publish(soul, "JUDGMENT_CONCLUDED", django_capture_on_commit_callbacks)
    (group, data), = [f for f in sent if f[1]["event"] == "JUDGMENT_CONCLUDED"]
    assert group == f"rt_tenant_{soul.tenant.code}"
    assert data["_permission"] == "judgment.read"
    assert (data["soul_id"], data["judgment_id"]) == (str(soul.pk), "7")
    assert not {"verdict", "reason"} & set(data)
    assert soul.events.filter(event_type="JUDGMENT_CONCLUDED", payload__verdict="GUILTY").exists()


def test_the_rest_of_the_timeline_is_not_pushed(soul, sent, django_capture_on_commit_callbacks):
    _publish(soul, "KARMA_RECALCULATED", django_capture_on_commit_callbacks)
    assert sent == []


def test_every_pushed_event_exists_and_the_web_client_listens_for_it():
    listened = set(re.findall(r"^\s+([A-Z_]+): handle", REGISTRY_TS.read_text(), re.M))
    assert set(CASE_EVENTS) <= set(EventType.values) & listened
