"""再审第三次起要殿管理员同意(用户 2027-01-01):判官写理由提请,殿管理员同意或驳回(驳回要写理由),同意后判官自己落印。

持 `judgment.assign` 的人自己落印不用提请(`weighing.rehearing_refusal`)。做法照「请管理员改派」:标记挂在案子上
(`rehearing_*` 五列),两头各收一条通知。同意只对这一件案子算数:再审另开的新案要再提请一次。
埃及的天平只能摇摆一次,没有提请这条路(`wavering_used`)。
"""
from django.db import transaction
from django.utils import timezone

from apps.judgment import claims, weighing
from apps.judgment.claims import ClaimRefusedError
from apps.judgment.models import Judgment
from apps.perm.checker import holders_or_hall_less_admins


def request(pk, user, reason: str) -> Judgment:
    """认领人提请再审。驳回过的可以再提,等着答复的不行。"""
    with transaction.atomic():
        judgment = claims._lock(pk)
        claims._assert_pending(judgment)
        if judgment.claimed_by_id is None:
            raise ClaimRefusedError("Claim this case before asking for another hearing.", "not_claimed")
        claims._assert_may_act_on(judgment, user, may_override=False)
        refusal = weighing.rehearing_refusal(judgment, user)
        if refusal != "retry_needs_lead":
            raise ClaimRefusedError("This case needs no consent to be heard again, or may not be.",
                                    refusal or "rehearing_needs_no_consent")
        if state(judgment) == "PENDING":
            raise ClaimRefusedError("The hall administrator has not answered the last request yet.", "request_pending")
        judgment.rehearing_requested_at = timezone.now()
        judgment.rehearing_requested_by = user
        judgment.rehearing_request_reason = reason
        judgment.rehearing_approved = None
        judgment.rehearing_decision_note = ""
        claims._save(judgment, "rehearing_requested_at", "rehearing_requested_by", "rehearing_request_reason",
                     "rehearing_approved", "rehearing_decision_note")
        leads = [u.pk for u in holders_or_hall_less_admins(judgment.tenant_id, "judgment.assign", exclude=user.pk)]
        claims.notify_after_commit(leads, "JUDGMENT_REASSIGN_REQUESTED", "judgment_rehearing_requested", judgment.pk,
                                   {"by": user.display_name or user.username, "soul": judgment.soul.name,
                                    "reason": reason}, visible=judgment)
    return judgment


def decide(pk, user, *, approve: bool, reason: str = "") -> Judgment:
    """殿管理员(`judgment.assign`)同意或驳回;提请的判官收到结果。"""
    with transaction.atomic():
        judgment = claims._lock(pk)
        claims._assert_pending(judgment)
        if state(judgment) != "PENDING":
            raise ClaimRefusedError("There is no request for another hearing to answer.", "request_closed")
        if not approve and not reason:
            raise ClaimRefusedError("Say why the request is refused.", "reason_required", status=400)
        judgment.rehearing_approved = approve
        judgment.rehearing_decision_note = reason
        claims._save(judgment, "rehearing_approved", "rehearing_decision_note")
        kind = "judgment_rehearing_approved" if approve else "judgment_rehearing_refused"
        # 提请之后改派过的,现在办案的那位也要知道。
        for officer in {judgment.rehearing_requested_by_id, judgment.claimed_by_id}:
            claims.tell_holder(judgment, officer, user, kind, reason)
    return judgment


def state(judgment) -> str | None:
    """PENDING / APPROVED / REFUSED;没提请过为 None。"""
    if judgment.rehearing_requested_at is None:
        return None
    return {None: "PENDING", True: "APPROVED", False: "REFUSED"}[judgment.rehearing_approved]
