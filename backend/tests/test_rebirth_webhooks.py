"""A rebirth reaches the hall's webhooks (user 2026-12-31): both steps, on every path, once each, without the next
life's name or the officer's reason; and a delivery that cannot be written costs the rebirth nothing."""
from unittest import mock

import pytest
from django.db import IntegrityError

from apps.death_sync.models import ExternalApiKey, WebhookConfig
from apps.disposition.models import Disposition
from apps.disposition.services import DispositionService
from apps.events.handlers.webhook_handler import WebhookHandler
from apps.events.models import EventWebhookDelivery, SoulEvent
from apps.events.services import EventService
from apps.judgment.models import Verdict
from apps.reincarnation.services import ReincarnationService
from apps.souls.models import Soul, SoulState
from tests import sentence_plan_support as sp

pytestmark = pytest.mark.django_db
TRIGGERED, COMPLETED, ARRIVED = "REINCARNATION_TRIGGERED", "REINCARNATION_COMPLETED", "REBIRTH_ARRIVED"


def _hook(hall):
    _raw, key_hash, prefix = ExternalApiKey.generate_key()
    key = ExternalApiKey.objects.create(tenant=hall, name="k", system_type="HOSPITAL", key_hash=key_hash, key_prefix=prefix)
    return WebhookConfig.objects.create(tenant=hall, api_key=key, url=f"https://{hall.code.lower().replace('_', '-')}.invalid/h",
                                        signing_secret="s", events=[TRIGGERED, COMPLETED, ARRIVED])


@pytest.fixture
def cn():
    hall = sp.tenant("CN_DIYU")
    _hook(hall)
    return hall


def _sent(event, **where):
    return EventWebhookDelivery.objects.filter(event_type=event, **where)


def _waiting(cn, verdict=Verdict.FAILED):
    """A soul taken to REINCARNATING by the ordinary way: with a disposition (不过), or without one (判无罪)."""
    soul, case = sp.open_case(cn)
    case.conclude(verdict, "")
    sp.walk_flow(case)
    disposition = Disposition.all_objects.filter(judgment=case).first()
    if disposition is not None:
        assert DispositionService.execute(disposition) is True
    soul.refresh_from_db()
    assert soul.current_state == SoulState.REINCARNATING
    return soul


@pytest.mark.parametrize("verdict", [Verdict.FAILED, Verdict.PASSED])
def test_waiting_for_rebirth_is_delivered_once_on_both_branches(cn, verdict):
    soul = _waiting(cn, verdict)
    assert _sent(TRIGGERED).count() == 1
    assert SoulEvent.objects.filter(soul=soul, event_type=TRIGGERED).count() == 1


def test_a_completed_rebirth_is_delivered_once_without_the_name_or_the_reason(cn):
    soul = _waiting(cn)
    ReincarnationService.complete_rebirth(soul, new_identity="新名甲", rebirth_form="HUMAN", rebirth_form_reason="改道原因乙")
    sent = _sent(COMPLETED).get().payload_json["payload"]
    assert sent["reincarnation_id"] and sent["cycle_count"]
    assert not SoulEvent.objects.filter(event_type=ARRIVED).exists()  # the same hall: nobody arrived
    assert not {"new_identity", "rebirth_form_reason"} & set(sent)
    # The timeline keeps the name.
    assert SoulEvent.objects.get(soul=soul, event_type=COMPLETED).payload["new_identity"] == "新名甲"


def test_a_rebirth_that_rolls_back_sends_nothing(cn):
    soul = _waiting(cn)
    real = EventService.log

    def log_then_fail(*args, **kwargs):
        real(*args, **kwargs)
        if args[1] == COMPLETED:
            assert _sent(COMPLETED).count() == 1  # written, and it goes with the transaction
            raise RuntimeError("after the event")

    with mock.patch.object(EventService, "log", staticmethod(log_then_fail)), pytest.raises(RuntimeError):
        ReincarnationService.complete_rebirth(soul, new_identity="新名甲", rebirth_form="HUMAN")
    assert not _sent(COMPLETED).exists()
    assert Soul.objects.get(pk=soul.pk).current_state == SoulState.REINCARNATING


def test_a_delivery_that_cannot_be_written_does_not_cost_the_rebirth(cn):
    """On PostgreSQL a failed statement aborts the transaction unless a savepoint holds it."""
    soul = _waiting(cn)
    failed = []

    def duplicate(self, envelope):
        try:
            EventWebhookDelivery.objects.bulk_create([EventWebhookDelivery.objects.first()])  # a real failed INSERT
        except IntegrityError as e:
            failed.append(e)
            raise

    with mock.patch.object(WebhookHandler, "_record_deliveries", duplicate):
        ReincarnationService.complete_rebirth(soul, new_identity="新名甲", rebirth_form="HUMAN")
    assert failed
    assert Soul.objects.get(pk=soul.pk).current_state == SoulState.ALIVE
    assert not _sent(COMPLETED).exists()


def test_a_rebirth_into_another_civilization_is_the_origin_halls_to_tell(cn):
    greek = sp.tenant("GR_HADES")
    _hook(greek)
    soul = _waiting(cn)
    with mock.patch("apps.soul_accounts.rebirth.approved_rebirth_target", return_value=greek):
        ReincarnationService.complete_rebirth(soul, new_identity="新名甲", rebirth_form="HUMAN")
    sent = _sent(COMPLETED).get()
    assert (sent.tenant.code, sent.payload_json["payload"]["to_tenant"]) == ("CN_DIYU", "GR_HADES")
    # The receiving hall hears of the arrival, once: ids and the origin hall, nothing else.
    arrived = _sent(ARRIVED).get()
    assert arrived.tenant == greek
    assert arrived.payload_json["payload"] == {
        "soul_id": str(soul.pk), "reincarnation_id": sent.payload_json["payload"]["reincarnation_id"],
        "from_tenant": "CN_DIYU"}
    assert SoulEvent.all_objects.get(soul_id=soul.pk, event_type=ARRIVED).tenant == greek
