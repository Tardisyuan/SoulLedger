"""灵魂朋友圈接口:`/api/v1/me/social/`。

每个视图继承 `SoulAPIView`(apps/soul_accounts/me_views.py):只认灵魂令牌(官员令牌 403)、
只认本世未停用账号、首登改密前一律拒绝。`tests/test_soul_auth_boundary.py::
test_every_me_route_is_a_soul_api_view` 走真实 URLconf 钉住这一点 —— 所以这里不重复声明
认证类,继承就是那道分界。

所有查询都从 `request.user` 出发,URL 里不接受任何灵魂 id;**能看见什么由
`apps/social/soul_circle.py` 一处决定**,本模块只负责把它接成 HTTP。
"""
from django.core.cache import cache
from django.db.models import Q
from drf_spectacular.utils import OpenApiParameter, extend_schema
from rest_framework import serializers
from rest_framework.parsers import MultiPartParser
from rest_framework.response import Response

from apps.core import bigrams
from apps.core.pagination import CappedCountPagination, TotalOrderPagination
from apps.social import interactions
from apps.social import media as post_media
from apps.social import moderation as mod
from apps.social import soul_circle as circle
from apps.social.models import Comment, Follow, Post, ReportTargetType
from apps.social.soul_serializers import (
    SoulCardSerializer,
    SoulCommentCreateSerializer,
    SoulCommentSerializer,
    SoulDisplayNameRequestSerializer,
    SoulFollowStateSerializer,
    SoulInteractionSerializer,
    SoulPostCreateSerializer,
    SoulPostMediaUploadSerializer,
    SoulPostSerializer,
    SoulProfileSerializer,
    SoulReactionRequestSerializer,
    SoulReactionStateSerializer,
    SoulRelationCardSerializer,
    SoulReportRequestSerializer,
    SoulReportResultSerializer,
    SoulSearchResultSerializer,
    SoulSocialErrorSerializer,
    SoulSocialStatusSerializer,
)
from apps.soul_accounts.me_views import SoulAPIView
from apps.souls.models import SoulState

SEARCH_LIMIT = 20

# App 发帖 / 评论带的事务号:丢了响应的重发回第一次那条。与书信(`MeChatMessagesView`)同一个办法。
# ponytail: 同一个号的两个请求**同时**到达仍可能各发一条;App 同一条不并发送。
TXN_TTL_SECONDS = 7 * 24 * 3600


def _txn_key(kind, user, txn_id):
    return f"social:txn:{kind}:{user.pk}:{txn_id}" if txn_id else None


def _page(child, name):
    """DRF 分页信封的显式声明。

    这些视图是 APIView 而不是 ViewSet,`PageNumberPagination` 的信封不会被
    drf-spectacular 自动推出来 —— 不写一份,schema 就会说这个端点返回一个裸数组,
    而它返回的是 `{count, next, previous, results}`。schema 门禁要求 0 warning/0 error,
    但一个**说错了形状**的 schema 是绿的:`test_e2e_fixtures_match_the_serializers`
    正是为这种「契约与实现不一致而没有人报红」的形状存在的。
    """
    return type(
        name,
        (serializers.Serializer,),
        {
            "count": serializers.IntegerField(),
            "next": serializers.CharField(allow_null=True),
            "previous": serializers.CharField(allow_null=True),
            "results": child(many=True),
        },
    )


PaginatedSoulPosts = _page(SoulPostSerializer, "PaginatedSoulPosts")
PaginatedSoulComments = _page(SoulCommentSerializer, "PaginatedSoulComments")
PaginatedSoulCards = _page(SoulRelationCardSerializer, "PaginatedSoulCards")
PaginatedSoulInteractions = _page(SoulInteractionSerializer, "PaginatedSoulInteractions")

ERRORS = {403: SoulSocialErrorSerializer, 404: SoulSocialErrorSerializer, 409: SoulSocialErrorSerializer}
BAD_REQUEST = {400: SoulSocialErrorSerializer}


class SoulSocialView(SoulAPIView):
    """本模块的公共外壳:把 `SocialError` 答成 `{detail, code}` + 它自己的状态码。

    DRF 的 `handle_exception` 只认 `APIException`,而服务层刻意不 import DRF ——
    聊天代理(feat/soul-chat)也要 import `soul_circle`。于是在边界上翻译一次。
    """

    closed_while_lost = True

    # (The docstring is the OpenAPI description of every soul-social operation; kept as it was. The translation is
    # now the global handler's: `SocialError` is an `apps.core.problems.Refusal`.)

    def paginate(self, queryset, serializer_class):
        paginator = CappedCountPagination()  # a hall's feed only grows; the app reads `next`, nobody reads the total
        page = paginator.paginate_queryset(queryset, self.request, view=self)
        data = serializer_class(page, many=True, context={"viewer": self.request.user}).data
        return paginator.get_paginated_response(data)


# ── 状态 ─────────────────────────────────────────────────────────────────


class MeSocialStatusView(SoulSocialView):
    """App 进朋友圈第一件事问这里:能不能写、禁言到什么时候、今天还能举报几次。"""

    @extend_schema(responses={200: SoulSocialStatusSerializer, **ERRORS})
    def get(self, request):
        mute = circle.active_mute(request.user)
        return Response(
            SoulSocialStatusSerializer(
                {
                    "user_id": request.user.pk,
                    "can_write": mute is None and circle.is_current_soul(request.user)
                    and self.account.soul.current_state != SoulState.LOST,
                    "muted_until": mute.until if mute else None,
                    "muted_reason": mute.reason if mute else "",
                    "reports_remaining": mod.reports_remaining(request.user),
                    "unread_interactions": interactions.unread_count(request.user),
                }
            ).data
        )


# ── 互动消息(第四十批 S-a)────────────────────────────────────────────────


class MeSocialInteractionsView(SoulSocialView):
    """别人评论 / 回复 / 表态 / 点长明灯 / 关注我的记录,新的在前,只给保留窗口(90 天)内的。
    只读:标已读是 `read/` 那一个动作 —— App 打开这一页就调它,未读点留到离开为止(列表是打开时取的)。"""

    @extend_schema(operation_id="v1_me_social_interactions", responses={200: PaginatedSoulInteractions, **ERRORS})
    def get(self, request):
        return self.paginate(interactions.inbox(request.user), SoulInteractionSerializer)


class MeSocialInteractionsReadView(SoulSocialView):
    closed_while_lost = False  # 标记已读只是看

    @extend_schema(operation_id="v1_me_social_interactions_read", request=None, responses={204: None, **ERRORS})
    def post(self, request):
        """全部标已读。禁言期间也可以:读的是自己的收件箱,不写朋友圈。"""
        interactions.mark_all_read(request.user)
        return Response(status=204)


# ── 动态流与帖子 ──────────────────────────────────────────────────────────


class MeSocialFeedView(SoulSocialView):
    """本文明 + 关注。四档可见性已经把「关注」算进去了(FOLLOWERS 档只对关注者可见),
    所以动态流就是 `visible_posts_for_soul` 本身,按时间倒序。

    `?author=<user_id>` 是同一个查询加一个作者过滤 —— 个人主页的帖子列表用它,
    不另开一条可见性路径。`?following=true` 同理,只留自己和此刻关注着的人的帖子
    (App「关注」子页)。
    """

    @extend_schema(
        parameters=[
            OpenApiParameter("author", int, description="只看这个灵魂的帖子(user_id)。"),
            OpenApiParameter("following", bool, description="true:只看自己和我关注的人的帖子。"),
        ],
        responses={200: PaginatedSoulPosts, **ERRORS},
    )
    def get(self, request):
        qs = circle.visible_posts_for_soul(request.user)
        author = request.query_params.get("author")
        if author:
            qs = qs.filter(author_id=author)
        if request.query_params.get("following") == "true":
            followed = Follow.objects.filter(follower=request.user, tenant=circle.civilization_of(request.user))
            # Posts are read on control, Follow edges on the shard: ids, never a subquery (it found no edge sharded).
            qs = qs.filter(Q(author=request.user) | Q(author_id__in=list(followed.values_list("following_id", flat=True))))
        return self.paginate(circle.annotate_posts_for(request.user, qs).order_by("-create_time"), SoulPostSerializer)

    @extend_schema(request=SoulPostCreateSerializer, responses={201: SoulPostSerializer, **BAD_REQUEST, **ERRORS})
    def post(self, request):
        body = SoulPostCreateSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        data = dict(body.validated_data)
        txn_key = _txn_key("post", request.user, data.pop("txn_id", None))
        if txn_key and (hit := cache.get(txn_key)):
            # 丢了响应的重发:回第一次那条(还在的话),不再发。
            post = Post.objects.filter(pk=hit["id"], author=request.user, is_deleted=False).first()
            if post is not None:
                post.screening_outcome = hit["screening"]
                return Response(self._one(post), status=201)
        post = circle.create_post(request.user, **data)
        if txn_key:
            cache.set(txn_key, {"id": str(post.pk), "screening": getattr(post, "screening_outcome", None)}, TXN_TTL_SECONDS)
        return Response(self._one(post), status=201)

    def _one(self, post):
        row = circle.annotate_posts_for(self.request.user, Post.objects.filter(pk=post.pk)).first()
        row.screening_outcome = getattr(post, "screening_outcome", None)
        return SoulPostSerializer(row, context={"viewer": self.request.user}).data


class MeSocialMediaView(SoulSocialView):
    """先传后发的第一步:一张图一个请求(App 逐张显示进度、失败的单独重试)。

    校验与头像同一个函数(`images.reencode`):按魔数认 PNG / JPEG / WebP,5 MB 上限,
    解码后重编码、去掉 EXIF(含 GPS)。拒绝时 400,`code` 是 not_an_image / too_large /
    too_many_pixels;未发出的图超过上限时 409 `too_many_pending`。
    """

    parser_classes = [MultiPartParser]

    # 请求体手写而不是取自一个 FileField 序列化器:spectacular 在没开 COMPONENT_SPLIT_REQUEST
    # 时把请求里的 FileField 画成 `format: uri`(头像接口同一个理由,apps/social/views.py)。
    @extend_schema(
        operation_id="v1_me_social_media_upload",
        request={"multipart/form-data": {
            "type": "object",
            "properties": {"file": {"type": "string", "format": "binary"}},
            "required": ["file"],
        }},
        responses={201: SoulPostMediaUploadSerializer, **BAD_REQUEST, **ERRORS},
    )
    def post(self, request):
        upload = request.FILES.get("file")
        if upload is None:
            raise circle.SocialError("缺少图片文件。", "file_required", 400)
        media = post_media.upload(request.user, upload)
        row = post_media.describe([media], request.user)[0]
        return Response(
            SoulPostMediaUploadSerializer(
                {**row, "byte_size": media.byte_size, "content_type": media.content_type}
            ).data,
            status=201,
        )


class MeSocialMediaItemView(SoulSocialView):
    @extend_schema(operation_id="v1_me_social_media_delete", responses={204: None, **ERRORS})
    def delete(self, request, media_id):
        """移除一张还没发出去的图(行与文件真删)。已经挂到帖子上的图随帖子删,不走这里。"""
        post_media.delete_pending(request.user, media_id)
        return Response(status=204)


class MeSocialPostView(SoulSocialView):
    @extend_schema(operation_id="v1_me_social_post_detail", responses={200: SoulPostSerializer, **ERRORS})
    def get(self, request, post_id):
        row = circle.annotate_posts_for(
            request.user, circle.visible_posts_for_soul(request.user).filter(pk=post_id)
        ).first()
        if row is None:
            raise circle.SocialError("对象不存在。", "not_found", 404)
        return Response(SoulPostSerializer(row, context={"viewer": request.user}).data)

    @extend_schema(operation_id="v1_me_social_post_delete", responses={204: None, **ERRORS})
    def delete(self, request, post_id):
        circle.delete_own_post(request.user, post_id)
        return Response(status=204)


class MeSocialCommentsView(SoulSocialView):
    @extend_schema(responses={200: PaginatedSoulComments, **ERRORS})
    def get(self, request, post_id):
        if not circle.visible_posts_for_soul(request.user).filter(pk=post_id).exists():
            raise circle.SocialError("对象不存在。", "not_found", 404)
        qs = circle.listed_comments_for_soul(request.user, post_id)
        return self.paginate(qs.select_related("author", "post").order_by("create_time"), SoulCommentSerializer)

    @extend_schema(request=SoulCommentCreateSerializer, responses={201: SoulCommentSerializer, **ERRORS})
    def post(self, request, post_id):
        body = SoulCommentCreateSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        txn_key = _txn_key(f"comment:{post_id}", request.user, body.validated_data.get("txn_id"))
        comment = None
        if txn_key and (hit := cache.get(txn_key)):
            comment = Comment.objects.filter(pk=hit["id"], author=request.user, post_id=post_id, is_deleted=False).first()
            if comment is not None:
                comment.screening_outcome = hit["screening"]
        if comment is None:
            comment = circle.create_comment(
                request.user, post_id, body.validated_data["content"], body.validated_data.get("parent")
            )
            if txn_key:
                cache.set(txn_key, {"id": str(comment.pk), "screening": getattr(comment, "screening_outcome", None)},
                          TXN_TTL_SECONDS)
        return Response(SoulCommentSerializer(comment, context={"viewer": request.user}).data, status=201)


class MeSocialCommentView(SoulSocialView):
    @extend_schema(operation_id="v1_me_social_comment_delete", responses={204: None, **ERRORS})
    def delete(self, request, comment_id):
        circle.delete_comment(request.user, comment_id)
        return Response(status=204)


class MeSocialReactionView(SoulSocialView):
    @extend_schema(request=SoulReactionRequestSerializer, responses={200: SoulReactionStateSerializer, **ERRORS})
    def post(self, request, post_id):
        body = SoulReactionRequestSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        state = circle.toggle_reaction(request.user, post_id, body.validated_data["reaction_type"])
        return Response(SoulReactionStateSerializer(state).data)


# ── 人 ───────────────────────────────────────────────────────────────────


class MeSocialSearchView(SoulSocialView):
    """本文明内按显示名或灵魂编号找人。

    编号是**精确**匹配而不是模糊:它是登录名,模糊匹配等于把本文明的登录名表按前缀
    交出去。结果里也不回显编号(`SoulCardSerializer` 的字段白名单)—— 知道编号的人
    才找得到那个人,而找到了也拿不到更多。
    """

    @extend_schema(
        parameters=[
            OpenApiParameter("q", str, required=True, description="显示名(包含)或灵魂编号(精确)。"),
            OpenApiParameter("page", int, description="第几页,每页 SEARCH_LIMIT 条;满页就可能还有下一页。"),
        ],
        responses={200: SoulSearchResultSerializer(many=True), **ERRORS},
    )
    def get(self, request):
        q = (request.query_params.get("q") or "").strip()
        if not q:
            return Response([])
        page = int(request.query_params["page"]) if request.query_params.get("page", "").isdigit() else 1
        page = max(page, 1)
        from apps.souls.models import Soul

        tenant = circle.civilization_of(request.user)
        # The code is the soul's (a SHARD row), read where it is, then matched by id (PREP-stage5 M4).
        coded = list(Soul._base_manager.filter(tenant=tenant, soul_code__iexact=q.upper()).values_list("pk", flat=True))
        matching = Q(display_name__icontains=q) & bigrams.holds(["display_name"], q)
        if coded:
            matching |= Q(soul_account__soul_id__in=coded)
        rows = (
            circle.souls_in(tenant)
            .exclude(pk=request.user.pk)
            .filter(matching)
            .select_related("soul_account")
            .order_by("display_name", "pk")[(page - 1) * SEARCH_LIMIT:page * SEARCH_LIMIT]
        )
        rows = list(rows)  # users are control's: their ids, not a subquery, go to the follow edges' shard
        following = set(
            Follow.objects.filter(follower=request.user, tenant=tenant, following__in=[r.pk for r in rows]).values_list(
                "following_id", flat=True
            )
        )
        for row in rows:
            row.is_following = row.pk in following
        return Response(SoulSearchResultSerializer(rows, many=True).data)


class MeSocialProfileView(SoulSocialView):
    """一个灵魂的主页。跨文明、官员、不存在 —— 同一个 404。"""

    @extend_schema(operation_id="v1_me_social_profile", responses={200: SoulProfileSerializer, **ERRORS})
    def get(self, request, user_id):
        tenant = circle.civilization_of(request.user)
        target = circle.souls_in(tenant, include_retired=True).filter(pk=user_id).select_related("soul_account").first()
        if target is None:
            raise circle.SocialError("对象不存在。", "not_found", 404)
        target.is_self = target.pk == request.user.pk
        target.is_following = circle.is_following(request.user, target)
        target.is_followed_by = circle.is_following(target, request.user)
        target.is_mutual = target.is_following and target.is_followed_by
        target.followers_count = Follow.objects.filter(following=target, tenant=tenant).count()
        target.following_count = Follow.objects.filter(follower=target, tenant=tenant).count()
        # 查看者**看得见的**帖子数,不是作者的总帖数:后者会把待审、被隐藏、
        # 以及 PRIVATE 的存在数出来。
        target.post_count = circle.visible_posts_for_soul(request.user).filter(author=target).count()
        return Response(SoulProfileSerializer(target).data)


class MeSocialMyProfileView(SoulSocialView):
    """改自己的朋友圈显示名。拒绝理由见 `soul_circle.rename`。"""

    @extend_schema(
        operation_id="v1_me_social_rename",
        request=SoulDisplayNameRequestSerializer,
        responses={200: SoulCardSerializer, 400: SoulSocialErrorSerializer, **ERRORS},
    )
    def patch(self, request):
        body = SoulDisplayNameRequestSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        user = circle.rename(request.user, body.validated_data["display_name"])
        return Response(SoulCardSerializer(user).data)


class MeSocialFollowView(SoulSocialView):
    @extend_schema(operation_id="v1_me_social_follow", request=None, responses={200: SoulFollowStateSerializer, **ERRORS})
    def post(self, request, user_id):
        circle.follow(request.user, user_id)
        return Response(SoulFollowStateSerializer({"following": True}).data)

    @extend_schema(operation_id="v1_me_social_unfollow", request=None, responses={200: SoulFollowStateSerializer, **ERRORS})
    def delete(self, request, user_id):
        circle.unfollow(request.user, user_id)
        return Response(SoulFollowStateSerializer({"following": False}).data)


class MeSocialFollowingView(SoulSocialView):
    """我关注的人。只列此刻同文明的:换了文明,旧文明的关注边不再算数
    (`is_following` 同一条规则)。"""

    relation = "following"

    @extend_schema(operation_id="v1_me_social_following", responses={200: PaginatedSoulCards, **ERRORS})
    def get(self, request):
        tenant = circle.civilization_of(request.user)
        me = request.user
        # Follow edges are on the civilization's shard, users on control: ids, never a subquery, cross between them
        # (a subquery compiles on the users' database, which has no edges -- the list was empty when sharded).
        ids = list(Follow.objects.filter(
            **{"follower" if self.relation == "following" else "following": me}, tenant=tenant
        ).values_list(f"{self.relation}_id", flat=True))
        rows = circle.souls_in(tenant, include_retired=True).filter(pk__in=ids)
        paginator = TotalOrderPagination()
        page = paginator.paginate_queryset(
            rows.select_related("soul_account").order_by("display_name", "pk"), request, view=self)
        on_page = [row.pk for row in page]
        following = set(Follow.objects.filter(follower=me, tenant=tenant, following__in=on_page)
                        .values_list("following_id", flat=True))
        followed_by = set(Follow.objects.filter(following=me, tenant=tenant, follower__in=on_page)
                          .values_list("follower_id", flat=True))
        for row in page:
            row.is_following, row.is_followed_by = row.pk in following, row.pk in followed_by
        data = SoulRelationCardSerializer(page, many=True, context={"viewer": me}).data
        return paginator.get_paginated_response(data)


class MeSocialFollowersView(MeSocialFollowingView):
    relation = "follower"

    @extend_schema(operation_id="v1_me_social_followers", responses={200: PaginatedSoulCards, **ERRORS})
    def get(self, request):
        return super().get(request)


# ── 举报 ─────────────────────────────────────────────────────────────────


class MeSocialReportView(SoulSocialView):
    closed_while_lost = False  # 举报是保护自己

    @extend_schema(request=SoulReportRequestSerializer, responses={201: SoulReportResultSerializer, **ERRORS})
    def post(self, request):
        body = SoulReportRequestSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        _, counted = mod.submit_report(
            request.user,
            ReportTargetType(body.validated_data["target_type"]),
            body.validated_data["target_id"],
            body.validated_data["reason"],
            body.validated_data.get("detail", ""),
        )
        return Response(
            SoulReportResultSerializer(
                {"counted": counted, "reports_remaining": mod.reports_remaining(request.user)}
            ).data,
            status=201,
        )
