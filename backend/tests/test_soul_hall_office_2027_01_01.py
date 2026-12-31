"""灵魂账号的殿务与登录(用户 2027-01-01 定,走查第 2 轮 4-D2 / D3 / D4 / D9 / S1 / S8 / S9 / S14 / M3)。

- 初始密码、两步验证、给灵魂的回信只由本殿办;殿里没有在任殿管理员时由系统管理员代办,审计写明;
- 过期的初始密码能批量重置,只动过期的;每日汇总用的两个份数;
- 灵魂端:案子在等哪一步、等到哪天;登录页看得到各殿怎么去。
"""
from datetime import date, timedelta

import pytest
from django.utils import timezone
from rest_framework.test import APIClient

from apps.audit.models import AuditLog
from apps.authentication.models import User
from apps.core.problems import field_errors
from apps.judgment.deadline import waiting_of
from apps.judgment.models import Judgment
from apps.realms.models import Realm
from apps.soul_accounts import data_export
from apps.soul_accounts import services as svc
from apps.soul_accounts.models import DataExportStatus, InitialCredential, SoulAccount, SoulDataExport
from apps.souls.models import Soul, SoulState
from apps.tenants.models import Tenant
from tests.chat_support import matrix  # noqa: F401
from tests.city_god_support import default_city_god, sent_on
from tests.soul_account_support import dead_soul, officer_client, provision_with_password, ready_soul

pytestmark = pytest.mark.django_db

ACCOUNTS = "/api/v1/soul-accounts/accounts/"
CREDENTIALS = "/api/v1/soul-accounts/credentials/"
INBOX = "/api/v1/chat/inbox/"
TEMPLATES = "/api/v1/chat/inbox-templates/"


def _expire(account, ago=timedelta(hours=1)):
    at = timezone.now() - ago
    SoulAccount.objects.filter(pk=account.pk).update(initial_password_expires_at=at)
    InitialCredential.objects.filter(account=account).update(expires_at=at)


# ── 只由本殿办,没有殿管理员时代办 ──────────────────────────────────────


def test_the_system_admin_hands_over_a_password_only_while_the_hall_has_no_admin(cn_tenant, cn_admin_user, admin_user):
    account, password = provision_with_password(dead_soul(cn_tenant))
    credential = InitialCredential.objects.get(account=account)
    root = officer_client(admin_user)
    for action in ("reveal", "retry", "mark-delivered"):
        refused = root.post(f"{CREDENTIALS}{credential.pk}/{action}/")
        assert (refused.status_code, refused.data["code"]) == (403, "not_home_hall"), action
        assert "password" not in refused.data
    refused = root.post(f"{ACCOUNTS}{account.pk}/reset-credential/", {}, format="json")
    assert (refused.status_code, refused.data["code"]) == (403, "not_home_hall")
    credential.refresh_from_db()
    assert credential.secret == password, "被拒的请求动了这份凭据"

    User.objects.filter(pk=cn_admin_user.pk).update(is_active=False)
    shown = root.post(f"{CREDENTIALS}{credential.pk}/reveal/")
    assert shown.status_code == 200, shown.data
    row = AuditLog.objects.get(resource="soul_account", action="VIEW", user=admin_user)
    assert row.description.startswith("代殿办理:") and row.changes["stand_in"] is True
    assert password not in row.description and password not in str(row.changes)


def test_a_civilization_admin_never_stands_in_for_the_hall(cn_tenant):
    account, _ = provision_with_password(dead_soul(cn_tenant))
    credential = InitialCredential.objects.get(account=account)
    above = User.objects.create_user(username="cn-civ-admin", role="ADMIN", tenant=None, civilization="CHINESE")
    refused = officer_client(above).post(f"{CREDENTIALS}{credential.pk}/reveal/")
    assert (refused.status_code, refused.data["code"]) == (403, "not_home_hall")


def test_an_admin_still_invited_does_not_count_as_the_halls_admin(cn_tenant, cn_admin_user, admin_user):
    account, _ = provision_with_password(dead_soul(cn_tenant))
    credential = InitialCredential.objects.get(account=account)
    cn_admin_user.set_unusable_password()
    cn_admin_user.save()
    assert officer_client(admin_user).post(f"{CREDENTIALS}{credential.pk}/reveal/").status_code == 200


def test_the_halls_own_admin_is_not_marked_as_standing_in(cn_tenant, cn_admin_user):
    account, _ = provision_with_password(dead_soul(cn_tenant))
    credential = InitialCredential.objects.get(account=account)
    assert officer_client(cn_admin_user).post(f"{CREDENTIALS}{credential.pk}/reveal/").status_code == 200
    row = AuditLog.objects.get(resource="soul_account", action="VIEW", user=cn_admin_user)
    assert "代殿" not in row.description and "stand_in" not in (row.changes or {})


def _letter(client):
    opened = client.post("/api/v1/me/chat/conversations/", {"kind": "OFFICER_INBOX"}, format="json")
    cid = opened.data["id"]
    sent = client.post(f"/api/v1/me/chat/conversations/{cid}/messages/", {"body": "请殿司过目"}, format="json")
    assert sent.status_code == 201, sent.data
    return cid


def test_the_system_admin_answers_a_letter_only_while_the_hall_has_no_admin(
        cn_tenant, cn_admin_user, admin_user, matrix):  # noqa: F811
    _, client = ready_soul(cn_tenant, name="甲")
    cid = _letter(client)
    root = officer_client(admin_user)
    refused = root.post(f"{INBOX}{cid}/reply/", {"body": "已收到"}, format="json")
    assert (refused.status_code, refused.data["code"]) == (403, "not_home_hall")

    User.objects.filter(pk=cn_admin_user.pk).update(is_active=False)
    assert root.post(f"{INBOX}{cid}/reply/", {"body": "已收到"}, format="json").status_code == 201
    assert AuditLog.objects.filter(resource="chat_conversation", description="代殿回复", user=admin_user).exists()


def test_a_recycled_souls_letter_waits_for_nobody_and_cannot_be_answered(cn_tenant, cn_admin_user, matrix):  # noqa: F811
    account, client = ready_soul(cn_tenant, name="甲")
    cid = _letter(client)
    hall = officer_client(cn_admin_user)
    assert hall.get(f"{INBOX}folders/").data["awaiting_reply"] == 1
    account.soul.delete_with_cascade()
    assert hall.get(f"{INBOX}folders/").data["awaiting_reply"] == 0
    refused = hall.post(f"{INBOX}{cid}/reply/", {"body": "已收到"}, format="json")
    assert refused.status_code in (404, 409), refused.data
    if refused.status_code == 409:
        assert refused.data["code"] == "soul_recycled"


def test_a_template_says_who_made_it_and_two_cannot_share_a_title(cn_tenant, cn_admin_user, eu_admin_user):
    hall = officer_client(cn_admin_user)
    first = hall.post(TEMPLATES, {"title": "准许", "body": "已准许"}, format="json")
    assert first.status_code == 201, first.data
    assert first.data["created_by_name"] == cn_admin_user.display_name
    again = hall.post(TEMPLATES, {"title": "准许", "body": "另一份"}, format="json")
    assert again.status_code == 400 and "title" in field_errors(again)
    # 改自己这份、别的殿用同一个题目:都不算重名。
    assert hall.patch(f"{TEMPLATES}{first.data['id']}/", {"title": "准许", "body": "改了"}, format="json").status_code == 200
    assert officer_client(eu_admin_user).post(TEMPLATES, {"title": "准许", "body": "x"}, format="json").status_code == 201


# ── 过期的初始密码 ─────────────────────────────────────────────────────


def test_batch_reset_touches_only_expired_passwords_and_answers_each(cn_tenant, eu_tenant, cn_admin_user):
    expired, old_password = provision_with_password(dead_soul(cn_tenant, name="过期的"))
    _expire(expired)
    fresh, fresh_password = provision_with_password(dead_soul(cn_tenant, name="没过期的"))
    changed, _ = ready_soul(cn_tenant, name="改过密码的")
    foreign, _ = provision_with_password(dead_soul(eu_tenant, name="别殿的"))
    _expire(foreign)
    client = officer_client(cn_admin_user)

    response = client.post(f"{ACCOUNTS}batch-reset-credential/",
                           {"accounts": [str(a.pk) for a in (expired, fresh, changed, foreign)]}, format="json")
    assert response.status_code == 200, response.data
    assert [(r["account"], r["code"]) for r in response.data["results"]] == [
        (str(expired.pk), None), (str(fresh.pk), "initial_password_not_expired"),
        (str(changed.pk), "initial_password_not_expired"), (str(foreign.pk), "not_found")]
    for account in (expired, fresh, foreign):
        account.refresh_from_db()
        account.user.refresh_from_db()
    assert not svc.initial_password_expired(expired) and not expired.user.check_password(old_password)
    assert fresh.user.check_password(fresh_password), "没过期的也被重置了"
    assert svc.initial_password_expired(foreign)
    new_password = InitialCredential.objects.filter(account=expired).latest("created_at").secret
    assert new_password and new_password not in str(response.data)


@pytest.mark.parametrize("count", [0, 51])
def test_batch_reset_takes_one_to_fifty(cn_admin_user, count):
    import uuid

    response = officer_client(cn_admin_user).post(
        f"{ACCOUNTS}batch-reset-credential/", {"accounts": [str(uuid.uuid4()) for _ in range(count)]}, format="json")
    assert response.status_code == 400


def test_the_reset_due_list_and_the_reminder_counts_agree(cn_tenant, eu_tenant, cn_admin_user):
    expired, _ = provision_with_password(dead_soul(cn_tenant, name="过期的"))
    _expire(expired)
    soon, _ = provision_with_password(dead_soul(cn_tenant, name="明天到期的"))
    _expire(soon, ago=-timedelta(hours=5))
    provision_with_password(dead_soul(cn_tenant, name="三天后到期的"))
    done, _ = provision_with_password(dead_soul(cn_tenant, name="改过密码的"))
    _expire(done)
    SoulAccount.objects.filter(pk=done.pk).update(must_change_password=False)
    elsewhere, _ = provision_with_password(dead_soul(eu_tenant, name="别殿的"))
    _expire(elsewhere)

    listed = officer_client(cn_admin_user).get(CREDENTIALS, {"reset_due": "true"}).data["results"]
    assert [str(row["account"]) for row in listed] == [str(expired.pk)]
    assert svc.initial_password_reminder_counts(cn_tenant) == {"expiring": 1, "expired": 1}


def test_a_password_reset_twice_is_counted_once(cn_tenant):
    account, _ = provision_with_password(dead_soul(cn_tenant))
    svc.reset_credential(account)
    account.refresh_from_db()
    at = timezone.now() - timedelta(hours=1)
    current = InitialCredential.objects.filter(account=account).latest("created_at")
    InitialCredential.objects.filter(pk=current.pk).update(expires_at=at)
    InitialCredential.objects.filter(account=account).exclude(pk=current.pk).update(expires_at=at - timedelta(days=1))
    SoulAccount.objects.filter(pk=account.pk).update(initial_password_expires_at=at)
    assert svc.initial_password_reminder_counts(cn_tenant)["expired"] == 1


# ── 登录页:各殿怎么去 ─────────────────────────────────────────────────


def test_the_sign_in_page_lists_the_open_halls_and_nothing_private(cn_tenant, eu_tenant):
    cn_tenant.settings = {**(cn_tenant.settings or {}), "visit_address": "幽都正门", "assistant_enabled": True}
    cn_tenant.save(update_fields=["settings"])
    Tenant.objects.filter(pk=eu_tenant.pk).update(is_active=False)
    response = APIClient().get("/api/v1/soul-auth/halls/")
    assert response.status_code == 200, response.data
    halls = {hall["code"]: hall for hall in response.data}
    assert halls[cn_tenant.code]["visit"] == {"address": "幽都正门", "hours": "", "phone": ""}
    assert eu_tenant.code not in halls
    assert set(halls[cn_tenant.code]) == {"code", "display_name", "hall_names", "seal_glyphs", "visit", "civilization"}


# ── 导出限次 ───────────────────────────────────────────────────────────


def test_three_exports_a_day_and_a_failed_one_does_not_count(cn_tenant):
    account, _ = ready_soul(cn_tenant)
    SoulDataExport.objects.create(account=account, soul=account.soul, status=DataExportStatus.FAILED)
    for _ in range(3):
        export = data_export.request_export(account)
        SoulDataExport.objects.filter(pk=export.pk).update(status=DataExportStatus.READY)
    with pytest.raises(svc.SoulAccountError) as refused:
        data_export.request_export(account)
    assert (refused.value.code, refused.value.status) == ("export_limit", 429)
    SoulDataExport.objects.filter(account=account).update(requested_at=timezone.now() - timedelta(hours=25))
    assert data_export.request_export(account).pk


# ── 案子在等哪一步(4-D9)──────────────────────────────────────────────


def _waiting(case):
    return waiting_of(Judgment.all_objects.select_related("tenant", "soul").get(pk=case.pk))


def _alive(tenant, **fields):
    return Soul.objects.create(name="等候者", tenant=tenant, current_state=SoulState.ALIVE, **fields)


def test_a_diyu_case_waits_for_the_city_god_then_for_the_judge_with_a_deadline(cn_tenant):
    default_city_god(cn_tenant)
    case = _alive(cn_tenant).die(death_date=date.today())
    first = _waiting(case)
    assert (first["step"], first["until"], first["deadline"]) == ("CITY_GOD", None, None)
    sent_on(case)
    Judgment.all_objects.filter(pk=case.pk).update(claimable_since=timezone.now())
    heard = _waiting(case)
    assert heard["step"] == "HEARING" and heard["deadline"] > timezone.now()
    assert heard["since"] == first["since"]


def test_an_untimely_death_waits_in_wangsi_until_its_day(cn_tenant):
    default_city_god(cn_tenant)
    day = date.today() + timedelta(days=400)
    case = sent_on(_alive(cn_tenant, fated_death_year=day.year, fated_death_month=day.month,
                          fated_death_day=day.day).die(death_date=date.today()))
    waiting = _waiting(case)
    assert (waiting["step"], waiting["until"], waiting["deadline"]) == ("WANGSI", day, None)


@pytest.mark.parametrize("passage, step, days", [("", "EMBALMING", 70), ("NAMELESS", "NAMELESS", None)])
def test_an_egyptian_case_names_the_step_before_the_hall(passage, step, days):
    tenant = Tenant.objects.get_or_create(code="EG_DUAT", defaults={"display_name": "Duat"})[0]
    for code in ("EG_DUAT_ENTRY", "EG_HALL_TWO_TRUTHS"):
        Realm.objects.create(realm_code=code, civilization="EGYPTIAN", name_local=code, name_zh=code,
                             realm_type="HEAVEN", tenant=tenant)
    case = _alive(tenant, duat_passage=passage).die(death_date=date.today())
    waiting = _waiting(case)
    assert waiting["step"] == step
    assert waiting["until"] == (date.today() + timedelta(days=days) if days else None)


def test_a_concluded_case_waits_for_nothing_and_me_says_what_an_open_one_waits_for(cn_tenant):
    account, client = ready_soul(cn_tenant)
    case = Judgment.objects.create(soul=account.soul, civilization="CHINESE", tenant=cn_tenant)
    row = client.get("/api/v1/me/life/").data["judgments"][0]
    assert row["waiting"]["step"] in ("CITY_GOD", "HEARING") and row["waiting"]["since"]
    Judgment.all_objects.filter(pk=case.pk).update(verdict="PASSED", is_final=True, concluded_at=timezone.now())
    assert client.get("/api/v1/me/life/").data["judgments"][0]["waiting"] is None
