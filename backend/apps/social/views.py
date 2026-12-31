"""
Views for the social domain.

Permission codenames: EXEMPT, deliberately, for all five viewsets below.

The whole module was written with `permission_codename` set to "post",
"comment", "reaction", "follow" and "profile", which made
CodenameViewSetMixin generate twenty-odd codenames — post.read,
comment.create, follow.toggle, profile.me and the rest. Not one of them
exists in DEFAULT_PERMISSIONS, and not one is granted by any role in
ROLE_PERMISSIONS. They were never seeded by a migration either. So every
one of them was a codename that could only ever answer "no" — switching
enforcement on would have closed the entire social module to all five
roles at once, ADMIN aside.

Setting them to None says that out loud instead of leaving a name that
looks governed and is not. Giving social a real permission family is a
product decision (who may post, who may follow whom, does a VIEWER get to
comment) plus a seeding migration plus grants to five roles — none of
which belongs in a codename-reconciliation pass. It is queued as
follow-up work.

Access is not unguarded in the meantime: every viewset here keeps its
TenantPermission plus an object-level owner check
(IsAuthorOrReadOnly / IsReactionOwnerOrReadOnly / IsFollowOwnerOrReadOnly /
IsProfileOwnerOrReadOnly), so authorship still governs writes.
"""
from django.db import transaction
from django.db.models import Count, Prefetch, Q
from django.http import Http404
from django.utils import timezone
from drf_spectacular.utils import extend_schema
from rest_framework import mixins, serializers, status, viewsets
from rest_framework.decorators import action
from rest_framework.parsers import MultiPartParser
from rest_framework.response import Response
from rest_framework.views import APIView

from apps.authentication.models import User
from apps.core.permissions import TenantPermission
from apps.core.problems import ProblemSerializer, problem
from apps.core.recycle_bin import cascade_soft_delete
from apps.core.tenant import scope_to_tenant
from apps.core.viewsets import AuditUserViewSetMixin, CodenameViewSetMixin
from apps.social import media as post_media
from apps.social.models import Comment, Follow, ModerationStatus, Post, PostMedia, Reaction, UserProfile, Visibility
from apps.social.moderation import edit_screening_fields, record_hits, screen_content
from apps.social.permissions import (
    IsAuthorOrReadOnly,
    IsFollowOwnerOrReadOnly,
    IsProfileOwnerOrReadOnly,
    IsReactionOwnerOrReadOnly,
)
from apps.social.serializers import (
    AvatarUploadSerializer,
    CommentCreateSerializer,
    CommentListSerializer,
    CommentSerializer,
    FollowCreateSerializer,
    FollowSerializer,
    FollowToggleRequestSerializer,
    FollowToggleResultSerializer,
    PostCreateSerializer,
    PostListSerializer,
    PostSerializer,
    ReactionCreateSerializer,
    ReactionSerializer,
    UserProfileSerializer,
    UserProfileUpdateSerializer,
)
from apps.social.services import CommentService, FollowService, PostService, ReactionService
from apps.social.soul_circle import SocialError, my_reaction_of, reaction_kind_counts, visible_comment_count
from apps.social.soul_serializers import SoulPostMediaUploadSerializer, SoulSocialErrorSerializer
from apps.social.visibility import visible_posts

# 帖子的图随帖子一次取出(每页一条查询);`PostMedia.objects` 已排除软删除的。
#: `following` / `followers` answer a bare array (no envelope); cap it so one account with
#: a huge audience cannot make the response unbounded.
FOLLOW_LIST_CAP = 500

WITH_MEDIA = Prefetch("media", queryset=PostMedia.objects.order_by("position"), to_attr="live_media")


def _announce_follow(event_type, follower, following, tenant):
    """Follow / unfollow go to the two people concerned only: their lists and counts change, and the one
    being followed gets the toast (`handleSocialEvent` aims it at `following_id`)."""
    _announce(event_type, tenant, {"follower_id": str(follower.pk), "following_id": str(following.pk)},
              user_ids=[follower.pk, following.pk])


def _seen_by_others(post):
    """A post someone else's feed can show: published and not PRIVATE. Only those are announced; the
    author's own page is refreshed by their own mutation."""
    return post.moderation_status == ModerationStatus.PUBLISHED and post.visibility != Visibility.PRIVATE


def _announce(event_type, tenant, payload, user_ids=None):
    """After commit, put a web-circle change on the bus (domain "social": WebSocket + tenant webhook) so the
    web feed's handlers (`frontend/lib/events/eventHandlers.ts::handleSocialEvent`) refresh. Ids only, as
    strings (the web compares them to `String(user.id)`); `user_ids=None` is the whole tenant. The soul
    circle announces its own way (`soul_circle.publish_event`, SOCIAL_* to the souls concerned)."""
    from apps.events.event_bus import event_bus

    if tenant is None:
        return
    transaction.on_commit(lambda: event_bus.publish(
        event_type=event_type, payload=payload, domain="social", tenant_code=tenant.code, user_ids=user_ids,
    ))


class PostViewSet(CodenameViewSetMixin, AuditUserViewSetMixin, viewsets.ModelViewSet):
    """
    Post CRUD + feed.

    list:       GET    /api/v1/social/posts/
    create:     POST   /api/v1/social/posts/
    retrieve:   GET    /api/v1/social/posts/{id}/
    update:     PUT    /api/v1/social/posts/{id}/
    partial:    PATCH  /api/v1/social/posts/{id}/
    destroy:    DELETE /api/v1/social/posts/{id}/
    feed:       GET    /api/v1/social/posts/feed/ — posts from followed users
    """
    permission_classes = [TenantPermission, IsAuthorOrReadOnly]
    # EXEMPT — see the module note at the top of this file. "post" generated
    # post.read/create/update/delete/feed, none of which exist or are held.
    permission_codename = None
    queryset = Post.objects.select_related("author").all()

    def get_serializer_class(self):
        if self.action == "list":
            return PostListSerializer
        if self.action == "create":
            return PostCreateSerializer
        return PostSerializer

    def get_queryset(self):
        # Fail-closed tenant scoping — see apps/core/tenant.py. Without the
        # `else qs.none()` this used to inline, a non-ADMIN caller with no
        # resolved request.tenant fell through to the unfiltered queryset —
        # every tenant's posts, not just their own.
        qs = scope_to_tenant(super().get_queryset(), self.request)
        author = _user_param(self.request, "author")
        if author:
            qs = qs.filter(author_id=author)
        # The visibility clause lived here and only here. See
        # apps/social/visibility.py for what that cost.
        # 五种表态各自的数(`PostSerializer.reaction_counts`);每页一次聚合。图随帖子一次预取。
        return (
            visible_posts(self.request, qs)
            .annotate(
                visible_comment_count=visible_comment_count(), **reaction_kind_counts(),
                my_reaction=my_reaction_of(self.request.user),
            )
            .prefetch_related(WITH_MEDIA)
            .order_by("-create_time")
        )

    def perform_create(self, serializer):
        """Same word-list screening as the soul circle (`moderation.screen_content`):
        MASK rewrites the text, REVIEW starts the post PENDING, HIDE starts it HIDDEN.
        Images are attached in the same transaction as the post: one that
        cannot be attached (not the caller's, already used, deleted) means no
        post at all — `media.attach`, the soul circle's rule."""
        media_ids = serializer.validated_data.pop("media", [])
        screening = screen_content(getattr(self.request, "tenant", None), serializer.validated_data.get("content", ""))
        try:
            with transaction.atomic():
                post = serializer.save(
                    author=self.request.user, content=screening.content,
                    moderation_status=screening.status, **screening.moderation_fields,
                )
                post_media.attach(post, self.request.user, media_ids)
                record_hits(screening.hit_ids)
                if _seen_by_others(post):
                    _announce("POST_CREATED", post.tenant, {"post_id": str(post.pk), "user_id": str(post.author_id)})
            serializer.context["screening"] = screening.outcome
        except SocialError as exc:
            raise serializers.ValidationError({"media": [str(exc)]}, code=exc.code) from None
        PostService.increment_post_count(self.request.user.pk)

    def perform_update(self, serializer):
        """A changed `content` is screened like a new post and stamps `edited_at`; a
        PATCH of `visibility` alone is neither. A clean edit leaves `moderation_status`
        alone (an officer's HIDE must survive the author fixing a typo)."""
        data = serializer.validated_data
        screening = None
        if "content" in data and data["content"] != serializer.instance.content:
            screening = screen_content(serializer.instance.tenant, data["content"])
            data["content"] = screening.content
            data["edited_at"] = timezone.now()
            data.update(edit_screening_fields(serializer.instance.moderation_status, screening))
        was_seen = _seen_by_others(serializer.instance)
        with transaction.atomic():
            super().perform_update(serializer)
            if screening:
                record_hits(screening.hit_ids)
            post = serializer.instance
            # Also when an edit takes it out of others' feeds (PRIVATE, or held for review): they must drop it.
            if was_seen or _seen_by_others(post):
                _announce("POST_UPDATED", post.tenant, {"post_id": str(post.pk), "user_id": str(post.author_id)})
        if screening:
            serializer.context["screening"] = screening.outcome

    def perform_destroy(self, instance):
        """The author's own delete goes to the recycle bin too, pictures in the same cascade (F-SOC-15)."""
        was_seen = _seen_by_others(instance)
        with transaction.atomic():
            # The recycle bin holds the author's own deletes too (F-SOC-15): the pictures go with the post.
            cascade_soft_delete(instance, instance.media.filter(is_deleted=False), user=self.request.user, reason="author")
            if was_seen:
                _announce("POST_DELETED", instance.tenant, {"post_id": str(instance.pk), "user_id": str(instance.author_id)})

    @extend_schema(responses=PostListSerializer(many=True))
    @action(detail=False, methods=["get"])
    def feed(self, request):
        """Return posts from users the current user follows."""
        tenant = getattr(request, "tenant", None)
        if not tenant:
            return Response([], status=status.HTTP_200_OK)
        following_ids = list(Follow.objects.filter(  # edges on the shard, posts on control: ids, not a subquery
            follower=request.user, tenant=tenant
        ).values_list("following_id", flat=True))
        qs = Post.objects.filter(
            author_id__in=following_ids,
            visibility__in=["PUBLIC", "FOLLOWERS"],
            moderation_status=ModerationStatus.PUBLISHED,
            tenant=tenant,
        ).select_related("author").annotate(
            visible_comment_count=visible_comment_count(), **reaction_kind_counts(),
            my_reaction=my_reaction_of(request.user),
        ).prefetch_related(WITH_MEDIA).order_by("-create_time")
        context = self.get_serializer_context()
        page = self.paginate_queryset(qs)
        if page is not None:
            serializer = PostListSerializer(page, many=True, context=context)
            return self.get_paginated_response(serializer.data)
        serializer = PostListSerializer(qs, many=True, context=context)
        return Response(serializer.data)


class PostMediaLimitsSerializer(serializers.Serializer):
    max_per_post = serializers.IntegerField(help_text="每条帖子最多几张。")
    max_pending = serializers.IntegerField(help_text="同时最多几张「传了还没发」的图。")
    max_bytes = serializers.IntegerField(help_text="单张上限(字节)。")


class OfficerMediaView(APIView):
    """官员朋友圈的配图(2026-10-02 用户决定:官员也能发图;官员流仍不含灵魂帖子)。

    与灵魂端 `/me/social/media/` 同一套:`media.upload`(魔数 + 重编码 + 去 EXIF、5 MB、
    长边 2048、未发图上限)、私有存储、签名地址。闸门与官员发帖同一个 `TenantPermission`
    —— 官员社交没有自己的权限码(见文首)。拒绝答 `{detail, code}` + 服务层给的状态码。
    """

    permission_classes = [TenantPermission]


class PostMediaUploadView(OfficerMediaView):
    parser_classes = [MultiPartParser]

    @extend_schema(operation_id="v1_social_media_limits", responses=PostMediaLimitsSerializer)
    def get(self, request):
        """上传上限 —— 发帖框的「最多 N 张」读这里,不在前端写死。"""
        from apps.social.images import MAX_BYTES

        return Response(PostMediaLimitsSerializer({
            "max_per_post": post_media.MAX_PER_POST,
            "max_pending": post_media.MAX_PENDING,
            "max_bytes": MAX_BYTES,
        }).data)

    # 请求体手写:理由见 UserProfileViewSet.avatar。
    @extend_schema(
        operation_id="v1_social_media_upload",
        request={"multipart/form-data": {
            "type": "object",
            "properties": {"file": {"type": "string", "format": "binary"}},
            "required": ["file"],
        }},
        responses={201: SoulPostMediaUploadSerializer, 400: SoulSocialErrorSerializer, 409: SoulSocialErrorSerializer},
    )
    def post(self, request):
        upload = request.FILES.get("file")
        if upload is None:
            raise SocialError("缺少图片文件。", "file_required", 400)
        media = post_media.upload(request.user, upload)
        row = post_media.describe([media], request.user)[0]
        return Response(
            SoulPostMediaUploadSerializer({**row, "byte_size": media.byte_size, "content_type": media.content_type}).data,
            status=201,
        )


class PostMediaItemView(OfficerMediaView):
    @extend_schema(operation_id="v1_social_media_delete", responses={204: None, 404: SoulSocialErrorSerializer})
    def delete(self, request, media_id):
        """移除一张还没发出去的图(行与文件真删)。已经挂到帖子上的图随帖子删。"""
        post_media.delete_pending(request.user, media_id)
        return Response(status=204)


class CommentViewSet(CodenameViewSetMixin, AuditUserViewSetMixin, viewsets.ModelViewSet):
    """
    Comment CRUD.

    list:       GET    /api/v1/social/comments/
    create:     POST   /api/v1/social/comments/
    retrieve:   GET    /api/v1/social/comments/{id}/
    destroy:    DELETE /api/v1/social/comments/{id}/
    """
    permission_classes = [TenantPermission, IsAuthorOrReadOnly]
    # EXEMPT — see the module note at the top of this file.
    permission_codename = None
    queryset = Comment.objects.select_related("author", "post").all()

    def get_serializer_class(self):
        if self.action == "list":
            return CommentListSerializer
        if self.action == "create":
            return CommentCreateSerializer
        return CommentSerializer

    def get_queryset(self):
        # Fail-closed tenant scoping (apps/core/tenant.py) — a non-ADMIN
        # caller with no resolved request.tenant must get qs.none(), not
        # every tenant's comments.
        qs = scope_to_tenant(super().get_queryset(), self.request)
        # Comments inherit their post's visibility. Without this, a PRIVATE
        # post's whole comment thread was readable by any member of the tenant
        # holding its UUID -- measured, `GET /comments/?post=<private>` came
        # back 200 with the contents.
        qs = qs.filter(post__in=visible_posts(self.request))
        qs = qs.filter(Q(moderation_status=ModerationStatus.PUBLISHED) | Q(author=self.request.user))
        # Allow filtering by post
        post_id = self.request.query_params.get("post")
        if post_id:
            qs = qs.filter(post_id=post_id)
        # 每条评论的表态数与「我的表态」随列表一次取出 —— 前端不再每条评论各拉一次表态列表。
        return qs.annotate(
            visible_reaction_count=Count("reactions", filter=Q(reactions__is_deleted=False), distinct=True),
            my_reaction=my_reaction_of(self.request.user, "comment"),
        ).order_by("create_time")

    def perform_create(self, serializer):
        post = serializer.validated_data["post"]
        parent = serializer.validated_data.get("parent")
        tenant = getattr(self.request, "tenant", None)
        # The soul circle's screening (soul_circle.create_comment), not a second copy of it.
        screening = screen_content(tenant or post.tenant, serializer.validated_data["content"])
        with transaction.atomic():
            comment = CommentService.create_comment(
                author=self.request.user,
                post=post,
                content=screening.content,
                parent=parent,
                tenant=tenant,
                moderation_status=screening.status,
                **screening.moderation_fields,
            )
            record_hits(screening.hit_ids)
            if comment.moderation_status == ModerationStatus.PUBLISHED and _seen_by_others(post):
                _announce("COMMENT_CREATED", post.tenant, {
                    "post_id": str(post.pk), "comment_id": str(comment.pk), "user_id": str(comment.author_id),
                })
        serializer.context["screening"] = screening.outcome

    def perform_update(self, serializer):
        """An edited comment goes through the same word list as a new one; a hit that holds
        or hides it takes it out of others' sight again, like an edited post."""
        data = serializer.validated_data
        screening = screen_content(serializer.instance.tenant, data["content"]) if "content" in data else None
        if screening:
            data["content"] = screening.content
            data.update(edit_screening_fields(serializer.instance.moderation_status, screening))
        with transaction.atomic():
            super().perform_update(serializer)
            if screening:
                record_hits(screening.hit_ids)

    def perform_destroy(self, instance):
        was_seen = instance.moderation_status == ModerationStatus.PUBLISHED and _seen_by_others(instance.post)
        with transaction.atomic():
            CommentService.delete_comment(instance)
            if was_seen:
                _announce("COMMENT_DELETED", instance.post.tenant, {
                    "post_id": str(instance.post_id), "comment_id": str(instance.pk), "user_id": str(instance.author_id),
                })


class ReactionViewSet(CodenameViewSetMixin, AuditUserViewSetMixin, viewsets.ModelViewSet):
    """
    Reaction CRUD with toggle behavior.

    list:       GET    /api/v1/social/reactions/
    create:     POST   /api/v1/social/reactions/
    destroy:    DELETE /api/v1/social/reactions/{id}/
    """
    permission_classes = [TenantPermission, IsReactionOwnerOrReadOnly]
    # EXEMPT — see the module note at the top of this file.
    permission_codename = None
    queryset = Reaction.objects.select_related("user").all()
    http_method_names = ["get", "post", "delete", "head", "options"]

    def get_serializer_class(self):
        if self.action == "create":
            return ReactionCreateSerializer
        return ReactionSerializer

    def get_queryset(self):
        # Fail-closed tenant scoping (apps/core/tenant.py) — a non-ADMIN
        # caller with no resolved request.tenant must get qs.none(), not
        # every tenant's reactions.
        qs = scope_to_tenant(super().get_queryset(), self.request)
        # Same as comments: a reaction is visible only where its post is.
        # `Q(post__isnull=True)` keeps reactions on comments, whose own
        # visibility is filtered by the comment clause below it.
        from django.db.models import Q

        visible = visible_posts(self.request)
        qs = qs.filter(
            Q(post__in=visible) | Q(post__isnull=True, comment__post__in=visible)
        )
        # Allow filtering by post or comment
        post_id = self.request.query_params.get("post")
        comment_id = self.request.query_params.get("comment")
        if post_id:
            qs = qs.filter(post_id=post_id)
        if comment_id:
            qs = qs.filter(comment_id=comment_id)
        return qs

    def create(self, request, *args, **kwargs):
        serializer = self.get_serializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        data = serializer.validated_data
        tenant = getattr(request, "tenant", None)
        reaction, created = ReactionService.add_reaction(
            user=request.user,
            reaction_type=data["reaction_type"],
            post=data.get("post"),
            comment=data.get("comment"),
            tenant=tenant,
        )
        return Response(
            ReactionSerializer(reaction).data,
            status=status.HTTP_201_CREATED if created else status.HTTP_200_OK,
        )


def _pk(raw):
    """A user id from the path; one past the column's range names nobody (PostgreSQL refuses it, a 500)."""
    return int(raw) if len(str(raw)) <= 9 else None


def _user_param(request, name="user"):
    """`?user=<id>` (or `?author=`) as a user pk, or None when absent. User's pk is an integer, so `?user=abc` was a ValueError
    inside the ORM filter — a 500 (2026-12-27); now a 400 on the parameter."""
    raw = request.query_params.get(name)
    if not raw:
        return None
    try:
        return serializers.IntegerField(min_value=1).run_validation(raw)
    except serializers.ValidationError as e:
        raise serializers.ValidationError({name: e.detail}) from None


class FollowViewSet(CodenameViewSetMixin, AuditUserViewSetMixin, viewsets.ModelViewSet):
    """
    Follow/unfollow relationships.

    list:       GET    /api/v1/social/follows/
    create:     POST   /api/v1/social/follows/
    destroy:    DELETE /api/v1/social/follows/{id}/
    following:  GET    /api/v1/social/follows/following/ — users I follow
    followers:  GET    /api/v1/social/follows/followers/ — users who follow me
    toggle:     POST   /api/v1/social/follows/toggle/ — toggle follow
    """
    permission_classes = [TenantPermission, IsFollowOwnerOrReadOnly]
    # EXEMPT — see the module note at the top of this file.
    permission_codename = None

    def perform_destroy(self, instance):
        """Route DELETE through the service, the way `toggle` already does.

        Without this, DELETE fell through to ModelViewSet's default, which
        calls `instance.delete()` — the model's *soft* delete — and touched no
        counters. `toggle` calls `FollowService.unfollow`, which uses a
        queryset `.delete()` (a hard delete, since SoftDeleteQuerySet does not
        override it) and decrements both profiles. One meaning, two paths,
        opposite behaviour: measured 2026-08-29, `POST` then `DELETE` left
        `followers_count` at 1 with zero rows, and the next `POST` raised
        IntegrityError against the soft-deleted row.

        The constraint is now scoped to live rows so re-following would work
        either way; this exists so the counters stay true.
        """
        FollowService.unfollow(
            follower=instance.follower,
            following=instance.following,
            tenant=instance.tenant,
        )
        _announce_follow("USER_UNFOLLOWED", instance.follower, instance.following, instance.tenant)

    queryset = Follow.objects.select_related("follower", "following").all()
    http_method_names = ["get", "post", "delete", "head", "options"]

    def get_serializer_class(self):
        if self.action == "create":
            return FollowCreateSerializer
        return FollowSerializer

    def get_queryset(self):
        qs = super().get_queryset()
        # Follow is tenant-scoped, not deliberately cross-tenant the way
        # DispatchRecord/CrossTenantJudgment are: Follow.tenant is stamped
        # from the acting user's own request.tenant on save() (see
        # apps/social/models.py Follow.save()), FollowCreateSerializer never
        # accepts a tenant, and nothing in FollowService or the serializers
        # validates or expects `follower`/`following` to live in different
        # tenants — there is no cross-tenant-follow product feature, unlike
        # dispatch's inherently cross-tenant transfers. So this gets the same
        # single-tenant idiom as Post/Comment/Reaction/UserProfile, not
        # dispatch's OR-across-two-tenants shape.
        #
        # Fail-closed tenant scoping (apps/core/tenant.py) — a non-ADMIN
        # caller with no resolved request.tenant must get qs.none(), not
        # every tenant's follow graph.
        qs = scope_to_tenant(qs, self.request)
        # Officers' edges only (4-S2): a soul's follows are its own circle's, not something the hall's officers read.
        # The users are on control, the edges on the shard: ids, not a join.
        officers = list(User.objects.exclude(role="SOUL").values_list("pk", flat=True))
        qs = qs.filter(follower_id__in=officers, following_id__in=officers)
        # Allow filtering by user
        user_id = _user_param(self.request)
        if user_id:
            qs = qs.filter(Q(follower_id=user_id) | Q(following_id=user_id))
        return qs

    def perform_create(self, serializer):
        following = serializer.validated_data["following"]
        tenant = getattr(self.request, "tenant", None)
        FollowService.follow(self.request.user, following, tenant)
        _announce_follow("USER_FOLLOWED", self.request.user, following, tenant)

    @extend_schema(responses=FollowSerializer(many=True))
    @action(detail=False, methods=["get"], pagination_class=None)
    def following(self, request):
        """List users the current user follows."""
        tenant = getattr(request, "tenant", None)
        qs = Follow.objects.filter(
            follower=request.user, tenant=tenant
        ).select_related("following")[:FOLLOW_LIST_CAP]
        serializer = FollowSerializer(qs, many=True)
        return Response(serializer.data)

    @extend_schema(responses=FollowSerializer(many=True))
    @action(detail=False, methods=["get"], pagination_class=None)
    def followers(self, request):
        """List users following the current user."""
        tenant = getattr(request, "tenant", None)
        qs = Follow.objects.filter(
            following=request.user, tenant=tenant
        ).select_related("follower")[:FOLLOW_LIST_CAP]
        serializer = FollowSerializer(qs, many=True)
        return Response(serializer.data)

    @extend_schema(request=FollowToggleRequestSerializer,
                   responses={200: FollowToggleResultSerializer, 400: ProblemSerializer, 404: ProblemSerializer})
    @action(detail=False, methods=["post"])
    def toggle(self, request):
        """Toggle follow/unfollow for a target user."""
        body = FollowToggleRequestSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        following_id = body.validated_data["following"]
        # Scoped, not `User.objects.get(pk=...)`. Unscoped, this action was
        # two bugs at once: a caller in tenant A could follow a user in
        # tenant B (Follow.save() would stamp the row with A's tenant, so the
        # edge pointed out of its own tenant), and the 404-vs-200 split made
        # it a working existence oracle for user IDs in every other tenant —
        # probe an ID, a 200 means that user exists somewhere. Out-of-tenant
        # IDs must be indistinguishable from IDs that do not exist, so this
        # falls through to the same 404 rather than a 403.
        #
        # admin_bypass=False: this is a write, and the write-side stance in
        # this app (FollowCreateSerializer.validate_following, and the note in
        # CommentCreateSerializer.validate) is that no role — ADMIN included —
        # creates content referencing another tenant's objects. An ADMIN with
        # a bypass here could mint the same tenant-inconsistent Follow row
        # that POST /follows/ now rejects.
        following_user = scope_to_tenant(
            User.objects.exclude(role="SOUL"), request, admin_bypass=False
        ).filter(pk=following_id).first()
        if following_user is None:
            return problem(status.HTTP_404_NOT_FOUND, None, "User not found.")
        tenant = getattr(request, "tenant", None)
        is_following = FollowService.is_following(
            request.user.pk, following_id, tenant
        )
        if is_following:
            FollowService.unfollow(request.user, following_user, tenant)
            _announce_follow("USER_UNFOLLOWED", request.user, following_user, tenant)
            return Response({"following": False})
        else:
            FollowService.follow(request.user, following_user, tenant)
            _announce_follow("USER_FOLLOWED", request.user, following_user, tenant)
            return Response({"following": True})


class UserProfileViewSet(
    CodenameViewSetMixin,
    AuditUserViewSetMixin,
    mixins.ListModelMixin,
    mixins.RetrieveModelMixin,
    mixins.UpdateModelMixin,
    viewsets.GenericViewSet,
):
    """
    User profile management.

    list:       GET    /api/v1/social/profiles/
    retrieve:   GET    /api/v1/social/profiles/{id}/
    update:     PUT    /api/v1/social/profiles/{id}/
    partial:    PATCH  /api/v1/social/profiles/{id}/
    me:         GET    /api/v1/social/profiles/me/ — current user's profile
    avatar:     POST   /api/v1/social/profiles/me/avatar/ — upload own avatar
    """
    # No create / destroy mixins, rather than a ModelViewSet with POST filtered
    # out by `http_method_names`: the avatar upload needs POST, and allowing
    # POST on a ModelViewSet would also route `POST /profiles/` to `create`.
    # A profile is made by `me`'s get_or_create, never by a client.
    permission_classes = [TenantPermission, IsProfileOwnerOrReadOnly]
    # EXEMPT — see the module note at the top of this file.
    permission_codename = None
    # Ordered: PageNumberPagination over an unordered queryset may repeat or
    # skip rows between pages (the database owes no stable order). Username is
    # unique, so the order is total. In the view rather than Meta.ordering,
    # which would change every other UserProfile query and need a migration.
    queryset = UserProfile.objects.select_related("user").order_by("user__username")
    http_method_names = ["get", "post", "put", "patch", "head", "options"]

    def get_serializer_class(self):
        if self.action in ("update", "partial_update"):
            return UserProfileUpdateSerializer
        return UserProfileSerializer

    def get_queryset(self):
        # UserProfile has no direct tenant FK, only via user__tenant — hence
        # the explicit `field`. Without this, GET /profiles/ let any
        # authenticated user enumerate every tenant's profiles.
        qs = scope_to_tenant(
            super().get_queryset(), self.request, field="user__tenant"
        ).exclude(user__role="SOUL")  # souls have their own circle — see soul_circle.py
        # Allow filtering by user
        user_id = _user_param(self.request)
        if user_id:
            qs = qs.filter(user_id=user_id)
        return qs

    def get_object(self):
        """`/profiles/<user id>/` too (4-M7): every link to a profile page has the user's id, never the profile's.
        An officer of the hall who never opened their own profile has no row yet; it is shown unsaved, as `me` does."""
        pk = self.kwargs["pk"]
        if not str(pk).isdigit():
            return super().get_object()
        user = scope_to_tenant(User.objects.exclude(role="SOUL"), self.request).filter(pk=_pk(pk)).first()
        if user is None:
            raise Http404
        profile = UserProfile.objects.select_related("user").filter(user=user).first() or UserProfile(user=user)
        self.check_object_permissions(self.request, profile)
        return profile

    @action(detail=False, methods=["get"])
    def me(self, request):
        """Return or create the current user's profile. While viewing as someone (read-only), a missing
        profile is shown unsaved rather than created for them (2026-10-29 decision 15)."""
        from apps.authentication.impersonation import impersonating

        if impersonating(request):
            profile = UserProfile.objects.filter(user=request.user).first() or UserProfile(user=request.user)
        else:
            profile, _ = UserProfile.objects.get_or_create(user=request.user)
        serializer = UserProfileSerializer(profile, context=self.get_serializer_context())
        return Response(serializer.data)

    # The request body is spelled out rather than taken from
    # AvatarUploadSerializer: spectacular renders a request FileField as
    # `format: uri` unless COMPONENT_SPLIT_REQUEST is on, which would tell the
    # generated client to send a link — the exact thing this endpoint replaced.
    @extend_schema(
        request={"multipart/form-data": {
            "type": "object",
            "properties": {"avatar": {"type": "string", "format": "binary"}},
            "required": ["avatar"],
        }},
        responses={200: UserProfileSerializer},
    )
    @action(
        detail=False, methods=["post"], url_path="me/avatar",
        parser_classes=[MultiPartParser], serializer_class=AvatarUploadSerializer,
    )
    def avatar(self, request):
        """Replace the current user's avatar with an uploaded image.

        Writes `User.avatar` — the account's one avatar — not anything on the
        profile. Validation and re-encoding are AvatarUploadSerializer's; the
        previous file is deleted once the new one is saved, so replacing an
        avatar does not leave an orphan in MEDIA_ROOT.
        """
        upload = AvatarUploadSerializer(data=request.data)
        upload.is_valid(raise_exception=True)
        user = request.user
        previous = user.avatar.name if user.avatar else None
        user.avatar.save(upload.validated_data["avatar"].name, upload.validated_data["avatar"], save=False)
        user.save(update_fields=["avatar"])
        if previous:
            user.avatar.storage.delete(previous)
        profile, _ = UserProfile.objects.get_or_create(user=user)
        return Response(UserProfileSerializer(profile, context=self.get_serializer_context()).data)
