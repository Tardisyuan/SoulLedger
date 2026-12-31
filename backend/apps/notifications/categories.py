"""官员通知的类别:个人中心「通知」表(类别 × 站内 / 邮件)的唯一权威。

**每个 `NotificationType` 都必须在 `CATEGORY_BY_TYPE` 里有一行**(`tests/test_notification_categories.py`
钉住):值是下面类别之一,或 `None` —— 「不进这张表,照旧送达」(受刑计划、联审、系统消息等
结论 / 运维类;表里没有它们的行,也就没有地方关)。新增类型时必须在这里作出选择,不会无声地落进默认值。

偏好存在 `User.preferences["notifications"][类别]["site" | "mail"]`(`mail_since` 是内部字段:该格从关到开的时刻,
邮件通道只发这一刻之后的通知,见 `tasks.py`)。**没存过的格读默认值**:站内开;`MAIL_OFF_BY_DEFAULT` 的邮件关;其余的邮件跟旧的总开关
`preferences["email_notifications"]`(它不再出现在 API 里,也不再被写,只作这一个默认值保留 —— 老账号的关 / 开因此原样延续)。
锁定的格(`LOCKED`)读写都恒为开:序列化器拒绝把它关掉,送达处也不看存的值。
"""
from django.utils import timezone

CATEGORIES = (
    "account_security", "approval", "approval_timeout", "reassign", "password_help", "dispatch", "letter_handoff",
    "city_god", "sentence_request", "appeal", "cross_judgment", "death_sync", "system_fault",
)
CHANNELS = ("site", "mail")

#: 类别 → 不能关的通道。账号安全、密码求助两列都必收;审批超时站内必收(影响时限)。
#: 后五类(用户 2027-01-01)此前不分类、照旧送达,站内仍然关不掉;后台故障连邮件也必收。
LOCKED = {
    "account_security": ("site", "mail"),
    "password_help": ("site", "mail"),
    "approval_timeout": ("site",),
    "sentence_request": ("site",),
    "appeal": ("site",),
    "cross_judgment": ("site",),
    "death_sync": ("site",),
    "system_fault": ("site", "mail"),
}
#: 邮件要本人打开才发;旧的总开关开着也不算(用户 2027-01-01)。
MAIL_OFF_BY_DEFAULT = ("sentence_request", "appeal", "cross_judgment", "death_sync")

#: 通知类型 → 类别;`None` = 不分类、照旧送达。
CATEGORY_BY_TYPE = {
    "WORKFLOW_ASSIGNED": "approval",
    "JUDGMENT_REASSIGN_REQUESTED": "reassign",
    "PASSWORD_HELP_REQUESTED": "password_help",
    "IMPERSONATION_STARTED": "account_security",
    "ACCOUNT_CHANGED": "account_security",
    "DISPATCH_PROPOSED": "dispatch",
    "DISPATCH_APPROVED": "dispatch",
    "DISPATCH_REJECTED": "dispatch",
    "DISPATCH_CANCELLED": "dispatch",
    "SOUL_INBOX_ASSIGNED": "letter_handoff",
    "JUDGMENT_COMPLETED": None,
    "SYSTEM": None,
    "APPEAL_REQUIRED": "appeal",
    "REINCARNATION_COMPLETE": None,
    "KARMIC_UPDATE": None,
    "ROLE_ASSIGNED": None,
    "CROSS_JUDGMENT_INVITED": "cross_judgment",
    "JUDGMENT_CONCLUDED": None,
    "DISPATCH_RETURN_BLOCKED": None,
    "SENTENCE_NODE_ACTIVE": None,
    "SENTENCE_NODE_DONE": None,
    "SENTENCE_NODE_WAITING": None,
    "SENTENCE_NODE_REFUSED": None,
    "SENTENCE_PLAN_COMPLETED": None,
    "CROSS_SENTENCE_SUBMITTED": None,
    "SENTENCE_PLAN_AMENDED": None,
    "SENTENCE_REQUEST_PENDING": "sentence_request",
    "SENTENCE_REQUEST_DECIDED": None,
    "SENTENCE_PLAN_CANCELLED": None,
    "DEATH_SYNC_RETRY_FAILED": "death_sync",
    # 案子被管理员替你放回 / 改派 / 暂缓:关系到自己手上的活,不进可关的表。
    "JUDGMENT_CLAIM_CHANGED": None,
    # 城隍初审的收案 / 退回补正(第五十三批,用户决定可关)。
    "CITY_GOD_CASE_RECEIVED": "city_god",
    "CITY_GOD_CASE_RETURNED": "city_god",
    # 枉死申诉待审(2026-10-29):同属城隍那一摊,归同一类。
    "WANGSI_GRIEVANCE_FILED": "city_god",
    "SYSTEM_FAULT": "system_fault",
}

#: 发送方可以在 `params["category"]` 里改选的类别(只限这里列的,与 `messages.VARIANTS` 同一个做法):
#: 超时的转交 / 提醒同样写 `WORKFLOW_ASSIGNED`,靠它与普通的待审批分开。
OVERRIDES = {"WORKFLOW_ASSIGNED": {"approval_timeout"}}

#: 会再发一封邮件的通知类型(`tasks.py` 只扫这几种)。
EMAILED_TYPES = (
    "WORKFLOW_ASSIGNED", "JUDGMENT_REASSIGN_REQUESTED", "PASSWORD_HELP_REQUESTED", "IMPERSONATION_STARTED",
    "SENTENCE_REQUEST_PENDING", "APPEAL_REQUIRED", "CROSS_JUDGMENT_INVITED", "DEATH_SYNC_RETRY_FAILED", "SYSTEM_FAULT",
    "ACCOUNT_CHANGED",
)
#: 上面几种里只是告诉一声、不用人去做什么的文案(`messages.kind_for`):不发邮件。
NOT_MAILED_KINDS = frozenset({"appeal_withdrawn", "cross_judgment_joined", "cross_judgment_convened"})
#: 有邮件可开的类别,由上面推出。其余(调拨、书信交接、城隍初审)的邮件格恒为关:读到的是 False,打开是 400;
#: 早先存成开的值留在库里,不读也不报错。
MAILED = frozenset(c for t in EMAILED_TYPES for c in (CATEGORY_BY_TYPE[t], *OVERRIDES.get(t, ())))


def category_of(notification_type, params=None):
    chosen = (params or {}).get("category")
    if chosen in OVERRIDES.get(notification_type, ()):
        return chosen
    return CATEGORY_BY_TYPE.get(notification_type)


def _cell(user, category):
    return ((getattr(user, "preferences", None) or {}).get("notifications") or {}).get(category) or {}


def wants(user, category, channel):
    """这位官员要不要在这个通道收这个类别。`category` 为 `None`(不分类)恒为真。"""
    if category is None or channel in LOCKED.get(category, ()):
        return True
    if channel == "mail" and category not in MAILED:
        return False
    cell = _cell(user, category)
    if channel in cell:
        return bool(cell[channel])
    if channel == "site":
        return True
    if category in MAIL_OFF_BY_DEFAULT:
        return False
    return (user.preferences or {}).get("email_notifications") is True


def mail_since(user, category):
    """该类别邮件通道的起点(ISO 字符串或 `None`):该格自己的 `mail_since`,否则旧总开关打开的时刻。"""
    return _cell(user, category).get("mail_since") or (user.preferences or {}).get("email_opted_at")


def resolved(user):
    """API 读到的整张表:每个类别两个通道,锁定的恒为 True。"""
    return {c: {ch: wants(user, c, ch) for ch in CHANNELS} for c in CATEGORIES}


def merge(user, incoming):
    """把 PATCH 来的 `notifications` 并进已存的(逐格,不整块覆盖),返回新的 `notifications` 字典。
    邮件从关到开的那一格记下 `mail_since`。"""
    out = {c: dict(v) for c, v in ((user.preferences or {}).get("notifications") or {}).items()}
    for category, cell in incoming.items():
        target = out.setdefault(category, {})
        for channel, value in cell.items():
            if channel == "mail" and value and not wants(user, category, "mail"):
                target["mail_since"] = timezone.now().isoformat()
            target[channel] = value
    return out
