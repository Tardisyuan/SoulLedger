"""`PATCH /tenants/{code}/settings/`:只有 ADMIN 能改、只收已知字段、`settings` 里别的键不被冲掉。

此前这些字段只有后端规则没有入口:`hall_name*` 连 `TenantSerializer` 都不带,
`soul_rebirth_cooldown_days` 只能改库。
"""
import pytest
from rest_framework.test import APIClient

from apps.core.problems import field_errors
from apps.soul_accounts.rebirth import cooldown_days
from apps.tenants.models import REBIRTH_COOLDOWN_SETTING, SELF_SERVICE_SETTING
from tests.conftest import sign_in

pytestmark = pytest.mark.django_db


def _patch(user, tenant, body):
    return sign_in(APIClient(), user).patch(f"/api/v1/tenants/{tenant.code}/settings/", body, format="json")


def test_admin_updates_the_known_fields_and_the_response_carries_them(admin_user, cn_tenant):
    resp = _patch(admin_user, cn_tenant, {
        "description": "第五殿,阎罗王坐镇",
        "dispatch_enabled": False,
        "hall_name": "第五殿", "hall_name_en": "The Fifth Court", "hall_name_egy": "Yanluo Wesekhet",
        "soul_rebirth_cooldown_days": 45,
    })
    assert resp.status_code == 200, resp.data
    cn_tenant.refresh_from_db()
    assert cn_tenant.description == "第五殿,阎罗王坐镇"
    assert cn_tenant.dispatch_enabled is False
    assert cn_tenant.hall_names == {"zh-Hans": "第五殿", "en": "The Fifth Court", "egy": "Yanluo Wesekhet"}
    assert cooldown_days(cn_tenant) == 45
    for k in ("hall_name", "hall_name_en", "hall_name_egy"):
        assert resp.data[k] == getattr(cn_tenant, k)
    assert resp.data["settings"][REBIRTH_COOLDOWN_SETTING] == 45


def test_cooldown_merges_into_settings_instead_of_replacing_them(admin_user, cn_tenant):
    """变异:`update()` 里改成 `instance.settings = {REBIRTH_COOLDOWN_SETTING: days}` → 红。"""
    cn_tenant.settings = {"assistant_enabled": True, "other": [1, 2]}
    cn_tenant.save()
    resp = _patch(admin_user, cn_tenant, {"soul_rebirth_cooldown_days": 7})
    assert resp.status_code == 200, resp.data
    cn_tenant.refresh_from_db()
    assert cn_tenant.settings == {"assistant_enabled": True, "other": [1, 2], REBIRTH_COOLDOWN_SETTING: 7}


def test_null_cooldown_removes_the_key_and_falls_back_to_the_default(admin_user, cn_tenant):
    cn_tenant.settings = {"assistant_enabled": True, REBIRTH_COOLDOWN_SETTING: 3}
    cn_tenant.save()
    resp = _patch(admin_user, cn_tenant, {"soul_rebirth_cooldown_days": None})
    assert resp.status_code == 200, resp.data
    cn_tenant.refresh_from_db()
    assert cn_tenant.settings == {"assistant_enabled": True}
    assert cooldown_days(cn_tenant) == 30


def test_cooldown_of_a_full_year_is_the_most_allowed(admin_user, cn_tenant):
    """上限 365(2026-10-08):365 过,366 拒。变异:去掉 `max_value=365` → 366 那条 200,红。"""
    assert _patch(admin_user, cn_tenant, {"soul_rebirth_cooldown_days": 365}).status_code == 200
    cn_tenant.refresh_from_db()
    assert cooldown_days(cn_tenant) == 365
    resp = _patch(admin_user, cn_tenant, {"soul_rebirth_cooldown_days": 366})
    assert resp.status_code == 400, resp.data
    assert "soul_rebirth_cooldown_days" in field_errors(resp)
    cn_tenant.refresh_from_db()
    assert cooldown_days(cn_tenant) == 365


@pytest.mark.parametrize("bad", [-1, 366, "soon", 1.5, {"a": 1}])
def test_cooldown_outside_the_range_is_refused_and_nothing_is_written(admin_user, cn_tenant, bad):
    """变异:去掉 `min_value=0` → `-1` 那条变绿,红;去掉 `max_value=365` → `366` 那条变绿,红。"""
    cn_tenant.settings = {"assistant_enabled": True}
    cn_tenant.save()
    resp = _patch(admin_user, cn_tenant, {"soul_rebirth_cooldown_days": bad, "description": "x"})
    assert resp.status_code == 400, resp.data
    assert "soul_rebirth_cooldown_days" in field_errors(resp)
    cn_tenant.refresh_from_db()
    assert cn_tenant.settings == {"assistant_enabled": True}
    assert cn_tenant.description == ""


def test_unknown_keys_and_a_raw_settings_blob_are_ignored(admin_user, cn_tenant):
    cn_tenant.settings = {"assistant_enabled": True}
    cn_tenant.save()
    resp = _patch(admin_user, cn_tenant, {"settings": {"assistant_enabled": False}, "display_name": "x",
                                          "code": "Y", "is_active": False})
    assert resp.status_code == 200, resp.data
    cn_tenant.refresh_from_db()
    assert cn_tenant.settings == {"assistant_enabled": True}
    assert cn_tenant.display_name == "Chinese Diyu"
    assert cn_tenant.code == "CN_DIYU"
    assert cn_tenant.is_active is True


def test_hall_name_longer_than_the_column_is_a_400_not_a_truncation(admin_user, cn_tenant):
    resp = _patch(admin_user, cn_tenant, {"hall_name": "殿" * 61})
    assert resp.status_code == 400
    assert "hall_name" in field_errors(resp)
    cn_tenant.refresh_from_db()
    assert cn_tenant.hall_name == ""


@pytest.mark.parametrize("who", ["judge_user", "guardian_user", "viewer_user"])
def test_non_admin_cannot_change_even_their_own_tenant(request, cn_tenant, who):
    """变异:去掉 action 上的 `IsAdminPermission` → 本租户的 JUDGE 拿到 200,红。"""
    user = request.getfixturevalue(who)
    resp = _patch(user, cn_tenant, {"description": "x"})
    assert resp.status_code == 403
    cn_tenant.refresh_from_db()
    assert cn_tenant.description == ""


def test_the_list_carries_the_hall_names_so_the_form_can_start_from_them(judge_user, cn_tenant):
    cn_tenant.hall_name_en = "The Fifth Court"
    cn_tenant.save()
    resp = sign_in(APIClient(), judge_user).get("/api/v1/tenants/")
    assert resp.status_code == 200
    row = next(r for r in resp.data["results"] if r["code"] == cn_tenant.code)
    assert row["hall_name_en"] == "The Fifth Court"


def test_visit_fields_are_trimmed_and_an_empty_one_removes_the_key(admin_user, cn_tenant):
    cn_tenant.settings = {"assistant_enabled": True, "visit_phone": "010-1"}
    cn_tenant.save()
    resp = _patch(admin_user, cn_tenant, {"visit_address": "  第五殿正门  ", "visit_hours": "9:00-17:00", "visit_phone": "   "})
    assert resp.status_code == 200, resp.data
    cn_tenant.refresh_from_db()
    assert cn_tenant.settings == {"assistant_enabled": True, "visit_address": "第五殿正门", "visit_hours": "9:00-17:00"}


def test_visit_fields_have_length_limits(admin_user, cn_tenant):
    for key, limit in (("visit_address", 80), ("visit_hours", 40), ("visit_phone", 40)):
        assert _patch(admin_user, cn_tenant, {key: "x" * limit}).status_code == 200
        assert _patch(admin_user, cn_tenant, {key: "x" * (limit + 1)}).status_code == 400


def test_the_soul_email_switch_is_editable_and_keeps_other_keys(admin_user, cn_tenant):
    cn_tenant.settings = {"assistant_enabled": True}
    cn_tenant.save()
    assert _patch(admin_user, cn_tenant, {SELF_SERVICE_SETTING: False}).status_code == 200
    cn_tenant.refresh_from_db()
    assert cn_tenant.settings == {"assistant_enabled": True, SELF_SERVICE_SETTING: False}


def test_lowering_the_cooldown_shortens_the_running_ones_and_raising_leaves_them(admin_user, cn_tenant):
    """用户 2027-01-01:调短跟着短,调长不追溯。乙是加这一列之前驳回的(没记天数),也不许跟着调长。"""
    from django.utils import timezone

    from apps.soul_accounts import rebirth
    from apps.soul_accounts.models import RebirthApplication
    from tests.soul_account_support import rebirth_ready_soul

    pks = []
    for name, days in (("甲", 30), ("乙", None)):
        account, _ = rebirth_ready_soul(cn_tenant, name=name)
        application = rebirth.submit(account, "HUMAN")
        RebirthApplication.objects.filter(pk=application.pk).update(
            status="REJECTED", decided_at=timezone.now(), cooldown_days=days)
        pks.append(application.pk)

    def left():
        return [rebirth.cooldown_span(RebirthApplication.objects.get(pk=pk))[2] for pk in pks]

    assert _patch(admin_user, cn_tenant, {"soul_rebirth_cooldown_days": 90}).status_code == 200
    assert left() == [30, 30]
    assert _patch(admin_user, cn_tenant, {"soul_rebirth_cooldown_days": 7}).status_code == 200
    assert left() == [7, 7]
    assert _patch(admin_user, cn_tenant, {"soul_rebirth_cooldown_days": 60}).status_code == 200
    assert left() == [7, 7]


def test_a_quota_is_set_only_on_a_path_of_the_halls_civilization(admin_user, cn_tenant):
    """走查 2027-01-01 小 7:终局文明的殿也写得进六道名额,配额表对它照列七行。"""
    from apps.reincarnation.services import quota_usage
    from tests.sentence_plan_support import tenant

    greece, egypt = tenant("GR_HADES"), tenant("EG_DUAT")
    for hall, form, status in ((egypt, "HUMAN", 400), (greece, "HUMAN", 400), (greece, "OTHER", 200),
                               (cn_tenant, "OTHER", 400), (cn_tenant, "HUMAN", 200)):
        assert _patch(admin_user, hall, {"rebirth_monthly_quota": {form: 5}}).status_code == status, (hall.code, form)
        assert _patch(admin_user, hall, {"rebirth_monthly_quota": {form: None}}).status_code == 200
    assert (len(quota_usage(cn_tenant)), list(quota_usage(greece)), quota_usage(egypt)) == (6, ["OTHER"], {})
