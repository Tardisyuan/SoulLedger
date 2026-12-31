"""`CappedCountPagination`: a log's count stops at the cap and says so."""
import pytest
from django.db import connection
from django.test.utils import CaptureQueriesContext

from apps.core import pagination
from apps.events.models import SoulEvent
from apps.events.services import EventService
from apps.souls.models import Soul
from tests.soul_account_support import officer_client

pytestmark = pytest.mark.django_db


@pytest.mark.parametrize("events, count, capped", [(2, 2, False), (3, 3, False), (5, 3, True)])
def test_the_events_page_counts_to_the_cap(cn_tenant, cn_admin_user, monkeypatch, events, count, capped):
    monkeypatch.setattr(pagination._CappedPaginator, "CAP", 3)
    soul = Soul.objects.create(name="多事", tenant=cn_tenant)
    client = officer_client(cn_admin_user)
    SoulEvent._base_manager.all().delete()
    for _ in range(events):
        EventService.log(soul, "STATE_CHANGED", {})
    with CaptureQueriesContext(connection) as sql:
        body = client.get("/api/v1/events/").json()
    assert any("COUNT(" in q["sql"] and "LIMIT 4" in q["sql"] for q in sql), "the count read past the cap"
    assert (body["count"], body["count_capped"], len(body["results"])) == (count, capped, min(events, 3))
