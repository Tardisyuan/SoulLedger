"""`POST /judgment/{id}/request-reassign/` —— 改派名单空时「请管理员改派」(第三类 F 组 2.7)。

权限:`judgment.execute`,且案子在调用者的租户范围里(`get_object`)。
收件人:案子所在租户的在职 ADMIN;没有就是全局 ADMIN;求助者自己不算。
限流:同一人、同一件案子 10 分钟一次,多了 429 带 `retry_after`。
"""
import time

import pytest
from django.conf import settings
from django.test import TestCase
from rest_framework.test import APIClient

from apps.authentication.models import User
from apps.judgment import claims
from apps.notifications.models import UserNotification
from tests.conftest import sign_in
from tests.test_judgment_claim import _case, world  # noqa: F401
from tests.test_judgment_claim import _post as _post_uncommitted

TYPE = "JUDGMENT_REASSIGN_REQUESTED"


def _post(*args):
    """The request with its commit: the notices are a job (apps/scheduler/jobs.py)."""
    with TestCase.captureOnCommitCallbacks(execute=True):
        return _post_uncommitted(*args)


def _ask(client, case):
    return _post(client, case, "request-reassign")


def _notified(case=None):
    rows = UserNotification.objects.filter(notification_type=TYPE)
    if case is not None:
        rows = rows.filter(related_id=str(case.pk))
    return sorted(rows.values_list("user__username", flat=True))


@pytest.fixture
def admins(world):  # noqa: F811
    def admin(name, tenant):
        return User.objects.create_user(username=name, password="x", role="ADMIN", tenant=tenant)

    world.users.update(
        cn_admin=admin("rr_cn_admin", world.cn),
        cn_admin2=admin("rr_cn_admin2", world.cn),
        eu_admin=admin("rr_eu_admin", world.eu),
        global_admin=admin("rr_global_admin", None),
    )
    User.objects.create_user(username="rr_cn_admin_off", password="x", role="ADMIN", tenant=world.cn, is_active=False)
    return world


@pytest.mark.django_db
class TestRecipients:
    def test_the_case_tenants_admins_hear_it_with_who_asked_and_which_soul(self, admins):
        admins.users["mod"].display_name = "崔珏"
        admins.users["mod"].save()
        case = _case(admins.cn, name="张三")
        response = _ask(admins.clients["mod"], case)
        assert response.status_code == 200, response.data
        assert response.data == {"notified": 2}
        assert _notified() == ["rr_cn_admin", "rr_cn_admin2"]
        note = UserNotification.objects.filter(notification_type=TYPE).first()
        assert note.params == {"by": "崔珏", "soul": "张三"}
        assert (note.title, note.message) == ("请求改派", "崔珏 请求改派案件 张三")
        assert (note.related_resource, note.related_id) == ("judgment", str(case.pk))

    def test_a_reason_rides_with_the_notification_and_is_optional(self, admins):
        """手机端必填理由并带上;网页不带,params 不多出 `reason`。"""
        case = _case(admins.cn, name="张三")
        assert _post(admins.clients["mod"], case, "request-reassign", {"reason": "本殿无人能接"}).status_code == 200
        assert UserNotification.objects.filter(notification_type=TYPE).first().params["reason"] == "本殿无人能接"
        too_long = _post(admins.clients["a"], _case(admins.cn), "request-reassign", {"reason": "x" * 501})
        assert too_long.status_code == 400

    def test_no_admin_in_the_tenant_falls_back_to_the_global_admins(self, world):  # noqa: F811
        User.objects.create_user(username="rr_only_global", password="x", role="SYSTEM_ADMIN", tenant=None)
        User.objects.create_user(username="rr_eu_only", password="x", role="ADMIN", tenant=world.eu)
        response = _ask(world.clients["mod"], _case(world.cn))
        # The control database's own system administrator (authentication/0030) is a global admin too.
        assert response.data == {"notified": 2}
        assert _notified() == sorted(["rr_only_global", settings.SYSTEM_ADMIN_USERNAME])

    def test_an_admin_asking_is_not_their_own_recipient(self, admins):
        me = admins.users["cn_admin"]
        _ask(sign_in(APIClient(), me), _case(admins.cn))
        # The other in-hall ADMINs hear it (claim_moderator is the hall ADMIN since 2026-11-07); the asker does not.
        assert _notified() == ["claim_moderator", "rr_cn_admin2"]
        assert "rr_cn_admin" not in _notified()


@pytest.mark.django_db
class TestPermissionAndTenant:
    def test_a_judge_with_judgment_execute_may_ask(self, admins):
        assert _ask(admins.clients["a"], _case(admins.cn)).status_code == 200

    @pytest.mark.parametrize("who", ["viewer", "guardian"])
    def test_without_judgment_execute_it_is_403_and_nobody_hears(self, admins, who):
        assert _ask(admins.clients[who], _case(admins.cn)).status_code == 403
        assert _notified() == []

    def test_another_tenants_case_is_404_and_nobody_hears(self, admins):
        assert _ask(admins.clients["mod"], _case(admins.eu)).status_code == 404
        assert _notified() == []


@pytest.mark.django_db
class TestRateLimit:
    def test_a_second_ask_within_ten_minutes_is_429_with_retry_after_and_sends_nothing(self, admins):
        case = _case(admins.cn)
        assert _ask(admins.clients["mod"], case).status_code == 200
        again = _ask(admins.clients["mod"], case)
        assert again.status_code == 429
        assert again.data["code"] == "rate_limited"
        assert 590 <= again.data["retry_after"] <= 600
        assert again["Retry-After"] == str(again.data["retry_after"])
        assert len(_notified(case)) == 2  # the first ask only

    def test_the_limit_is_per_case_and_per_caller(self, admins):
        first, second = _case(admins.cn, name="甲"), _case(admins.cn, name="乙")
        assert _ask(admins.clients["mod"], first).status_code == 200
        assert _ask(admins.clients["mod"], second).status_code == 200
        assert _ask(admins.clients["a"], first).status_code == 200

    def test_after_the_window_it_goes_through_again(self, admins, monkeypatch):
        case = _case(admins.cn)
        assert _ask(admins.clients["mod"], case).status_code == 200
        from django.core.cache import cache

        cache.delete(f"judgment_reassign_request:{case.pk}:{admins.users['mod'].pk}")  # the TTL running out
        assert _ask(admins.clients["mod"], case).status_code == 200
        assert len(_notified(case)) == 4

    def test_the_window_is_ten_minutes(self):
        assert claims.REASSIGN_REQUEST_WINDOW_SECONDS == 600

    def test_retry_after_counts_down(self, admins, monkeypatch):
        case = _case(admins.cn)
        _ask(admins.clients["mod"], case)
        now = time.time()
        monkeypatch.setattr(time, "time", lambda: now + 400)
        assert 199 <= _ask(admins.clients["mod"], case).data["retry_after"] <= 200


@pytest.mark.django_db
class TestPersistentMarkerAndReason:
    def test_asking_with_a_reason_persists_the_marker_and_the_with_reason_text(self, admins):
        case = _case(admins.cn, name="张三")
        assert _post(admins.clients["mod"], case, "request-reassign", {"reason": "本殿无人能接"}).status_code == 200
        case.refresh_from_db()
        assert case.reassign_requested_at is not None
        assert case.reassign_requested_by_id == admins.users["mod"].pk
        assert case.reassign_reason == "本殿无人能接"
        note = UserNotification.objects.filter(notification_type=TYPE).first()
        assert note.message.endswith("理由：本殿无人能接")

    def test_without_a_reason_the_text_is_the_old_sentence(self, admins):
        case = _case(admins.cn, name="张三")
        _ask(admins.clients["mod"], case)
        note = UserNotification.objects.filter(notification_type=TYPE).first()
        assert "理由" not in note.message
        case.refresh_from_db()
        assert case.reassign_requested_at is not None and case.reassign_reason == ""

    def test_the_marker_is_cleared_when_the_holder_changes(self, admins):
        case = _case(admins.cn)
        _post(admins.clients["mod"], case, "request-reassign", {"reason": "x"})
        claims.reassign(case.pk, admins.users["a"])
        case.refresh_from_db()
        assert case.reassign_requested_at is None and case.reassign_requested_by_id is None
        assert case.reassign_reason == ""

    def test_the_marker_is_not_writable_through_the_plain_patch(self, admins):
        case = _case(admins.cn)
        response = admins.clients["mod"].patch(
            f"/api/v1/judgment/{case.pk}/", {"reassign_reason": "forged"}, format="json"
        )
        assert response.status_code == 400

    def test_the_case_summary_is_writable_and_read_back(self, admins):
        case = _case(admins.cn)
        response = admins.clients["mod"].patch(f"/api/v1/judgment/{case.pk}/", {"summary": "生前经商，账目不清"}, format="json")
        assert response.status_code == 200, response.data
        assert admins.clients["mod"].get(f"/api/v1/judgment/{case.pk}/").data["summary"] == "生前经商，账目不清"



@pytest.mark.django_db
class TestPendingRequestsList:
    """`?reassign_requested=true`:网页待办条「改派请求」一格与它链到的队列。只算未结案、有请求的,在调用者的租户里。
    变异:`filter_reassign_requested` 不加 PENDING → 已结案那件也在,红;不加 `asked` → 没请求的那件也在,红。"""

    def test_lists_open_cases_with_a_request_in_the_callers_tenant_only(self, world):  # noqa: F811
        from django.utils import timezone

        from apps.judgment.models import Judgment

        asked = _case(world.cn, name="请求中")
        concluded = _case(world.cn, name="已结")
        quiet = _case(world.cn, name="没请求")
        elsewhere = _case(world.eu, name="别殿")
        Judgment.all_objects.filter(pk__in=[asked.pk, concluded.pk, elsewhere.pk]).update(reassign_requested_at=timezone.now())
        Judgment.all_objects.filter(pk=concluded.pk).update(verdict="PASSED", is_final=True)

        def ids(client, params):
            response = client.get("/api/v1/judgment/", params)
            assert response.status_code == 200, response.data
            return {r["id"] for r in response.data["results"]}

        assert ids(world.clients["mod"], {"reassign_requested": "true"}) == {str(asked.pk)}
        assert ids(world.clients["mod"], {"reassign_requested": "false"}) == {str(quiet.pk)}
        assert ids(world.clients["eu_mod"], {"reassign_requested": "true"}) == {str(elsewhere.pk)}
