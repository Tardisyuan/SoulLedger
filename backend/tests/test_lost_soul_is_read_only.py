"""失踪(用户 2027-01-01,DECISIONS 1-U8):告诉殿管理员与原判官;失踪期间灵魂 App 只能看,不能申请、发帖、写信。"""
import pytest

from apps.chat.models import Conversation, ConversationKind
from apps.judgment.models import Judgment, JudgmentKind, Verdict
from apps.notifications.models import UserNotification
from apps.souls.models import Soul, SoulState
from tests.chat_support import can_speak, matrix, mutual, mxid  # noqa: F401
from tests.soul_account_support import ready_soul
from tests.test_soul_auth_boundary import _routed_views

pytestmark = pytest.mark.django_db

#: 失踪期间仍开放的写操作:账号自己的事、只读的问答,以及拒绝 / 拉黑 / 举报。
STILL_OPEN = {
    "MeAssistConversationDetailView", "MeAssistView", "MeChatBlockConversationView", "MeChatBlockView",
    "MeChatDeclineView", "MeContactEmailConfirmView", "MeContactEmailVerifyView", "MeContactEmailView",
    "MeDeviceLoginView", "MeExportView", "MeMfaConfirmView", "MeMfaDisableView", "MeMfaRecoveryCodesView",
    "MeMfaSetupView", "MeNotificationSettingsView", "MePasswordView", "MePushTokenUnregisterView",
    "MePushTokensView", "MeSessionRevokeView", "MeSessionsRevokeOthersView", "MeSocialInteractionsReadView",
    "MeSocialReportView", "MeWelcomedView",
}


def test_every_me_view_that_writes_is_closed_or_listed():
    writers = {view for path, view in _routed_views().items() if path.startswith("api/v1/me/")
               and any(hasattr(view, method) for method in ("post", "put", "patch", "delete"))}
    assert {view.__name__ for view in writers if not view.closed_while_lost} == STILL_OPEN


def _lose(soul):
    Soul.objects.filter(pk=soul.pk).update(current_state=SoulState.LOST)


@pytest.mark.parametrize("path, body", [
    ("rebirth-applications/", {"desired_form": "HUMAN"}),
    ("judgment-appeals/", {}),
    ("wangsi/", {}),
    ("social/feed/", {"content": "还在路上"}),
    ("chat/conversations/", {"kind": "OFFICER_INBOX"}),
])
def test_a_lost_soul_reads_but_does_not_write(cn_tenant, path, body):
    account, client = ready_soul(cn_tenant, state=SoulState.DISPOSED)
    _lose(account.soul)
    refused = client.post(f"/api/v1/me/{path}", body, format="json")
    assert (refused.status_code, refused.data["code"]) == (403, "soul_lost"), refused.data
    if path != "chat/conversations/":
        assert client.get(f"/api/v1/me/{path}").status_code == 200

    Soul.objects.filter(pk=account.soul_id).update(current_state=SoulState.DISPOSED)
    again = client.post(f"/api/v1/me/{path}", body, format="json")
    assert again.data.get("code") != "soul_lost"


def test_the_circle_status_says_it_cannot_write(cn_tenant):
    account, client = ready_soul(cn_tenant, state=SoulState.DISPOSED)
    assert client.get("/api/v1/me/social/status/").data["can_write"] is True
    _lose(account.soul)
    assert client.get("/api/v1/me/social/status/").data["can_write"] is False


def test_letters_stop_in_the_room_and_come_back_on_recall(cn_tenant, matrix, django_capture_on_commit_callbacks):  # noqa: F811
    """变异:删掉 `chat/signals.py` 里 LOST 那一支 → 灵魂仍能用自己的 Matrix 令牌直接写,红。"""
    a, a_client = ready_soul(cn_tenant, name="甲", state=SoulState.DISPOSED)
    b, _ = ready_soul(cn_tenant, name="乙")
    mutual(a, b)
    a_client.post("/api/v1/me/chat/conversations/", {"target_user": b.user_id}, format="json")
    room = Conversation.objects.get(kind=ConversationKind.DIRECT).room_id
    assert can_speak(room, mxid(a))

    soul = Soul.objects.get(pk=a.soul_id)
    with django_capture_on_commit_callbacks(execute=True):
        assert soul.transition_to(SoulState.LOST, "途中走失")
    assert not can_speak(room, mxid(a)) and can_speak(room, mxid(b))
    with django_capture_on_commit_callbacks(execute=True):
        assert Soul.objects.get(pk=soul.pk).transition_to(SoulState.DISPOSED, "找到了")
    assert can_speak(room, mxid(a))


def test_marking_a_soul_lost_tells_the_hall_admin_and_the_original_judge(
        cn_tenant, cn_admin_user, judge_user, viewer_user, django_capture_on_commit_callbacks):
    soul = Soul.objects.create(name="走失", tenant=cn_tenant, current_state=SoulState.DISPOSED)
    case = Judgment.objects.create(tenant=cn_tenant, soul=soul, civilization="CHINESE", kind=JudgmentKind.ORIGINAL)
    Judgment.objects.filter(pk=case.pk).update(verdict=Verdict.PASSED, is_final=True, concluded_by=judge_user)

    with django_capture_on_commit_callbacks(execute=True):
        assert soul.transition_to(SoulState.LOST, "途中走失")

    told = UserNotification.objects.filter(params__kind="soul_missing", related_id=str(soul.pk))
    people = list(told.values_list("user_id", flat=True))
    assert {cn_admin_user.pk, judge_user.pk} <= set(people) and viewer_user.pk not in people
    assert len(people) == len(set(people))
    assert "走失" in told.first().message
