"""灵魂朋友圈的审核:敏感词、举报、官员处置、禁言。每个官员动作都写一条 AuditLog。

**官员自己的帖子 / 评论与灵魂的走同一道词表、同一个队列**(2026-11-13 用户决定,取代 F-SOC-01 的
「官员只吃 MASK」):REVIEW → 待审,HIDE → 已隐藏,别的官员在这里处置。**作者不能通过 / 恢复自己的内容**
(`self_moderation`)。

行锁:举报锁举报人的 SoulAccount 行(每日上限的计数与插入原子);处置锁被处置的那一行
(同一条帖子被两个官员同时「恢复」与「删除」只有一个生效,另一个看到新状态后得 409)。
锁的语义只在 PostgreSQL 上成立 —— SQLite 没有行锁,见报告「需真 PG 验证」一节。
"""
import re
from dataclasses import dataclass, field
from datetime import timedelta

from django.db import IntegrityError, transaction
from django.db.models import F, Q, Sum
from django.db.models.functions import Coalesce
from django.utils import timezone

from apps.social.models import (
    ModerationStatus,
    Post,
    Report,
    ReportEntry,
    ReportResolution,
    ReportStatus,
    ReportTargetType,
    SensitiveWord,
    SensitiveWordAction,
    SensitiveWordDailyHit,
    SocialMute,
)
from apps.social.soul_circle import (
    SocialError,
    civilization_of,
    ensure_can_write,
    publish_event,
    souls_in,
    visible_comments_for_soul,
    visible_posts_for_soul,
)
from apps.soul_accounts.models import SoulAccount

#: 每个灵魂 24 小时内最多提交的举报条数(滚动窗口,不按自然日 —— 不用操心时区)。
REPORTS_PER_DAY = 10
REPORT_WINDOW = timedelta(hours=24)
MAX_MUTE_DAYS = 365
#: 敏感词「近 N 天命中」的 N。
HIT_WINDOW_DAYS = 30
#: 批量删除敏感词一次最多几条。
BATCH_DELETE_MAX = 200
MASK = "***"
#: 敏感词自动处置写进 `moderation_reason` 的前缀;后面跟命中的词。
AUTO_REASON_PREFIX = "sensitive_word:"


def audit(action, tenant, resource_id, description, *, actor=None, request=None, changes=None):
    from apps.audit.signals import write_audit_row
    from apps.core.client_ip import get_client_ip

    write_audit_row(
        tenant=tenant,
        user=actor if getattr(actor, "is_authenticated", False) else None,
        action=action,
        resource="social_moderation",
        resource_id=str(resource_id),
        description=description[:500],
        changes=changes,
        ip_address=get_client_ip(request) if request is not None else None,
        user_agent=request.META.get("HTTP_USER_AGENT", "")[:500] if request is not None else "",
    )


# ── 敏感词 ──────────────────────────────────────────────────────────────


def normalize_word(word):
    return (word or "").strip().lower()


_CJK = "\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\U00020000-\U0003ffff"
_INVISIBLE = "\u00ad\u200b-\u200f\u2060\ufeff"
#: 比对时跳过的字符(4-S5):两个汉字之间的空白,与任何位置的零宽字符。拉丁字母之间的空格照算 ——
#: 去掉它会让「has sins」命中里面拼出来的词。
#: ponytail: 标点隔开的(「劫.狱」)不管;真有人这么绕再加进来。
_SKIPPED = re.compile(f"(?<=[{_CJK}])[\\s{_INVISIBLE}]+(?=[{_CJK}])|[{_INVISIBLE}]+")


def _squeeze(text) -> tuple[str, list[int]]:
    """比对用的小写形,与它每个字符在原文里的位置。词与正文都过这一道。"""
    skipped = {i for m in _SKIPPED.finditer(text) for i in range(*m.span())}
    pairs = [(low, i) for i, ch in enumerate(text) if i not in skipped for low in ch.lower()]
    return "".join(low for low, _ in pairs), [i for _, i in pairs]


def hits_sensitive_word(tenant, *texts):
    """命中的第一个敏感词,没有命中为 None。小写子串匹配(`_squeeze`)。不看动作、不计命中 ——
    改显示名(soul_circle.rename)用它:名字命中任何词都直接拒。

    ponytail: 每次写入把本文明词表整张读出来做子串扫描;词表上千条再换 Aho-Corasick 或缓存。
    """
    haystacks = [_squeeze(t)[0] for t in texts if t]
    if not haystacks or tenant is None:
        return None
    for word in SensitiveWord.objects.filter(tenant=tenant).values_list("word", flat=True):
        needle = _squeeze(word)[0]
        if needle and any(needle in haystack for haystack in haystacks):
            return word
    return None


#: 多个词同时命中时取最重的动作。MASK 最轻:替换后内容照常发布。
_ACTION_WEIGHT = {SensitiveWordAction.MASK: 0, SensitiveWordAction.REVIEW: 1, SensitiveWordAction.HIDE: 2}
_STATUS_FOR_ACTION = {
    SensitiveWordAction.MASK: ModerationStatus.PUBLISHED,
    SensitiveWordAction.REVIEW: ModerationStatus.PENDING,
    SensitiveWordAction.HIDE: ModerationStatus.HIDDEN,
}


@dataclass
class Screening:
    """一条帖子 / 评论过一遍本文明词表的结果。`content` 是要写进数据库的文本(MASK 已替换)。"""

    content: str
    status: str = ModerationStatus.PUBLISHED
    #: 决定 `status` 的那个词(最重动作里按词表顺序第一个);没有命中或只有 MASK 时为空。
    decisive_word: str = ""
    hit_ids: list = field(default_factory=list)

    @property
    def outcome(self):
        """What the author is told (never which word): `hidden` / `pending_review` / `masked` /
        `clean`. Same order as the actions' weight: HIDE > REVIEW > MASK."""
        if self.status == ModerationStatus.HIDDEN:
            return "hidden"
        if self.status == ModerationStatus.PENDING:
            return "pending_review"
        return "masked" if self.hit_ids else "clean"

    @property
    def moderation_fields(self):
        """写入时要一并落库的审核字段。只有 HIDE 算「已处理」—— 进已处理列表,由系统处理,
        所以带 `moderated_at`。REVIEW 送审只记为什么(2026-09-25 决定):`moderation_reason`
        写 `sensitive_word:<词>`,与 HIDE 同一个前缀;`moderated_at` 留空 —— 还没有人决定。
        官员随后通过 / 隐藏会用自己的理由覆盖它。"""
        reason = {"moderation_reason": AUTO_REASON_PREFIX + self.decisive_word}
        if self.status == ModerationStatus.HIDDEN:
            return {"moderated_at": timezone.now(), **reason}
        if self.status == ModerationStatus.PENDING:
            return reason
        return {}


def mask_words(text, words):
    """把 `text` 里所有 `words` 的出现替换成 ***,与检测同一种匹配(`_squeeze`)。

    在比对形上找位置、在原文上替换(夹在字中间的空白一起遮掉):重叠或相邻的命中合并成一个 ***。
    """
    squeezed, position = _squeeze(text)
    spans = []
    for word in words:
        needle = _squeeze(word)[0]
        start = squeezed.find(needle)
        while needle and start != -1:
            spans.append((position[start], position[start + len(needle) - 1] + 1))
            start = squeezed.find(needle, start + 1)
    if not spans:
        return text
    spans.sort()
    merged = [list(spans[0])]
    for start, end in spans[1:]:
        if start <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], end)
        else:
            merged.append([start, end])
    out, cursor = [], 0
    for start, end in merged:
        out.append(text[cursor:start])
        out.append(MASK)
        cursor = end
    out.append(text[cursor:])
    return "".join(out)


def screen_content(tenant, content):
    """帖子与评论写入前的唯一一道词表检查。只读,不计命中 —— 计数见 `record_hits`,
    由调用方在写入的同一事务里调,写入失败则不计。

    * REVIEW → PENDING,进待审队列(`/social-moderation/posts|comments/`,默认视图),与 0007 之前一致;
    * HIDE → HIDDEN,作者本人仍看得见(带状态);也进待审队列,等人确认隐藏或恢复(`AWAITING_REVIEW`);
    * MASK → 命中的片段在写入时换成 ***,内容照常发布。
    检测一律在原文上做:先遮掉的 MASK 词不会让另一个重叠的 REVIEW / HIDE 词漏检。
    """
    if not content or tenant is None:
        return Screening(content=content)
    haystack, _ = _squeeze(content)
    hits = [
        (pk, word, action)
        for pk, word, action in SensitiveWord.objects.filter(tenant=tenant).values_list("id", "word", "action")
        if (needle := _squeeze(word)[0]) and needle in haystack
    ]
    if not hits:
        return Screening(content=content)
    worst = max((action for _, _, action in hits), key=lambda a: _ACTION_WEIGHT[a])
    masked = [word for _, word, action in hits if action == SensitiveWordAction.MASK]
    decisive = "" if worst == SensitiveWordAction.MASK else next(w for _, w, a in hits if a == worst)
    return Screening(
        content=mask_words(content, masked) if masked else content,
        status=_STATUS_FOR_ACTION[worst],
        decisive_word=decisive,
        hit_ids=[pk for pk, _, _ in hits],
    )


def record_hits(word_ids):
    """给每个命中的词在今天(UTC 日期)的桶里 +1。一条内容命中同一个词只算一次。

    先 UPDATE;今天还没有桶才 INSERT。两个请求同时给同一个词开今天的桶时,输的那个
    撞唯一约束 —— 在保存点里撞,回滚的只是这一条 INSERT(PostgreSQL 上一条失败语句会
    中止整个事务,见 CLAUDE.md),然后再 UPDATE 一次。
    """
    today = timezone.now().date()
    for word_id in dict.fromkeys(word_ids):
        bucket = SensitiveWordDailyHit.objects.filter(word_id=word_id, day=today)
        if bucket.update(count=F("count") + 1):
            continue
        try:
            with transaction.atomic():
                SensitiveWordDailyHit.objects.create(word_id=word_id, day=today, count=1)
        except IntegrityError:
            bucket.update(count=F("count") + 1)


def with_recent_hits(queryset):
    """给 SensitiveWord 查询集注上 `hits_30d`:每个词最多读 30 个桶。"""
    since = timezone.now().date() - timedelta(days=HIT_WINDOW_DAYS - 1)
    return queryset.annotate(
        hits_30d=Coalesce(Sum("daily_hits__count", filter=Q(daily_hits__day__gte=since)), 0)
    )


def add_sensitive_word(tenant, word, *, actor, request=None, category="", action=SensitiveWordAction.REVIEW):
    word = normalize_word(word)
    if not word:
        raise SocialError("敏感词不能为空。", "invalid_word", 400)
    with transaction.atomic():
        try:
            with transaction.atomic():
                row = SensitiveWord.objects.create(
                    tenant=tenant, word=word, created_by=actor, category=category, action=action,
                )
        except IntegrityError:
            raise SocialError("该敏感词已存在。", "duplicate_word", 409) from None
        audit("CREATE", tenant, row.pk, f"添加敏感词「{word}」", actor=actor, request=request,
              changes={"category": category, "action": action})
    return row


def update_sensitive_word(row, *, actor, request=None, **fields):
    """改一个词的 `category` / `action` / `word`(只改给了的)。`word` 与新建同一套校验:
    去空白、转小写、不能为空、本文明内不能重复(409)。词本身改了,旧词的命中桶一并清掉 ——
    它们数的是另一个字符串。审计写 `{字段: [旧, 新]}`,只记真的变了的。"""
    if "word" in fields:
        fields["word"] = normalize_word(fields["word"])
        if not fields["word"]:
            raise SocialError("敏感词不能为空。", "invalid_word", 400)
    with transaction.atomic():
        row = SensitiveWord.objects.select_for_update(of=("self",)).get(pk=row.pk)
        changes = {k: [getattr(row, k), v] for k, v in fields.items() if getattr(row, k) != v}
        if not changes:
            return row
        for name, (_, value) in changes.items():
            setattr(row, name, value)
        try:
            with transaction.atomic():
                row.save(update_fields=list(changes))
        except IntegrityError:
            raise SocialError("该敏感词已存在。", "duplicate_word", 409) from None
        if "word" in changes:
            row.daily_hits.all().delete()
        audit("UPDATE", row.tenant, row.pk, f"修改敏感词「{row.word}」", actor=actor, request=request, changes=changes)
    return row


def update_sensitive_words(queryset, ids, *, actor, request=None, **fields):
    """批量改(只改 `action` / `category`,不改词本身)。`queryset` 必须已按租户收窄。
    全有或全无,规则与 `remove_sensitive_words` 相同:任何一个 id 不在查询集里 → 404 + `missing`。"""
    ids = list(dict.fromkeys(ids))
    if not 1 <= len(ids) <= BATCH_DELETE_MAX:
        raise SocialError(f"一次修改 1–{BATCH_DELETE_MAX} 条。", "invalid_batch", 400)
    with transaction.atomic():
        rows = list(queryset.select_for_update(of=("self",)).filter(pk__in=ids))
        found = {row.pk for row in rows}
        missing = [str(pk) for pk in ids if pk not in found]
        if missing:
            raise SocialError("部分敏感词不存在。", "not_found", 404, missing=missing)
        for row in rows:
            update_sensitive_word(row, actor=actor, request=request, **fields)
    return len(rows)


def copy_sensitive_words(source, target, *, actor, request=None):
    """把 `source` 文明的整张词表复制进 `target`,类别与动作照搬,命中计数不带。
    `target` 里已有的词(同一个小写形)跳过。返回 `(copied, skipped)`。

    **只有 ADMIN 能调**(视图里判):这是唯一一条读另一个文明词表的路径,而回包只有两个数。
    每复制一个词走一次 `add_sensitive_word` —— 同一条审计、同一个保存点:已有的词撞唯一约束,
    回滚的只是那一个保存点,记为「跳过」(PostgreSQL 上失败语句会中止事务,所以必须在保存点里撞)。
    """
    if source.pk == target.pk:
        raise SocialError("源文明与目标文明相同。", "same_tenant", 400)
    copied = skipped = 0
    with transaction.atomic():
        for row in SensitiveWord.objects.filter(tenant=source).order_by("word"):
            try:
                add_sensitive_word(target, row.word, actor=actor, request=request,
                                   category=row.category, action=row.action)
            except SocialError as exc:
                if exc.code != "duplicate_word":
                    raise
                skipped += 1
                continue
            copied += 1
    return copied, skipped


def remove_sensitive_word(row, *, actor, request=None):
    with transaction.atomic():
        audit("DELETE", row.tenant, row.pk, f"删除敏感词「{row.word}」", actor=actor, request=request)
        row.delete()


def remove_sensitive_words(queryset, ids, *, actor, request=None):
    """批量删除。`queryset` 必须已按租户收窄(视图传 `get_queryset()`)。

    全有或全无:任何一个 id 不在这个查询集里(别的文明的、已删的、不存在的)就一条都不删,
    答 404 并列出找不到的 id —— 删了一半的词表比没删更难收拾。返回删掉的条数。
    """
    ids = list(dict.fromkeys(ids))
    if not 1 <= len(ids) <= BATCH_DELETE_MAX:
        raise SocialError(f"一次删除 1–{BATCH_DELETE_MAX} 条。", "invalid_batch", 400)
    with transaction.atomic():
        rows = list(queryset.select_for_update(of=("self",)).filter(pk__in=ids))
        found = {row.pk for row in rows}
        missing = [str(pk) for pk in ids if pk not in found]
        if missing:
            raise SocialError("部分敏感词不存在。", "not_found", 404, missing=missing)
        for row in rows:
            remove_sensitive_word(row, actor=actor, request=request)
    return len(rows)


# ── 举报(灵魂侧)──────────────────────────────────────────────────────────


def _resolve_target(reporter, target_type, target_id):
    """举报目标必须是举报人**看得见**的东西。看不见与不存在同一个 404。返回 (lookup, target_user)。"""
    tenant = civilization_of(reporter)
    if target_type == ReportTargetType.POST:
        post = visible_posts_for_soul(reporter).filter(pk=target_id).first()
        if post is None:
            raise SocialError("对象不存在。", "not_found", 404)
        return {"post": post}, post.author
    if target_type == ReportTargetType.COMMENT:
        comment = visible_comments_for_soul(reporter).filter(pk=target_id).first()
        if comment is None:
            raise SocialError("对象不存在。", "not_found", 404)
        return {"comment": comment}, comment.author
    user = souls_in(tenant, include_retired=True).filter(pk=target_id).first()
    if user is None:
        raise SocialError("对象不存在。", "not_found", 404)
    return {"target_user": user}, user


def submit_report(reporter, target_type, target_id, reason, detail=""):
    """返回 `(report, counted)`。`counted=False` 表示这个人已经举报过这条(幂等,不占每日额度)。"""
    tenant = ensure_can_write(reporter, while_muted=True)
    lookup, target_user = _resolve_target(reporter, target_type, target_id)
    if target_user.pk == reporter.pk:
        raise SocialError("不能举报自己。", "self_report", 400)

    with transaction.atomic():
        # 锁举报人的账号行:每日上限的「数一下、再插一条」必须原子,否则并发请求能一起越过上限。
        SoulAccount.objects.select_for_update(of=("self",)).get(user=reporter)
        report = (
            Report.objects.select_for_update(of=("self",))
            .filter(target_type=target_type, status=ReportStatus.OPEN, **lookup)
            .first()
        )
        if report is not None and ReportEntry.objects.filter(report=report, reporter=reporter).exists():
            return report, False
        since = timezone.now() - REPORT_WINDOW
        if ReportEntry.objects.filter(reporter=reporter, created_at__gte=since).count() >= REPORTS_PER_DAY:
            raise SocialError(f"24 小时内最多举报 {REPORTS_PER_DAY} 次。", "report_limit", 429)
        if report is None:
            try:
                with transaction.atomic():
                    report = Report.objects.create(
                        tenant=tenant, target_type=target_type, target_user=target_user,
                        **{k: v for k, v in lookup.items() if k != "target_user"},
                    )
            except IntegrityError:
                # 另一个举报人刚刚开了这一条(部分唯一约束兜底);锁住它,合并进去。
                report = Report.objects.select_for_update(of=("self",)).get(
                    target_type=target_type, status=ReportStatus.OPEN, **lookup
                )
        ReportEntry.objects.create(report=report, reporter=reporter, reason=reason, detail=detail)
        Report.objects.filter(pk=report.pk).update(
            report_count=F("report_count") + 1, last_reported_at=timezone.now()
        )
        report.refresh_from_db()
    return report, True


def reports_remaining(reporter):
    since = timezone.now() - REPORT_WINDOW
    used = ReportEntry.objects.filter(reporter=reporter, created_at__gte=since).count()
    return max(REPORTS_PER_DAY - used, 0)


# ── 官员处置 ─────────────────────────────────────────────────────────────

#: 内容动作 -> (允许的起始状态, 目标状态)。DELETE 走软删除,任何状态都可以。
CONTENT_TRANSITIONS = {
    "APPROVE": ({ModerationStatus.PENDING}, ModerationStatus.PUBLISHED),
    "HIDE": ({ModerationStatus.PUBLISHED, ModerationStatus.PENDING}, ModerationStatus.HIDDEN),
    "RESTORE": ({ModerationStatus.HIDDEN}, ModerationStatus.PUBLISHED),
}
CONTENT_ACTIONS = [*CONTENT_TRANSITIONS, "DELETE"]

#: What waits for an officer: content held by the word list, and content the word list hid by itself that nobody has
#: looked at yet (4-S4) -- before, the second kind was only in the history, so a post hidden by mistake stayed hidden.
#: An officer's HIDE confirms it (`moderated_by` set), RESTORE publishes it; either takes it off the queue.
AWAITING_REVIEW = Q(moderation_status=ModerationStatus.PENDING) | Q(
    moderation_status=ModerationStatus.HIDDEN, moderated_by__isnull=True,
    moderation_reason__startswith=AUTO_REASON_PREFIX)

#: An author's edit is screened again like a new post, except that it never touches a HIDDEN one: HIDDEN -> PENDING
#: is no edge of CONTENT_TRANSITIONS, and an edit that did it put an officer's HIDE back in the review queue, where an
#: APPROVE published it; HIDDEN -> HIDDEN overwrote the officer's reason (state-machine audit 2026-11-20).
def edit_screening_fields(current, screening):
    """The moderation fields an edit writes: none for a clean edit or for content already HIDDEN."""
    if screening.status == ModerationStatus.PUBLISHED or current == ModerationStatus.HIDDEN:
        return {}
    return {"moderation_status": screening.status, **screening.moderation_fields}


def _kind(obj):
    return ReportTargetType.POST if isinstance(obj, Post) else ReportTargetType.COMMENT


def stored_reason(reason, reason_code="", reason_note=""):
    """写进 `moderation_reason` / 删除理由 / 举报 `resolution_note` 的那句:官员写的自由文本优先,
    其次「其他」的说明,最后是理由代码本身(`SPAM` …;Web 的「已处理」按 `social_moderation.reason` 翻译)。
    代码与说明另外原样记进审计的 `changes`。"""
    return reason or reason_note or reason_code


def moderate_content(obj, action, *, actor, request=None, reason="", reason_code="", reason_note=""):
    """对一条帖子或评论执行 APPROVE / HIDE / RESTORE / DELETE。锁行后按最新状态判定转移。

    HIDE 与 DELETE 顺手关闭这条内容上 OPEN 的举报(处置结果记为同一动作)——
    否则举报队列里会留着一条「已经处理过」的待办。

    `reason_code`(`ReportReason`)+ `reason_note`:隐藏 / 删除时官员选的理由(2026-10-16 用户定),
    推给作者(`soul_push.record_content_moderated`);「其他」必须带说明 —— 在边界上校验
    (moderation_serializers.ModerationReasonFields)。只发 `reason` 的老客户端照旧,推送不带理由。
    """
    if action not in ("HIDE", "DELETE"):
        reason_code = reason_note = ""  # 通过 / 恢复不带理由(用户定)
    reason = stored_reason(reason, reason_code, reason_note)
    model = type(obj)
    kind = _kind(obj)
    with transaction.atomic():
        row = model.objects.select_for_update(of=("self",)).filter(pk=obj.pk).first()
        if row is None:
            raise SocialError("内容已被删除。", "already_deleted", 409)
        before = row.moderation_status
        if action in ("APPROVE", "RESTORE") and row.author_id == actor.pk:
            raise SocialError("不能通过或恢复自己的内容。", "self_moderation", 403)
        if action == "DELETE":
            _soft_delete_with_media(row, actor, reason[:500] or "moderation")
            after = "DELETED"
        else:
            allowed, after = CONTENT_TRANSITIONS[action]
            confirms = action == "HIDE" and before == ModerationStatus.HIDDEN and row.moderated_by_id is None
            if before not in allowed and not confirms:
                raise SocialError(f"当前状态 {before} 不能执行 {action}。", "invalid_transition", 409)
            # `.update()` 而不是 `save()`:通用审计信号会再写一条字段 diff,而下面这条已经说清楚了。
            decided = {"moderated_by": actor, "moderated_at": timezone.now(), "moderation_reason": reason[:500]}
            model.objects.filter(pk=row.pk).update(moderation_status=after, **decided)
        audit(
            "DELETE" if action == "DELETE" else "UPDATE", row.tenant, row.pk,
            f"{kind} {action}" + (f":{reason}" if reason else ""),
            actor=actor, request=request,
            changes={"moderation_status": [before, after], "kind": kind,
                     **({"reason_code": reason_code, "reason_note": reason_note} if reason_code else {})},
        )
        if action in ("HIDE", "DELETE"):
            _close_reports(kind, row, ReportResolution(action), actor=actor, note=reason)
        publish_event("SOCIAL_CONTENT_MODERATED", row.tenant, [row.author_id],
                 {"target_type": kind, "target_id": str(row.pk), "action": action})
        from apps.soul_push import services as push

        # 点推送打开那条帖子(评论落在它所在的帖子);帖子已删就落在朋友圈。作者看得到自己被隐藏的帖子。
        if kind == ReportTargetType.POST:
            post_id = None if action == "DELETE" else row.pk
        else:
            post_id = None if row.post.is_deleted else row.post_id
        ids = push.record_content_moderated(row.author_id, kind, row.pk, action, post_id=post_id,
                                            reason_code=reason_code, reason_note=reason_note)
        if ids:
            transaction.on_commit(lambda: push.enqueue(ids))
        if action == "APPROVE" and kind == ReportTargetType.COMMENT:
            # 先发后审的评论通过了:这时才算「评论了你 / 回复了你」(第四十批 S-a),发出时它谁也看不见。
            from apps.social import interactions

            row.moderation_status = after
            interactions.record_comment(row)
    if action != "DELETE":
        row.moderation_status = after
        for name, value in decided.items():
            setattr(row, name, value)
    return row


def _soft_delete_with_media(row, actor, reason):
    """官员删帖:帖子与它的图片同一个 `delete_cascade_id`,于是回收站把它们算作一条
    (「含 N 项关联」),恢复时一起回来,彻底删除时级联真删(文件随 post_delete 走)。
    评论没有图片,照旧单独软删除。"""
    if isinstance(row, Post):
        from apps.core.recycle_bin import cascade_soft_delete

        cascade_soft_delete(row, row.media.filter(is_deleted=False), user=actor, reason=reason)
    else:
        row.soft_delete(user=actor, reason=reason)


def _close_reports(kind, row, resolution, *, actor, note=""):
    lookup = {"post": row} if kind == ReportTargetType.POST else {"comment": row}
    Report.objects.filter(target_type=kind, status=ReportStatus.OPEN, **lookup).update(
        status=ReportStatus.RESOLVED, resolution=resolution, resolved_by=actor,
        resolved_at=timezone.now(), resolution_note=note[:500],
    )


def _lock_muted_account(user_id):
    """禁言与解除按账号串行:一个灵魂同时只有一条生效的禁言(4-M4)。"""
    SoulAccount.objects.select_for_update(of=("self",)).filter(user_id=user_id).first()


def _lift_active(user_id, actor, *, also=None) -> list:
    """解除这个灵魂此刻生效的全部禁言(旧数据可能叠着几条),→ 它们的截止时间。`also`:连同这一行,哪怕已到期。"""
    now = timezone.now()
    rows = SocialMute.objects.select_for_update(of=("self",)).filter(user_id=user_id, lifted_at__isnull=True).filter(
        Q(until__gt=now) | Q(pk=also))
    ends = []
    for row in rows:  # saved one by one: `apps/chat/signals.py` gives the soul its voice back on the save
        row.lifted_at, row.lifted_by = now, actor
        row.save(update_fields=["lifted_at", "lifted_by"])
        ends.append(row.until)
    return sorted(ends)


def mute_user(user, tenant, days, *, actor, request=None, reason=""):
    """禁言。已在禁言中的就是**改期限**(可长可短):旧的解除、只留这一条,通知只说新的截止。"""
    if not 1 <= int(days) <= MAX_MUTE_DAYS:
        raise SocialError(f"禁言天数须在 1–{MAX_MUTE_DAYS} 之间。", "invalid_days", 400)
    with transaction.atomic():
        _lock_muted_account(user.pk)
        replaced = _lift_active(user.pk, actor)
        mute = SocialMute.objects.create(
            tenant=tenant, user=user, until=timezone.now() + timedelta(days=int(days)),
            reason=reason[:500], created_by=actor,
        )
        audit("CREATE", tenant, mute.pk, f"禁言用户 {user.pk} {days} 天" + (f":{reason}" if reason else ""),
              actor=actor, request=request, changes={
                  "user": user.pk, "days": int(days),
                  **({"until": [replaced[-1].isoformat(), mute.until.isoformat()]} if replaced else {})})
        publish_event("SOCIAL_MUTED", tenant, [user.pk], {"until": mute.until.isoformat()})
        # 告诉被禁言的灵魂(带理由):此前它要到发帖或写信被拒才知道,也不知道为什么(2026-11-01 审查 P3)。
        from apps.soul_push import services as push

        ids = push.record_social_muted(user.pk, mute, int(days))
        if ids:
            transaction.on_commit(lambda: push.enqueue(ids))
    return mute


def lift_mute(mute, *, actor, request=None):
    """解除禁言:这个灵魂生效中的全部解除,不只点的这一条(4-M4)。"""
    with transaction.atomic():
        _lock_muted_account(mute.user_id)
        row = SocialMute.objects.select_for_update(of=("self",)).get(pk=mute.pk)
        if row.lifted_at is not None:
            raise SocialError("禁言已解除。", "already_lifted", 409)
        _lift_active(row.user_id, actor, also=row.pk)
        row.refresh_from_db()
        audit("UPDATE", row.tenant, row.pk, f"解除用户 {row.user_id} 的禁言", actor=actor, request=request)
        publish_event("SOCIAL_UNMUTED", row.tenant, [row.user_id], {})
    return row


AUTHOR_DELETED_NOTE = "【作者已自行删除,未执行处置】"


def resolve_report(report, resolution, *, actor, request=None, note="", mute_days=None, reason_code="",
                   reason_note=""):
    """HIDE / DELETE 作用于被举报的帖子或评论;MUTE 禁言 `target_user`;DISMISS 只关闭举报。

    WARN:内容不动、举报记为 DISMISSED,理由必填 —— 理由就是警告本身。`SOCIAL_WARNED` 只带 id
    (租户 webhook 收得到事件,理由不该出租户);理由经灵魂推送告诉 `target_user`
    (帖子 / 评论的作者,或被举报的用户),提交后才入队。

    `reason_code` / `reason_note` 只给 HIDE / DELETE:原样交给 `moderate_content`(推送带理由)。
    """
    if resolution in (ReportResolution.HIDE, ReportResolution.DELETE):
        note = stored_reason(note, reason_code, reason_note)
    else:
        reason_code = reason_note = ""
    if resolution == ReportResolution.WARN and not note.strip():
        raise SocialError("警告作者须写理由。", "reason_required", 400)
    with transaction.atomic():
        if resolution == ReportResolution.MUTE:
            _lock_muted_account(report.target_user_id)  # before the report, in `submit_report`'s order: account, report
        row = Report.objects.select_for_update(of=("self",)).select_related("post", "comment", "target_user").get(
            pk=report.pk
        )
        if row.status != ReportStatus.OPEN:
            raise SocialError("举报已处理。", "already_resolved", 409)
        if resolution in (ReportResolution.HIDE, ReportResolution.DELETE):
            content = row.post if row.target_type == ReportTargetType.POST else row.comment
            if content is None:
                raise SocialError("举报对象是用户,不能隐藏或删除;请用禁言。", "invalid_resolution", 400)
            if resolution == ReportResolution.HIDE and content.moderation_status == ModerationStatus.HIDDEN:
                pass  # 已被隐藏(可能经另一条路径),只关闭举报
            elif not content.is_deleted:
                moderate_content(content, resolution, actor=actor, request=request, reason=note,
                                 reason_code=reason_code, reason_note=reason_note)
            else:
                # 作者先自删了(图片也已真删):没有任何内容被隐藏 / 删除,记录里如实写出,不记成官员的处置。
                note = (AUTHOR_DELETED_NOTE + note)[:500]
        elif resolution == ReportResolution.MUTE:
            if mute_days is None:
                raise SocialError("禁言须给出天数。", "invalid_days", 400)
            # Same check as creating a mute: only a soul that is in this hall now (F-SOC-11).
            from apps.social.soul_circle import souls_in

            if not souls_in(row.tenant, include_retired=True).filter(pk=row.target_user_id).exists():
                raise SocialError("对象已不在本文明。", "not_found", 404)
            mute_user(row.target_user, row.tenant, mute_days, actor=actor, request=request, reason=note)
        elif resolution == ReportResolution.WARN:
            publish_event("SOCIAL_WARNED", row.tenant, [row.target_user_id], {
                "report_id": str(row.pk), "target_type": row.target_type,
                "target_id": str(row.post_id or row.comment_id or row.target_user_id),
            })
            from apps.soul_push import services as push

            # 点推送打开被警告的那条帖子;评论落在它所在的帖子;被举报的是账号就没有帖子。
            post_id = row.post_id or (row.comment.post_id if row.comment else None)
            ids = push.record_social_warning(row.target_user_id, row.pk, row.target_type, note, post_id=post_id)
            if ids:
                transaction.on_commit(lambda: push.enqueue(ids))
        dismissed = resolution in (ReportResolution.DISMISS, ReportResolution.WARN)
        Report.objects.filter(pk=row.pk, status=ReportStatus.OPEN).update(
            status=ReportStatus.DISMISSED if dismissed else ReportStatus.RESOLVED,
            resolution=resolution, resolved_by=actor, resolved_at=timezone.now(), resolution_note=note[:500],
        )
        audit("UPDATE", row.tenant, row.pk, f"处理举报 {row.target_type}:{resolution}",
              actor=actor, request=request,
              changes={"resolution": resolution, "report_count": row.report_count, "note": note[:500]})
        row.refresh_from_db()
    return row

