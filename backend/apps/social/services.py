"""
Business logic for the social domain.
Handles denormalized counters, follow/unfollow, and profile sync.
"""
from django.db import transaction
from django.db.models import F

from apps.core.problems import Refusal
from apps.core.shard_reads import MASTER, read_context
from apps.social.models import Comment, Follow, Post, Reaction, UserProfile


class PostService:
    """Service for post-related business logic."""

    @staticmethod
    def increment_comment_count(post_id, tenant=None):
        """
        Increment the denormalized comment count on a post.

        `tenant` is optional but should be supplied by any caller that has
        one in scope — when present, a post_id belonging to a different
        tenant is silently skipped (the filter simply matches nothing)
        rather than updated. Optional because some callers (e.g. tests
        exercising the counter directly) have no tenant in scope and the
        old untenanted behavior must keep working for them.
        """
        qs = Post.objects.filter(pk=post_id)
        if tenant is not None:
            qs = qs.filter(tenant=tenant)
        qs.update(comment_count=F("comment_count") + 1)

    @staticmethod
    def decrement_comment_count(post_id, tenant=None):
        """Decrement the denormalized comment count on a post."""
        qs = Post.objects.filter(pk=post_id, comment_count__gt=0)
        if tenant is not None:
            qs = qs.filter(tenant=tenant)
        qs.update(comment_count=F("comment_count") - 1)

    @staticmethod
    def increment_reaction_count(post_id, tenant=None):
        """Increment the denormalized reaction count on a post."""
        qs = Post.objects.filter(pk=post_id)
        if tenant is not None:
            qs = qs.filter(tenant=tenant)
        qs.update(reaction_count=F("reaction_count") + 1)

    @staticmethod
    def decrement_reaction_count(post_id, tenant=None):
        """Decrement the denormalized reaction count on a post."""
        qs = Post.objects.filter(pk=post_id, reaction_count__gt=0)
        if tenant is not None:
            qs = qs.filter(tenant=tenant)
        qs.update(reaction_count=F("reaction_count") - 1)

    @staticmethod
    def increment_post_count(user_id):
        """Increment the user's post count in their profile."""
        profile, _ = UserProfile.objects.get_or_create(user_id=user_id)
        profile.post_count = F("post_count") + 1
        profile.save(update_fields=["post_count"])


class CommentService:
    """Service for comment-related business logic."""

    @staticmethod
    @transaction.atomic
    def create_comment(author, post, content, parent=None, tenant=None, moderation_status=None, **moderation):
        """
        Create a comment and increment the post's comment count.

        `moderation_status` is for the soul circle (apps/social/soul_circle.py),
        where a comment hitting the sensitive-word list starts PENDING. Omitted,
        the model default (PUBLISHED) applies, as it always did.
        `moderation` carries `moderated_at` / `moderation_reason` when a HIDE
        word hid the comment at write time (moderation.Screening).
        """
        extra = {"moderation_status": moderation_status} if moderation_status else {}
        comment = Comment.objects.create(
            author=author,
            post=post,
            content=content,
            parent=parent,
            tenant=tenant or post.tenant,
            **extra,
            **moderation,
        )
        PostService.increment_comment_count(post.pk, tenant=post.tenant)
        return comment

    @staticmethod
    @transaction.atomic
    def delete_comment(comment, by=None, reason=""):
        """
        Delete a comment and decrement the post's comment count.
        """
        post_id = comment.post_id
        post_tenant = comment.tenant
        comment.soft_delete(user=by, reason=reason)
        PostService.decrement_comment_count(post_id, tenant=post_tenant)


class ReactionService:
    """Service for reaction-related business logic."""

    @staticmethod
    @transaction.atomic
    def add_reaction(user, reaction_type, post=None, comment=None, tenant=None):
        """
        Add or update a reaction. Returns (reaction, created).

        `target_kwargs` pins the lookup/create to a specific already-resolved
        post or comment row, so a bare user+target filter cannot cross a
        tenant boundary on its own — the target itself is the tenant
        boundary. `tenant` (falling back to the target's own tenant) is
        still threaded through to the counter updates below so that a
        mismatched/stale tenant value never causes a *different* post's
        counter to move.
        """
        target_kwargs = {}
        if post:
            target_kwargs["post"] = post
            post_id = post.pk
        else:
            target_kwargs["comment"] = comment
            post_id = None

        target = post or comment
        effective_tenant = tenant or target.tenant

        existing = Reaction.objects.filter(user=user, **target_kwargs).first()
        if existing:
            if existing.reaction_type == reaction_type:
                # Same reaction — remove (toggle off)
                existing.delete()
                if post_id:
                    PostService.decrement_reaction_count(post_id, tenant=effective_tenant)
                return existing, False
            # Different reaction — update
            existing.reaction_type = reaction_type
            existing.save(update_fields=["reaction_type"])
            return existing, False

        # New reaction
        reaction = Reaction.objects.create(
            user=user,
            reaction_type=reaction_type,
            tenant=effective_tenant,
            **target_kwargs,
        )
        if post_id:
            PostService.increment_reaction_count(post_id, tenant=effective_tenant)
        return reaction, True


class FollowService:
    """Service for follow/unfollow business logic."""

    @staticmethod
    def _recount(*users):
        """The two counters, written from the live edges and not by ±1 (4-M8): a count that once disagreed with the
        rows (a seed that wrote edges alone) made every unfollow fail its `>= 0` constraint for good. Both profiles
        are locked in pk order, so two people following each other at once do not wait on one another."""
        for user in users:
            UserProfile.objects.get_or_create(user=user)
        profiles = UserProfile.objects.select_for_update(of=("self",)).filter(
            user_id__in=[u.pk for u in users]).order_by("pk")
        for profile in profiles:
            # The edges where they are written: each civilization's own database, control on a single one.
            with read_context(MASTER):
                following = Follow.objects.filter(follower_id=profile.user_id).count()
                followers = Follow.objects.filter(following_id=profile.user_id).count()
            UserProfile.objects.filter(pk=profile.pk).update(following_count=following, followers_count=followers)

    @staticmethod
    @transaction.atomic
    def follow(follower, following, tenant):
        """
        Create a follow relationship. Returns (follow, created).
        Updates denormalized counters on both users' profiles.
        """
        if follower.pk == following.pk:
            raise Refusal("不能关注自己。", "self_follow", 400)

        follow, created = Follow.objects.get_or_create(
            follower=follower,
            following=following,
            tenant=tenant,
        )
        if created:
            FollowService._recount(follower, following)
        return follow, created

    @staticmethod
    @transaction.atomic
    def unfollow(follower, following, tenant):
        """
        Remove a follow relationship. Updates denormalized counters.
        """
        deleted, _ = Follow.objects.filter(
            follower=follower,
            following=following,
            tenant=tenant,
        ).delete()
        if deleted:
            FollowService._recount(follower, following)
        return deleted > 0

    @staticmethod
    def is_following(follower_id, following_id, tenant):
        """Check if follower is following the target user."""
        return Follow.objects.filter(
            follower_id=follower_id,
            following_id=following_id,
            tenant=tenant,
        ).exists()
