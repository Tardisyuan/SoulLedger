"""走查 2-小1: a Chinese screen got `Permission denied: soul.create`, `day must be between 1 and 28 …` and
`Only target tenant can approve dispatch` back."""
import pytest

from apps.dispatch.models import DispatchRecord, DispatchStatus
from apps.souls.models import Soul, SoulState
from apps.tenants.models import Tenant
from tests.conftest import sign_in

ZH = {"HTTP_ACCEPT_LANGUAGE": "zh-Hans"}


@pytest.fixture
def hall(db, django_user_model, cn_tenant):
    def client(role, tenant=cn_tenant):
        from rest_framework.test import APIClient

        user = django_user_model.objects.create_user(
            username=f"{role}_{tenant.code}".lower(), password="x", role=role, tenant=tenant)
        return sign_in(APIClient(), user)
    return client


@pytest.mark.parametrize("headers, detail", [
    (ZH, "你没有做这件事的权限。"), ({}, "You do not have permission to do this."),
])
def test_a_missing_permission_is_said_without_its_codename(hall, headers, detail):
    response = hall("VIEWER").post("/api/v1/souls/", {"name": "某人"}, format="json", **headers)
    assert (response.status_code, response.data["detail"]) == (403, detail)
    assert "soul.create" not in str(response.data)


def test_an_impossible_day_is_said_in_chinese(hall):
    body = {"name": "某人", "birth_date": {"year": 1901, "month": 2, "day": 29}}
    response = hall("ADMIN").post("/api/v1/souls/", body, format="json", **ZH)
    assert response.status_code == 400
    assert "2 月只有 28 天,填的是 29。" in str(response.data)
    assert "must be between" not in str(response.data)


def test_only_the_target_hall_approves_and_the_refusal_says_so(hall, cn_tenant):
    other = Tenant.objects.get_or_create(code="EG_DUAT", defaults={"display_name": "Duat"})[0]
    soul = Soul.objects.create(name="某人", tenant=cn_tenant, current_state=SoulState.JUDGING)
    record = DispatchRecord.objects.create(source_tenant=cn_tenant, target_tenant=other, soul=soul, tenant=cn_tenant,
                                           status=DispatchStatus.PROPOSED)
    response = hall("ADMIN").post(f"/api/v1/dispatch/records/{record.pk}/approve/", {}, format="json", **ZH)
    assert (response.status_code, response.data["detail"]) == (403, "只有目标殿能批准这份调拨。")
