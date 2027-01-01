"""The login page's four account features: civilization rows, 「保持登录 30 天」,
「忘记密码」 (notify the administrators), and server-side preferences.

Each section pins the property the feature exists for, not just its happy path:
the public list leaks nothing the page does not draw; a remembered token stays
remembered across rotation; the help endpoint cannot tell anyone whether an
account exists; preferences can only ever be the caller's own.
"""
from datetime import timedelta
from unittest.mock import patch

import pytest
from django.conf import settings
from django.db import connection, transaction
from django.test.utils import CaptureQueriesContext
from django.utils import timezone
from rest_framework_simplejwt.token_blacklist.models import OutstandingToken
from rest_framework_simplejwt.utils import datetime_from_epoch

from apps.audit.models import AuditLog
from apps.authentication import tasks
from apps.authentication.tokens import REMEMBER_CLAIM, RefreshToken
from apps.authentication.views import PASSWORD_HELP_ACCEPTED
from apps.core.problems import field_errors, without_instance
from apps.notifications.models import NotificationType, UserNotification
from apps.scheduler import jobs
from apps.scheduler.models import QueuedJob
from apps.scheduler.tasks import run_job
from apps.tenants.models import Tenant
from tests.soul_account_support import officer_client

LOGIN = "/api/v1/auth/login/"
REFRESH = "/api/v1/auth/refresh/"
CIVS = "/api/v1/auth/civilizations/"
HELP = "/api/v1/auth/password-help/"
PREFS = "/api/v1/auth/profile/preferences/"
#: A fresh account's notification table: site on, mail off, the locked mail cells on.
DEFAULT_NOTIFICATIONS = {
    c: {"site": True, "mail": c in ("account_security", "password_help", "system_fault")}
    for c in ("account_security", "approval", "approval_timeout", "reassign", "password_help", "dispatch", "letter_handoff",
              "city_god", "sentence_request", "appeal", "cross_judgment", "death_sync", "system_fault")
}

DEFAULT_REFRESH = timedelta(days=7)
REMEMBERED_REFRESH = timedelta(days=30)


def _tenant(code, **extra):
    tenant, _ = Tenant.objects.get_or_create(code=code, defaults={"display_name": code, **extra})
    return tenant


def _user(django_user_model, username, *, role="JUDGE", tenant=None, password="pw-123456", **extra):
    return django_user_model.objects.create_user(
        username=username, password=password, role=role, tenant=tenant, **extra
    )


# ---------------------------------------------------------------------------
# 1. Civilization at login
# ---------------------------------------------------------------------------


class TestTheTenantIsTheUsersNotTheLoginsChoice:
    """Why login takes no `tenant_code`: a user has exactly one tenant."""

    def test_user_reaches_tenant_through_one_foreign_key_and_nothing_else(self, django_user_model):
        """The premise of the decision, pinned. If a membership table or an M2M
        to Tenant appears, a user can belong to more than one tenant and login
        has to learn to choose — this goes red to say so."""
        # Forward fields only: the reverse `tenant_created` etc. are Tenant's
        # own audit FKs pointing at User, not a way for a user to reach a tenant.
        links = [
            f for f in django_user_model._meta.get_fields()
            if getattr(f, "related_model", None) is Tenant and not f.auto_created
        ]
        assert [(f.name, f.many_to_one, f.many_to_many) for f in links] == [("tenant", True, False)]

    def test_a_tenant_code_sent_at_login_cannot_move_the_user(self, api_client, django_user_model, cn_tenant, eu_tenant):
        _user(django_user_model, "cn_judge", tenant=cn_tenant)
        response = api_client.post(
            LOGIN,
            {"username": "cn_judge", "password": "pw-123456", "tenant_code": eu_tenant.code},
            format="json",
        )
        assert response.status_code == 200
        refresh = RefreshToken(response.data["refresh"])
        assert refresh["tenant_code"] == "CN_DIYU"
        assert refresh.access_token["tenant_code"] == "CN_DIYU"
        assert response.data["user"]["tenant"]["code"] == "CN_DIYU"


@pytest.mark.django_db
class TestPublicCivilizationList:
    def test_lists_active_civilization_tenants_in_civilization_order(self, api_client):
        _tenant("GR_HADES")
        _tenant("EG_DUAT")
        _tenant("CN_DIYU")
        _tenant("EU_HEAVEN_HELL")
        response = api_client.get(CIVS)
        assert response.status_code == 200
        assert response.data == [
            {"code": "CN_DIYU", "civilization": "CHINESE"},
            {"code": "EU_HEAVEN_HELL", "civilization": "EUROPEAN"},
            {"code": "EG_DUAT", "civilization": "EGYPTIAN"},
            {"code": "GR_HADES", "civilization": "GREEK"},
        ]

    def test_inactive_deleted_and_unmapped_tenants_are_absent(self, api_client):
        _tenant("CN_DIYU")
        _tenant("EG_DUAT", is_active=False)
        gone = _tenant("GR_HADES")
        gone.delete()
        _tenant("SANDBOX")  # not a civilization: TENANT_CIVILIZATION has no row for it
        codes = [row["code"] for row in api_client.get(CIVS).data]
        assert codes == ["CN_DIYU"]

    def test_rows_carry_nothing_the_login_page_does_not_draw(self, api_client):
        _tenant(
            "CN_DIYU",
            description="internal",
            settings={"secret": "x"},
            api_endpoint="https://internal.example",
            dispatch_enabled=True,
        )
        (row,) = api_client.get(CIVS).data
        assert set(row) == {"code", "civilization"}
        assert "internal" not in str(row) and "secret" not in str(row)

    def test_needs_no_session_and_ignores_a_stale_token(self, api_client):
        _tenant("CN_DIYU")
        response = api_client.get(CIVS, HTTP_AUTHORIZATION="Bearer not-a-token")
        assert response.status_code == 200


# ---------------------------------------------------------------------------
# 2. Keep me signed in for 30 days
# ---------------------------------------------------------------------------


def _login(api_client, django_user_model, cn_tenant, **extra):
    _user(django_user_model, "keeper", tenant=cn_tenant)
    response = api_client.post(LOGIN, {"username": "keeper", "password": "pw-123456", **extra}, format="json")
    assert response.status_code == 200, response.data
    return response


def _lifetime(token):
    return timedelta(seconds=token["exp"] - token["iat"])


def _lasts(token, expected):
    """`iat` and `exp` can come from two clock reads (an access token derived from a refresh token sets its `iat`
    when it is built and its `exp` from the refresh token's clock), so a second boundary between them reads as
    1799 s for a 30-minute token. Allow that one second, nothing more."""
    return abs(_lifetime(token) - expected) <= timedelta(seconds=1)


@pytest.mark.django_db
class TestRememberMe:
    def test_without_remember_the_refresh_token_keeps_the_default_lifetime(self, api_client, django_user_model, cn_tenant):
        refresh = RefreshToken(_login(api_client, django_user_model, cn_tenant).data["refresh"])
        assert _lasts(refresh, DEFAULT_REFRESH), _lifetime(refresh)
        assert REMEMBER_CLAIM not in refresh.payload

    def test_with_remember_the_refresh_token_lives_30_days(self, api_client, django_user_model, cn_tenant):
        response = _login(api_client, django_user_model, cn_tenant, remember=True)
        refresh = RefreshToken(response.data["refresh"])
        assert _lasts(refresh, REMEMBERED_REFRESH), _lifetime(refresh)
        assert refresh[REMEMBER_CLAIM] is True
        # The outstanding row moved with it — `flushexpiredtokens` deletes by it.
        row = OutstandingToken.objects.get(jti=refresh["jti"])
        assert row.expires_at == datetime_from_epoch(refresh["exp"])
        # The access token is unaffected: same 30 minutes, no claim.
        from rest_framework_simplejwt.tokens import AccessToken

        access = AccessToken(response.data["access"])
        assert REMEMBER_CLAIM not in access.payload
        assert _lasts(access, timedelta(minutes=30)), _lifetime(access)

    def test_a_remembered_token_is_still_remembered_after_rotation(self, api_client, django_user_model, cn_tenant):
        first = _login(api_client, django_user_model, cn_tenant, remember=True).data["refresh"]
        rotated = api_client.post(REFRESH, {"refresh": first}, format="json")
        assert rotated.status_code == 200
        second = RefreshToken(rotated.data["refresh"])
        assert _lasts(second, REMEMBERED_REFRESH), _lifetime(second)
        assert second[REMEMBER_CLAIM] is True
        assert second["tenant_code"] == "CN_DIYU"
        row = OutstandingToken.objects.get(jti=second["jti"])
        assert row.expires_at == datetime_from_epoch(second["exp"])

    def test_an_unremembered_token_rotates_into_an_unremembered_one(self, api_client, django_user_model, cn_tenant):
        first = _login(api_client, django_user_model, cn_tenant).data["refresh"]
        second = RefreshToken(api_client.post(REFRESH, {"refresh": first}, format="json").data["refresh"])
        assert _lasts(second, DEFAULT_REFRESH), _lifetime(second)
        assert REMEMBER_CLAIM not in second.payload

    @pytest.mark.parametrize("remember", [True, False])
    def test_rotation_still_blacklists_the_old_token(self, api_client, django_user_model, cn_tenant, remember):
        first = _login(api_client, django_user_model, cn_tenant, remember=remember).data["refresh"]
        assert api_client.post(REFRESH, {"refresh": first}, format="json").status_code == 200
        replay = api_client.post(REFRESH, {"refresh": first}, format="json")
        assert replay.status_code == 401

    def test_logout_blacklists_a_remembered_token(self, api_client, django_user_model, cn_tenant):
        data = _login(api_client, django_user_model, cn_tenant, remember=True).data
        api_client.credentials(HTTP_AUTHORIZATION=f"Bearer {data['access']}")
        assert api_client.post("/api/v1/auth/logout/", {"refresh": data["refresh"]}, format="json").status_code == 200
        api_client.credentials()
        assert api_client.post(REFRESH, {"refresh": data["refresh"]}, format="json").status_code == 401


# ---------------------------------------------------------------------------
# 3. Forgot password → notify the administrators
# ---------------------------------------------------------------------------


@pytest.fixture
def cast(django_user_model, cn_tenant, eu_tenant):
    """Two tenants, their admins, a global admin, and the accounts that ask."""
    return {
        "judge": _user(django_user_model, "cn_judge", tenant=cn_tenant),
        "cn_admin": _user(django_user_model, "cn_admin", role="ADMIN", tenant=cn_tenant),
        "cn_admin_2": _user(django_user_model, "cn_admin_2", role="ADMIN", tenant=cn_tenant),
        "cn_admin_off": _user(django_user_model, "cn_admin_off", role="ADMIN", tenant=cn_tenant, is_active=False),
        "cn_moderator": _user(django_user_model, "cn_mod", role="MODERATOR", tenant=cn_tenant),
        "eu_admin": _user(django_user_model, "eu_admin", role="ADMIN", tenant=eu_tenant),
        # The global administrator is SYSTEM_ADMIN; a hall-less ADMIN administers one civilization (2026-11-15, §7.5).
        "global_admin": _user(django_user_model, "root", role="SYSTEM_ADMIN", tenant=None),
        "cn_civ_admin": _user(django_user_model, "cn_civ", role="ADMIN", tenant=None, civilization="CHINESE"),
        "eu_civ_admin": _user(django_user_model, "eu_civ", role="ADMIN", tenant=None, civilization="EUROPEAN"),
        "inactive": _user(django_user_model, "cn_gone", tenant=cn_tenant, is_active=False),
        "soul": _user(django_user_model, "soul_x", role="SOUL", tenant=cn_tenant),
    }


# auth 迁移在每个库里播种一个 SYSTEM_ADMIN(`settings.SYSTEM_ADMIN_USERNAME`,默认 sysadmin):无可用密码,
# 但是活跃账号、也是全局管理员,所以全局兜底的收件人里总有它。
SEEDED_SYSTEM_ADMIN = settings.SYSTEM_ADMIN_USERNAME
GLOBAL = {"root", SEEDED_SYSTEM_ADMIN}


def _ask(api_client, username, ip="10.0.0.1"):
    return api_client.post(HELP, {"username": username}, format="json", REMOTE_ADDR=ip)


def _recipients(user):
    return set(
        UserNotification.objects.filter(
            notification_type=NotificationType.PASSWORD_HELP_REQUESTED, related_id=str(user.pk)
        ).values_list("user__username", flat=True)
    )


@pytest.fixture
def eager():
    """Run the task in-process, the way the worker would."""
    with patch.object(tasks, "notify_password_help", side_effect=tasks.notify_password_help) as job, \
            patch.object(transaction, "on_commit", side_effect=lambda run, **_: run()):
        yield job


@pytest.mark.django_db
class TestPasswordHelpNeverSaysWhetherAnAccountExists:
    """The guard. Mutation-proved in cloud-reports/auth-account.md (moved out of the repo in d24df886)."""

    @pytest.mark.parametrize("username", ["cn_judge", "nobody_here", "cn_gone", "soul_x"])
    def test_the_response_is_identical_for_every_kind_of_username(self, api_client, cast, eager, username):
        response = _ask(api_client, username)
        assert response.status_code == 200
        assert response.data == PASSWORD_HELP_ACCEPTED
        assert response.content == _ask(api_client, "reference_unknown", ip="10.0.0.2").content

    def test_known_and_unknown_run_the_same_queries_and_never_read_the_user_table(self, api_client, cast):
        """Timing class. The work that differs happens in the worker; the
        request path must not touch the user table at all, so a known and an
        unknown username cost the same statements."""
        runs = {}
        for username in ("cn_judge", "nobody_here"):
            with CaptureQueriesContext(connection) as queries:
                _ask(api_client, username, ip=f"10.1.0.{len(runs) + 1}")
            runs[username] = [q["sql"] for q in queries.captured_queries]
        assert len(runs["cn_judge"]) == len(runs["nobody_here"])
        user_table = connection.ops.quote_name("authentication_user")
        touched = [sql for sql in runs["cn_judge"] + runs["nobody_here"] if "authentication_user" in sql or user_table in sql]
        assert touched == []
        # Both enqueued, with the same shape.
        jobs_written = list(QueuedJob.objects.filter(task="authentication.notify_password_help").order_by("created_at"))
        assert [job.args["username"] for job in jobs_written] == ["cn_judge", "nobody_here"]
        assert [set(job.args) for job in jobs_written] == [{"username", "ip_address", "user_agent"}] * 2

    def test_there_is_no_per_username_limit(self, api_client, cast, eager):
        """One username from many clients: every request is accepted and every
        one reaches the worker. The old 3-per-hour username counter let anyone
        lock a colleague out of their own help request."""
        answers = [_ask(api_client, "cn_judge", ip=f"10.2.0.{i}") for i in range(12)]
        assert [r.status_code for r in answers] == [200] * 12
        assert {r.content for r in answers} == {_ask(api_client, "nobody_here", ip="10.2.1.1").content}
        assert eager.call_count == 13
        # Case variants are the same account to the worker (the lookup is exact,
        # so only the exact spelling notifies), and none of them is refused.
        assert [_ask(api_client, n, ip=f"10.2.2.{i}").status_code for i, n in enumerate(["CN_JUDGE", "Cn_Judge"])] == [200, 200]

    def test_per_ip_limit_refuses_known_and_unknown_alike(self, api_client, cast, eager):
        for i in range(5):
            assert _ask(api_client, f"user_{i}", ip="10.3.0.1").status_code == 200
        known = _ask(api_client, "cn_judge", ip="10.3.0.1")
        unknown = _ask(api_client, "nobody_here", ip="10.3.0.1")
        assert known.status_code == 429
        assert (known.status_code, without_instance(known)) == (unknown.status_code, without_instance(unknown))
        # Refused before the worker: the sixth request named nobody to anyone.
        assert [call.kwargs["username"] for call in eager.call_args_list] == [f"user_{i}" for i in range(5)]

    def test_per_ip_throttle(self, api_client, cast, eager):
        codes = [_ask(api_client, f"user_{i}", ip="10.5.0.1").status_code for i in range(6)]
        assert codes == [200] * 5 + [429]
        # Another client is unaffected.
        assert _ask(api_client, "user_x", ip="10.5.0.2").status_code == 200

    def test_a_down_broker_still_delivers(self, api_client, cast, eager):
        with patch.object(run_job, "apply_async", side_effect=ConnectionError("broker down")):
            assert _ask(api_client, "cn_judge").data == PASSWORD_HELP_ACCEPTED
        assert _recipients(cast["judge"]) == set()
        QueuedJob.objects.update(next_at=timezone.now() - jobs.STALE_QUEUED)
        jobs.sweep()
        assert _recipients(cast["judge"]) == {"cn_admin", "cn_admin_2"}

    def test_blank_username_is_a_400_without_counting(self, api_client, cast, eager):
        assert _ask(api_client, "  ").status_code == 400


@pytest.mark.django_db
class TestPasswordHelpReachesTheRightAdministrators:
    def test_the_active_user_managers_of_the_users_own_tenant_and_nobody_else(
        self, api_client, django_user_model, cast, eager
    ):
        _user(django_user_model, "eu_mod", role="MODERATOR", tenant=cast["eu_admin"].tenant)
        _ask(api_client, "cn_judge")
        # The tenant's admins (holders of user.manage). Not the EU admin (tenant isolation), not the
        # global admin (the tenant has its own), not the inactive admin — and not the circle moderator
        # (cn_mod): since 2026-11-07 recipients are chosen by user.manage, which it never holds.
        assert _recipients(cast["judge"]) == {"cn_admin", "cn_admin_2"}

    def test_a_hall_admins_own_request_goes_to_the_hall_less_admins_only(self, api_client, cast, eager):
        """F-ADM-04: the hall's other ADMINs cannot reset an ADMIN (403 admin_target_global_only). Who can:
        SYSTEM_ADMIN, and the ADMIN of the hall's civilization (CN_DIYU -> CHINESE) - not another civilization's."""
        _ask(api_client, "cn_admin")
        assert _recipients(cast["cn_admin"]) == GLOBAL | {"cn_civ"}

    def test_a_role_granted_user_manage_is_told_with_the_admin_text(self, api_client, django_user_model, cast, eager):
        """By codename, not role name: a hall role given user.manage in the matrix can reset the
        password, so it is told, and told to use User Management."""
        from apps.perm.cache import invalidate_all_permissions
        from apps.perm.models import Permission, Role, RolePermission

        clerk_role = Role.objects.get_or_create(name="USER_CLERK", defaults={"display_name": "吏员"})[0]
        manage = Permission.objects.get_or_create(codename="user.manage",
                                                  defaults={"name": "用户管理", "category": "system"})[0]
        RolePermission.objects.get_or_create(role=clerk_role, permission=manage)
        invalidate_all_permissions()
        _user(django_user_model, "cn_clerk", role="USER_CLERK", tenant=cast["judge"].tenant)
        _ask(api_client, "cn_judge")
        assert _recipients(cast["judge"]) == {"cn_admin", "cn_admin_2", "cn_clerk"}
        clerk = UserNotification.objects.get(user__username="cn_clerk")
        assert "kind" not in clerk.params and "用户管理" in clerk.message

    @pytest.mark.parametrize("locale", ["zh-Hans", "en", "egy"])
    def test_every_recipient_is_sent_to_user_management_and_the_moderator_hears_nothing(
        self, api_client, cast, eager, locale
    ):
        """Every recipient holds user.manage, so every one is told to reset it under User
        Management. The circle moderator is not told at all (2026-11-07). Both the stored zh-Hans
        text and the read-time render in every locale."""
        from apps.notifications.messages import MESSAGES

        pack = MESSAGES[locale]
        to_admin = pack["password_help_requested"]["body"].replace("{{username}}", "cn_judge")
        tasks.notify_password_help("cn_judge")
        expected = {"cn_admin": to_admin, "cn_admin_2": to_admin}
        users = {"cn_admin": cast["cn_admin"], "cn_admin_2": cast["cn_admin_2"], "cn_mod": cast["cn_moderator"]}
        for name, body in {**expected, "cn_mod": None}.items():
            # A real token carrying the tenant: `force_authenticate` has none.
            listed = officer_client(users[name]).get("/api/v1/notifications/", HTTP_ACCEPT_LANGUAGE=locale).data
            rows = listed["results"] if isinstance(listed, dict) else listed
            assert [r["message"] for r in rows] == ([body] if body else []), (locale, name)
        if locale == "zh-Hans":
            stored = {n.user.username: n.message for n in UserNotification.objects.select_related("user")}
            assert stored == expected
            assert "用户管理" in stored["cn_admin"] and "联系管理员" not in stored["cn_admin"]

    def test_the_global_admin_fallback_gets_the_admin_text(self, django_user_model, cast):
        _user(django_user_model, "gr_judge", tenant=_tenant("GR_HADES"))
        tasks.notify_password_help("gr_judge")
        note = UserNotification.objects.get(user=cast["global_admin"])
        assert "kind" not in note.params and "用户管理" in note.message

    def test_a_tenant_with_only_a_moderator_falls_back_to_the_global_admins(
        self, api_client, django_user_model, cast
    ):
        """The circle moderator cannot reset a password, so a hall with nobody else is a hall with
        nobody: the global admins hear it (until 2026-11-07 the moderator did)."""
        hades = _tenant("GR_HADES")
        _user(django_user_model, "gr_mod", role="MODERATOR", tenant=hades)
        asker = _user(django_user_model, "gr_judge", tenant=hades)
        tasks.notify_password_help("gr_judge")
        # GR_HADES is GREEK: no Greek civilization ADMIN in the cast, so SYSTEM_ADMIN only - not cn_civ / eu_civ.
        assert _recipients(asker) == GLOBAL

    def test_a_moderator_asking_is_not_their_own_recipient(self, api_client, cast):
        tasks.notify_password_help("cn_mod")
        assert _recipients(cast["cn_moderator"]) == {"cn_admin", "cn_admin_2"}

    def test_the_notification_names_the_account_and_renders_per_locale(self, api_client, cast, eager):
        _ask(api_client, "cn_judge")
        note = UserNotification.objects.filter(user=cast["cn_admin"]).get()
        assert note.params["username"] == "cn_judge"
        assert "cn_judge" in note.message and note.related_resource == "user"
        from tests.conftest import sign_in

        sign_in(api_client, cast["cn_admin"])  # the hall's ADMIN carries its hall in the JWT (2026-10-29)
        listed = api_client.get("/api/v1/notifications/", HTTP_ACCEPT_LANGUAGE="en").data
        rows = listed["results"] if isinstance(listed, dict) else listed
        assert rows[0]["title"] == "Password reset help"

    def test_the_text_says_someone_asked_as_the_account_not_that_the_account_asked(self, cast):
        """The requester is unverified: anyone can type a username on the sign-in
        page. So the text says 「有人以账号……请求」, never 「cn_judge 请求」."""
        tasks.notify_password_help("cn_judge")
        for note in UserNotification.objects.all():
            assert note.message.startswith("有人在登录页以账号「cn_judge」请求重设密码。"), note.message

    def test_the_request_context_is_hall_role_and_the_24h_count(self, cast):
        tasks.notify_password_help("cn_judge")
        tasks.notify_password_help("cn_judge")
        client = officer_client(cast["cn_admin"])
        listed = client.get("/api/v1/notifications/", HTTP_ACCEPT_LANGUAGE="zh-Hans").data
        rows = listed["results"] if isinstance(listed, dict) else listed
        contexts = sorted(r["request_context"]["count_24h"] for r in rows)
        assert contexts == [1, 2]
        first = rows[0]["request_context"]
        assert first["role"] == "JUDGE"
        assert first["hall"] == cast["judge"].tenant.hall_names["zh-Hans"]
        # 「去用户页」 opens /users?username=<this>.
        assert first["username"] == "cn_judge"

    def test_the_24h_count_forgets_requests_older_than_a_day(self, cast):
        from datetime import timedelta

        from django.utils import timezone

        tasks.notify_password_help("cn_judge")
        AuditLog.objects.filter(resource="password_help").update(timestamp=timezone.now() - timedelta(hours=25))
        tasks.notify_password_help("cn_judge")
        newest = UserNotification.objects.filter(user=cast["cn_admin"]).order_by("-pk").first()
        assert newest.params["count_24h"] == 1

    def test_other_notifications_carry_no_request_context(self, cast):
        from apps.notifications.models import notify_user

        notify_user(cast["cn_admin"], title="t", message="m", notification_type=NotificationType.SYSTEM)
        rows = officer_client(cast["cn_admin"]).get("/api/v1/notifications/").data
        rows = rows["results"] if isinstance(rows, dict) else rows
        assert [r["request_context"] for r in rows] == [None]

    def test_an_audit_row_is_written_for_an_existing_account(self, api_client, cast, eager):
        _ask(api_client, "cn_judge", ip="10.9.9.9")
        row = AuditLog.objects.get(resource="password_help")
        assert row.resource_id == str(cast["judge"].pk)
        assert row.tenant.code == "CN_DIYU"
        assert row.user is None
        assert row.ip_address == "10.9.9.9"
        assert sorted(row.changes["notified_admin_ids"]) == sorted(
            [cast["cn_admin"].pk, cast["cn_admin_2"].pk]
        )

    @pytest.mark.parametrize("username", ["nobody_here", "cn_gone", "soul_x"])
    def test_unknown_inactive_and_soul_accounts_notify_nobody_and_audit_nothing(self, api_client, cast, eager, username):
        # A known account first, as the positive control: the absence below
        # is only evidence if the same path demonstrably writes when it should.
        _ask(api_client, "cn_judge", ip="10.6.0.1")
        _ask(api_client, username, ip="10.6.0.2")
        helped = UserNotification.objects.filter(notification_type=NotificationType.PASSWORD_HELP_REQUESTED)
        assert set(helped.values_list("related_id", flat=True)) == {str(cast["judge"].pk)}
        audited = AuditLog.objects.filter(resource="password_help")
        assert list(audited.values_list("resource_id", flat=True)) == [str(cast["judge"].pk)]

    def test_a_tenant_without_admins_falls_back_to_the_global_admins(self, api_client, django_user_model, cast):
        lonely = _user(django_user_model, "gr_judge", tenant=_tenant("GR_HADES"))
        tasks.notify_password_help("gr_judge")
        assert _recipients(lonely) == GLOBAL

    def test_a_tenant_without_admins_falls_back_to_its_civilization_admin_too(self, django_user_model, cast):
        """The fallback for a hall reaches that hall's civilization ADMIN (`hall_less_admins_q`), never another's."""
        _user(django_user_model, "gr_civ", role="ADMIN", tenant=None, civilization="GREEK")
        lonely = _user(django_user_model, "gr_judge", tenant=_tenant("GR_HADES"))
        tasks.notify_password_help("gr_judge")
        assert _recipients(lonely) == GLOBAL | {"gr_civ"}

    def test_an_admin_asking_is_not_their_own_recipient(self, api_client, cast):
        # Only SYSTEM_ADMIN and the civilization ADMIN may act on another administrator (audit P-01, flow-walk
        # F-ADM-04, §7.5), so a hall ADMIN's request reaches them — not the other ADMIN of the same hall.
        tasks.notify_password_help("cn_admin")
        assert _recipients(cast["cn_admin"]) == GLOBAL | {"cn_civ"}

    def test_a_global_admin_asking_reaches_the_other_global_admins(self, django_user_model, cast):
        _user(django_user_model, "root_2", role="SYSTEM_ADMIN", tenant=None)
        tasks.notify_password_help("root")
        assert _recipients(cast["global_admin"]) == {"root_2", SEEDED_SYSTEM_ADMIN}

    def test_a_civilization_admin_asking_reaches_the_system_admins_only(self, cast):
        """A civilization ADMIN has no hall: only SYSTEM_ADMIN may reset it - not another civilization's ADMIN."""
        tasks.notify_password_help("cn_civ")
        assert _recipients(cast["cn_civ_admin"]) == GLOBAL


# ---------------------------------------------------------------------------
# 4. Preferences
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestPreferences:
    def test_unset_reads_as_null(self, api_client, judge_user):
        api_client.force_authenticate(judge_user)
        response = api_client.get(PREFS)
        assert response.status_code == 200
        assert response.data == {"default_view": None, "onboarded": False, "notifications": DEFAULT_NOTIFICATIONS, "email_locale": None}

    @pytest.mark.parametrize("view", ["operator", "admin"])
    def test_patch_stores_and_get_reads_it_back(self, api_client, judge_user, view):
        api_client.force_authenticate(judge_user)
        expected = {"default_view": view, "onboarded": False, "notifications": DEFAULT_NOTIFICATIONS, "email_locale": None}
        assert api_client.patch(PREFS, {"default_view": view}, format="json").data == expected
        assert api_client.get(PREFS).data == expected
        judge_user.refresh_from_db()
        assert judge_user.preferences == {"default_view": view}

    def test_null_clears_it(self, api_client, judge_user):
        api_client.force_authenticate(judge_user)
        api_client.patch(PREFS, {"default_view": "operator"}, format="json")
        assert api_client.patch(PREFS, {"default_view": None}, format="json").data["default_view"] is None

    def test_an_unknown_value_is_refused(self, api_client, judge_user):
        api_client.force_authenticate(judge_user)
        assert api_client.patch(PREFS, {"default_view": "/admin"}, format="json").status_code == 400
        judge_user.refresh_from_db()
        assert judge_user.preferences == {}

    def test_onboarded_is_stored_and_read_back_without_touching_default_view(self, api_client, judge_user):
        judge_user.preferences = {"default_view": "admin"}
        judge_user.save(update_fields=["preferences"])
        api_client.force_authenticate(judge_user)
        expected = {"default_view": "admin", "onboarded": True, "notifications": DEFAULT_NOTIFICATIONS, "email_locale": None}
        assert api_client.patch(PREFS, {"onboarded": True}, format="json").data == expected
        assert api_client.get(PREFS).data == expected
        judge_user.refresh_from_db()
        assert judge_user.preferences == {"default_view": "admin", "onboarded": True}

    def test_onboarded_can_be_set_back_to_false(self, api_client, judge_user):
        api_client.force_authenticate(judge_user)
        api_client.patch(PREFS, {"onboarded": True}, format="json")
        assert api_client.patch(PREFS, {"onboarded": False}, format="json").data["onboarded"] is False
        judge_user.refresh_from_db()
        assert judge_user.preferences == {"onboarded": False}

    def test_patching_default_view_alone_does_not_write_an_onboarded_default(self, api_client, judge_user):
        # A partial PATCH must not apply the read-side default and overwrite a stored true.
        judge_user.preferences = {"onboarded": True}
        judge_user.save(update_fields=["preferences"])
        api_client.force_authenticate(judge_user)
        assert api_client.patch(PREFS, {"default_view": "operator"}, format="json").data["onboarded"] is True
        judge_user.refresh_from_db()
        assert judge_user.preferences == {"onboarded": True, "default_view": "operator"}

    @pytest.mark.parametrize("value", [None, "maybe", 2, [True], {"done": True}])
    def test_a_non_boolean_onboarded_is_refused(self, api_client, judge_user, value):
        api_client.force_authenticate(judge_user)
        response = api_client.patch(PREFS, {"onboarded": value}, format="json")
        assert response.status_code == 400
        assert "onboarded" in field_errors(response)
        judge_user.refresh_from_db()
        assert judge_user.preferences == {}

    def test_anonymous_gets_401(self, api_client):
        assert api_client.get(PREFS).status_code == 401
        assert api_client.patch(PREFS, {"default_view": "admin"}, format="json").status_code == 401


@pytest.mark.django_db
class TestPreferencesAreOnlyEverYourOwn:
    """The ownership guard. Mutation-proved in cloud-reports/auth-account.md (moved out of the repo in d24df886)."""

    def test_writing_mine_leaves_everyone_elses_alone(self, api_client, judge_user, admin_user):
        admin_user.preferences = {"default_view": "admin"}
        admin_user.save(update_fields=["preferences"])
        api_client.force_authenticate(judge_user)
        api_client.patch(PREFS, {"default_view": "operator"}, format="json")
        admin_user.refresh_from_db()
        judge_user.refresh_from_db()
        assert admin_user.preferences == {"default_view": "admin"}
        assert judge_user.preferences == {"default_view": "operator"}

    def test_reading_returns_mine_not_someone_elses(self, api_client, judge_user, admin_user):
        admin_user.preferences = {"default_view": "admin"}
        admin_user.save(update_fields=["preferences"])
        api_client.force_authenticate(judge_user)
        assert api_client.get(PREFS).data == {"default_view": None, "onboarded": False, "notifications": DEFAULT_NOTIFICATIONS, "email_locale": None}

    @pytest.mark.parametrize("field", ["user", "user_id", "id", "username"])
    def test_naming_another_user_in_the_body_is_refused(self, api_client, judge_user, admin_user, field):
        api_client.force_authenticate(judge_user)
        target = admin_user.username if field == "username" else admin_user.pk
        response = api_client.patch(PREFS, {field: target, "default_view": "operator"}, format="json")
        assert response.status_code == 400
        admin_user.refresh_from_db()
        judge_user.refresh_from_db()
        assert admin_user.preferences == {}
        assert judge_user.preferences == {}

    def test_onboarded_is_per_user_across_tenants(self, api_client, judge_user, eu_admin_user):
        """Another tenant's user — and the same-tenant judge — keep their own flag."""
        api_client.force_authenticate(eu_admin_user)
        assert api_client.patch(PREFS, {"onboarded": True}, format="json").status_code == 200
        api_client.force_authenticate(judge_user)
        assert api_client.get(PREFS).data["onboarded"] is False
        judge_user.refresh_from_db()
        eu_admin_user.refresh_from_db()
        assert judge_user.preferences == {}
        assert eu_admin_user.preferences == {"onboarded": True}

    def test_there_is_no_per_user_url(self, api_client, judge_user, admin_user):
        api_client.force_authenticate(judge_user)
        assert api_client.get(f"{PREFS}{admin_user.pk}/").status_code == 404
