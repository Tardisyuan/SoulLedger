"""2026-10-25 用户决定的一组后端:官员交接、邀请、导入发邀请、建殿 / 停用、跨殿总览、外部进度查询、我的数、孟婆汤。"""
import re

import pytest
from django.core import mail
from django.utils import timezone

from apps.authentication.models import User
from apps.core.problems import field_errors
from apps.judgment.models import Judgment
from apps.souls.models import Soul, SoulState
from apps.tenants.models import Tenant
from tests.soul_account_support import officer_client
from tests.test_judgment_claim import _case, _post, world  # noqa: F401


@pytest.mark.django_db
class TestHandover:
    def test_preview_then_commit_moves_claims_and_tells_the_receiver(self, world, django_capture_on_commit_callbacks):  # noqa: F811
        case = _case(world.cn)
        assert _post(world.clients["a"], case, "claim").status_code == 200
        body = {"from": world.users["a"].pk, "to": world.users["b"].pk}
        res = world.clients["mod"].post("/api/v1/judgment/handover/preview/", body, format="json")
        assert res.status_code == 200, res.data
        assert res.data["judgments"] == 1 and res.data["problems"] == []
        assert Judgment.all_objects.get(pk=case.pk).claimed_by_id == world.users["a"].pk  # preview writes nothing
        # 停用前的提醒:不带接手人也能数件数;提交没有接手人是 400。
        counted = world.clients["mod"].post("/api/v1/judgment/handover/preview/", {"from": world.users["a"].pk}, format="json")
        assert counted.status_code == 200 and counted.data["judgments"] == 1 and counted.data["problems"] == []
        refused = world.clients["mod"].post("/api/v1/judgment/handover/", {"from": world.users["a"].pk}, format="json")
        assert refused.status_code == 400
        assert Judgment.all_objects.get(pk=case.pk).claimed_by_id == world.users["a"].pk
        with django_capture_on_commit_callbacks(execute=True):
            res = world.clients["mod"].post("/api/v1/judgment/handover/", body, format="json")
        assert res.status_code == 200 and res.data["judgments"] == 1
        assert Judgment.all_objects.get(pk=case.pk).claimed_by_id == world.users["b"].pk
        from apps.notifications.models import UserNotification
        assert UserNotification.objects.filter(user=world.users["b"], params__kind="officer_handover_received").exists()

    def test_another_halls_officer_is_not_found_and_a_judge_cannot_hand_over(self, world):  # noqa: F811
        body = {"from": world.users["eu_judge"].pk, "to": world.users["b"].pk}
        assert world.clients["mod"].post("/api/v1/judgment/handover/preview/", body, format="json").status_code == 404
        body = {"from": world.users["a"].pk, "to": world.users["eu_judge"].pk}
        res = world.clients["mod"].post("/api/v1/judgment/handover/preview/", body, format="json")
        assert (res.status_code, res.data["code"]) == (400, "invalid_target")
        body = {"from": world.users["a"].pk, "to": world.users["b"].pk}
        assert world.clients["a"].post("/api/v1/judgment/handover/", body, format="json").status_code == 403

    def test_the_officer_list_is_the_hall_admins_own_hall_and_says_only_three_things(self, world, admin_user):  # noqa: F811
        """rbac-web M-7:交接对话框的人选接口要 judgment.assign(默认只有 ADMIN;殿管理员看本殿),不是 users/ 的
        user.manage。`mod` 是绑殿的 ADMIN —— 2026-11-07 之前是殿主 MODERATOR,它现在只管朋友圈审核。"""
        url = "/api/v1/judgment/handover/officers/"
        soul = User.objects.create_user(username="claim_soul", password="x", role="SOUL", tenant=world.cn)
        gone = User.objects.create_user(username="claim_gone", password="x", role="JUDGE", tenant=world.cn,
                                        is_active=False)
        res = world.clients["mod"].get(url, {"tenant": world.eu.pk})  # `tenant` is ignored for a hall officer
        assert res.status_code == 200, res.data
        ids = {row["id"] for row in res.data}
        cn_officers = {world.users[k].pk for k in ("a", "b", "mod", "guardian", "viewer")}
        assert cn_officers <= ids
        assert not ids & {soul.pk, gone.pk, world.users["eu_judge"].pk, world.users["eu_mod"].pk}
        assert all(set(row) == {"id", "display_name", "role_display"} for row in res.data)
        # a judge does not hold judgment.assign
        assert world.clients["a"].get(url).status_code == 403
        # a global ADMIN names the hall; without it, 400
        admin = officer_client(admin_user)
        assert admin.get(url).status_code == 400
        eu = admin.get(url, {"tenant": world.eu.pk})
        assert eu.status_code == 200 and {r["id"] for r in eu.data} >= {world.users["eu_judge"].pk}
        assert not {r["id"] for r in eu.data} & cn_officers


@pytest.fixture
def admin_client(cn_admin_user):
    return officer_client(cn_admin_user)


@pytest.fixture
def global_admin_client(admin_user):
    """The hall-less ADMIN: halls themselves and the cross-hall overview are its (2026-10-29)."""
    return officer_client(admin_user)


@pytest.mark.django_db
class TestInvite:
    def test_invite_link_sets_the_password_once(self, admin_client, django_capture_on_commit_callbacks):
        with django_capture_on_commit_callbacks(execute=True):
            res = admin_client.post("/api/v1/users/invite/", {"email": "new@example.com", "role": "JUDGE"}, format="json")
        assert res.status_code == 201, res.data
        user = User.objects.get(email="new@example.com")
        assert not user.has_usable_password()
        assert admin_client.get(f"/api/v1/users/{user.pk}/").data["invite_pending"] is True
        sent = mail.outbox[-1]
        assert sent.subject.count("SoulLedger") == 1
        html = sent.alternatives[0][0]
        assert user.username in sent.body and user.username in html
        assert '<a href="http' in html
        uid, token = re.search(r"uid=([^&\s]+)&token=(\S+)", sent.body).groups()
        body = {"uid": uid, "token": token, "new_password": "A-very-good-passphrase-2026"}
        assert admin_client.post("/api/v1/auth/officer-invite/accept/", body, format="json").status_code == 200
        user.refresh_from_db()
        assert user.check_password(body["new_password"]) and user.email_verified
        assert admin_client.get(f"/api/v1/users/{user.pk}/").data["invite_pending"] is False
        again = admin_client.post("/api/v1/auth/officer-invite/accept/", body, format="json")
        assert (again.status_code, again.data["code"]) == (400, "invite_link_invalid")

    def test_the_last_invitation_decides_the_role_until_it_is_accepted(self, admin_client):
        """2026-12-31: a wrong role corrected by inviting again kept the first role, and nothing said so."""
        def invite(role):
            return admin_client.post("/api/v1/users/invite/", {"email": "twice@example.com", "role": role}, format="json")

        assert invite("VIEWER").data["role"] == "VIEWER"
        res = invite("JUDGE")
        assert (res.status_code, res.data["role"]) == (200, "JUDGE"), res.data
        user = User.objects.get(email="twice@example.com")
        assert user.role == "JUDGE" and user.organization_id is not None
        # An officer who has signed in before and whose password was reset is only sent the link again.
        user.last_login = timezone.now()
        user.save(update_fields=["last_login"])
        res = invite("VIEWER")
        assert (res.status_code, res.data["role"]) == (200, "JUDGE")

    def test_a_deleted_accounts_username_does_not_break_the_next_invitation(self, admin_client, cn_admin_user):
        """The unique constraint counts deleted accounts; the search for a free name did not, so this was a 500."""
        old = User.objects.create_user(username="again", email="again@example.com", password=None, role="JUDGE",
                                       tenant=cn_admin_user.tenant)
        old.delete()
        res = admin_client.post("/api/v1/users/invite/", {"email": "again@example.com", "role": "JUDGE"}, format="json")
        assert res.status_code == 201 and res.data["username"] == "again2", res.data

    def test_the_loser_of_two_invitations_at_once_gets_the_winners_account(self, admin_client, cn_admin_user, monkeypatch):
        from apps.authentication import officer_invite

        won = User.objects.create_user(username="race", email="race@example.com", password=None, role="JUDGE",
                                       tenant=cn_admin_user.tenant)
        real, asked = officer_invite.validate, []

        def before_the_winner_commits(*args, **kwargs):
            asked.append(1)
            return None if len(asked) == 1 else real(*args, **kwargs)

        monkeypatch.setattr(officer_invite, "validate", before_the_winner_commits)
        res = admin_client.post("/api/v1/users/invite/", {"email": "race@example.com", "role": "JUDGE"}, format="json")
        assert res.status_code == 200 and res.data["id"] == won.pk, res.data

    @pytest.mark.parametrize("flow", ["invite", "reset"])
    def test_a_one_time_link_is_checked_on_the_row_as_it_is_now(self, cn_admin_user, monkeypatch, flow):
        """Two submissions at once: the second one read the account before the first one's password was written."""
        from apps.authentication import officer_invite, officer_reset

        first, second = "A-very-good-passphrase-2026", "Another-good-passphrase-2026"
        user = User.objects.create_user(username="twice", email="twice@example.com", role="JUDGE",
                                        password=None if flow == "invite" else "The-old-passphrase-2026",
                                        tenant=cn_admin_user.tenant, email_verified_address="twice@example.com")
        tokens, submit = ((officer_invite.invite_tokens, officer_invite.accept) if flow == "invite"
                          else (officer_reset.reset_tokens, officer_reset.confirm_reset))
        token, stale = tokens.make_token(user), [User.objects.get(pk=user.pk) for _ in range(2)]
        monkeypatch.setattr(officer_reset, "user_from_uid", lambda uid: stale.pop())
        submit("uid", token, first)
        with pytest.raises(officer_reset.ResetRefusedError):
            submit("uid", token, second)
        user.refresh_from_db()
        assert user.check_password(first)

    def test_an_admin_of_one_hall_is_not_offered_the_page_of_every_hall(self, admin_client, global_admin_client):
        from apps.menus.models import Menu

        Menu.objects.get_or_create(path="/halls", defaults={"name": "各殿概况", "roles": ["ADMIN"]})

        def paths(client):
            res = client.get("/api/v1/menus/")
            return {m["path"] for m in res.data["results"]}

        assert "/halls" in paths(global_admin_client) and "/halls" not in paths(admin_client)

    def test_who_may_create_an_admin_may_invite_one_and_a_halls_own_admin_may_not(
            self, admin_client, global_admin_client, cn_admin_user, eu_tenant, django_capture_on_commit_callbacks):
        """建殿之后第一个要请的是殿管理员(2026-12-30)。谁能请 = 谁能建(`may_assign_role`)。"""
        hall = cn_admin_user.tenant
        civ_admin = User.objects.create_user(username="cn_civ", password="x", role="ADMIN", tenant=None,
                                             civilization="CHINESE")

        def ask(client, email, tenant, role="ADMIN"):
            return client.post("/api/v1/users/invite/", {"email": email, "role": role, "tenant": tenant.code},
                               format="json")

        with django_capture_on_commit_callbacks(execute=True):
            made = ask(global_admin_client, "first@example.com", hall)
        assert made.status_code == 201, made.data
        first = User.objects.get(email="first@example.com")
        assert (first.role, first.tenant_id, first.civilization) == ("ADMIN", hall.pk, None)
        assert [m.to for m in mail.outbox] == [["first@example.com"]]
        assert ask(officer_client(civ_admin), "second@example.com", hall).status_code == 201

        # 提权的几条路:殿管理员请 ADMIN、替人重发 ADMIN 的邀请(报低一级的角色也不行)、文明管理员请到别的文明、SYSTEM_ADMIN。
        assert ask(admin_client, "up@example.com", hall).data["code"] == "role_forbidden"
        for role in ("ADMIN", "VIEWER"):
            assert ask(admin_client, "first@example.com", hall, role).data["code"] == "role_forbidden"
        assert ask(officer_client(civ_admin), "up@example.com", eu_tenant).data["code"] == "no_tenant"
        assert ask(global_admin_client, "up@example.com", hall, "SYSTEM_ADMIN").data["code"] == "role_invalid"
        assert not User.objects.filter(email="up@example.com").exists() and len(mail.outbox) == 1

    def test_a_new_admin_needs_a_hall_or_a_civilization(self, global_admin_client, cn_admin_user):
        def make(name, **extra):
            return global_admin_client.post("/api/v1/users/", {
                "username": name, "password": "A-very-good-passphrase-2026", "role": "ADMIN", **extra}, format="json")

        nowhere = make("nowhere")
        assert nowhere.status_code == 400 and "tenant" in field_errors(nowhere), nowhere.data
        assert not User.objects.filter(username="nowhere").exists()
        assert make("of_hall", tenant=cn_admin_user.tenant_id).status_code == 201
        assert make("of_civ", civilization="GREEK").status_code == 201
        assert User.objects.get(username="of_civ").civilization == "GREEK"

    def test_import_row_without_password_but_with_email_is_invited(self, admin_client, django_capture_on_commit_callbacks):
        from django.core.files.uploadedfile import SimpleUploadedFile

        csv = "username,email,role,password\ninv1,inv1@example.com,JUDGE,\n"
        f = SimpleUploadedFile("u.csv", csv.encode(), content_type="text/csv")
        with django_capture_on_commit_callbacks(execute=True):
            res = admin_client.post("/api/v1/users/import_csv/", {"file": f}, format="multipart")
        assert res.status_code == 200 and res.data["invited"] == 1, res.data
        assert "/accept-invite" in mail.outbox[-1].body

    def test_a_non_admin_cannot_invite(self, judge_user):
        res = officer_client(judge_user).post("/api/v1/users/invite/", {"email": "x@example.com", "role": "JUDGE"},
                                              format="json")
        assert res.status_code == 403


@pytest.mark.django_db
def test_an_officer_with_no_hall_and_no_civilization_is_not_made_an_administrator(global_admin_client):
    """The create form refuses such an administrator; giving the role afterwards made the same empty account."""
    officer = User.objects.create_user(username="nowhere", password="x", role="JUDGE", tenant=None)
    url = f"/api/v1/users/{officer.pk}/"
    assert global_admin_client.patch(url, {"role": "ADMIN"}, format="json").status_code == 400
    assert global_admin_client.post(f"{url}assign_roles/", {"role": "ADMIN"}, format="json").status_code == 400
    officer.refresh_from_db()
    assert officer.role == "JUDGE"


@pytest.mark.django_db
class TestSetupGaps:
    URL = "/api/v1/tenants/setup-gaps/"

    def test_a_hall_lists_what_it_lacks_until_it_lacks_nothing(self, admin_client, cn_admin_user, judge_user):
        from apps.judgment.models import CityGod

        hall = cn_admin_user.tenant
        judge_user.is_active = False
        judge_user.save(update_fields=["is_active"])
        Tenant.objects.create(code="CN_OTHER", display_name="Other", declared_civilization="CHINESE")
        # 本殿的管理员只看见本殿;管理员自己持有一切权限,不算判官。
        assert admin_client.get(self.URL).data == [{"code": hall.code, "missing": ["city_god", "judge", "soul"]}]
        CityGod.objects.create(tenant=hall, name="杭州府城隍", regions=["杭州"])  # holds one place only
        assert "city_god" in admin_client.get(self.URL).data[0]["missing"]
        CityGod.objects.create(tenant=hall, name="兜底城隍", is_default=True)
        judge_user.is_active = True
        judge_user.save(update_fields=["is_active"])
        assert admin_client.get(self.URL).data == [{"code": hall.code, "missing": ["soul"]}]
        Soul.objects.create(name="甲", tenant=hall)
        assert admin_client.get(self.URL).data == []

    def test_only_diyu_needs_a_city_god_and_only_admins_ask(self, global_admin_client, judge_user):
        Tenant.objects.create(code="GR_EMPTY", display_name="Greek", declared_civilization="GREEK")
        Tenant.objects.create(code="GR_CLOSED", display_name="Closed", declared_civilization="GREEK", is_active=False)
        rows = {r["code"]: r["missing"] for r in global_admin_client.get(self.URL).data}
        assert rows["GR_EMPTY"] == ["judge", "admin", "soul"] and "GR_CLOSED" not in rows
        assert officer_client(judge_user).get(self.URL).status_code == 403


@pytest.mark.django_db
class TestHalls:
    def test_create_deactivate_and_refuse_new_souls(self, global_admin_client, judge_user):
        admin_client = global_admin_client
        res = admin_client.post("/api/v1/tenants/", {"code": "CN_SECOND", "display_name": "Second",
                                                     "civilization": "CHINESE"}, format="json")
        assert res.status_code == 201, res.data
        hall = Tenant.objects.get(code="CN_SECOND")
        assert hall.civilization == "CHINESE"
        # 新建的殿按 declared_civilization 认文明(此前城隍、申诉补偿、导入、流程分段只认四个种子殿的 code)。
        assert hall.known_civilization == "CHINESE"
        assert admin_client.post("/api/v1/tenants/CN_SECOND/deactivate/").status_code == 200
        hall.refresh_from_db()
        assert not hall.is_active
        from django.core.exceptions import ValidationError
        with pytest.raises(ValidationError):
            Soul.objects.create(name="late", tenant=hall)
        assert officer_client(judge_user).post("/api/v1/tenants/", {"code": "X_Y", "display_name": "x",
                                                                    "civilization": "GREEK"}, format="json").status_code == 403

    def test_web_create_in_a_deactivated_hall_is_a_400_not_a_500(self, admin_client, cn_admin_user):
        Tenant.objects.filter(pk=cn_admin_user.tenant_id).update(is_active=False)
        admin_client.raise_request_exception = False
        res = admin_client.post("/api/v1/souls/", {"name": "late", "civilization": "CHINESE"}, format="json")
        assert res.status_code == 400, res.status_code
        assert "tenant" in field_errors(res)

    def test_overview_is_admin_only(self, global_admin_client, admin_client, judge_user):
        assert admin_client.get("/api/v1/tenants/overview/").status_code == 403  # a hall's ADMIN
        admin_client = global_admin_client
        res = admin_client.get("/api/v1/tenants/overview/")
        assert res.status_code == 200 and {"todo", "judgments", "open_appeals"} <= set(res.data[0])
        assert officer_client(judge_user).get("/api/v1/tenants/overview/").status_code == 403


@pytest.mark.django_db
def test_officer_stats_counts_my_claims(world):  # noqa: F811
    case = _case(world.cn)
    _post(world.clients["a"], case, "claim")
    res = world.clients["a"].get("/api/v1/officer-app/stats/")
    assert res.status_code == 200 and res.data["open_claims"] == 1


@pytest.mark.django_db
class TestMengpoSoup:
    def _soul(self, tenant, state=SoulState.REINCARNATING):
        return Soul.objects.create(name="待转", birth_date="1900-01-01", current_state=state, tenant=tenant)

    def test_cn_needs_soup_then_rebirth_clears_it(self, cn_tenant, cn_admin_user):
        from django.conf import settings as dj
        dj.MENGPO_SOUP_REQUIRED = True
        from apps.reincarnation.services import ReincarnationService, SoupNotTaken, drink_soup
        soul = self._soul(cn_tenant)
        with pytest.raises(SoupNotTaken):
            ReincarnationService.complete_rebirth(soul=soul)
        drink_soup(soul)
        ReincarnationService.complete_rebirth(soul=Soul.objects.get(pk=soul.pk))
        soul.refresh_from_db()
        assert soul.current_state == SoulState.ALIVE and soul.soup_taken_at is None
        from apps.events.models import SoulEvent
        assert SoulEvent.objects.filter(soul=soul, event_type="MENGPO_SOUP_TAKEN").count() == 1

    def test_wrong_state_and_other_civilizations_are_refused(self, cn_tenant, eu_tenant, global_admin_client):
        admin_client = global_admin_client  # reaches the EU soul too
        alive = self._soul(cn_tenant, SoulState.ALIVE)
        res = admin_client.post("/api/v1/reincarnation/drink-soup/", {"soul_id": str(alive.pk)}, format="json")
        assert (res.status_code, res.data["code"]) == (409, "not_reincarnating")
        eu = self._soul(eu_tenant)
        res = admin_client.post("/api/v1/reincarnation/drink-soup/", {"soul_id": str(eu.pk)}, format="json")
        assert (res.status_code, res.data["code"]) == (409, "not_diyu")
