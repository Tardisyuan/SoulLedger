"""走查二(2026-12)官员账号这条线的规则:换角色、最后一名管理员、已停用的提示、邀请、登录日志、回收站、批量、
通知本人、代看、菜单校验、并发重名、权限变更页。编号是走查报告与决定表里的编号。"""
import json
import re
from datetime import timedelta
from pathlib import Path
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from django.core import mail
from django.db import IntegrityError
from django.utils import timezone
from rest_framework.test import APIClient

from apps.audit.models import AuditAction, AuditLog
from apps.authentication import account_notices, officer_invite, tasks
from apps.authentication.models import Impersonation, LoginLog
from apps.core.problems import exception_handler, field_errors
from apps.judgment.models import Judgment
from apps.menus.models import Menu
from apps.notifications.models import UserNotification
from tests.soul_account_support import officer_client
from tests.test_admin_account_actions_hardened import _enable_mfa
from tests.test_judgment_claim import _case, _post, world  # noqa: F401  (fixture)

User = get_user_model()
USERS = "/api/v1/users/"
LOGIN = "/api/v1/auth/login/"
OFFICER_LOGIN = "/api/v1/auth/officer-login/"
PASSWORD = "Str0ng-Passphrase-77"
PACKS = Path(__file__).resolve().parents[2] / "packages" / "core" / "messages"

pytestmark = pytest.mark.django_db


@pytest.fixture
def officer(cn_tenant):
    return User.objects.create_user(username="MengJudge", email="meng@example.com", password=PASSWORD, role="JUDGE",
                                    tenant=cn_tenant, display_name="孟判")


@pytest.fixture
def boss(cn_tenant):
    """The hall's administrator, with a password (so: in service)."""
    return User.objects.create_user(username="hall_boss", email="boss@example.com", password=PASSWORD, role="ADMIN",
                                    tenant=cn_tenant, display_name="殿主")


def _login(username, password=PASSWORD, ip="198.51.100.7", url=LOGIN):
    return APIClient(REMOTE_ADDR=ip).post(url, {"username": username, "password": password}, format="json")


def _notices(user, kind):
    return UserNotification.objects.filter(user=user, params__kind=kind)


# ── 33(5-M1) 换角色先看手上的事 ─────────────────────────────────────────────


def _holding(world):  # noqa: F811
    case = _case(world.cn)
    assert _post(world.clients["a"], case, "claim").status_code == 200
    return case


@pytest.mark.parametrize("how", ["assign_roles", "patch"])
def test_a_role_that_cannot_judge_waits_for_the_handover(world, how, django_capture_on_commit_callbacks):  # noqa: F811
    case, a, b = _holding(world), world.users["a"], world.users["b"]
    admin = world.clients["mod"]

    def change(**body):
        if how == "patch":
            return admin.patch(f"{USERS}{a.pk}/", body, format="json")
        return admin.post(f"{USERS}{a.pk}/assign_roles/", body, format="json")

    res = change(role="VIEWER")
    assert res.status_code == 409 and res.data["code"] == "officer_has_open_work", res.data
    a.refresh_from_db()
    assert a.role == "JUDGE" and Judgment.all_objects.get(pk=case.pk).claimed_by_id == a.pk

    with django_capture_on_commit_callbacks(execute=True):
        res = change(role="VIEWER", handover_to=b.pk)
    assert res.status_code == 200, res.data
    a.refresh_from_db()
    assert a.role == "VIEWER" and Judgment.all_objects.get(pk=case.pk).claimed_by_id == b.pk
    assert _notices(a, "account_role_changed").exists()  # 35: the person hears of it


def test_a_role_that_still_judges_needs_no_handover(world):  # noqa: F811
    _holding(world)
    a = world.users["a"]
    res = world.clients["mod"].post(f"{USERS}{a.pk}/assign_roles/", {"extra_roles": ["VIEWER"]}, format="json")
    assert res.status_code == 200, res.data


# ── 4-D4 最后一名在任殿管理员 ───────────────────────────────────────────────


@pytest.mark.parametrize("act", ["deactivate", "delete", "patch_inactive", "demote", "patch_role", "role_members"])
def test_the_last_administrator_in_service_stays(admin_user, boss, cn_tenant, act):
    from apps.perm.models import Role

    # An invitation nobody accepted is not somebody in service.
    pending = User.objects.create_user(username="pending_boss", role="ADMIN", tenant=cn_tenant)
    pending.set_unusable_password()
    pending.save()
    _, codes = _enable_mfa(admin_user)
    c = officer_client(admin_user)

    def do(code):
        proof = {"mfa_method": "recovery", "mfa_code": code}
        one = f"{USERS}{boss.pk}/"
        if act == "deactivate":
            return c.post(f"{one}deactivate/", proof, format="json")
        if act == "delete":
            return c.delete(one, proof, format="json")
        if act == "patch_inactive":
            return c.patch(one, {**proof, "is_active": False}, format="json")
        if act == "demote":
            return c.post(f"{one}assign_roles/", {**proof, "role": "VIEWER"}, format="json")
        if act == "patch_role":
            return c.patch(one, {**proof, "role": "VIEWER"}, format="json")
        viewer, _ = Role.objects.get_or_create(name="VIEWER", defaults={"display_name": "Viewer"})
        return c.post(f"/api/v1/perm/roles/{viewer.pk}/members/",
                      {**proof, "action": "add", "kind": "primary", "user_ids": [boss.pk]}, format="json")

    res = do(codes[0])
    assert res.status_code == 409 and "last_hall_admin" in json.dumps(res.json()), res.json()
    boss.refresh_from_db()
    assert boss.is_active and boss.role == "ADMIN" and not boss.is_deleted

    User.objects.create_user(username="second_boss", password=PASSWORD, role="ADMIN", tenant=cn_tenant)
    assert do(codes[1]).status_code in (200, 204)


def test_two_administrators_demoted_in_one_batch_do_not_stand_in_for_each_other(admin_user, boss, cn_tenant):
    from apps.perm.models import Role

    second = User.objects.create_user(username="second_boss", password=PASSWORD, role="ADMIN", tenant=cn_tenant)
    viewer, _ = Role.objects.get_or_create(name="VIEWER", defaults={"display_name": "Viewer"})
    _, codes = _enable_mfa(admin_user)
    c = officer_client(admin_user)

    def demote_both(code):
        return c.post(f"/api/v1/perm/roles/{viewer.pk}/members/", {
            "mfa_method": "recovery", "mfa_code": code, "action": "add", "kind": "primary",
            "user_ids": [boss.pk, second.pk]}, format="json")

    res = demote_both(codes[0])
    assert res.status_code == 409 and {r["code"] for r in res.json()["refusals"]} == {"last_hall_admin"}, res.json()
    assert User.objects.filter(pk__in=[boss.pk, second.pk], role="ADMIN").count() == 2

    User.objects.create_user(username="third_boss", password=PASSWORD, role="ADMIN", tenant=cn_tenant)
    assert demote_both(codes[1]).status_code == 200
    assert not User.objects.filter(pk__in=[boss.pk, second.pk], role="ADMIN").exists()


def test_an_officer_is_found_by_the_name_every_page_shows(officer, boss):
    res = officer_client(boss).get(USERS, {"search": "孟判"})
    assert [(r["username"], r["display_name"]) for r in res.data["results"]] == [("MengJudge", "孟判")]


# ── 5-U3 「账号已停用」只在密码正确时说 ──────────────────────────────────────


@pytest.mark.parametrize("url", [LOGIN, OFFICER_LOGIN])
def test_only_the_right_password_learns_that_the_account_is_closed(officer, url):
    User.objects.filter(pk=officer.pk).update(is_active=False)
    right = _login("MengJudge", url=url)
    assert right.status_code == 401 and right.data["code"] == "account_disabled", right.data
    assert "access" not in right.data

    wrong, nobody = _login("MengJudge", "not-it", url=url), _login("nobody-here", "not-it", url=url)

    def said(res):
        return {k: v for k, v in res.json().items() if k not in ("instance", "remaining_attempts")}

    assert wrong.status_code == nobody.status_code == 401
    assert said(wrong) == said(nobody) and wrong.data["code"] != "account_disabled"


def test_a_closed_account_answers_through_the_same_limiter(officer):
    User.objects.filter(pk=officer.pk).update(is_active=False)
    for _ in range(5):
        assert _login("MengJudge").status_code == 401
    assert _login("MengJudge").status_code == 429


def test_a_deleted_officer_does_not_sign_in_and_is_not_named(officer, admin_user):
    officer.soft_delete(user=admin_user)
    res = _login("MengJudge")
    assert res.status_code == 401 and res.data["code"] != "account_disabled"


def test_every_wrong_password_costs_one_hash(officer, cn_tenant):
    """Otherwise the time the answer takes says which names exist."""
    from django.contrib.auth.base_user import AbstractBaseUser

    User.objects.create_user(username="closed", password=PASSWORD, role="VIEWER", tenant=cn_tenant, is_active=False)
    for i, name in enumerate(["nobody-here", "MengJudge", "closed"]):
        with (patch.object(AbstractBaseUser, "check_password", return_value=False) as checked,
              patch.object(AbstractBaseUser, "set_password") as dummy):
            assert _login(name, "not-it", ip=f"198.51.100.{20 + i}").status_code == 401
        assert checked.call_count + dummy.call_count == 1, name


def test_closing_an_account_writes_to_the_person(officer, boss, django_capture_on_commit_callbacks):
    with django_capture_on_commit_callbacks(execute=True):
        assert officer_client(boss).post(f"{USERS}{officer.pk}/deactivate/", {}, format="json").status_code == 200
    assert [m.to for m in mail.outbox] == [["meng@example.com"]]


# ── 34 / 5-U5 / 小7 登录日志 ─────────────────────────────────────────────────


def test_a_wrong_password_is_in_the_halls_login_log(officer, boss):
    assert _login("mengjudge", "not-it").status_code == 401
    row = LoginLog.objects.get()
    assert (row.user_id, row.username, row.failure_reason) == (officer.pk, "mengjudge", "bad_credentials")  # as typed
    seen = officer_client(boss).get("/api/v1/auth/login-logs/", {"status": "FAILED"}).data["results"]
    assert [r["username"] for r in seen] == ["mengjudge"]


def test_a_name_that_is_nobodys_is_kept_as_its_first_letters_only():
    """It may be a password typed into the wrong box."""
    _login("Hunter2-secret", "x")
    _login("ab", "x", ip="198.51.100.8")
    assert list(LoginLog.objects.order_by("pk").values_list("user_id", "username")) == [(None, "Hun***"), (None, "a***")]


def test_my_own_sign_ins_failed_ones_included_and_nobody_elses(officer, boss):
    LoginLog.objects.create(user=boss, username="hall_boss", status="SUCCESS")
    _login("MengJudge", "not-it")
    _login("MengJudge")
    rows = officer_client(officer).get("/api/v1/auth/profile/logins/").data
    assert [(r["status"], r["failure_reason"]) for r in rows] == [("SUCCESS", ""), ("FAILED", "bad_credentials")]


# ── 小19 用户名不分大小写;小6 同名 ──────────────────────────────────────────


def test_the_username_ignores_case_unless_two_people_differ_by_it(officer, cn_tenant):
    assert _login("mengjudge").status_code == 200
    # From before the rule: two names differing only by case. Each still signs in as spelled, neither by a guess.
    User.objects.create_user(username="MENGJUDGE", password=PASSWORD, role="VIEWER", tenant=cn_tenant)
    assert _login("MengJudge").data["user"]["username"] == "MengJudge"
    assert _login("mengJUDGE").status_code == 401


def test_a_new_officer_cannot_take_a_name_that_differs_by_case(officer, boss):
    res = officer_client(boss).post(USERS, {"username": "mengjudge", "password": PASSWORD, "role": "VIEWER"}, format="json")
    assert res.status_code == 400 and "username" in field_errors(res)


@pytest.mark.parametrize("message, status", [
    ("UNIQUE constraint failed: org_organization.code", 409),
    ("organization code 'X' is already taken", 409),
    ("FOREIGN KEY constraint failed", None),
])
def test_the_loser_of_a_race_for_a_name_gets_409_and_a_real_defect_stays_500(message, status):
    answer = exception_handler(IntegrityError(message), {})
    assert (answer.status_code if answer else None) == status
    if answer:
        assert answer.data["code"] == "duplicate"


# ── 5-U4 / 小1 / 小13 / 小17 邀请 ────────────────────────────────────────────


@pytest.fixture
def invited(boss, django_capture_on_commit_callbacks):
    with django_capture_on_commit_callbacks(execute=True):
        res = officer_client(boss).post(f"{USERS}invite/", {"email": "new@example.com", "role": "JUDGE"}, format="json")
    assert res.status_code == 201, res.data
    return User.objects.get(email="new@example.com")


def _link(body):
    uid, token = re.search(r"uid=([^&\s]+)&token=(\S+)", body).groups()
    return {"uid": uid, "token": token}


def _age(user, **ago):
    User.objects.filter(pk=user.pk).update(invited_at=timezone.now() - timedelta(**ago))


def test_the_letter_names_the_hall_the_role_and_who_invited(invited, cn_tenant):
    body = mail.outbox[-1].body
    assert cn_tenant.hall_names["zh-Hans"] in body and "判官" in body and "殿主" in body


def test_an_invitation_past_its_week_says_so_and_the_inviter_is_told_once(invited, boss):
    c = officer_client(boss)
    assert c.get(f"{USERS}{invited.pk}/").data["invite_expired"] is False
    assert tasks.notify_expired_invites() == {"notified": 0}
    _age(invited, days=7, hours=1)
    row = c.get(f"{USERS}{invited.pk}/").data
    assert (row["invite_pending"], row["invite_expired"]) == (True, True)
    assert tasks.notify_expired_invites() == {"notified": 1}
    assert tasks.notify_expired_invites() == {"notified": 0}
    assert _notices(boss, "officer_invite_expired").count() == 1

    again = c.post(f"{USERS}invite/", {"email": "new@example.com", "role": "JUDGE"}, format="json")
    assert again.status_code == 200 and again.data["invite_expired"] is False


def test_a_link_is_checked_before_the_form(invited):
    link = _link(mail.outbox[-1].body)

    def state(**body):
        return APIClient().post("/api/v1/auth/officer-link/check/", {"kind": "invite", **link, **body}, format="json").data["state"]

    assert state() == "ok"
    assert state(token="made-up-token") == state(uid="OTk5OTk5") == "invalid"
    with patch.object(type(officer_invite.invite_tokens), "_now",
                      lambda self: timezone.now().replace(tzinfo=None) + timedelta(days=8)):
        assert state() == "expired"


def test_somebody_whose_password_was_reset_is_not_an_invitee(officer, boss):
    User.objects.filter(pk=officer.pk).update(last_login=timezone.now())
    c = officer_client(boss)
    assert c.post(f"{USERS}{officer.pk}/reset_password/", {}, format="json").status_code == 200
    row = c.get(f"{USERS}{officer.pk}/").data
    assert (row["invite_pending"], row["password_reset_pending"]) == (False, True)


# ── 5-U8 删除的官员进回收站 ───────────────────────────────────────────────────


def test_a_deleted_officer_is_in_the_bin_and_comes_back_switched_off(officer, boss):
    c = officer_client(boss)
    assert c.delete(f"{USERS}{officer.pk}/", {"reason": "调走了"}, format="json").status_code == 204
    assert not User.objects.filter(pk=officer.pk).exists()
    [row] = [r for r in c.get("/api/v1/recycle-bin/").data["results"] if r["entity_type"] == "user"]

    User.objects.create_user(username="other", email="meng@example.com", password=PASSWORD, role="VIEWER", tenant=officer.tenant)
    refused = c.post("/api/v1/recycle-bin/restore/", {"cascade_id": row["cascade_id"]}, format="json")
    assert refused.status_code == 400 and refused.data["code"] == "email_taken", refused.data
    User.objects.filter(username="other").update(email="")

    assert c.post("/api/v1/recycle-bin/restore/", {"cascade_id": row["cascade_id"]}, format="json").status_code == 200
    back = User.objects.get(pk=officer.pk)
    assert back.username == "MengJudge" and not back.is_active


def test_another_hall_does_not_see_it(officer, boss, eu_admin_user):
    officer_client(boss).delete(f"{USERS}{officer.pk}/", {}, format="json")
    rows = officer_client(eu_admin_user).get("/api/v1/recycle-bin/").data["results"]
    assert not [r for r in rows if r["entity_type"] == "user"]


# ── 小14 批量停用说明跳过了谁 ────────────────────────────────────────────────


def test_a_batch_names_everyone_it_left_alone(officer, boss, cn_tenant, eu_tenant):
    idle = User.objects.create_user(username="idle", password="x", role="VIEWER", tenant=cn_tenant, is_active=False)
    foreign = User.objects.create_user(username="foreign", password="x", role="VIEWER", tenant=eu_tenant)
    res = officer_client(boss).post(f"{USERS}batch_deactivate/",
                                    {"user_ids": [officer.pk, idle.pk, foreign.pk, boss.pk]}, format="json")
    assert res.status_code == 200 and res.data["updated"] == 1
    assert {(s["username"], s["reason"]) for s in res.data["skipped"]} == {
        ("idle", "already_inactive"), ("", "not_found"), ("hall_boss", "self")}


# ── 35 / 5-U2 管理员动了账号,本人知道 ───────────────────────────────────────


def test_requiring_two_step_tells_those_who_have_not_turned_it_on(officer, boss, cn_tenant, django_capture_on_commit_callbacks):
    ready = User.objects.create_user(username="ready", password=PASSWORD, role="JUDGE", tenant=cn_tenant)
    _enable_mfa(ready)
    url = f"/api/v1/tenants/{cn_tenant.code}/settings/"
    c = officer_client(boss)
    with django_capture_on_commit_callbacks(execute=True):
        assert c.patch(url, {"mfa_required_roles": ["JUDGE"]}, format="json").status_code == 200
    assert _notices(officer, "account_mfa_required").count() == 1 and not _notices(ready, "account_mfa_required").exists()
    with django_capture_on_commit_callbacks(execute=True):  # saved again unchanged: nothing new to say
        c.patch(url, {"mfa_required_roles": ["JUDGE"]}, format="json")
    assert _notices(officer, "account_mfa_required").count() == 1


def test_the_role_names_in_the_letters_are_the_ones_on_the_page():
    for locale, names in account_notices.ROLE_NAMES.items():
        pack = json.loads((PACKS / f"{locale}.json").read_text(encoding="utf-8"))
        assert names == {role: name for role, name in pack["users"]["roles"].items() if role != "SOUL"}, locale


# ── 小15 代看随对方停用而结束 ────────────────────────────────────────────────


def test_viewing_as_somebody_ends_when_they_are_deactivated(admin_user, officer, boss):
    res = officer_client(admin_user).post("/api/v1/auth/impersonate/", {"user_id": officer.pk, "reason": "看菜单"}, format="json")
    assert res.status_code == 201, res.data
    viewing = APIClient()
    viewing.credentials(HTTP_AUTHORIZATION=f"Bearer {res.data['access']}")
    assert officer_client(boss).post(f"{USERS}{officer.pk}/deactivate/", {}, format="json").status_code == 200
    assert Impersonation.objects.get().ended_how == "target_ended"
    assert AuditLog.objects.filter(action=AuditAction.IMPERSONATE_END).count() == 1
    refused = viewing.get("/api/v1/auth/profile/")
    assert refused.status_code == 403 and refused.data["code"] == "impersonation_ended"


# ── 5-U1 停用的殿不收新的 ────────────────────────────────────────────────────


def test_a_closed_hall_takes_no_new_officers(admin_user, cn_tenant):
    cn_tenant.is_active = False
    cn_tenant.save(update_fields=["is_active"])
    res = officer_client(admin_user).post(
        f"{USERS}invite/", {"email": "late@example.com", "role": "JUDGE", "tenant": cn_tenant.code}, format="json")
    assert res.status_code == 409 and res.data["code"] == "hall_inactive"
    assert not User.objects.filter(email="late@example.com").exists()


def test_an_invitation_already_out_waits_until_the_hall_reopens(invited, cn_tenant):
    link = _link(mail.outbox[-1].body)

    def state():
        return APIClient().post("/api/v1/auth/officer-link/check/", {"kind": "invite", **link}, format="json").data["state"]

    def accept():
        return APIClient().post("/api/v1/auth/officer-invite/accept/", {**link, "new_password": PASSWORD}, format="json")

    def hall(is_active):
        cn_tenant.is_active = is_active
        cn_tenant.save(update_fields=["is_active"])

    hall(False)
    assert state() == "hall_inactive"
    res = accept()
    assert res.status_code == 409 and res.data["code"] == "hall_inactive", res.data
    invited.refresh_from_db()
    assert not invited.has_usable_password()

    hall(True)
    assert state() == "ok" and accept().status_code == 200
    invited.refresh_from_db()
    assert invited.check_password(PASSWORD)


def test_an_officer_of_a_closed_hall_still_sets_a_new_password(officer, boss, cn_tenant):
    """Only newcomers wait: work in hand goes on, so somebody who has signed in before may reset theirs."""
    User.objects.filter(pk=officer.pk).update(last_login=timezone.now())
    officer.refresh_from_db()
    link, _ = officer_invite.issue_setup_link(officer, actor=boss)
    cn_tenant.is_active = False
    cn_tenant.save(update_fields=["is_active"])
    found = _link(link.replace("&kind=reset", ""))
    assert officer_invite.link_state(found["uid"], found["token"]) == "ok"


# ── 小4 / 小5 / 小20 菜单 ─────────────────────────────────────────────────────


def test_a_menu_cannot_sit_under_itself_or_its_own_child(admin_user):
    top = Menu.objects.create(name="上", path="/w2-top")
    child = Menu.objects.create(name="下", path="/w2-child", parent=top)
    c = officer_client(admin_user)
    for parent in (top, child):
        res = c.patch(f"/api/v1/menus/{top.pk}/", {"parent": parent.pk}, format="json")
        assert res.status_code == 400 and "parent" in field_errors(res), res.data
    assert c.patch(f"/api/v1/menus/{child.pk}/", {"parent": None}, format="json").status_code == 200


@pytest.mark.parametrize("path, ok", [
    ("/w2-new", True), ("/audit?tab=logins", True), ("", True),
    ("javascript:alert(1)", False), ("https://evil.example", False), ("//evil.example", False),
    ("/\\evil.example", False), ("w2-new", False), ("/w2-taken", False),
])
def test_a_menu_opens_a_page_of_this_site_and_one_menu_opens_it(admin_user, path, ok):
    Menu.objects.create(name="已有", path="/w2-taken")
    res = officer_client(admin_user).post("/api/v1/menus/", {"name": "新", "path": path}, format="json")
    assert (res.status_code == 201) is ok, res.data
    if not ok:
        assert "path" in field_errors(res)


def test_the_public_list_costs_the_same_however_many_menus(boss, django_assert_max_num_queries):
    for i in range(12):
        top = Menu.objects.create(name=f"p{i}", path=f"/w2-p{i}")
        Menu.objects.create(name=f"c{i}", path=f"/w2-c{i}", parent=top)
    c = officer_client(boss)
    with django_assert_max_num_queries(20):
        rows = c.get("/api/v1/menus/list-public/").json()
    assert {"p0", "p11"} <= {r["name"] for r in rows}
    assert [r["children"][0]["name"] for r in rows if r["name"] == "p3"] == ["c3"]


# ── 5-U7 权限变更页 ───────────────────────────────────────────────────────────


def test_the_permission_timeline_has_the_officers_role_changes_by_name(officer, boss, django_capture_on_commit_callbacks):
    c = officer_client(boss)
    with django_capture_on_commit_callbacks(execute=True):
        c.patch(f"{USERS}{officer.pk}/", {"display_name": "孟大人"}, format="json")
        c.post(f"{USERS}{officer.pk}/assign_roles/", {"extra_roles": ["VIEWER"]}, format="json")
    for query in ({}, {"resource": "user"}):
        rows = [r for r in c.get("/api/v1/audit-logs/timeline/", query).data if r["resource"] == "user"]
        # The first save also puts an officer who has no unit into the hall's root unit.
        assert [(r["resource_label"], sorted(r["changes"])) for r in rows] == [
            ("MengJudge", ["extra_roles"]), ("MengJudge", ["organization"])], query


def test_a_taken_away_grant_still_names_its_role():
    from apps.audit.serializers import AuditTimelineSerializer, resource_names

    row = AuditLog.objects.create(action=AuditAction.PERMISSION_CHANGE, resource="rolepermission", resource_id="999999",
                                  description="Permission removed from role JUDGE")
    assert AuditTimelineSerializer(row, context={"names": resource_names([row])}).data["resource_label"] == "JUDGE"


# ── 5-U9 只剩一位系统管理员;6-小21 登录引起的审计行 ────────────────────────


def test_the_only_system_administrator_is_told_so(admin_user, boss):
    c = officer_client(admin_user)
    assert c.get("/api/v1/auth/profile/").data["sole_system_admin"] is True
    assert officer_client(boss).get("/api/v1/auth/profile/").data["sole_system_admin"] is False
    User.objects.create_user(username="second_sys", password=PASSWORD, role="SYSTEM_ADMIN", tenant=None)
    assert c.get("/api/v1/auth/profile/").data["sole_system_admin"] is False


def test_signing_in_is_not_recorded_as_the_systems_doing(officer, django_capture_on_commit_callbacks):
    with django_capture_on_commit_callbacks(execute=True):
        assert _login("MengJudge").status_code == 200
    rows = AuditLog.objects.filter(resource="user", resource_id=str(officer.pk), action="UPDATE")
    assert {r.user_id for r in rows} <= {officer.pk}
