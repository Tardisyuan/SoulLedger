"""聊天的全部写路径。规则在这里,**不在客户端**。

    1. 互相关注          → 自由私聊
    2. 非互关            → 私聊请求,每 24 小时一条;对方回过话或两人互关后解除
    3. 官员收件箱        → 灵魂 → **当前所在**殿司;官员在 Web 后台看与回
    4. 官员不进灵魂之间的聊天
    +  朋友圈禁言(apps/social 的 SocialMute)对灵魂之间的私聊同样生效

**私聊不看文明**(2026-09-19 用户改定:「所有灵魂理论上都该可以聊」,取代 2026-09-17 的
「跨文明灵魂之间不能私聊」;见 docs/ARCHITECTURE-soul-app-and-domain-split.md)。任意两个
本世灵魂账号都可以私聊,调拨、暂居、回归都不改变灵魂之间的发言权。**朋友圈不跟着改**:
它的搜索、主页、关注仍只到当前所在文明;这里只读它的关注边(不带它「同文明」的过滤)与禁言。
互关 = 两个本世账号之间双向都有关注边,边记在哪个文明不论。

**规则是服务端执行的,而「服务端」有两半:**

* *这个文件* 决定房间建不建、谁能进、每个人在每个房间里是几级;
* *Synapse* 让绕过这里变得不可能 —— `config/synapse/soulledger_policy.py` 拒绝服务账号
  以外的任何人建房、邀请、建别名、发布房间;房间里的发言权是 power level,状态事件一律
  100 级而只有服务账号有 100。

**发言权只有一个出处:`_speaking_levels`。** 一个灵魂在一个房间里能不能说话,由此刻的事实
算出来(对方还是本世账号?被禁言?是被节流的发起方?还在这个殿司?),再由 `sync_rooms` 写进 Synapse。
事实变化的地方都调它:禁言 / 解禁(signals)、调拨与回归(signals,只影响收件箱)、解除节流、打开聊天。
禁言到期没有事件,它在灵魂下一次打开聊天(`chat_session` / 会话列表)时生效。
ponytail: 到期靠懒同步;要准点解禁再加一个按 `until` 排的任务。

**节流的落点是 power level + 一次性凭据。** 被节流的房间里发起方是 0 级,它在 Matrix 里
发不出消息;唯一的出口是 `POST /me/chat/conversations/{id}/messages/`:会话行锁下
「临时提到 50 → 以**本人**身份发一条带凭据的消息 → 降回 0」。提权窗口里发起方自己直接发的
任何东西都被 Synapse 模块拒绝(房间带 `io.soulledger.throttle`,见 apps/chat/grant.py)。
解除节流 = 清掉那条状态事件、把它提回 50,从那以后消息不再经过后端。

**审计不含正文。** `audit()` 写的是「谁对哪个会话做了什么」,body 一个字都不传进去。
"""
import hashlib
import logging
import secrets
from datetime import UTC, datetime, timedelta

from django.conf import settings
from django.core import signing
from django.core.cache import cache
from django.db import IntegrityError, transaction
from django.db.models import Q
from django.utils import timezone

from apps.chat import inbox
from apps.chat.grant import KEY as GRANT_KEY
from apps.chat.grant import secret as grant_secret
from apps.chat.grant import sign as sign_grant
from apps.chat.identity import deactivate_identity, display_name, ensure_identity
from apps.chat.matrix import ROOM_EVENT_LEVELS, MatrixError, MatrixNotConfiguredError, get_client, login_jwt
from apps.chat.models import ChatBlock, ChatIdentity, Conversation, ConversationKind
from apps.core.problems import Refusal
from apps.core.shard_reads import with_fanout
from apps.core.tenant import is_hall_less_admin, may_act_for_hall
from apps.social import soul_circle as circle
from apps.social.models import Follow
from apps.souls.models import SoulState

logger = logging.getLogger(__name__)

#: 所有房间:发消息要 50 级。能说话的成员 50,不能的 0;状态事件、邀请一律 100。
EVENTS_DEFAULT = 50
SPEAK = 50
SILENT = 0


class ChatError(Refusal):
    """业务拒绝。与 `SoulAccountError` 同一形状:`code` 给 App 分支,`status` 给视图。"""

    status = 409


def _power_levels(service_user, members):
    """`members` 是 {mxid: 级别}。`events` 不能省、也不能用预设的:`private_chat` 预设自带的 `events`
    表让 50 级成员能改房间名、头像、置顶(2026-09-18 对真 Synapse 实测改名 200)。
    覆盖成只含 `ROOM_EVENT_LEVELS` 的表之后,所有状态事件都落到 `state_default` 100,
    而撤回(`m.room.redaction`)是 100 —— 灵魂撤不了自己的信(审计 2026-11-11 A2-02)。"""
    return {
        "users": {service_user: 100, **members},
        "users_default": 0,
        "events": dict(ROOM_EVENT_LEVELS),
        "events_default": EVENTS_DEFAULT,
        "state_default": 100,
        "invite": 100,
        "kick": 100,
        "ban": 100,
        "redact": 100,
    }


def audit(action, conversation, description, *, actor=None, request=None):
    """一条审计行,`resource="chat_conversation"`。**签名里没有正文的位置** —— 这是故意的:
    description 由这个文件的调用点拼,没有一处用到 body
    (`test_the_audit_trail_never_contains_a_message_body` 断言不在场)。

    租户是会话的租户(收件殿司 / 建房时的文明),不是灵魂此刻的所在:审计要能按
    「这件事发生在哪个殿司」查到。
    """

    from apps.audit.signals import write_audit_row
    from apps.core.client_ip import get_client_ip

    # The audit signals' own write: on the master of the conversation's hall, the user by id (an instance assigned to
    # the row asks the router, NoShardContext for SYSTEM_ADMIN while civilizations write to their shards).
    write_audit_row(
        tenant_id=conversation.tenant_id,
        user_id=actor.pk if getattr(actor, "is_authenticated", False) else None,
        action=action,
        resource="chat_conversation",
        resource_id=str(conversation.id),
        description=description[:500],
        ip_address=get_client_ip(request) if request is not None else None,
        user_agent=request.META.get("HTTP_USER_AGENT", "")[:500] if request is not None else "",
    )


# ── 谁和谁 ───────────────────────────────────────────────────────────────


def _mutual(account, peer_account):
    """互关:两个不同的本世账号,双向都有关注边(不论边记在哪个文明)。"""
    a, b = account.user_id, peer_account.user_id
    if a == b or not (circle.is_current_soul(account.user) and circle.is_current_soul(peer_account.user)):
        return False
    edges = Follow.objects.filter(
        Q(follower_id=a, following_id=b) | Q(follower_id=b, following_id=a)
    ).values_list("follower_id", flat=True)
    return set(edges) == {a, b}


def _reachable(account):
    """可以向其发起私聊的灵魂账号(User 查询集):任何一个本世灵魂账号,除了自己。
    官员、前世账号不在里面。"""
    from apps.authentication.models import User

    return User.objects.filter(
        role=circle.SOUL_ROLE, soul_account__retired_at__isnull=True, is_active=True,
    ).exclude(pk=account.user_id)


def find_by_soul_code(account, soul_code):
    """跨文明私聊的发起入口:按**完整**灵魂编号找一个可私聊的灵魂(2026-09-19 用户定)。
    朋友圈搜索只到当前所在文明,这里是找别的文明的人的唯一办法。

    精确匹配,规范化与登录同一条(`normalize_soul_code`);不做前缀、不做模糊 —— 编号是
    登录名。候选集就是 `_reachable`(与 `open_direct` 同一个),所以不存在、官员、前世账号、
    自己**答同一个 404,同一句话**:响应里不留「这个编号存在但……」的区分。
    """
    from apps.core.shard_reads import with_fanout
    from apps.soul_accounts.services import normalize_soul_code
    from apps.souls.models import Soul

    # The soul first, from every leg (its master), then its account on control by the soul's id: never a join to
    # control's copy of the soul, a mirror stage 5 deletes (PREP-stage5 M6).
    souls = list(with_fanout(Soul._base_manager.filter(soul_code=normalize_soul_code(soul_code)))
                 .values_list("pk", flat=True))
    target = _reachable(account).filter(soul_account__soul_id__in=souls).select_related("soul_account").first()
    if target is None:
        raise ChatError("找不到这个灵魂。", "not_found", status=404)
    return target


# ── 凭什么找到的人(RBAC 2026-10-29 第 29 条)────────────────────────────
#
# 发起私聊此前收的是**自增 user id**,候选集是全部文明的本世灵魂:按 1, 2, 3… 枚举就能拿到全库灵魂的
# 显示名(响应的 peer_name),还给每一个建房、force_join —— 绕过了「跨文明只能凭完整编号找、每小时 20 次」。
# 现在 id 只能指认**本来就看得见**的人;别的文明的人只能凭 lookup 发的一次性凭证。

DIRECT_TICKET_SALT = "apps.chat.direct-ticket"
DIRECT_TICKET_TTL = timedelta(minutes=10)
_TICKET_USED = "chat:direct-ticket-used:{}"


def nameable_by_id(account, target_user):
    """不经编号查找、直接给 user_id 就能发起的对象:同文明(朋友圈搜索本来就列得出)、两人之间有关注边
    (关注 / 粉丝列表里给过这个 id;边可能是在对方换文明之前记下的)、或已经有过私聊(会话列表给过 peer_user)。"""
    if circle.same_civilization(account.user, target_user):
        return True
    a, b = account.user_id, target_user.pk
    if Follow.objects.filter(Q(follower_id=a, following_id=b) | Q(follower_id=b, following_id=a)).exists():
        return True
    return Conversation.objects.filter(kind=ConversationKind.DIRECT).filter(
        Q(account_a=account, account_b__user_id=b) | Q(account_b=account, account_a__user_id=b)
    ).exists()


def issue_direct_ticket(account, target_user):
    """`lookup` 命中时发的凭证:签名、`DIRECT_TICKET_TTL` 内有效、绑定发起人与目标、只能用一次。
    不进库:签名就是它的全部内容,「用过」记在缓存里(同 mfa 的 pending token)。"""
    return signing.dumps({"i": account.user_id, "t": target_user.pk, "n": secrets.token_urlsafe(16)},
                         salt=DIRECT_TICKET_SALT)


def _ticket_refused(code="ticket_invalid"):
    words = "这次查找已过期,请重新按编号查找。" if code == "ticket_expired" else "请重新按编号查找。"
    return ChatError(words, code, status=400)


def read_direct_ticket(account, ticket):
    """凭证 → (目标 User, 用过时要记的键)。过期答 `ticket_expired`;签名不对、别人的、已用过答 `ticket_invalid`。
    **不在这里记「用过」**:建房失败(禁言、Synapse 不通)不该烧掉一次查找 —— 调用方成功后 `spend_direct_ticket`。"""
    try:
        data = signing.loads(ticket, salt=DIRECT_TICKET_SALT, max_age=DIRECT_TICKET_TTL)
    except signing.SignatureExpired:
        raise _ticket_refused("ticket_expired") from None
    except signing.BadSignature:
        raise _ticket_refused() from None
    if (not isinstance(data, dict) or data.get("i") != account.user_id
            or not isinstance(data.get("t"), int) or not isinstance(data.get("n"), str)):
        raise _ticket_refused()
    used = _TICKET_USED.format(data["n"])
    if cache.get(used) is not None:
        raise _ticket_refused()
    from apps.authentication.models import User

    target = User.objects.filter(pk=data["t"]).first()
    if target is None:
        raise ChatError("找不到这个灵魂。", "not_found", status=404)
    return target, used


def spend_direct_ticket(used_key):
    # ponytail: 同一张凭证的两个请求同时到达可能都过 `read_direct_ticket`;它们建的是同一对人的同一个房间
    # (open_direct 取或建),所以不加锁。
    cache.set(used_key, 1, timeout=int(DIRECT_TICKET_TTL.total_seconds()) + 60)


# ── 发言权 ───────────────────────────────────────────────────────────────


def _live_identities(conversation):
    """{soul_id: (会话那一世的账号, 未停用的 ChatIdentity)}。

    账号取**会话记下的那一世**(`account_a` / `account_b`),不取灵魂此刻的本世账号:新一世的
    账号永远不会被算进前世的房间。那一世已转世停用的(ChatIdentity 已停用)不在里面。"""
    rows = {}
    for soul_id, account in ((conversation.soul_a_id, conversation.account_a),
                             (conversation.soul_b_id, conversation.account_b)):
        if soul_id is None or account is None:
            continue
        identity = ChatIdentity.objects.filter(account=account, deactivated_at__isnull=True).first()
        if identity is not None:
            rows[soul_id] = (account, identity)
    return rows


def block_between(account, peer_account):
    """`"by_me"`:`account` 拉黑了对方;`"by_peer"`:对方拉黑了 `account`;都没有为 None。两边都拉黑时答 `"by_me"`
    —— 自己拉黑的自己知道,说「无法送达」反而像在瞒他。"""
    if account is None or peer_account is None:
        return None
    blockers = set(ChatBlock.objects.filter(
        Q(blocker=account, blocked=peer_account) | Q(blocker=peer_account, blocked=account)
    ).values_list("blocker_id", flat=True))
    if account.pk in blockers:
        return "by_me"
    return "by_peer" if blockers else None


def _block_refusal(block):
    """被拉黑的一方**只看到「无法送达」**(2026-11-01 用户定):这句话不说原因,也不与别的拒绝共用措辞。"""
    if block == "by_me":
        return ChatError("你已拉黑对方。在设置里解除之后才能写信。", "peer_blocked", status=409)
    if block == "by_peer":
        return ChatError("无法送达。", "undeliverable", status=403)
    return None


def _request_interval_running(conversation, account):
    """`account` 发起的申请还在一日一封的等待里。"""
    last = conversation.last_request_at
    return (conversation.throttled and conversation.initiator_id == account.soul_id and last is not None
            and (timezone.now() - last).total_seconds() < settings.CHAT_REQUEST_INTERVAL_SECONDS)


def refusal(conversation, account, peer_account=None):
    """`account` 此刻不能在这个会话里说话的理由(`ChatError`),能说则 None。"""
    if conversation.declined_at is not None:
        return ChatError("这次书信申请未被接受。", "declined", status=409)
    if conversation.closed_at is not None:
        return ChatError("会话已关闭。", "closed", status=409)
    if account.soul.current_state == SoulState.LOST:
        return ChatError("你的记录处于「失踪」状态,暂不能写信。", "soul_lost", status=403)
    if conversation.kind == ConversationKind.OFFICER_INBOX:
        if account.soul.tenant_id != conversation.tenant_id:
            return ChatError("你已不在这个殿司,只能给当前所在的殿司写信。", "not_current_hall", status=403)
        return None
    if peer_account is None or not circle.is_current_soul(peer_account.user):
        return ChatError("对方账号已停用。", "peer_retired", status=409)
    block = block_between(account, peer_account)
    # 被拉黑的发起方,一日一封的等待照常走完(Design 第六十七批 §三.1):等待中拉黑就变成「无法送达」,
    # 等于告诉对方被拉黑了。这里放行,由发送路径照常答 `request_throttled`;等待过了才是「无法送达」。
    if not (block == "by_peer" and _request_interval_running(conversation, account)):
        blocked = _block_refusal(block)
        if blocked is not None:
            return blocked
    if circle.active_mute(account.user) is not None:
        return ChatError("你已被禁言,期间不能私聊。", "muted", status=403)
    return None


def _speaking_levels(conversation, identities):
    """{mxid: 级别}。每个成员此刻该是几级 —— 发言权的唯一出处。

    灵魂在回收站里 → 0 级(审计 2026-11-11 A2-01):不能发、不能编辑、不能撤;恢复后下一次同步按其余规则算回来。
    `soul_a` / `soul_b` 经 select_related 取,不经默认管理器,软删的行也取得到。"""
    recycled = {soul.pk for soul in (conversation.soul_a, conversation.soul_b)
                if soul is not None and soul.is_deleted}
    levels = {}
    for soul_id, (account, identity) in identities.items():
        if soul_id in recycled:
            levels[identity.matrix_user_id] = SILENT
            continue
        peer = next((acc for sid, (acc, _) in identities.items() if sid != soul_id), None)
        if peer is None and conversation.kind == ConversationKind.DIRECT:
            peer = conversation.other_account(account.pk)
        blocked = refusal(conversation, account, peer) is not None
        throttled = conversation.throttled and conversation.initiator_id == soul_id
        levels[identity.matrix_user_id] = SILENT if blocked or throttled else SPEAK
    return levels


def _locked(conversation_id):
    """调用方在事务里。算发言权要的关联一并取回。"""
    return (Conversation.objects.select_for_update(of=("self",)).select_related(*ACCOUNT_JOINS)
            .get(pk=conversation_id))


def sync_levels(conversation, *, client=None):
    """在会话行锁下**重读事实**、算发言权、写进 Synapse,返回重读的那一行。

    `set_user_levels` 先读后写整张表:不串行的话,一次同步会盖掉发送路径刚写的那一项,或把算得更早的旧结果
    写在新结果后面(2026-11-01 审查)。锁按房间拿、一个房间一个事务,不跨房间。
    ponytail: 锁内是一次 GET + 一次 PUT,最坏 2 ×(5+20)秒,其间这个房间的发送与落库排队(`send_direct_message`
    本来就在同一把锁下发 HTTP)。真慢了再改成 Synapse 那一侧的乐观重试。"""
    with transaction.atomic():
        locked = _locked(conversation.pk)
        identities = _live_identities(locked)
        if identities:
            (client or get_client()).set_user_levels(locked.room_id, _speaking_levels(locked, identities))
    return locked


def _sync_room(conversation, client):
    locked = sync_levels(conversation, client=client)
    if locked.closed_at is not None:
        _mark_silenced(locked)


def sync_rooms(soul, *, client=None, kind=None):
    """把 `soul` 所在的每个未关闭房间的发言权重算一遍并写进 Synapse(没变的不写)。`kind` 只算这一种会话。

    **已关闭但还欠一次降权的也在里面**(`silenced_at` 为空):关闭时那一次写失败了
    (Synapse 不可达),下一次任何一方的同步 —— 留下的一方打开聊天、被禁言、被调拨 —— 补上。"""
    rows = Conversation.objects.filter(
        Q(soul_a=soul) | Q(soul_b=soul), Q(closed_at__isnull=True) | Q(silenced_at__isnull=True)
    )
    if kind is not None:
        rows = rows.filter(kind=kind)
    rows = list(rows)
    if not rows:
        return
    client = client or get_client()
    for conversation in rows:
        _sync_room(conversation, client)


def sync_all_rooms(client):
    """每一个未关闭或还欠降权的房间对一遍发言权。定时任务 `chat.sync_all_rooms` 用:兜住入队失败与到期的禁言 ——
    否则只有当事人下一次打开聊天才补。读不到的房间不中断其余的,收进 `failed`(同 `reconcile_all_inboxes`)。"""
    done, failed = 0, {}
    rows = Conversation.objects.filter(Q(closed_at__isnull=True) | Q(silenced_at__isnull=True))
    for conversation in rows.iterator():
        try:
            _sync_room(conversation, client)
            done += 1
        except MatrixError as exc:
            failed[conversation.room_id] = str(exc)
    return done, failed


def _mark_silenced(conversation):
    conversation.silenced_at = timezone.now()
    Conversation.objects.filter(pk=conversation.pk, silenced_at__isnull=True).update(
        silenced_at=conversation.silenced_at)


#: 算发言权要读的关联:双方灵魂、双方那一世的账号与其 User(`is_current_soul` 看 User)。
ACCOUNT_JOINS = ("soul_a", "soul_b", "account_a__user", "account_b__user")


def sync_rooms_quietly(soul):
    """celery 任务用:聊天没启用、Synapse 不可达都只记日志(下一次同步补)。"""
    try:
        sync_rooms(soul)
    except MatrixError as exc:
        logger.warning("chat: 同步发言权失败 soul=%s: %s", soul.pk, exc)


def enqueue_sync_rooms(soul):
    """把「重算这个灵魂所有房间的发言权」交给 celery:每个房间一次 Synapse 往返(超时 5+20 秒),
    不能让 web 请求(打开聊天、禁言、调拨)按房间数串行等。入队失败只记日志 ——
    发言权下一次任何一方的同步会补上(`sync_rooms` 的筛选连没写成的也算在内)。"""
    from apps.chat.tasks import sync_rooms_task

    try:
        sync_rooms_task.delay(soul.pk)
    except Exception:  # noqa: BLE001
        logger.exception("chat: 同步发言权入队失败 soul=%s,留给下一次同步", soul.pk)


# ── 身份 ─────────────────────────────────────────────────────────────────


def chat_session(account):
    """`GET /me/chat/session/` 的内容。首次调用顺手把 Matrix 用户建出来;每次都把发言权对一遍
    (禁言到期在这里生效)。"""
    client = get_client()
    identity = ensure_identity(account, client=client)
    enqueue_sync_rooms(account.soul)
    return {
        "homeserver": settings.MATRIX_PUBLIC_BASEURL,
        "user_id": identity.matrix_user_id,
        "login_type": "org.matrix.login.jwt",
        "token": login_jwt(identity.localpart),
        "expires_in": settings.MATRIX_LOGIN_TOKEN_TTL_SECONDS,
    }


def close_conversations_for_account(account):
    """转世停用的库内那一半(一定成功):关掉这个账号的所有未关会话,返回它们的 id。"""
    closing = Conversation.objects.filter(
        Q(account_a=account) | Q(account_b=account), closed_at__isnull=True
    )
    ids = list(closing.values_list("pk", flat=True))
    closing.update(closed_at=timezone.now())
    return ids


def deactivate_matrix_side(account, conversation_ids):
    """转世停用的 Synapse 那一半(停 Matrix 用户 = 离开它的所有房间,再把关闭的房间降权)。

    不在转世的请求里做,所以**不阻断转世**:账号本身已经登不进来了(`SoulJWTAuthentication` 认 `retired_at`)。
    聊天没启用时什么都不做;Synapse 不可达时抛 `MatrixError`,后台工作退避重试。
    """
    try:
        return deactivate_identity(account)
    except MatrixNotConfiguredError:
        return None
    finally:
        silence_closed(conversation_ids)


def deactivate_matrix_job(account_id, conversation_ids):
    """转世停用账号的后台工作(`scheduler/jobs.py`)。"""
    from apps.soul_accounts.models import SoulAccount

    account = SoulAccount.objects.filter(pk=account_id).first()  # no soul join: control's mirror of it lags the shard (soul_accounts.views.scoped_accounts)
    if account is not None:
        deactivate_matrix_side(account, conversation_ids)


def deactivate_for_account(account):
    """库内先关会话,再(同步)停 Matrix 用户。signals 走拆开的两半:第二半是后台工作。"""
    return deactivate_matrix_side(account, close_conversations_for_account(account))


def silence_closed(conversation_ids):
    """关闭的会话:把房间里还在的一方降到 0(`refusal` 对关闭的会话答 `closed`,所以
    `_speaking_levels` 给每个人都是 SILENT)。写成功才记 `silenced_at`;失败只记日志,
    留给 `sync_rooms` 下次补 —— 这一步不能拖住转世。"""
    rows = Conversation.objects.filter(pk__in=conversation_ids, closed_at__isnull=False,
                                       silenced_at__isnull=True).select_related(*ACCOUNT_JOINS)
    for conversation in rows:
        try:
            sync_levels(conversation)
        except MatrixError as exc:
            logger.warning("chat: 关闭后降权失败 room=%s: %s(下次同步补)", conversation.room_id, exc)
            continue
        _mark_silenced(conversation)


# ── 私聊 ─────────────────────────────────────────────────────────────────


def _pair(soul_a, soul_b):
    """按 UUID 升序 —— 见 `Conversation` 的唯一约束。"""
    return (soul_a, soul_b) if str(soul_a.id) < str(soul_b.id) else (soul_b, soul_a)


def open_direct(account, target_user, *, request=None):
    """取或建与 `target_user`(朋友圈 user_id)的私聊房间。

    返回 `(conversation, created)`。对方必须是本世灵魂账号(`_reachable`),不论在哪个文明;
    官员、前世账号与不存在答同一个 404。非互关建出来的房间带节流。
    """
    soul = account.soul
    if target_user.pk == account.user_id:
        raise ChatError("不能和自己私聊。", "self_conversation", status=400)
    if not _reachable(account).filter(pk=target_user.pk).exists():
        raise ChatError("找不到这个灵魂。", "not_found", status=404)
    target_account = target_user.soul_account
    target_soul = target_account.soul
    if circle.active_mute(account.user) is not None:
        raise ChatError("你已被禁言,期间不能私聊。", "muted", status=403)
    low, high = _pair(soul, target_soul)
    account_of = {soul.pk: account, target_soul.pk: target_account}
    existing = Conversation.objects.filter(
        kind=ConversationKind.DIRECT, soul_a=low, soul_b=high, closed_at__isnull=True
    ).select_related(*ACCOUNT_JOINS).first()
    block = block_between(account, target_account)
    # 同 `refusal`:等待中的发起方照常回到它的会话,不因拉黑而露馅。
    if block is not None and not (block == "by_peer" and existing is not None
                                  and _request_interval_running(existing, account)):
        raise _block_refusal(block)
    if existing is not None:
        if existing.throttled:  # 可能要写 power level:与别的写入者串行
            with transaction.atomic():
                existing = refresh_throttle(_locked(existing.pk))
        return existing, False

    mutual = _mutual(account, target_account)
    if not mutual:
        # 被拒绝的申请:同一个发起方要等满一个请求间隔才能再申请(新房间),否则「拒绝」只是让他立刻再发一封。
        declined = Conversation.objects.filter(
            kind=ConversationKind.DIRECT, soul_a=low, soul_b=high, initiator=soul, declined_at__isnull=False
        ).order_by("-declined_at").values_list("declined_at", flat=True).first()
        interval = timedelta(seconds=settings.CHAT_REQUEST_INTERVAL_SECONDS)
        if declined is not None and timezone.now() - declined < interval:
            raise _throttled(declined + interval)
        # 按发起人限量(F-CHAT-03):节流只按「每对 24 小时一条」,此前一个灵魂可以对同文明每个人各开一间
        # 请求房间 —— 每间都把对方 force_join 进去、在对方列表里多一行「来信申请」。
        window = timezone.now() - timedelta(days=1)
        recent = list(Conversation.objects.filter(
            kind=ConversationKind.DIRECT, initiator=soul, created_at__gte=window,
        ).order_by("created_at").values_list("created_at", flat=True)[:settings.CHAT_NEW_REQUESTS_PER_DAY])
        if len(recent) >= settings.CHAT_NEW_REQUESTS_PER_DAY:
            error = ChatError(f"24 小时内最多向 {settings.CHAT_NEW_REQUESTS_PER_DAY} 位新的灵魂发私聊请求。",
                              "request_throttled", status=429)
            error.retry_at = recent[0] + timedelta(days=1)
            raise error

    client = get_client()
    mine = ensure_identity(account, client=client)
    theirs = ensure_identity(target_account, client=client)

    room_id = client.create_room(
        name=f"{display_name(account)} · {display_name(target_account)}",
        power_levels=_power_levels(client.service_user, {
            # 非互关:发起方 0 级 —— 它在 Matrix 里发不出消息,只能走后端的 24 小时通道。
            mine.matrix_user_id: SPEAK if mutual else SILENT,
            theirs.matrix_user_id: SPEAK,
        }),
    )
    if not mutual:
        client.set_room_throttle(room_id, mine.matrix_user_id)
    client.force_join(room_id, mine.matrix_user_id)
    client.force_join(room_id, theirs.matrix_user_id)

    try:
        with transaction.atomic():
            conversation = Conversation.objects.create(
                kind=ConversationKind.DIRECT, room_id=room_id, soul_a=low, soul_b=high,
                account_a=account_of[low.pk], account_b=account_of[high.pk],
                tenant=soul.tenant, initiator=None if mutual else soul, throttled=not mutual,
            )
    except IntegrityError:
        # 并发:另一个请求先建成了。刚建的房间没有人能找到它(不在目录里、无别名)。
        # ponytail: 不清理孤儿房间;真出现频率不为零时再让服务账号 leave + forget。
        logger.warning("chat: 并发建房,丢弃 %s", room_id)
        return Conversation.objects.get(
            kind=ConversationKind.DIRECT, soul_a=low, soul_b=high, closed_at__isnull=True
        ), False

    audit("CREATE", conversation, f"开启私聊({'互关' if mutual else '私聊请求'})",
          actor=account.user, request=request)
    return conversation, True


def refresh_throttle(conversation, *, client=None):
    """被节流的会话:该解除就解除。两个解除条件(用户决定):**对方回过话**,或**两人已互关**。

    对方回话发生在 Matrix 里,后端不在那条路径上 —— 所以这里问 Synapse 一次,只在发起方要
    发言或打开会话时问,不轮询。
    """
    if not conversation.throttled or conversation.kind != ConversationKind.DIRECT:
        return conversation
    client = client or get_client()
    identities = _live_identities(conversation)
    initiator = identities.get(conversation.initiator_id)
    other = next((row for sid, row in identities.items() if sid != conversation.initiator_id), None)
    if initiator is None or other is None:
        return conversation

    reason = None
    if _mutual(initiator[0], other[0]):
        reason = "mutual"
    elif any(m["sender"] == other[1].matrix_user_id for m in client.recent_messages(conversation.room_id)):
        reason = "responded"
    if reason is None:
        return conversation

    conversation.throttled = False
    if reason == "responded":
        conversation.responded_at = timezone.now()
    conversation.save(update_fields=["throttled", "responded_at"])
    client.set_room_throttle(conversation.room_id, None)
    client.set_user_levels(conversation.room_id, _speaking_levels(conversation, identities))
    return conversation


#: 图片消息:事件正文是这行字(老客户端、别的 Matrix 客户端照常显示),引用放在这个自定义字段里。
IMAGE_KEY = "io.soulledger.image"
IMAGE_LABEL = "[图片]"


def _image_extra(image):
    return {IMAGE_KEY: {"id": str(image.pk), "width": image.width, "height": image.height}}


def _mark_image_sent(image, event_id, now):
    """事件已落进 Synapse:这张图从此对另一方可见。在调用方持有的图片行锁里。"""
    image.event_id, image.sent_at = event_id, now
    image.save(update_fields=["event_id", "sent_at"])


def _txn(room_id, sender, key):
    """同一次发送的 Matrix 事务号:响应丢了、客户端重试时算出来还是这一个,Synapse 只存一条。"""
    return hashlib.sha256(f"{room_id}|{sender}|{key}".encode()).hexdigest()


def _send_txn(conversation, identity, txn_id, image):
    """图片按图(一张图只发一次),文字按客户端的 `txn_id`;都没有返回 None —— 没有任何东西能认出这是重试。"""
    key = f"image:{image.pk}" if image is not None else f"client:{txn_id}" if txn_id else None
    return _txn(conversation.room_id, identity.matrix_user_id, key) if key else None


def send_direct_message(account, conversation, body, *, request=None, image=None, txn_id=None):
    """私聊经后端发一条。被节流时**这是 24 小时规则的唯一执行点**。

    `image`(已校验的 `ChatImage`):发一条图片消息,`body` 由调用方给成 `IMAGE_LABEL`。
    请求阶段(被节流的房间)不能发图:那一条要留给文字。

    行锁 `select_for_update(of=("self",))` 罩住「读上次时间 → 发 → 写这次时间」整段:
    两个并发请求若只靠读后写,两条都会认为额度还在。
    ponytail: 锁内有一次到 Synapse 的 HTTP(同一台机器、带超时)。要是它变慢,
    再拆成「锁内先占额度、锁外发送、失败退回」。
    """
    with transaction.atomic():
        conversation = _locked(conversation.pk)
        peer = conversation.other_account(account.pk)
        error = refusal(conversation, account, peer)
        if error is not None:
            raise error
        # `refusal` 只因等待未满才放行被拉黑方:就此答等待。不能往下走 `refresh_throttle` —— 它可能解除节流,
        # 而被拉黑方在房间里没有发言权,这一发只会变成 503。
        if block_between(account, peer) == "by_peer":
            raise _throttled(conversation.last_request_at + timedelta(seconds=settings.CHAT_REQUEST_INTERVAL_SECONDS))
        client = get_client()
        conversation = refresh_throttle(conversation, client=client)
        identity = _live_identity(account)
        if conversation.throttled and image is not None:
            raise ChatError("对方回复之前只能发文字请求。", "images_unavailable", status=409)
        if conversation.throttled:
            if conversation.initiator_id != account.soul_id:
                raise ChatError("这是对方发起的请求,你可以直接回复。", "not_initiator", status=409)
            interval = settings.CHAT_REQUEST_INTERVAL_SECONDS
            last = conversation.last_request_at
            if last is not None and (timezone.now() - last).total_seconds() < interval:
                raise _throttled(last + timedelta(seconds=interval))
            event_id = _send_request(client, conversation, identity, body)
        else:
            event_id = client.send_message(conversation.room_id, body, as_localpart=identity.localpart,
                                           extra=_image_extra(image) if image else None,
                                           txn_id=_send_txn(conversation, identity, txn_id, image))
        now = timezone.now()
        if image is not None:
            _mark_image_sent(image, event_id, now)
        conversation.last_message_at = now
        fields = ["last_message_at"]
        if conversation.throttled:
            conversation.last_request_at = now
            fields.append("last_request_at")
        conversation.save(update_fields=fields)

    audit("EXECUTE", conversation, "发送私聊请求" if conversation.throttled else "经后端发送私聊消息",
          actor=account.user, request=request)
    return event_id


def _send_request(client, conversation, identity, body):
    """临时提权、本人发、降回 0 —— 在调用方持有的会话行锁里。

    * 同一会话的两次后端请求被行锁串行,不会一个在另一个的窗口里再发;
    * 发起方在窗口里自己直接发的,被 Synapse 模块按凭据拒绝(一次性、绑房间与发送者、30 秒);
    * 降权放在 `finally`,发送失败也降;降权本身失败(Synapse 那一刻不可达)只记日志 ——
      那时发起方停在 50 级,但模块仍然只放行带凭据的消息,而凭据只有这里签得出;下一次
      `sync_rooms`(取会话、禁言、调拨时)按 `_speaking_levels` 把它写回 0。

    **事务号按「这一次等待」算,不按客户端给的:** 响应超时的那条已经存进 Synapse,而 `last_request_at` 随异常回滚了,
    重试会通过 24 小时判断 —— 同一个等待里只算得出同一个事务号,于是 Synapse 只存一条,这次写下 `last_request_at`。
    换一段话重试也是这样:这一等待的额度已经用在第一条上了。
    """
    mxid = identity.matrix_user_id
    last = conversation.last_request_at
    txn = _txn(conversation.room_id, mxid, f"request:{last.isoformat() if last else 'first'}")
    grant = sign_grant(grant_secret(), conversation.room_id, mxid)
    client.set_user_levels(conversation.room_id, {mxid: SPEAK})
    try:
        return client.send_message(conversation.room_id, body, as_localpart=identity.localpart,
                                   extra={GRANT_KEY: grant}, txn_id=txn)
    finally:
        try:
            client.set_user_levels(conversation.room_id, {mxid: SILENT})
        except MatrixError as exc:
            logger.error("chat: 私聊请求发完降权失败 room=%s: %s(模块仍挡住无凭据消息)",
                         conversation.room_id, exc)


def _live_identity(account):
    identity = ChatIdentity.objects.filter(account=account, deactivated_at__isnull=True).first()
    if identity is None:
        raise ChatError("聊天身份尚未建立,请先打开聊天。", "no_chat_identity", status=409)
    return identity


def _throttled(retry_at):
    error = ChatError("对方还没有回复,每 24 小时只能发一条私聊请求。", "request_throttled", status=429)
    error.retry_at = retry_at
    return error


# ── 拒绝与拉黑(2026-11-01 用户定)────────────────────────────────────────


def _not_found():
    return ChatError("会话不存在。", "not_found", status=404)


def decline_request(account, conversation_id, *, request=None):
    """接收方拒绝**这一次**私聊请求:会话关闭(只读)、从拒绝方的列表里消失;发起方看到 `declined`,
    满一个请求间隔后可以再申请(`open_direct`)。只对「别人发来、我还没回」的请求;回过话的会话要断就拉黑。

    参与方按这一世的账号认,别人的会话与不存在答同一个 404。"""
    with transaction.atomic():
        conversation = (Conversation.objects.select_for_update(of=("self",)).select_related(*ACCOUNT_JOINS)
                        .filter(pk=conversation_id, kind=ConversationKind.DIRECT).first())
        if conversation is None or not conversation.has_account(account.pk):
            raise _not_found()
        if conversation.closed_at is not None:
            raise ChatError("会话已关闭。", "closed", status=409)
        conversation = refresh_throttle(conversation)  # 我其实已经在 Matrix 里回过话了:那就不再是请求
        is_request = conversation.throttled and conversation.initiator_id not in (None, account.soul_id)
        if is_request:
            conversation.declined_at = conversation.closed_at = timezone.now()
            conversation.save(update_fields=["declined_at", "closed_at"])
            audit("UPDATE", conversation, "拒绝私聊请求", actor=account.user, request=request)
    # 事务外才答错:在里面抛会回滚 `refresh_throttle` 刚写的解除,而 Matrix 那边已经解除了,两边从此对不上。
    if not is_request:
        raise ChatError("只有别人发来、你还没回的书信申请可以拒绝。", "not_a_request", status=409)
    # 双方在房间里降到 0、记 `silenced_at`:`sync_rooms` 连「已关闭、还欠降权」的一起做。
    soul = account.soul
    transaction.on_commit(lambda: enqueue_sync_rooms(soul))
    return conversation


def _block_audit(action, account, block, description, request):

    from apps.audit.signals import write_audit_row
    from apps.core.client_ip import get_client_ip

    hall = account.soul.tenant_id
    write_audit_row(  # as `audit` above
        tenant_id=hall, user_id=account.user_id, action=action, resource="chat_block",
        resource_id=str(block.pk), description=description,
        ip_address=get_client_ip(request) if request is not None else None,
        user_agent=request.META.get("HTTP_USER_AGENT", "")[:500] if request is not None else "",
    )


def block_peer(account, conversation_id, *, request=None):
    """在一个私聊会话里拉黑对方(那一世的账号)。幂等:已拉黑返回同一行。

    房间不关:解除之后还是这段会话。双方的发言权由 `refusal` 算(我 `peer_blocked`、对方 `undeliverable`),
    写进 Synapse 交给 celery。"""
    conversation = (Conversation.objects.select_related(*ACCOUNT_JOINS)
                    .filter(pk=conversation_id, kind=ConversationKind.DIRECT).first())
    if conversation is None or not conversation.has_account(account.pk):
        raise _not_found()
    peer = conversation.other_account(account.pk)
    if peer is None:
        raise _not_found()
    with transaction.atomic():
        block, created = ChatBlock.objects.get_or_create(blocker=account, blocked=peer)
        if created:
            _block_audit("CREATE", account, block, f"拉黑私聊对方(会话 {conversation.pk})", request)
    soul = account.soul
    transaction.on_commit(lambda: enqueue_sync_rooms(soul))
    return block


def blocks_of(account):
    return ChatBlock.objects.filter(blocker=account).select_related("blocked__user", "blocked__soul")


def unblock(account, block_id, *, request=None):
    """解除。只认自己的那一行:别人的与不存在答同一个 404。"""
    with transaction.atomic():
        block = ChatBlock.objects.filter(pk=block_id, blocker=account).first()
        if block is None:
            raise ChatError("没有这条拉黑记录。", "not_found", status=404)
        _block_audit("DELETE", account, block, "解除私聊拉黑", request)
        block.delete()
    soul = account.soul
    transaction.on_commit(lambda: enqueue_sync_rooms(soul))


# ── 新书信推送 ───────────────────────────────────────────────────────────


def notify_new_message(room_id, event_id, sender):
    """Synapse 模块回调进来的一条新消息(已验签,`views.ChatPushHookView`)→ 给收件方记一条推送。

    收件方由会话定,不由回调说:
    * 私聊:发送者必须是会话双方之一(那一世的 Matrix 身份),收件方是另一方**那一世**的账号;
    * 殿司收件箱:只推服务账号发的(官员回信),收件方是写信的灵魂;灵魂写给殿司的不推(官员不用 App)。
    已关闭的会话(含收件方已转世的)、发送者对不上号:一律不推。
    返回新建的投递 id(测试断言用)。
    """
    conversation = (Conversation.objects.filter(room_id=room_id, closed_at__isnull=True)
                    .select_related(*ACCOUNT_JOINS, "tenant").first())
    if conversation is None:
        return []
    if conversation.kind == ConversationKind.OFFICER_INBOX:
        record_inbox_event(conversation)
    # 「只推本世账号」由上一行的 `closed_at` 兑现:转世停用账号时先关它参与的每个会话
    # (`deactivate_for_account`),所以未关闭会话里的账号都是本世的。
    recipient, sender_name = _recipient(conversation, sender)
    if recipient is None:
        return []
    from apps.soul_push import services as push

    ids = push.record_chat_message(recipient, conversation, event_id, sender_name)
    if ids:
        transaction.on_commit(lambda: push.enqueue(ids))
    return ids


def _recipient(conversation, sender):
    """`(收件账号, 锁屏上的「谁」(locale → 名字))`;不该推时 `(None, None)`。

    名字与会话列表同一个出处:私聊是发件方**会话那一世**账号的显示名(`display_name`,
    不是它此刻的本世账号);殿司回信是殿司展示名(`Tenant.hall_names`,按收件灵魂的推送语言)。"""
    if conversation.kind == ConversationKind.OFFICER_INBOX:
        service_user = f"@{settings.MATRIX_SERVICE_LOCALPART}:{settings.MATRIX_SERVER_NAME}"
        if sender != service_user:
            return None, None
        halls = conversation.tenant.hall_names
        return conversation.account_a, lambda locale: halls.get(locale) or halls["zh-Hans"]
    accounts = [a for a in (conversation.account_a_id, conversation.account_b_id) if a is not None]
    sender_account = ChatIdentity.objects.filter(
        account_id__in=accounts, matrix_user_id=sender
    ).values_list("account_id", flat=True).first()
    if sender_account is None:
        return None, None
    sender_life = conversation.account_a if conversation.account_a_id == sender_account else conversation.account_b
    recipient = conversation.other_account(sender_account)
    # 拉黑之后、Synapse 那边降权之前(celery 还没跑到)漏进来的一条:不推。
    if block_between(recipient, sender_life) is not None:
        return None, None
    name = display_name(sender_life)
    return recipient, lambda locale: name


# ── 官员收件箱 ───────────────────────────────────────────────────────────


def open_officer_inbox(account, *, request=None):
    """灵魂 → **当前所在**殿司。每个殿司一份,暂居时写给暂居地的殿司。

    官员一侧是服务账号:官员不进灵魂的 Matrix 世界,收件箱里官员的身份是「殿司」而不是
    某个人。谁回的记在事件的 `io.soulledger.officer` 字段与审计里。
    """
    soul = account.soul
    if soul.tenant_id is None:
        raise ChatError("灵魂当前不属于任何殿司。", "no_tenant", status=409)

    existing = Conversation.objects.filter(
        kind=ConversationKind.OFFICER_INBOX, soul_a=soul, tenant_id=soul.tenant_id, closed_at__isnull=True
    ).first()
    if existing is not None:
        return existing, False

    client = get_client()
    identity = ensure_identity(account, client=client)
    room_id = client.create_room(
        name=f"{soul.tenant.display_name} · 殿司收件箱",
        power_levels=_power_levels(client.service_user, {identity.matrix_user_id: SPEAK}),
    )
    client.force_join(room_id, identity.matrix_user_id)
    try:
        with transaction.atomic():
            conversation = Conversation.objects.create(
                kind=ConversationKind.OFFICER_INBOX, room_id=room_id, soul_a=soul, account_a=account,
                tenant_id=soul.tenant_id,
            )
    except IntegrityError:
        logger.warning("chat: 并发建收件箱,丢弃 %s", room_id)
        return Conversation.objects.get(
            kind=ConversationKind.OFFICER_INBOX, soul_a=soul, tenant_id=soul.tenant_id, closed_at__isnull=True
        ), False

    audit("CREATE", conversation, f"开启殿司收件箱:{soul.tenant.display_name}",
          actor=account.user, request=request)
    return conversation, True


#: 反馈信的类别随事件走(Matrix 事件里的自定义字段,官员读信时一并看得到;正文不变)。
FEEDBACK_KEY = "io.soulledger.feedback"


def send_inbox_message(account, conversation, body, *, request=None, image=None, feedback_tag="", txn_id=None):
    """灵魂在收件箱里发一条。没有 24 小时限制,也不受朋友圈禁言约束(待拍板:见报告)——
    禁言的是灵魂之间的发言,给殿司写信(申诉、求助)不在其列。只能写给**当前所在**的殿司。

    `feedback_tag`(Design 第二十八批 S5):这封信是从「帮助与反馈」写来的,带类别码;会话上记下它,
    殿司收件箱的列表据此显示「反馈 · 类别」,直到有官员回复(`officer_reply`)。"""
    error = refusal(conversation, account)
    if error is not None:
        raise error
    identity = _live_identity(account)
    client = get_client()
    extra = _image_extra(image) if image else {}
    if feedback_tag:
        extra[FEEDBACK_KEY] = feedback_tag
    event_id = client.send_message(conversation.room_id, body, as_localpart=identity.localpart,
                                   extra=extra or None, txn_id=_send_txn(conversation, identity, txn_id, image))
    now = timezone.now()
    if image is not None:
        _mark_image_sent(image, event_id, now)
    conversation.last_message_at = conversation.last_soul_message_at = now
    conversation.last_from = SOUL
    fields = ["last_message_at", "last_soul_message_at", "last_from"]
    if feedback_tag:
        conversation.feedback_tag = feedback_tag
        fields.append("feedback_tag")
    conversation.save(update_fields=fields)
    inbox.unarchive_for_letter(conversation, now)
    inbox.push_to_assignee(conversation)
    audit("EXECUTE", conversation, f"致殿司:{conversation.tenant.display_name}",
          actor=account.user, request=request)
    return event_id


def officer_messages(conversation, officer, *, request=None, limit=50, before=None):
    """会话正文。**不落我们的库** —— 每次从 Synapse 读。官员读信本身记一条审计(不含正文)。

    `sender` 换成可读的名字:服务账号 = 殿司(带回复人),灵魂 = 朋友圈显示名。
    `before`(一条信的 event_id):只取比它更早的一页(「更早」)。旧的一页不拿来对 `last_from` —— 那只看最新的。
    """
    client = get_client()
    names = {
        identity.matrix_user_id: display_name(identity.account)
        # Every leg: the identity lives with its soul, which may be home again while this hall holds the letters.
        for identity in with_fanout(ChatIdentity.objects.filter(soul=conversation.soul_a)).select_related(
            "account__user", "account__soul"
        )
    }
    from apps.authentication.impersonation import impersonating

    # 代看(只读)时读信不留痕:不对账、不记「查看殿司收件箱」—— 那一行会记在被看的人名下(第 15 条)。
    viewing_as = request is not None and impersonating(request)
    rows = []
    if before:
        timeline = client.messages_before(conversation.room_id, before, limit=limit)
    else:
        timeline = client.recent_messages(conversation.room_id, limit=limit)
        if not viewing_as:
            reconcile_inbox(conversation, timeline, client.service_user)
    from apps.chat import images

    pictures = images.officer_views(conversation, officer, timeline, client.service_user,
                                    tenant=getattr(request, "tenant", None))
    for message in timeline:
        from_officer = message["sender"] == client.service_user
        rows.append({
            "event_id": message["event_id"],
            "from_officer": from_officer,
            "sender_name": (message["officer"] or "殿司") if from_officer else names.get(message["sender"], ""),
            "officer_title": message.get("officer_title", "") if from_officer else "",
            # 只给官员的信带:灵魂的信没有这个键,也不该有。
            "txn_id": message.get("txn_id") if from_officer else None,
            "body": message["body"],
            "image": pictures.get(message["event_id"]),
            "timestamp": message["timestamp"],
        })
    if not viewing_as:
        audit("READ", conversation, "查看殿司收件箱", actor=officer, request=request)
    return rows


OFFICER = "io.soulledger.officer"
OFFICER_TITLE = "io.soulledger.officer_title"
TXN = "io.soulledger.txn"  # 官员回信的 txn_id:发件箱凭它认出「这条是我自己的」,不比正文


def officer_title(officer):
    """回信官员的职位:`User.position`(官员档案里填的职位,如「第五殿殿主」);没填就用他关联的
    冥府角色(`User.actor`)的中文头衔;都没有是空串,App 与后台署名里就只剩殿名与名字。"""
    if officer.position:
        return officer.position
    actor = officer.actor
    return (actor.title_zh or actor.title) if actor is not None else ""


def officer_signature(officer):
    """回信的署名:官员的显示名。**不退回用户名** —— 那是登录名,不该给灵魂看(2026-11-01 上机发现:
    `get_full_name` 读的是从来没人填的 first / last name,于是每封信都署「qa.officer.cn」)。"""
    return officer.display_name or officer.get_full_name() or ""


def officer_reply(conversation, officer, body, *, request=None, txn_id=None):
    """官员回复。以服务账号发出,事件里带上是谁回的(`io.soulledger.officer`)与他的职位
    (`io.soulledger.officer_title`)—— App 直接从 Matrix 读信,署名只能随事件走。

    信已交给别的官员时拒绝(2026-11-02 用户定,ADMIN 也一样):要先转给自己。没人经办的照常可回,回了也不改经办人。
    事务号带官员:服务账号替所有官员发,两位官员的号碰巧相同不能当成一条。"""
    if conversation.kind != ConversationKind.OFFICER_INBOX:
        raise ChatError("只有殿司收件箱可以由官员回复。", "not_inbox", status=409)
    if conversation.closed_at is not None:
        raise ChatError("会话已关闭(对方已转世)。", "closed", status=409)
    if conversation.soul_a.is_deleted:
        raise ChatError("灵魂在回收站里,账号暂停使用,收不到回信。", "soul_recycled", status=409)
    if not may_act_for_hall(officer, conversation.tenant_id):
        raise ChatError("只有本殿官员能回信;殿里没有殿管理员时由系统管理员代办。", "not_home_hall", status=403)
    if not inbox.hall_can_reply(conversation):
        # 与灵魂那一侧同一条规则(`refusal` 的 `not_current_hall`):灵魂调走之后只能写给新殿司,
        # 原殿司也不再往这封里写 —— 否则灵魂收到一封回不了的信(2026-11-01 审查 P3)。回归之后又能写。
        raise ChatError("灵魂已不在这个殿司,这封信只读。", "not_current_hall", status=409)
    assignee = inbox.live_assignee(conversation)
    if assignee is not None and assignee.pk != officer.pk:
        error = ChatError("这封信已交给别的官员,要先转给自己才能回。", "assigned_to_other", status=409)
        error.assignee_name = assignee.display_name or assignee.username
        raise error
    client = get_client()
    event_id = client.send_message(
        conversation.room_id, body,
        as_localpart=settings.MATRIX_SERVICE_LOCALPART,
        extra={OFFICER: officer_signature(officer), OFFICER_TITLE: officer_title(officer),
               **({TXN: txn_id} if txn_id else {})},
        txn_id=_txn(conversation.room_id, client.service_user, f"officer:{officer.pk}:{txn_id}") if txn_id else None,
    )
    conversation.last_message_at = timezone.now()
    conversation.last_from = HALL
    conversation.feedback_tag = ""  # 反馈有人回了:列表上的「反馈 · 类别」到此为止
    conversation.save(update_fields=["last_message_at", "last_from", "feedback_tag"])
    inbox.after_reply(conversation, officer)
    audit("EXECUTE", conversation, "代殿回复" if is_hall_less_admin(officer) else "殿司回复", actor=officer,
          request=request)
    return event_id


# ── 收件箱:谁最后说话 ───────────────────────────────────────────────────

SOUL, HALL = "soul", "hall"


def reconcile_inbox(conversation, timeline, service_user):
    """按 Synapse 的时间线(新的在前)重写 `last_from`,把 `last_soul_message_at` / `last_message_at`
    只往后推。

    `last_from` 取时间线**最新一封**的发送者,是覆盖不是取大:谁最后说话由 Synapse 的顺序定,
    不由我们哪一处先写到。时刻只往后推(`max`):时间线只有最近 N 封,而且时刻来自 Synapse 的钟,
    不能拿它把我们自己记下的更晚时刻改早。时间线为空(没有消息,或 N 封全是别的事件类型)不动。
    """
    if not timeline:
        return
    newest = timeline[0]
    last_from = HALL if newest["sender"] == service_user else SOUL
    fields = {}
    if conversation.last_from != last_from:
        fields["last_from"] = last_from
    stamp = datetime.fromtimestamp(newest["timestamp"] / 1000, tz=UTC)
    if conversation.last_message_at is None or stamp > conversation.last_message_at:
        fields["last_message_at"] = stamp
    soul_ts = next((m["timestamp"] for m in timeline if m["sender"] != service_user), None)
    if soul_ts is not None:
        soul_at = datetime.fromtimestamp(soul_ts / 1000, tz=UTC)
        if conversation.last_soul_message_at is None or soul_at > conversation.last_soul_message_at:
            fields["last_soul_message_at"] = soul_at
            inbox.unarchive_for_letter(conversation, soul_at)
    if fields:
        for name, value in fields.items():
            setattr(conversation, name, value)
        Conversation.objects.filter(pk=conversation.pk).update(**fields)
        if "last_soul_message_at" in fields:
            inbox.push_to_assignee(conversation)  # 绕过后端直接在 Matrix 里写的来信,在这里才被看见


def record_inbox_event(conversation, *, client=None):
    """Synapse 回调了一封收件箱里的新消息(`notify_new_message`)。

    这是「灵魂绕过后端、直接在 Matrix 里写」的那一封**唯一**被我们看见的地方:灵魂在收件箱房间里
    是 50 级,能直接发;App 走后端,但别的 Matrix 客户端不必。所以这里问 Synapse 一次最新的几封,
    而不是信回调里的 sender —— 回调在后台进程里跑、可能晚到,晚到的一封灵魂来信不能盖掉
    它之后已经发出的殿司回复。

    问不到(Synapse 此刻不可达)只记日志:下一次回调或官员打开线程时补。
    """
    try:
        client = client or get_client()
        reconcile_inbox(conversation, client.recent_messages(conversation.room_id, limit=INBOX_PEEK),
                        client.service_user)
    except MatrixError as exc:
        logger.warning("chat: 收件箱回调时读时间线失败 room=%s: %s(下次补)", conversation.room_id, exc)


#: 回调时读最新几封。不是 1:`/messages` 的 limit 按**事件**数,过滤掉非 `m.room.message` 之后
#: 可能一封不剩。
INBOX_PEEK = 10


def reconcile_all_inboxes(client):
    """每一个殿司收件箱会话按 Synapse 时间线对一遍(`reconcile_inbox`)。幂等。

    `manage.py reconcile_inbox` 与定时任务 `chat.reconcile_inbox` 共用。读不到的房间不中断其余的,
    收进 `failed`(房间 id → 错误),由调用方决定算不算失败。"""
    done, failed = 0, {}
    for conversation in Conversation.objects.filter(kind=ConversationKind.OFFICER_INBOX).iterator():
        try:
            reconcile_inbox(conversation, client.recent_messages(conversation.room_id, limit=INBOX_PEEK),
                            client.service_user)
            done += 1
        except MatrixError as exc:
            failed[conversation.room_id] = str(exc)
    return done, failed
