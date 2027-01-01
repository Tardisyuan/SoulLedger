"""
Serializers for the social domain.
"""
import uuid

from drf_spectacular.utils import extend_schema_field
from rest_framework import serializers

from apps.social import images
from apps.social import media as post_media
from apps.social.models import (
    Comment,
    Follow,
    ModerationStatus,
    Post,
    Reaction,
    ReactionType,
    UserProfile,
    Visibility,
)
from apps.social.soul_serializers import (
    PostMediaSerializer,
    ScreeningFieldMixin,
    SoulReactionCountsSerializer,
    live_media,
    visible_comment_total,
)

# ---------------------------------------------------------------------------
# Post serializers
# ---------------------------------------------------------------------------

class VisibleCommentCountMixin(serializers.Serializer):
    # 与灵魂端同一个数:已发布、未删除的评论(视图注解 `visible_comment_count`)。
    comment_count = serializers.SerializerMethodField(help_text="已发布、未删除的评论数。")

    def get_comment_count(self, post) -> int:
        return visible_comment_total(post)


class PostMediaFieldMixin(serializers.Serializer):
    # 官员帖子的配图(2026-10-02):与灵魂端同一个 `media.describe` —— 按顺序、地址签给
    # **当前请求的用户**,取文件时按他重查可见性(apps/social/media.py::may_view)。
    # 视图预取 `live_media`;没有预取时现查。(注释而非 docstring:docstring 会变成
    # Post / PostList 两个 schema 组件的 description。)

    media = serializers.SerializerMethodField(help_text="按显示顺序,最多 9 张。")

    @extend_schema_field(PostMediaSerializer(many=True))
    def get_media(self, post):
        request = self.context["request"]
        return post_media.describe(live_media(post), request.user, getattr(request, "tenant", None))


class PostSerializer(ScreeningFieldMixin, VisibleCommentCountMixin, PostMediaFieldMixin, serializers.ModelSerializer):
    author_name = serializers.CharField(source="author.display_name", read_only=True, default="")
    author_username = serializers.CharField(source="author.username", read_only=True)
    #: 五种表态各自的数(未删除的),读 `reaction_kind_counts()` 的注解 —— 与灵魂端、审核后台同一份。
    reaction_counts = SoulReactionCountsSerializer(source="*", read_only=True)
    #: 当前用户在这条上的表态(视图注解 `my_reaction`,`soul_circle.my_reaction_of`);没有为 null。
    my_reaction = serializers.ChoiceField(choices=ReactionType.choices, allow_null=True, read_only=True)

    class Meta:
        model = Post
        fields = [
            "id",
            "author",
            "author_name",
            "author_username",
            "content",
            "visibility",
            "moderation_status",
            "comment_count",
            "reaction_count",
            "media",
            "reaction_counts",
            "my_reaction",
            "tenant",
            "edited_at",
            "screening",
            "create_time",
            "update_time",
        ]
        read_only_fields = [
            "id",
            "author",
            "moderation_status",
            "edited_at",
            "reaction_count",
            "tenant",
            "create_time",
            "update_time",
        ]

    def validate_visibility(self, value):
        if value not in Visibility.values:
            raise serializers.ValidationError(f"Invalid visibility: {value}")
        return value


class PostCreateSerializer(ScreeningFieldMixin, serializers.ModelSerializer):
    """content + visibility, plus `media`: ids uploaded first through
    `POST /social/media/`, in display order (attached in `PostViewSet.perform_create`).
    Text may be empty when there are images — the soul circle's rule
    (`soul_circle.create_post`, code `empty_post`)."""

    content = serializers.CharField(required=False, allow_blank=True, default="")
    media = serializers.ListField(
        child=serializers.UUIDField(), required=False, default=list, write_only=True,
        max_length=post_media.MAX_PER_POST,
        help_text="先经 POST /social/media/ 上传的图片 id,按显示顺序。",
    )

    class Meta:
        model = Post
        fields = ["id", "content", "visibility", "media", "screening"]
        read_only_fields = ["id"]

    def validate(self, attrs):
        if not attrs.get("content", "").strip() and not attrs.get("media"):
            raise serializers.ValidationError({"content": "帖子要有文字或图片。"}, code="empty_post")
        return attrs


class PostListSerializer(VisibleCommentCountMixin, PostMediaFieldMixin, serializers.ModelSerializer):
    """Lightweight serializer for listing posts."""

    author_name = serializers.CharField(source="author.display_name", read_only=True, default="")
    author_username = serializers.CharField(source="author.username", read_only=True)
    #: 五种表态各自的数(未删除的),读 `reaction_kind_counts()` 的注解 —— 与灵魂端、审核后台同一份。
    reaction_counts = SoulReactionCountsSerializer(source="*", read_only=True)
    #: 当前用户在这条上的表态(视图注解 `my_reaction`,`soul_circle.my_reaction_of`);没有为 null。
    my_reaction = serializers.ChoiceField(choices=ReactionType.choices, allow_null=True, read_only=True)

    class Meta:
        model = Post
        fields = [
            "id",
            "author",
            "author_name",
            "author_username",
            "content",
            "visibility",
            "moderation_status",
            "comment_count",
            "reaction_count",
            "media",
            "reaction_counts",
            "my_reaction",
            "edited_at",
            "create_time",
        ]


# ---------------------------------------------------------------------------
# Comment serializers
# ---------------------------------------------------------------------------

class CommentSerializer(serializers.ModelSerializer):
    author_name = serializers.CharField(source="author.display_name", read_only=True, default="")
    author_username = serializers.CharField(source="author.username", read_only=True)
    #: 当前用户在这条上的表态(视图注解 `my_reaction`,`soul_circle.my_reaction_of`);没有为 null。
    my_reaction = serializers.ChoiceField(choices=ReactionType.choices, allow_null=True, read_only=True)
    reaction_count = serializers.IntegerField(
        source="visible_reaction_count", read_only=True, help_text="未删除的表态数。",
    )

    class Meta:
        model = Comment
        fields = [
            "id",
            "post",
            "author",
            "author_name",
            "author_username",
            "parent",
            "content",
            "moderation_status",
            "reaction_count",
            "my_reaction",
            "tenant",
            "create_time",
            "update_time",
        ]
        # `post` and `parent` belong here for the reason
        # CommentCreateSerializer.validate() spends thirty lines explaining:
        # they are unscoped PrimaryKeyRelatedFields, so they can be pointed at
        # another tenant's row and produce a comment whose `tenant` column and
        # `post` FK disagree. That guard was written on the create path only.
        # Measured 2026-08-29: `PATCH {"post": <another tenant's post>}` -> 200,
        # and the stored comment then had exactly the shape that docstring
        # describes. `parent` could also be set to the comment's own id, which
        # makes any tree walk recurse forever.
        #
        # This serializer is only used for retrieve/update (see
        # CommentViewSet.get_serializer_class), so read-only here costs
        # creation nothing.
        read_only_fields = [
            "id", "author", "moderation_status", "tenant", "post", "parent", "create_time", "update_time",
        ]


class CommentCreateSerializer(ScreeningFieldMixin, serializers.ModelSerializer):
    """Serializer for creating comments."""

    class Meta:
        model = Comment
        fields = ["id", "post", "parent", "content", "screening"]
        read_only_fields = ["id"]

    def validate(self, attrs):
        """`post` and `parent` are plain PrimaryKeyRelatedFields — DRF's
        field-level validation only confirms the row exists, not that it
        belongs to the caller's tenant. Left unchecked, a user in tenant A
        could comment on (or reply into) tenant B's content by ID: the
        ViewSet's tenant filtering only narrows `get_queryset()` for reads,
        it never touches this write-time field validation, and
        `CommentService.create_comment` stamps the new row with the
        *caller's* tenant regardless of which tenant `post`/`parent`
        actually belong to — so the hole is a comment whose `tenant` FK
        disagrees with its `post`/`parent` FK, not just a permission gap.

        No ADMIN carve-out here: unlike the read-side tenant bypasses
        elsewhere (e.g. `UserProfileViewSet.get_queryset`), there is no
        existing precedent in this codebase for ADMIN writing content that
        references another tenant's objects, so this defaults to the
        strict check for every role.

        Fails closed on a missing tenant. The whole guard used to sit inside
        `if tenant is not None:`, which made it a check that could be turned
        off by the very condition it was defending against: no resolvable
        `request.tenant` meant no comparison at all, and the write sailed
        through to `CommentService.create_comment`, which stamps
        `tenant=None` onto a row pointing at somebody's post. A request that
        cannot say which tenant it belongs to has no business writing
        tenant-scoped content.
        """
        request = self.context.get("request")
        tenant = getattr(request, "tenant", None) if request else None
        post = attrs.get("post")
        parent = attrs.get("parent")
        if tenant is None:
            if post is not None or parent is not None:
                raise serializers.ValidationError(
                    "Cannot determine the tenant for this request."
                )
            return attrs
        if post is not None and str(post.tenant_id) != str(tenant.pk):
            raise serializers.ValidationError(
                "Cannot comment on a post from another tenant."
            )
        if parent is not None and str(parent.tenant_id) != str(tenant.pk):
            raise serializers.ValidationError(
                "Cannot reply to a comment from another tenant."
            )
        # Same tenant is not the same as visible. This whole guard reasoned
        # about tenants and stopped there, so within one tenant any member
        # holding a PRIVATE post's UUID could comment on it -- measured, a 201,
        # and it incremented the author's comment counter. `PRIVATE` and
        # `FOLLOWERS` existed on the post and nowhere below it.
        from apps.social.visibility import may_see_post

        if post is not None and not may_see_post(request, post):
            raise serializers.ValidationError(
                "No such post."
            )
        if parent is not None and not may_see_post(request, parent.post):
            raise serializers.ValidationError(
                "No such comment."
            )
        return attrs


class CommentListSerializer(serializers.ModelSerializer):
    """Lightweight serializer for listing comments."""

    author_name = serializers.CharField(source="author.display_name", read_only=True, default="")
    author_username = serializers.CharField(source="author.username", read_only=True)
    #: 当前用户在这条上的表态(视图注解 `my_reaction`,`soul_circle.my_reaction_of`);没有为 null。
    my_reaction = serializers.ChoiceField(choices=ReactionType.choices, allow_null=True, read_only=True)
    reaction_count = serializers.IntegerField(
        source="visible_reaction_count", read_only=True, help_text="未删除的表态数。",
    )

    class Meta:
        model = Comment
        fields = [
            "id",
            "post",
            "author",
            "author_name",
            "author_username",
            "parent",
            "content",
            "moderation_status",
            "reaction_count",
            "my_reaction",
            "create_time",
        ]


# ---------------------------------------------------------------------------
# Reaction serializers
# ---------------------------------------------------------------------------

class ReactionSerializer(serializers.ModelSerializer):
    user_name = serializers.CharField(source="user.display_name", read_only=True, default="")

    class Meta:
        model = Reaction
        fields = [
            "id",
            "user",
            "user_name",
            "post",
            "comment",
            "reaction_type",
            "tenant",
            "create_time",
        ]
        read_only_fields = ["id", "user", "tenant", "create_time"]

    def validate_reaction_type(self, value):
        if value not in ReactionType.values:
            raise serializers.ValidationError(f"Invalid reaction type: {value}")
        return value

    def validate(self, attrs):
        post = attrs.get("post")
        comment = attrs.get("comment")
        if bool(post) == bool(comment):
            raise serializers.ValidationError(
                "Exactly one of 'post' or 'comment' must be provided."
            )
        return attrs


class ReactionCreateSerializer(serializers.ModelSerializer):
    """Serializer for creating reactions."""

    class Meta:
        model = Reaction
        fields = ["id", "post", "comment", "reaction_type"]
        read_only_fields = ["id"]

    def validate(self, attrs):
        """Same hole as `CommentCreateSerializer.validate` above, one model
        over: `post`/`comment` are unscoped PrimaryKeyRelatedFields, and
        `ReactionService.add_reaction` stamps the new row with the caller's
        tenant regardless of which tenant the target actually belongs to.
        Both `Post` and `Comment` carry their own `tenant` FK directly, so
        whichever target is supplied is checked straight off that field —
        no need to go through `comment.post.tenant`.

        No ADMIN carve-out — see the note in CommentCreateSerializer.validate.
        Fails closed on a missing tenant for the same reason given there: the
        `if tenant is not None:` this replaces meant the guard switched itself
        off exactly when it could not prove the request was in-tenant.
        """
        request = self.context.get("request")
        tenant = getattr(request, "tenant", None) if request else None
        post = attrs.get("post")
        comment = attrs.get("comment")
        if tenant is None:
            if post is not None or comment is not None:
                raise serializers.ValidationError(
                    "Cannot determine the tenant for this request."
                )
            return attrs
        if post is not None and str(post.tenant_id) != str(tenant.pk):
            raise serializers.ValidationError(
                "Cannot react to a post from another tenant."
            )
        if comment is not None and str(comment.tenant_id) != str(tenant.pk):
            raise serializers.ValidationError(
                "Cannot react to a comment from another tenant."
            )
        # Same tenant is not the same as visible -- see the equivalent note in
        # CommentCreateSerializer.validate. Reacting to a PRIVATE post was a
        # 201 and it moved the author's reaction counter.
        from apps.social.visibility import may_see_post

        target_post = post if post is not None else getattr(comment, "post", None)
        if target_post is not None and not may_see_post(request, target_post):
            raise serializers.ValidationError(
                "No such post."
            )
        # Visible is not the same as open: a PENDING / HIDDEN post or comment is visible to its author
        # only, and a reaction there would count (and light a lamp) on something nobody else can see.
        # The soul circle refuses the same (soul_circle.toggle_reaction filters PUBLISHED).
        for target in (target_post, comment):
            if target is not None and target.moderation_status != ModerationStatus.PUBLISHED:
                raise serializers.ValidationError(
                    "Only published content takes reactions.", code="not_published"
                )
        return attrs


# ---------------------------------------------------------------------------
# Follow serializers
# ---------------------------------------------------------------------------

class FollowSerializer(serializers.ModelSerializer):
    follower_name = serializers.CharField(source="follower.display_name", read_only=True, default="")
    following_name = serializers.CharField(source="following.display_name", read_only=True, default="")

    class Meta:
        model = Follow
        fields = [
            "id",
            "follower",
            "follower_name",
            "following",
            "following_name",
            "tenant",
            "create_time",
        ]
        read_only_fields = ["id", "follower", "tenant", "create_time"]

    def validate(self, attrs):
        follower = attrs.get("follower")
        following = attrs.get("following")
        if follower and following and follower == following:
            raise serializers.ValidationError("Users cannot follow themselves.")
        return attrs


class FollowCreateSerializer(serializers.ModelSerializer):
    """Serializer for creating follow relationships."""

    class Meta:
        model = Follow
        fields = ["id", "following"]
        read_only_fields = ["id"]

    def validate_following(self, value):
        """`following` is an unscoped PrimaryKeyRelatedField over the whole
        User table, so POST /follows/ with a foreign user's pk used to create
        a Follow edge pointing out of the caller's tenant — `Follow.save()`
        stamps the row with the *caller's* tenant regardless of where the
        target lives, so the edge's tenant FK disagreed with its `following`
        FK. This is the same hole `FollowViewSet.toggle` had, one door over;
        both are closed the same way.

        No ADMIN carve-out — see the note in CommentCreateSerializer.validate.

        Unlike the comment/reaction guards, this one has to fail closed when
        there is no resolvable tenant: `following` alone carries no tenant to
        compare against, so "no tenant" cannot mean "nothing to check".
        """
        request = self.context.get("request")
        tenant = getattr(request, "tenant", None) if request else None
        if tenant is None or str(getattr(value, "tenant_id", None)) != str(tenant.pk):
            raise serializers.ValidationError(
                "Cannot follow a user from another tenant."
            )
        # Soul accounts live in the soul circle (apps/social/soul_circle.py);
        # an officer-API follow edge onto one would be invisible to both sides.
        if getattr(value, "role", None) == "SOUL":
            raise serializers.ValidationError("Cannot follow a soul account.")
        return value


# ---------------------------------------------------------------------------
# UserProfile serializers
# ---------------------------------------------------------------------------

class UserProfileSerializer(serializers.ModelSerializer):
    username = serializers.CharField(source="user.username", read_only=True)
    display_name = serializers.CharField(source="user.display_name", read_only=True, default="")
    # The account's uploaded avatar, as an absolute URL on this site (null when
    # none). Absolute because the dev frontend runs on another origin than the
    # API; behind nginx the host is the site's own, which `img-src 'self'` allows.
    avatar = serializers.ImageField(source="user.avatar", read_only=True)

    class Meta:
        model = UserProfile
        fields = [
            "id",
            "user",
            "username",
            "display_name",
            "bio",
            "avatar",
            "followers_count",
            "following_count",
            "post_count",
        ]
        read_only_fields = [
            "id",
            "user",
            "followers_count",
            "following_count",
            "post_count",
        ]


class UserProfileUpdateSerializer(serializers.ModelSerializer):
    """Serializer for updating the profile bio. The avatar has its own upload
    endpoint (AvatarUploadSerializer)."""

    class Meta:
        model = UserProfile
        fields = ["id", "bio"]
        read_only_fields = ["id"]


AVATAR_MAX_BYTES = images.MAX_BYTES
AVATAR_EDGE = 512


class AvatarUploadSerializer(serializers.Serializer):
    """One image file, multipart field `avatar`.

    Nothing the client says about the file is believed: not the extension, not
    the Content-Type, not the name. `apps/social/images.py::reencode` checks the
    magic bytes, decodes with Pillow and re-encodes — scaled to fit AVATAR_EDGE,
    orientation applied, with no EXIF (GPS included), ICC profile or text chunks.
    The same function checks 朋友圈 post images (apps/social/media.py).
    Stored under a random name.
    """

    avatar = serializers.FileField()

    def validate_avatar(self, upload):
        try:
            image = images.reencode(upload, max_edge=AVATAR_EDGE, max_bytes=AVATAR_MAX_BYTES)
        except images.ImageRejectedError as exc:
            if exc.code == "too_large":
                raise serializers.ValidationError(
                    f"Avatar must be at most {AVATAR_MAX_BYTES // (1024 * 1024)} MB."
                ) from None
            raise serializers.ValidationError(str(exc)) from None
        image.file.name = f"{uuid.uuid4().hex}.{image.extension}"
        return image.file


class FollowToggleRequestSerializer(serializers.Serializer):
    """Body of `follows/toggle`: the target user's id (User's pk is a BigAutoField)."""

    following = serializers.IntegerField(min_value=1)


class FollowToggleResultSerializer(serializers.Serializer):
    """`{"following": true|false}` — the state `toggle` left the edge in.

    Schema-only, never instantiated. Note the collision this documents away:
    the request body's `following` is the **target user's id**, and the
    response's `following` is a **boolean** saying whether the edge now exists.
    Same key, two types, one round trip.
    """

    following = serializers.BooleanField()
