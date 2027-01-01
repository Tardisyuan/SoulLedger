"""灵魂朋友圈:身份、可见性与写路径的唯一出处。

用户决定(2026-09-17):

* **本文明 + 关注。** 灵魂只看得见、搜得到、关注得了**同一文明(当前所在租户)**的灵魂。
  帖子沿用四档可见性,但「公开」对灵魂也只到本文明为止 —— 所以 PUBLIC 与 TENANT 在这里
  是同一个答案。官员不出现在灵魂的朋友圈里,灵魂也不出现在官员的社交接口里
  (`apps/social/visibility.py::visible_posts` 排除 SOUL 作者)。
* **先发后审 + 举报。** 发出即可见;命中本文明敏感词的内容写成 PENDING,审核通过前
  除作者本人外不可见。禁言期间不能发帖、评论、表态、关注、改名,可以删自己的内容、举报(2027-01-01)。

**「当前所在文明」读 `Soul.tenant`。** 灵魂账号表不存 tenant 列(apps/soul_accounts/models.py
文首),而并行分支 feat/dispatch-residence 引入的暂居让 `Soul.tenant` 表示「当前所在」、
`Soul.home_tenant` 表示「原属」—— 所以暂居的灵魂按所在文明算,本模块在那条分支合并前后
都不用改。`User.tenant` 不读:它是开号那一刻的快照,灵魂被转移后会过期。

**社交内容随账号(每一世一个 User)。** 前世账号的帖子、评论、关注都留着,归前世那个 User;
前世账号登录不了(`SoulJWTAuthentication` 对 retired 账号 401),所以它的内容天然只读。
新一世的账号从零开始:没有帖子、不关注任何人、不继承禁言。前世帖子对本文明其他灵魂仍按
可见性规则可见 —— **但仅当那个灵魂仍在这个文明**:见 `visible_posts_for_soul` 的作者条件。

**可见性只有一处。** 每一个列表、详情、写路径的「目标是否存在」都经
`visible_posts_for_soul` / `visible_comments_for_soul`;不可见与不存在答同一个 404。
"""
import re
import unicodedata
from dataclasses import dataclass

from django.core.cache import cache
from django.db import transaction
from django.db.models import Count, OuterRef, Prefetch, Q, Subquery
from django.db.models.functions import Coalesce
from django.utils import timezone

from apps.actors.models import Actor, resolve_actor_by_any_name
from apps.authentication.models import User
from apps.core.cache import count_in_window
from apps.core.problems import Refusal
from apps.core.tenant import SOUL_ROLE
from apps.social import interactions
from apps.social.models import (
    DELETED_BY_POST_AUTHOR,
    Comment,
    Follow,
    ModerationStatus,
    Post,
    PostMedia,
    Reaction,
    ReactionType,
    SocialMute,
    Visibility,
)
from apps.social.services import CommentService, FollowService, PostService, ReactionService
from apps.souls.models import Soul


class SocialError(Refusal):
    """业务拒绝。`code` 给 App 分支用,`status` 给视图选状态码。"""

    status = 409


def _not_found():
    return SocialError("对象不存在。", "not_found", 404)


# ── 身份(聊天代理 feat/soul-chat 也用这几条)───────────────────────────────


def _account(user):
    if user is None or getattr(user, "role", None) != SOUL_ROLE:
        return None
    return getattr(user, "soul_account", None)


def civilization_of(user):
    """灵魂用户**当前所在**的文明(`Tenant`)。非灵魂、没有账号时为 None。

    前世(已停用)账号也返回其灵魂当前所在文明 —— 读内容时要用;能不能**写**看 `is_current_soul`。
    """
    account = _account(user)
    return account.soul.tenant if account is not None else None


def is_current_soul(user) -> bool:
    """这个 User 是某个灵魂**本世**、未停用的账号。前世账号、官员、匿名都是 False。"""
    account = _account(user)
    return account is not None and account.retired_at is None and user.is_active


def same_civilization(user_a, user_b) -> bool:
    """两个 User 都是本世灵魂账号,且此刻在同一文明。任一方是官员或前世账号即 False。"""
    if not (is_current_soul(user_a) and is_current_soul(user_b)):
        return False
    return account_tenant_id(user_a) == account_tenant_id(user_b)


def account_tenant_id(user):
    return _account(user).soul.tenant_id


def is_following(follower, target) -> bool:
    """`follower` 关注着 `target`,且两人此刻同文明。关注边按**所在文明**记(Follow.tenant):
    灵魂换了文明,旧文明里的关注边不再算数。"""
    if not same_civilization(follower, target):
        return False
    return Follow.objects.filter(
        follower=follower, following=target, tenant_id=account_tenant_id(follower)
    ).exists()


def souls_in(tenant, *, include_retired=False):
    """此刻在 `tenant` 的灵魂账号(User 查询集),按控制库上的 `SoulAccount.soul_tenant`(不 join 灵魂表,它在分库)。默认只要本世账号 —— 搜索、关注都只针对活人账号。
    回收站里的灵魂不在其中(4-S3):与它的账号暂停使用是同一件事,恢复后原样回来。"""
    qs = User.objects.filter(role=SOUL_ROLE, soul_account__soul_tenant=tenant).exclude(
        soul_account__soul_id__in=recycled_soul_ids(tenant))
    if not include_retired:
        qs = qs.filter(soul_account__retired_at__isnull=True, is_active=True)
    return qs


def recycled_soul_ids(tenant) -> list:
    """此刻在 `tenant`、躺在回收站里的灵魂。灵魂在分库、账号在控制库:给 id,不给子查询。"""
    return list(Soul.all_objects.filter(tenant=tenant, is_deleted=True).values_list("pk", flat=True))


def active_mute(user):
    """生效中的禁言,没有则 None。"""
    return (
        SocialMute.objects.filter(user=user, lifted_at__isnull=True, until__gt=timezone.now())
        .order_by("-until")
        .first()
    )


# ── 可见性 ──────────────────────────────────────────────────────────────


def visible_posts_for_soul(viewer, queryset=None):
    """`viewer` 看得见的帖子。失败即空:非灵魂、没有文明,一律 `none()`。

    五个条件,每个都有变异测试(tests/test_soul_social_visibility.py):
    1. 帖子属于 viewer 所在文明(`tenant`);
    2. 作者是灵魂,且**此刻**也在这个文明 —— 官员的帖子、迁出本文明的灵魂的旧帖子、回收站里的灵魂的帖子都不在;
    3. 已发布,或作者是 viewer 本人(本人看得见自己待审 / 被隐藏的内容,带状态提示);
    4. 四档可见性:PUBLIC 与 TENANT 同义(本文明)、FOLLOWERS 要求 viewer 关注作者、PRIVATE 只本人;
    5. 未删除(软删除由默认 manager 过滤)。
    """
    qs = Post.objects.all() if queryset is None else queryset
    tenant = civilization_of(viewer)
    if tenant is None:
        return qs.none()
    # Follow edges are on the shard, posts on control: ids, never a subquery (it found no edge sharded).
    following = list(Follow.objects.filter(follower=viewer, tenant=tenant).values_list("following_id", flat=True))
    return qs.filter(
        tenant=tenant,
        author__role=SOUL_ROLE,
        author__soul_account__soul_tenant=tenant,
    ).exclude(author__soul_account__soul_id__in=recycled_soul_ids(tenant)).filter(
        Q(moderation_status=ModerationStatus.PUBLISHED) | Q(author=viewer)
    ).filter(
        Q(visibility__in=[Visibility.PUBLIC, Visibility.TENANT])
        | Q(author=viewer)
        | Q(visibility=Visibility.FOLLOWERS, author_id__in=following)
    )


def visible_comments_for_soul(viewer, queryset=None):
    """评论继承帖子的可见性,再叠加自己的审核状态与作者文明条件。"""
    qs = Comment.objects.all() if queryset is None else queryset
    tenant = civilization_of(viewer)
    if tenant is None:
        return qs.none()
    return qs.filter(
        post__in=visible_posts_for_soul(viewer),
        author__role=SOUL_ROLE,
        author__soul_account__soul_tenant=tenant,
    ).exclude(author__soul_account__soul_id__in=recycled_soul_ids(tenant)).filter(
        Q(moderation_status=ModerationStatus.PUBLISHED) | Q(author=viewer))


def listed_comments_for_soul(viewer, post_id):
    """一条帖子下的评论列表:看得见的,加上 `viewer` 自己被帖主删掉的那些(只留一个占位,正文不再给出)。"""
    return visible_comments_for_soul(viewer, Comment.all_objects.filter(post_id=post_id).filter(
        Q(is_deleted=False) | Q(author=viewer, delete_reason=DELETED_BY_POST_AUTHOR)))


def _count_of(model, **where):
    """每条帖子一个子查询,不是 join + GROUP BY:join 要先把整个动态流的帖子 × 评论 × 表态聚合完才能取第一页
    (2026-12-31 压测:0.7 秒),子查询只为取出的那一页算,`count()` 也不带上它。"""
    rows = model.objects.filter(post=OuterRef("pk"), is_deleted=False, **where)
    return Coalesce(Subquery(rows.order_by().values("post").annotate(n=Count("pk")).values("n")), 0)


def visible_reaction_count():
    return _count_of(Reaction)


def reaction_kind_counts():
    """每种表态各自的数(未删除的),注解名 `reactions_<type>` —— `SoulReactionCountsSerializer` 读它。
    灵魂端的帖子列表与官员审核后台共用。"""
    return {f"reactions_{kind.lower()}": _count_of(Reaction, reaction_type=kind) for kind in ReactionType.values}


def comment_count_in(status):
    """某个审核状态下、未删除的评论数。三个读者(已发布 / 待审 / 已隐藏)共用这一处口径。"""
    return _count_of(Comment, moderation_status=status)


def visible_comment_count():
    """已发布、未删除的评论数 —— 待审 / 隐藏的评论不能经计数泄露存在。灵魂端、官员端、审核后台
    读的是同一个数(存储的 `Post.comment_count` 不随审核状态变,不再有读者)。"""
    return comment_count_in(ModerationStatus.PUBLISHED)


def moderation_comment_counts():
    """审核后台独有的两个数:待审与已隐藏的评论,注解名 `pending_comment_count` / `hidden_comment_count`。
    只有审核后台注解它们 —— 灵魂端和官员端的列表看不到待审 / 已隐藏的数。"""
    return {
        "pending_comment_count": comment_count_in(ModerationStatus.PENDING),
        "hidden_comment_count": comment_count_in(ModerationStatus.HIDDEN),
    }


def annotate_posts_for(viewer, qs):
    """列表要的计数(总数与五种各自的数)与「我的表态」。计数只数已发布、未删除的评论 —— 待审评论不能经计数泄露存在。

    ponytail: 每条帖子七个子查询,各走 `post` 上的索引;一条帖子几万个表态时改为维护专用计数列。
    """
    return qs.select_related("author").prefetch_related(
        # 图片随帖子一次取出(每页一条查询),`PostMedia.objects` 已排除软删除的。
        Prefetch("media", queryset=PostMedia.objects.order_by("position"), to_attr="live_media"),
    ).annotate(
        visible_comment_count=visible_comment_count(),
        visible_reaction_count=visible_reaction_count(),
        **reaction_kind_counts(),
        my_reaction=my_reaction_of(viewer),
    )


def my_reaction_of(viewer, target="post"):
    """「我的表态」:`viewer` 在这条帖子(`target="post"`)或评论(`"comment"`)上的表态,没有为 None。
    每页一个子查询,不随条数增长;与表态列表分不分页无关。灵魂端与官员端共用。"""
    return Subquery(
        Reaction.objects.filter(**{target: OuterRef("pk")}, user=viewer).values("reaction_type")[:1]
    )


# ── 写路径 ──────────────────────────────────────────────────────────────


def ensure_can_write(user, *, while_muted=False):
    """所有写操作的唯一闸门:本世账号、未被禁言。禁言期间不能发帖、评论、表态、关注 / 取关、改名、传图;
    `while_muted` 的几个动作照旧可以(用户 2027-01-01,4-D10):删自己的帖子与评论、删自己帖下的评论、举报。"""
    if not is_current_soul(user):
        raise SocialError("账号已停用,朋友圈只读。", "account_retired", 403)
    mute = None if while_muted else active_mute(user)
    if mute is not None:
        raise SocialError("你已被禁言,期间不能发帖、评论、表态、关注或改名。", "muted", 403, muted_until=mute.until)
    return civilization_of(user)


def publish_event(event_type, tenant, user_ids, payload):
    """提交后发事件。payload 只放 id,不放内容:租户 webhook(`WebhookConfig.events` 为空时
    订阅全部)也会收到它。推送由 feat/soul-push 订阅 domain="social" 接。"""
    from apps.events.event_bus import event_bus

    user_ids = [uid for uid in user_ids if uid is not None]
    if not user_ids:
        return
    transaction.on_commit(lambda: event_bus.publish(
        event_type=event_type, payload=payload, domain="social",
        tenant_code=tenant.code, user_ids=user_ids,
    ))


def _screen(tenant, content):
    """敏感词的三种动作(送审 / 隐藏 / 替换)都在 `moderation.screen_content` 里定;这里只负责
    把结果写进同一次 INSERT,并在同一事务里计命中。"""
    from apps.social.moderation import screen_content

    return screen_content(tenant, content)


def create_post(author, content, visibility, media=()):
    """`media`:先经 `POST /me/social/media/` 传好的图片 id,按显示顺序(apps/social/media.py)。
    文字与图片至少有一样;图片挂不上,帖子也不建。"""
    from apps.social import media as post_media

    tenant = ensure_can_write(author)
    if not (content or "").strip() and not media:
        raise SocialError("帖子要有文字或图片。", "empty_post", 400)
    screening = _screen(tenant, content)
    with transaction.atomic():
        post = Post.objects.create(
            author=author, content=screening.content, visibility=visibility, tenant=tenant,
            moderation_status=screening.status, **screening.moderation_fields,
        )
        post_media.attach(post, author, media)
        PostService.increment_post_count(author.pk)
        _record_hits(screening)
    post.screening_outcome = screening.outcome
    return post


def _record_hits(screening):
    from apps.social.moderation import record_hits

    if screening.hit_ids:
        record_hits(screening.hit_ids)


def delete_own_post(user, post_id):
    ensure_can_write(user, while_muted=True)
    post = visible_posts_for_soul(user).filter(pk=post_id).first()
    if post is None:
        raise _not_found()
    if post.author_id != user.pk:
        raise SocialError("只能删除自己的帖子。", "not_author", 403)
    from apps.core.recycle_bin import cascade_soft_delete

    # 作者自己删也进回收站(2026-11-12,F-SOC-15):图片同一个 cascade 软删,恢复时一起回来,
    # 彻底删除(30 天后)才真删行与文件。
    with transaction.atomic():
        cascade_soft_delete(post, post.media.filter(is_deleted=False), user=user, reason="author")


def _ensure_not_sealed(post):
    """前世账号的帖子封存只读(2026-09-24 用户决定):不能再表态、评论。读与举报照旧。"""
    if not is_current_soul(post.author):
        raise SocialError("这一世已止,帖子封存只读。", "post_sealed", 409)


def create_comment(author, post_id, content, parent_id=None):
    tenant = ensure_can_write(author)
    post = visible_posts_for_soul(author).filter(pk=post_id, moderation_status=ModerationStatus.PUBLISHED).first()
    if post is None:
        raise _not_found()
    _ensure_not_sealed(post)
    parent = None
    if parent_id is not None:
        parent = visible_comments_for_soul(author).filter(
            pk=parent_id, post=post, moderation_status=ModerationStatus.PUBLISHED
        ).first()
        if parent is None:
            raise SocialError("回复的评论不存在。", "parent_not_found", 400)
    screening = _screen(tenant, content)
    with transaction.atomic():
        comment = CommentService.create_comment(
            author=author, post=post, content=screening.content, parent=parent, tenant=tenant,
            moderation_status=screening.status, **screening.moderation_fields,
        )
        _record_hits(screening)
        if screening.status == ModerationStatus.PUBLISHED:
            recipients = {post.author_id, parent.author_id if parent else None} - {author.pk}
            publish_event("SOCIAL_COMMENTED", tenant, sorted(r for r in recipients if r),
                     {"post_id": str(post.pk), "comment_id": str(comment.pk), "actor_user_id": author.pk})
            interactions.record_comment(comment)
    comment.screening_outcome = screening.outcome
    return comment


def delete_comment(user, comment_id):
    """自己的评论,或自己帖下任何人的评论(用户 2027-01-01,4-D11)。后者留下是谁删的,评论者看到占位。"""
    ensure_can_write(user, while_muted=True)
    comment = visible_comments_for_soul(user).filter(pk=comment_id).select_related("post").first()
    if comment is None:
        raise _not_found()
    if comment.author_id == user.pk:
        CommentService.delete_comment(comment)
    elif comment.post.author_id == user.pk:
        CommentService.delete_comment(comment, by=user, reason=DELETED_BY_POST_AUTHOR)
    else:
        raise SocialError("只能删除自己的评论,或自己帖子下的评论。", "not_author", 403)


@dataclass
class ReactionState:
    reacted: bool
    reaction_type: str | None


def toggle_reaction(user, post_id, reaction_type):
    """每人每帖一条表态:同一类型再点一次是取消,换类型是改。返回表态后的状态。

    **长明灯点了就锁死**(2026-09-24 用户决定):已有 ETERNAL_LIGHT 时,再点它(取消)
    或换成别的都拒绝 —— 在这里拒,不靠 App 藏入口。锁帖子行,让同一帖子上的表态串行:
    否则两个并发请求都读到「还没有表态」,后一个会把刚点的长明灯改掉。
    """
    tenant = ensure_can_write(user)
    post = visible_posts_for_soul(user).filter(pk=post_id, moderation_status=ModerationStatus.PUBLISHED).first()
    if post is None:
        raise _not_found()
    _ensure_not_sealed(post)
    with transaction.atomic():
        Post.objects.select_for_update().filter(pk=post.pk).exists()
        before = Reaction.objects.filter(user=user, post=post).first()
        if before is not None and before.reaction_type == ReactionType.ETERNAL_LIGHT:
            raise SocialError("长明灯已点,不可取消或更改。", "eternal_light_locked", 409)
        ReactionService.add_reaction(user=user, reaction_type=reaction_type, post=post, tenant=tenant)
        if before is None or before.reaction_type != reaction_type:
            interactions.record_reaction(user, post, reaction_type)
    if before is not None and before.reaction_type == reaction_type:
        return ReactionState(False, None)
    return ReactionState(True, reaction_type)


def follow(user, target_id):
    """只能关注**此刻同文明的本世灵魂账号**。跨文明、官员、前世账号、不存在 —— 一律同一个 404,
    不给「这个 id 在别的文明存在」留探测口。"""
    tenant = ensure_can_write(user)
    target = souls_in(tenant).exclude(pk=user.pk).filter(pk=target_id).first()
    if target is None:
        raise _not_found()
    with transaction.atomic():
        _, created = FollowService.follow(user, target, tenant)
        if created:
            publish_event("SOCIAL_FOLLOWED", tenant, [target.pk], {"follower_user_id": user.pk})
            interactions.record_follow(user, target, tenant)
    return target


def unfollow(user, target_id):
    tenant = ensure_can_write(user)
    target = souls_in(tenant, include_retired=True).filter(pk=target_id).first()
    if target is None:
        raise _not_found()
    FollowService.unfollow(user, target, tenant)
    return target


DISPLAY_NAME_MIN = 2
DISPLAY_NAME_MAX = 20
#: 一天内最多改几次名。
RENAMES_PER_DAY = 3
#: 书信与审核里殿方的称呼:灵魂叫这个就能冒充殿方(4-M6)。中文按包含算,英文按整词算。
_OFFICE_TITLES = re.compile(
    r"殿司|殿方|殿主|判官|管理员|审核员|审判官|官方|官员|客服|城隍|土地公|土地爷|阎王|阎罗|府君|鬼差|系统|通知|公告"
    r"|\b(?:admin|administrator|moderator|official|officer|judge|soulledger|system|support|staff)\b", re.IGNORECASE)


_CJK = "\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\U00020000-\U0003ffff"
_INVISIBLE = "\u00ad\u200b-\u200f\u2060\ufeff"
#: 两个汉字之间用来隔字的符号。逗号、句号、问号、引号、括号、波浪号这些本来就用来断句,不在里面。
_SPACERS = r"\s._*\-·•・‧/\\|+=#@&^%$．＿＊－／｜＋＝＃＠＆＾" + _INVISIBLE
#: 句点后有空白、两个以上的句点或短横是断句(「劫. 狱」「劫...狱」),不跳。
#: ponytail: 拿断句的标点隔字(「劫,狱」)不管:去掉它会让「抢劫,狱中」命中「劫狱」。
_SKIPPED = re.compile(
    f"(?<=[{_CJK}])(?!\\s*(?:\\.[.\\s]|--))[{_SPACERS}]+(?=[{_CJK}])|[{_INVISIBLE}]+")
#: 名字里没有断句这回事:两个汉字之间不是字的都跳过。
_SKIPPED_IN_A_NAME = re.compile(f"(?<=[{_CJK}])[\\W_]+(?=[{_CJK}])|[{_INVISIBLE}]+")


def squeeze(text, *, name=False) -> tuple[str, list[int]]:
    """比对用的小写形,与它每个字符在原文里的位置:跳过夹在汉字之间隔字的符号与空白、任何位置的零宽字符(4-S5、4-M6)。
    敏感词的词与正文、显示名(`name`)都过这一道。拉丁字母之间的照算 —— 去掉它会让「has sins」命中里面拼出来的词。"""
    skipped = {i for m in (_SKIPPED_IN_A_NAME if name else _SKIPPED).finditer(text) for i in range(*m.span())}
    pairs = [(low, i) for i, ch in enumerate(text) if i not in skipped for low in ch.lower()]
    return "".join(low for low, _ in pairs), [i for _, i in pairs]


def clean_display_name(raw) -> str:
    """NFKC(全角冒充半角)+ 去掉控制符与不可见的格式符(U+202E 这类反向符、零宽字符)+ 收拢空白。"""
    text = unicodedata.normalize("NFKC", raw or "")
    return " ".join("".join(c for c in text if c.isspace() or unicodedata.category(c) not in ("Cc", "Cf")).split())


def _names_an_official(tenant, name) -> bool:
    """`name` 是官职、本殿的殿名、本殿名册上的神祇,或本殿官员的显示名。标点与空白不算字:「殿.司」就是「殿司」。"""
    bare, _ = squeeze(name, name=True)
    letters = re.sub(r"[\W_]+", "", name)
    return bool(
        any(_OFFICE_TITLES.search(n) for n in (name, bare, letters))
        or letters.lower() in {re.sub(r"[\W_]+", "", n).lower() for n in [tenant.display_name, *tenant.hall_names.values()] if n}
        or any(resolve_actor_by_any_name(Actor.objects.filter(tenant=tenant), n) for n in {name, bare, letters} if n)
        or User.objects.exclude(role=SOUL_ROLE).filter(tenant=tenant).filter(
            Q(display_name__iexact=name) | Q(display_name__iexact=letters)).exclude(display_name="").exists()
    )


def rename(user, display_name):
    """改朋友圈显示名(2026-09-24 用户决定)。显示名是 `User.display_name` 本身 —— 名片、
    搜索、主页读的都是它,所以没有第二份。

    * 敏感词**直接拒**,不走「先发后审」:名字出现在别人的每一条动态流里,
      不存在「审核通过前只有本人看得见」的名字。
    * 同文明另一个本世灵魂已经叫这个名字(不分大小写)→ 拒:防冒名。前世账号不占名。
    * 官职、殿名、本殿神祇与官员的名字 → 拒(4-M6);自己登记的本名总是可以用。
    * 一天最多改 `RENAMES_PER_DAY` 次。
    """
    tenant = ensure_can_write(user)
    name = clean_display_name(display_name)
    if not DISPLAY_NAME_MIN <= len(name) <= DISPLAY_NAME_MAX:
        raise SocialError("显示名要 2 到 20 个字。", "display_name_length", 400)
    from apps.social.moderation import hits_sensitive_word

    if hits_sensitive_word(tenant, name, squeeze(name, name=True)[0]):
        raise SocialError("显示名含有不允许的词。", "display_name_sensitive", 400)
    if souls_in(tenant).exclude(pk=user.pk).filter(display_name__iexact=name).exists():
        raise SocialError("本文明已有灵魂叫这个名字。", "display_name_taken", 409)
    if name != user.soul_account.soul.name and _names_an_official(tenant, name):
        raise SocialError("这个名字是殿方或神祇的称呼,不能用。", "display_name_reserved", 400)
    if name == user.display_name:
        return user
    limit_key = f"social:renames:{user.pk}"
    if cache.get(limit_key, 0) >= RENAMES_PER_DAY:
        raise SocialError(f"一天最多改 {RENAMES_PER_DAY} 次显示名,请明天再改。", "rename_limit", 429)
    user.display_name = name
    user.save(update_fields=["display_name"])
    count_in_window(cache, limit_key, 24 * 3600, sliding=False)
    return user
