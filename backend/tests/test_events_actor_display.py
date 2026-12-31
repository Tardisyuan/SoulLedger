"""`GET /events/` gives each row a read-only actor display name and role (one lookup per page)."""
import pytest
from rest_framework_simplejwt.tokens import RefreshToken

from apps.events.models import EventType, SoulEvent
from apps.souls.models import Soul
from tests.soul_account_support import officer_client


@pytest.mark.django_db
def test_event_list_gives_the_actor_display_name_and_role(api_client, admin_user, cn_tenant):
    token = RefreshToken.for_user(admin_user)
    if admin_user.tenant:
        token["tenant_code"] = admin_user.tenant.code
    api_client.credentials(HTTP_AUTHORIZATION=f"Bearer {token.access_token}")
    admin_user.display_name = "崔判官"
    admin_user.save()
    soul = Soul.objects.create(name="ActorSoul", tenant=cn_tenant)
    for actor in (str(admin_user), "system", "ghost (JUDGE)"):
        SoulEvent.objects.create(soul=soul, tenant=cn_tenant, event_type=EventType.SOUL_CREATED, payload={}, actor=actor)

    response = api_client.get("/api/v1/events/")
    assert response.status_code == 200
    by_actor = {r["actor"]: r for r in response.json()["results"]}
    assert by_actor[str(admin_user)]["actor_display_name"] == "崔判官"
    assert by_actor[str(admin_user)]["actor_role"] == admin_user.role
    assert by_actor["system"]["actor_display_name"] == "" and by_actor["system"]["actor_role"] == ""
    assert by_actor["ghost (JUDGE)"]["actor_display_name"] == ""


@pytest.mark.django_db
def test_the_operator_list_names_each_account_once_and_no_other_halls(cn_admin_user, cn_tenant, eu_tenant, judge_user,
                                                                      django_user_model):
    """The same judge was listed as `judge` and `judge (JUDGE)`, beside a guardian of another civilization."""
    django_user_model.objects.create_user(username="anubis", password="x", role="GUARDIAN", tenant=eu_tenant)
    soul = Soul.objects.create(name="ActorSoul", tenant=cn_tenant)
    SoulEvent.objects.filter(soul=soul).delete()
    for actor in ("judge", "judge (JUDGE)", "judge2 (JUDGE)", "anubis (GUARDIAN)", "ghost (JUDGE)", "system"):
        SoulEvent.objects.create(soul=soul, tenant=cn_tenant, event_type=EventType.SOUL_CREATED, payload={}, actor=actor)
    client = officer_client(cn_admin_user)

    assert client.get("/api/v1/events/actors/").data == ["ghost", "judge", "judge2"]
    for spelled in ("judge", "judge (JUDGE)"):  # a filter saved before keeps finding the same rows
        found = client.get("/api/v1/events/", {"actor": spelled, "soul": str(soul.pk)}).json()["results"]
        assert sorted(r["actor"] for r in found) == ["judge", "judge (JUDGE)"]
