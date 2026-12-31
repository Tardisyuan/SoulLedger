"""加签 from the officer App: the current node's designated approver adds a hall colleague,
who must sign before the approver's own approval counts. Plus the push `target`."""
import pytest

from apps.audit.models import AuditLog
from apps.authentication.models import User
from apps.officer_app import push
from apps.workflow.models import NodeStatus
from tests.soul_account_support import officer_client
from tests.soul_push_support import FakeSender, push_on  # noqa: F401
from tests.test_officer_app import TOKEN, _plain_workflow

pytestmark = pytest.mark.django_db


def _cosign_url(wf, kind="approval"):
    return f"/api/v1/officer-app/items/{kind}/{wf.pk}/cosigners/"


def _decide(client, wf, node, verdict="PASSED"):
    return client.post(f"/api/v1/workflows/{wf.pk}/approve_node/",
                       {"node_id": str(node.pk), "verdict": verdict, "notes": "r"}, format="json")


@pytest.fixture
def colleague(cn_tenant):
    return User.objects.create_user(username="cosigner", password="x", role="ADMIN", tenant=cn_tenant,
                                    display_name="联署人")


def test_the_designated_approver_adds_a_colleague_and_it_is_audited_and_notified(
        cn_tenant, judge_user, colleague, push_on, monkeypatch, django_capture_on_commit_callbacks):  # noqa: F811
    sent = []
    monkeypatch.setattr(push.send_todo_push, "delay", lambda ids, target=None: sent.append((list(ids), target)))
    push.register_device(colleague, TOKEN, "IOS")
    wf, node = _plain_workflow(cn_tenant)
    with django_capture_on_commit_callbacks(execute=True):
        res = officer_client(judge_user).post(_cosign_url(wf), {"user_id": colleague.pk}, format="json")
    assert res.status_code == 201, res.data
    node.refresh_from_db()
    assert [e["user_id"] for e in node.cosigners_json] == [colleague.pk]
    assert AuditLog.objects.filter(resource="workflow.cosign", resource_id=str(wf.pk), user=judge_user).count() == 1
    assert colleague.app_notifications.filter(related_id=str(wf.pk), notification_type="WORKFLOW_ASSIGNED").exists()
    assert sent == [([colleague.pk], {"kind": "approval", "id": str(wf.pk)})]


def test_the_cosign_audit_records_the_client_not_the_proxy(cn_tenant, judge_user, colleague, settings):
    """Behind nginx REMOTE_ADDR is the proxy; the audit row takes the validated client address
    the rest of the codebase uses (`apps.core.client_ip.get_client_ip`)."""
    settings.TRUSTED_PROXY_COUNT = 1
    wf, _ = _plain_workflow(cn_tenant)
    res = officer_client(judge_user).post(_cosign_url(wf), {"user_id": colleague.pk}, format="json",
                                          REMOTE_ADDR="10.0.0.2", HTTP_X_FORWARDED_FOR="203.0.113.7, 10.0.0.9")
    assert res.status_code == 201, res.data
    row = AuditLog.objects.get(resource="workflow.cosign", resource_id=str(wf.pk))
    assert row.ip_address == "203.0.113.7"


def test_the_approver_cannot_pass_until_the_cosigner_has_signed_and_a_refusal_is_never_held(
        cn_tenant, judge_user, colleague):
    wf, node = _plain_workflow(cn_tenant)
    mine = officer_client(judge_user)
    assert mine.post(_cosign_url(wf), {"user_id": colleague.pk}, format="json").status_code == 201
    held = _decide(mine, wf, node)
    assert held.status_code == 409 and held.data["code"] == "cosigners_pending"

    theirs = officer_client(colleague)
    # the cosigner sees it in their todo, and signing leaves the node pending
    assert theirs.get("/api/v1/officer-app/todo/").data["approvals"]["count"] == 1
    assert _decide(theirs, wf, node).status_code == 200
    node.refresh_from_db()
    assert node.status == NodeStatus.PENDING and node.cosigners_json[0]["signed_at"]

    assert _decide(mine, wf, node).status_code == 200
    node.refresh_from_db()
    assert node.status == NodeStatus.APPROVED


def test_a_cosigners_refusal_refuses_the_node(cn_tenant, judge_user, colleague):
    wf, node = _plain_workflow(cn_tenant)
    officer_client(judge_user).post(_cosign_url(wf), {"user_id": colleague.pk}, format="json")
    assert _decide(officer_client(colleague), wf, node, "REJECTED").status_code == 200
    node.refresh_from_db()
    assert node.status == NodeStatus.REJECTED


def test_the_approver_may_refuse_while_signatures_are_owed(cn_tenant, judge_user, colleague):
    wf, node = _plain_workflow(cn_tenant)
    mine = officer_client(judge_user)
    mine.post(_cosign_url(wf), {"user_id": colleague.pk}, format="json")
    assert _decide(mine, wf, node, "REJECTED").status_code == 200


def test_only_the_designated_approver_can_add(cn_tenant, judge_user, colleague):
    wf, node = _plain_workflow(cn_tenant)
    other = User.objects.create_user(username="other", password="x", role="ADMIN", tenant=cn_tenant)
    res = officer_client(other).post(_cosign_url(wf), {"user_id": colleague.pk}, format="json")
    assert res.status_code == 403 and res.data["code"] == "not_allowed"
    # a cosigner cannot pass the pen on
    officer_client(judge_user).post(_cosign_url(wf), {"user_id": colleague.pk}, format="json")
    again = officer_client(colleague).post(_cosign_url(wf), {"user_id": other.pk}, format="json")
    assert again.status_code == 403 and again.data["code"] == "not_allowed"


def test_a_decided_node_cannot_be_cosigned(cn_tenant, judge_user, colleague):
    wf, node = _plain_workflow(cn_tenant)
    assert _decide(officer_client(judge_user), wf, node).status_code == 200
    res = officer_client(judge_user).post(_cosign_url(wf), {"user_id": colleague.pk}, format="json")
    assert res.status_code in (403, 404)


def test_candidates_must_be_active_officers_of_the_same_hall_without_duplicates(cn_tenant, eu_tenant, judge_user,
                                                                               colleague):
    wf, node = _plain_workflow(cn_tenant)
    client = officer_client(judge_user)
    stranger = User.objects.create_user(username="stranger", password="x", role="ADMIN", tenant=eu_tenant)
    soul = User.objects.create_user(username="ghost", password="x", role="SOUL", tenant=cn_tenant)
    gone = User.objects.create_user(username="gone", password="x", role="ADMIN", tenant=cn_tenant, is_active=False)
    for bad in (stranger.pk, soul.pk, gone.pk, judge_user.pk, 99999999):
        res = client.post(_cosign_url(wf), {"user_id": bad}, format="json")
        assert res.status_code == 400 and res.data["code"] == "not_eligible", (bad, res.data)
    # a same-role colleague could already decide alone: adding them is a duplicate
    mate = User.objects.create_user(username="mate", password="x", role="JUDGE", tenant=cn_tenant)
    assert client.post(_cosign_url(wf), {"user_id": mate.pk}, format="json").data["code"] == "duplicate"
    assert client.post(_cosign_url(wf), {"user_id": colleague.pk}, format="json").status_code == 201
    assert client.post(_cosign_url(wf), {"user_id": colleague.pk}, format="json").data["code"] == "duplicate"


def test_an_item_outside_the_hall_is_a_404(cn_tenant, eu_tenant, colleague):
    wf, _ = _plain_workflow(eu_tenant)
    eu_judge = User.objects.create_user(username="eu_j", password="x", role="JUDGE", tenant=eu_tenant)
    cn_judge = User.objects.create_user(username="cn_j", password="x", role="JUDGE", tenant=cn_tenant)
    res = officer_client(cn_judge).post(_cosign_url(wf), {"user_id": colleague.pk}, format="json")
    assert res.status_code == 404
    assert eu_judge  # the hall's own judge is the one who could


def test_item_detail_names_the_verdicts_the_node_accepts(cn_tenant, judge_user):
    wf, node = _plain_workflow(cn_tenant)
    client = officer_client(judge_user)
    assert client.get(f"/api/v1/officer-app/items/approval/{wf.pk}/").data["required_verdicts"] == []
    node.required_verdicts = ["CONFIRMED", "FAILED"]
    node.save(update_fields=["required_verdicts"])
    assert client.get(f"/api/v1/officer-app/items/approval/{wf.pk}/").data["required_verdicts"] == ["CONFIRMED", "FAILED"]


def test_the_push_payload_carries_the_item_it_is_about(cn_tenant, judge_user, push_on):  # noqa: F811
    wf, _ = _plain_workflow(cn_tenant)
    push.register_device(judge_user, TOKEN, "IOS")
    assert push.send_to_user(judge_user, sender=FakeSender(), target={"kind": "approval", "id": wf.pk}) == 1
    (message,) = FakeSender.batches[-1]
    assert message["data"] == {"category": "officer_todo", "target": {"kind": "approval", "id": str(wf.pk)}}


def test_signer_candidates_leave_out_officers_who_cannot_approve(cn_tenant, judge_user, colleague):
    """书吏 and any other role without `workflow.approve` would only ever end in `not_eligible`."""
    User.objects.create_user(username="clerk", password="x", role="VIEWER", tenant=cn_tenant, display_name="书吏")
    rows = officer_client(judge_user).get("/api/v1/officer-app/signer-candidates/").data
    assert [r["id"] for r in rows] == [colleague.pk]


def test_item_detail_lists_cosigners_and_says_who_the_approver_is_waiting_on(cn_tenant, judge_user, colleague):
    wf, node = _plain_workflow(cn_tenant)
    mine, theirs = officer_client(judge_user), officer_client(colleague)
    url = f"/api/v1/officer-app/items/approval/{wf.pk}/"
    quiet = mine.get(url).data
    assert quiet["cosigners"] == [] and quiet["waiting_on_cosigner"] is None

    mine.post(_cosign_url(wf), {"user_id": colleague.pk}, format="json")
    waiting = mine.get(url).data
    assert waiting["actionable"] is True
    assert waiting["cosigners"] == [{"user_id": colleague.pk, "name": "联署人", "signed": False}]
    assert waiting["waiting_on_cosigner"] == {"id": colleague.pk, "name": "联署人"}
    # the co-signer themself is not blocked: their approve is the signature
    assert theirs.get(url).data["waiting_on_cosigner"] is None

    assert _decide(theirs, wf, node).status_code == 200
    done = mine.get(url).data
    assert done["cosigners"][0]["signed"] is True and done["waiting_on_cosigner"] is None


def test_the_desks_workflow_detail_carries_the_same_cosign_facts(cn_tenant, judge_user, colleague):
    wf, node = _plain_workflow(cn_tenant)
    mine, theirs = officer_client(judge_user), officer_client(colleague)
    url = f"/api/v1/workflows/{wf.pk}/"
    assert mine.get(url).data["current_node_detail"]["cosigners"] == []
    mine.post(_cosign_url(wf), {"user_id": colleague.pk}, format="json")
    seen = mine.get(url).data["current_node_detail"]
    assert seen["cosigners"] == [{"user_id": colleague.pk, "name": "联署人", "signed": False}]
    assert seen["waiting_on_cosigner"] == {"id": colleague.pk, "name": "联署人"}
    assert theirs.get(url).data["current_node_detail"]["waiting_on_cosigner"] is None


def test_an_unsigned_cosigner_who_left_can_be_taken_off_and_the_node_passes(cn_tenant, judge_user, colleague):
    """Flow walk 2026-11-12 F-JUDG-05: there was no way to undo 加签, so a co-signer deactivated (moved, stripped of
    workflow.approve, or added by mistake) held the node for good."""
    wf, node = _plain_workflow(cn_tenant)
    mine = officer_client(judge_user)
    assert mine.post(_cosign_url(wf), {"user_id": colleague.pk}, format="json").status_code == 201
    User.objects.filter(pk=colleague.pk).update(is_active=False)
    assert _decide(mine, wf, node).data["code"] == "cosigners_pending"

    removed = mine.delete(f"{_cosign_url(wf)}{colleague.pk}/")
    assert removed.status_code == 204, removed.data
    node.refresh_from_db()
    assert node.cosigners_json == []
    assert AuditLog.objects.filter(resource="workflow.cosign_remove", resource_id=str(wf.pk)).count() == 1
    # Once: nothing left to take off.
    assert mine.delete(f"{_cosign_url(wf)}{colleague.pk}/").status_code == 404
    assert _decide(mine, wf, node).status_code == 200
    node.refresh_from_db()
    assert node.status == NodeStatus.APPROVED


def test_candidates_for_a_stop_leave_out_who_signs_it_or_can_decide_it_alone(cn_tenant, judge_user, colleague):
    """报告 4 小 2:选了只会 400 `duplicate` 的人不列。"""
    wf, _ = _plain_workflow(cn_tenant)
    mate = User.objects.create_user(username="mate", password="x", role="JUDGE", tenant=cn_tenant)
    client = officer_client(judge_user)
    url = "/api/v1/officer-app/signer-candidates/"
    ids = lambda **q: {r["id"] for r in client.get(url, q).data}  # noqa: E731
    assert ids() == {mate.pk, colleague.pk}
    assert ids(kind="approval", id=str(wf.pk)) == {colleague.pk}
    assert client.post(_cosign_url(wf), {"user_id": colleague.pk}, format="json").status_code == 201
    assert ids(kind="approval", id=str(wf.pk)) == set()


def test_candidates_for_another_halls_item_are_a_404(cn_tenant, eu_tenant, judge_user):
    wf, _ = _plain_workflow(eu_tenant)
    res = officer_client(judge_user).get("/api/v1/officer-app/signer-candidates/", {"kind": "approval", "id": str(wf.pk)})
    assert res.status_code == 404


def test_the_last_co_signature_tells_the_approver_it_is_theirs_again(cn_tenant, judge_user, colleague,
                                                                    django_capture_on_commit_callbacks):
    from apps.notifications.models import UserNotification

    wf, node = _plain_workflow(cn_tenant)
    second = User.objects.create_user(username="second", password="x", role="ADMIN", tenant=cn_tenant)
    for user in (colleague, second):
        assert officer_client(judge_user).post(_cosign_url(wf), {"user_id": user.pk}, format="json").status_code == 201
    told = lambda: list(UserNotification.objects.filter(params__kind="workflow_cosigners_signed")  # noqa: E731
                        .values_list("user_id", flat=True))
    with django_capture_on_commit_callbacks(execute=True):
        assert wf.complete_node(node.pk, "PASSED", user=colleague)
    assert told() == []
    with django_capture_on_commit_callbacks(execute=True):
        assert wf.complete_node(node.pk, "PASSED", user=second)
    assert told() == [judge_user.pk]


@pytest.mark.parametrize("verdict,kind", [("PASSED", "workflow_finished_passed"), ("FAILED", "workflow_finished_rejected")])
def test_a_flow_started_by_hand_tells_its_starter_how_it_ended(cn_tenant, judge_user, colleague, verdict, kind,
                                                              django_capture_on_commit_callbacks):
    from apps.notifications.models import UserNotification

    told = lambda: list(UserNotification.objects.filter(params__kind__startswith="workflow_finished")  # noqa: E731
                        .values_list("user_id", "params__kind"))
    for starter, manual, expected in ((judge_user, True, []), (colleague, False, []), (colleague, True, [(colleague.pk, kind)])):
        wf, node = _plain_workflow(cn_tenant)
        wf.manually_started, wf.create_user = manual, starter
        wf.save(update_fields=["manually_started", "create_user"])
        with django_capture_on_commit_callbacks(execute=True):
            assert wf.complete_node(node.pk, verdict, user=judge_user)
        assert told() == expected, (starter, manual)


def test_the_flow_names_the_deity_whose_stop_it_is(cn_tenant, judge_user):
    from apps.actors.models import Actor

    wf, node = _plain_workflow(cn_tenant)
    url = f"/api/v1/workflows/{wf.pk}/"
    assert officer_client(judge_user).get(url).data["current_node_detail"]["approver_actor_name"] is None
    node.approver_type = "ACTOR"
    node.approver_actor = Actor.objects.create(tenant=cn_tenant, civilization="CHINESE", name="Wei Zheng", name_zh="魏征", role="JUDGE")
    node.save(update_fields=["approver_type", "approver_actor"])
    res = officer_client(judge_user).get(url, HTTP_ACCEPT_LANGUAGE="zh-Hans")
    assert res.data["current_node_detail"]["approver_actor_name"] == "魏征"
