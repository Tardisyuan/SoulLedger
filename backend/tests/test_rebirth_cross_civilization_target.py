"""转生只在本文明(用户 2027-01-01,取消 2026-09-17 / 2026-11-12 的跨文明转生)。

* 从前初审定了跨文明、还在途中的申请,按本文明办;当初写下的两列原样保留;
* 从前真的转去别的殿的那一世,申请、候转世列表与历世记录照常读得出去了哪里。
"""
import pytest

from apps.events.models import SoulEvent
from apps.reincarnation.models import Reincarnation
from apps.soul_accounts import rebirth
from apps.soul_accounts.models import RebirthApplication
from apps.souls.models import Soul, SoulState
from tests.sentence_plan_support import tenant
from tests.soul_account_support import officer_client, ready_soul, sentence_served

pytestmark = pytest.mark.django_db


def _approved(cn_tenant, *, cross, target=""):
    account, _client = ready_soul(cn_tenant, name="愿转")
    sentence_served(account)
    application = rebirth.submit(account, desired_form="HUMAN")
    RebirthApplication.objects.filter(pk=application.pk).update(
        status="APPROVED", cross_civilization=cross, target_tenant_code=target)
    return Soul.objects.get(pk=account.soul_id), application


@pytest.mark.parametrize("cross, target", [(True, "GR_HADES"), (False, ""), (None, "")])
def test_every_rebirth_stays_in_the_souls_own_hall(cn_tenant, admin_user, cross, target):
    """Mutation: read the old decision -> the soul lands in GR_HADES."""
    tenant("GR_HADES")
    soul, application = _approved(cn_tenant, cross=cross, target=target)
    officer = officer_client(admin_user)
    url = f"/api/v1/soul-accounts/rebirth-applications/{application.pk}/"
    assert (officer.get(url).data["cross_civilization"], officer.get(url).data["target_hall"]) == (cross, None)
    done = officer.post("/api/v1/reincarnation/reborn/", {"soul_id": str(soul.pk)}, format="json")
    assert done.status_code == 201, done.data
    soul = Soul.all_objects.select_related("tenant", "home_tenant").get(pk=soul.pk)
    assert (soul.current_state, soul.tenant.code, soul.home_tenant.code) == (SoulState.ALIVE, "CN_DIYU", "CN_DIYU")
    payload = SoulEvent.objects.get(soul=soul, event_type="REINCARNATION_COMPLETED").payload
    assert (payload["from_tenant"], payload["to_tenant"]) == (None, None)
    assert not SoulEvent.all_objects.filter(soul_id=soul.pk, event_type="REBIRTH_ARRIVED").exists()
    row = Reincarnation.all_objects.get(soul=soul)
    assert row.from_tenant_id == row.to_tenant_id == row.tenant_id == cn_tenant.pk
    application.refresh_from_db()
    assert (application.cross_civilization, application.target_tenant_code) == (cross, target)
    assert officer.get(url).data["target_hall"] is None


def test_an_old_life_in_another_civilization_still_says_where_it_went(cn_tenant, admin_user):
    greece = tenant("GR_HADES")
    soul, _application = _approved(cn_tenant, cross=True, target="GR_HADES")
    Reincarnation.objects.create(soul=soul, rebirth_form="OTHER", cycle_count=1, tenant=cn_tenant,
                                 from_tenant=cn_tenant, to_tenant=greece)
    Reincarnation.objects.create(soul=soul, rebirth_form="HUMAN", cycle_count=2, tenant=cn_tenant,
                                 from_tenant=cn_tenant, to_tenant=cn_tenant)
    rows = officer_client(admin_user).get("/api/v1/reincarnation/", {"soul": str(soul.pk)}).data
    halls = {row["cycle_count"]: row["to_hall"] for row in rows["results"]}
    assert halls == {1: {"code": "GR_HADES", "display_name": greece.display_name}, 2: None}
