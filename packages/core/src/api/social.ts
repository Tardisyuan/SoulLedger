import { api } from "./client";
import type { PaginatedResponse } from "./users";
import type { components } from "./generated/schema";
import type { PostMedia } from "../domain/postMedia";

/** `GET /social/media/` — the composer's「最多 N 张」comes from here, not a constant. */
export type PostMediaLimits = components["schemas"]["PostMediaLimits"];
/** One uploaded image not yet on a post (same shape as the soul circle's). */
export type PostMediaUpload = components["schemas"]["SoulPostMediaUpload"];

/**
 * PostSerializer / PostListSerializer (backend/apps/social/serializers.py:12
 * and :56). The list serializer omits `tenant` and `update_time`, so both are
 * optional here — they were declared required and are absent from every
 * element of GET /social/posts/ and GET /social/posts/feed/.
 */
/** `moderation.Screening.outcome`: what the word list did to what was just written. */
export type ScreeningOutcome = "clean" | "masked" | "pending_review" | "hidden";

export interface Post {
  id: string;
  author: string;
  author_name: string;
  author_username: string;
  content: string;
  visibility: "PUBLIC" | "TENANT" | "FOLLOWERS" | "PRIVATE";
  comment_count: number;
  reaction_count: number;
  /** In display order; each `url` is signed for the current user (about an hour). */
  media: PostMedia[];
  /** 五种表态各自的数(未删除的)。 */
  reaction_counts: Record<"LIKE" | "LOVE" | "RESPECT" | "SYMPATHY" | "ETERNAL_LIGHT", number>;
  /** 当前用户在这条帖子上的表态,没有为 null(服务端注解;发帖的响应里没有)。 */
  my_reaction?: Reaction["reaction_type"] | null;
  tenant?: number;
  /** 非 PUBLISHED 只会出现在作者本人看到的数据里:PENDING=审核中,HIDDEN=已被隐藏。 */
  moderation_status?: "PUBLISHED" | "PENDING" | "HIDDEN";
  /** 只在发帖 / 改正文的响应里有值:这次写入过词表的结果(从不含命中的词)。 */
  screening?: ScreeningOutcome | null;
  /** 作者改过正文的时间;没改过为 null。 */
  edited_at?: string | null;
  create_time: string;
  update_time?: string;
}

/** CommentSerializer / CommentListSerializer (serializers.py:81 and :111). */
export interface Comment {
  id: string;
  post: string;
  author: string;
  author_name: string;
  author_username: string;
  parent: string | null;
  content: string;
  tenant?: number;
  /** 非 PUBLISHED 只会出现在作者本人看到的数据里,见 `Post.moderation_status`。 */
  moderation_status?: "PUBLISHED" | "PENDING" | "HIDDEN";
  /** 只在发评论的响应里有值,见 `Post.screening`。 */
  screening?: ScreeningOutcome | null;
  /** 未删除的表态数(列表与详情有;发评论的响应里没有)。 */
  reaction_count?: number;
  /** 当前用户在这条评论上的表态,没有为 null。 */
  my_reaction?: Reaction["reaction_type"] | null;
  create_time: string;
  update_time?: string;
}

export interface Reaction {
  id: string;
  user: string;
  user_name: string;
  post: string | null;
  comment: string | null;
  reaction_type: "LIKE" | "LOVE" | "RESPECT" | "SYMPATHY" | "ETERNAL_LIGHT";
  tenant: number;
  create_time: string;
}

export interface Follow {
  id: string;
  follower: string;
  follower_name: string;
  following: string;
  following_name: string;
  tenant: number;
  create_time: string;
}

export interface UserProfile {
  id: string;
  user: string;
  username: string;
  /** What its posts are signed with; "" when none is set (then the login name). */
  display_name: string;
  bio: string;
  /** Absolute URL of the account's uploaded avatar on this site, or null. */
  avatar: string | null;
  followers_count: number;
  following_count: number;
  post_count: number;
}

export const socialApi = {
  // Posts
  listPosts: (params?: Record<string, string | number | undefined>) =>
    api.get<PaginatedResponse<Post>>("/social/posts/", { params }),
  getPost: (id: string) => api.get<Post>(`/social/posts/${id}/`),
  /** `media`: ids from `uploadMedia`, in display order. Text may be empty when there are images. */
  createPost: (data: { content: string; visibility?: string; media?: string[] }) =>
    api.post<Post>("/social/posts/", data),
  mediaLimits: () => api.get<PostMediaLimits>("/social/media/").then((r) => r.data),
  /**
   * Upload one image before posting — the officer twin of `soulSocialApi.uploadMedia`
   * (same backend function: magic bytes, re-encode, EXIF stripped, 5 MB). `body` is the
   * host's multipart body with the image under `file`; see `uploadAvatar` for why the
   * Content-Type is explicit. 400 `not_an_image` / `too_large` / `too_many_pixels`,
   * 409 `too_many_pending`.
   */
  uploadMedia: (body: FormData, onProgress?: (fraction: number) => void) =>
    api
      .post<PostMediaUpload>("/social/media/", body, {
        headers: { "Content-Type": "multipart/form-data" },
        onUploadProgress: onProgress
          ? (e) => onProgress(e.total ? Math.min(1, e.loaded / e.total) : 0)
          : undefined,
      })
      .then((r) => r.data),
  /** Drop an uploaded image that was not posted (file and row are deleted). */
  removeMedia: (id: string) => api.delete(`/social/media/${id}/`).then(() => undefined),
  updatePost: (id: string, data: Partial<Post>) =>
    api.patch<Post>(`/social/posts/${id}/`, data),
  deletePost: (id: string) => api.delete<void>(`/social/posts/${id}/`),
  /**
   * Bimodal, and deliberately typed as such: the action paginates normally
   * (backend/apps/social/views.py:108) but short-circuits to a bare `[]` when
   * the request carries no tenant (views.py:112).
   */
  feed: (params?: Record<string, string | number | undefined>) =>
    api.get<PaginatedResponse<Post> | Post[]>("/social/posts/feed/", { params }),

  // Comments
  listComments: (params?: Record<string, string | number | undefined>) =>
    api.get<PaginatedResponse<Comment>>("/social/comments/", { params }),
  createComment: (data: { post: string; content: string; parent?: string }) =>
    api.post<Comment>("/social/comments/", data),
  deleteComment: (id: string) => api.delete<void>(`/social/comments/${id}/`),

  // Reactions
  listReactions: (params?: Record<string, string | number | undefined>) =>
    api.get<PaginatedResponse<Reaction>>("/social/reactions/", { params }),
  addReaction: (data: { post?: string; comment?: string; reaction_type: string }) =>
    api.post<Reaction>("/social/reactions/", data),
  deleteReaction: (id: string) => api.delete<void>(`/social/reactions/${id}/`),

  // Follows
  listFollows: (params?: Record<string, string | number | undefined>) =>
    api.get<PaginatedResponse<Follow>>("/social/follows/", { params }),
  follow: (data: { following: string }) =>
    api.post<Follow>("/social/follows/", data),
  unfollow: (id: string) => api.delete<void>(`/social/follows/${id}/`),
  toggleFollow: (followingId: string) =>
    api.post<{ following: boolean }>("/social/follows/toggle/", { following: followingId }),
  // Bare arrays — both @actions serialize and return directly
  // (backend/apps/social/views.py:271 and :281), unlike the viewset's list.
  following: () => api.get<Follow[]>("/social/follows/following/"),
  followers: () => api.get<Follow[]>("/social/follows/followers/"),

  // Profiles
  getProfile: (id: string) => api.get<UserProfile>(`/social/profiles/${id}/`),
  updateProfile: (id: string, data: Partial<UserProfile>) =>
    api.patch<UserProfile>(`/social/profiles/${id}/`, data),
  myProfile: () => api.get<UserProfile>("/social/profiles/me/"),
  /**
   * `body` is a multipart body the HOST builds — `FormData` with the image
   * under `avatar`, on the web and on React Native alike. This package cannot
   * name that type: it compiles without the DOM lib, and `FormData` is on the
   * domBoundary banned list. The explicit Content-Type matters: the client's
   * default is application/json, and axios serializes a FormData body to JSON
   * under that header — the file would be dropped. With multipart set, the
   * browser adapter replaces it with the boundary-carrying header itself.
   */
  uploadAvatar: (body: object) =>
    api.post<UserProfile>("/social/profiles/me/avatar/", body, {
      headers: { "Content-Type": "multipart/form-data" },
    }),
};
