/**
 * The soul circle, soul side: `/me/social/*`. Rides `soulHttp` (./soul) — the
 * soul token, the soul refresh, the password-change gate — so none of that is
 * restated here. backend/apps/social/soul_views.py is the contract.
 *
 * What a soul can see is decided server-side in one place
 * (backend/apps/social/soul_circle.py): same civilization (where the soul is
 * NOW, not where it came from), four visibility levels, pending/hidden content
 * only to its author. A client never filters to enforce that.
 */
import { soulHttp } from "./soul";
import type { components } from "./generated/schema";

type Schemas = components["schemas"];
export type SoulCard = Schemas["SoulCard"];
export type SoulSearchResult = Schemas["SoulSearchResult"];
export type SoulRelationCard = Schemas["SoulRelationCard"];
export type SoulProfile = Schemas["SoulProfile"];
export type SoulPost = Schemas["SoulPost"];
/**
 * `can_delete`: mine, or any comment under my own post. `deleted_by_post_author`: only its writer still gets it, with
 * no content — the row says why it is gone. Hand-written and optional until the schema is regenerated.
 */
export type SoulComment = Schemas["SoulComment"] & { can_delete?: boolean; deleted_by_post_author?: boolean };
export type SoulSocialStatus = Schemas["SoulSocialStatus"];
export type SoulReactionState = Schemas["SoulReactionState"];
export type SoulReportResult = Schemas["SoulReportResult"];
export type SoulPostVisibility = Schemas["SoulPostCreate"]["visibility"];
export type SoulReactionType = Schemas["SoulReactionRequest"]["reaction_type"];
export type SoulReportTarget = Schemas["SoulReportRequest"]["target_type"];
export type SoulReportReason = Schemas["SoulReportRequest"]["reason"];
export type PaginatedSoulPosts = Schemas["PaginatedSoulPosts"];
export type PaginatedSoulComments = Omit<Schemas["PaginatedSoulComments"], "results"> & { results: SoulComment[] };
export type PaginatedSoulCards = Schemas["PaginatedSoulCards"];
/** 「互动消息」的一行(第四十批 S-a):`actor` 是这一行的第一个人,`count` 是这一行的人数。 */
export type SoulInteraction = Schemas["SoulInteraction"];
export type SoulInteractionKind = Schemas["SoulInteractionKindEnum"];
export type PaginatedSoulInteractions = Schemas["PaginatedSoulInteractions"];
export type { PostMedia } from "../domain/postMedia";
export type SoulPostMediaUpload = Schemas["SoulPostMediaUpload"];

export { SOUL_POST_MEDIA_MAX, mediaGridColumns, mediaUrl } from "../domain/postMedia";

const get = <T>(url: string, params?: object) => soulHttp.get<T>(url, { params }).then((r) => r.data);

export const soulSocialApi = {
  /** Ask first: `can_write` false while muted; `reports_remaining` of the 24 h allowance; `unread_interactions` for 「互动」. */
  status: () => get<SoulSocialStatus>("/me/social/status/"),
  /** 别人评论 / 回复 / 表态 / 点长明灯 / 关注我的记录,新的在前,90 天内。只读:标已读是 `readInteractions`。 */
  interactions: (page?: number) => get<PaginatedSoulInteractions>("/me/social/interactions/", { page }),
  /** 打开「互动消息」即全部已读。 */
  readInteractions: () => soulHttp.post("/me/social/interactions/read/").then(() => undefined),
  /**
   * This civilization + followed. `author` narrows it to one soul's posts (profile page);
   * `following` to its own posts and the souls it follows.
   */
  feed: (params: { page?: number; author?: number; following?: boolean } = {}) =>
    get<PaginatedSoulPosts>("/me/social/feed/", params),
  /**
   * 201 with `moderation_status`: PENDING when it hit the word list — show that, it is not visible yet.
   * `media`: ids from `uploadMedia`, in display order (at most 9). Text may be empty when there are images.
   */
  createPost: (content: string, visibility: SoulPostVisibility = "TENANT", media: string[] = [], txnId?: string) =>
    soulHttp
      .post<SoulPost>("/me/social/feed/", { content, visibility, ...(media.length ? { media } : {}), ...(txnId ? { txn_id: txnId } : {}) })
      .then((r) => r.data),
  /**
   * Upload one image before posting. `body` is a multipart body the HOST builds
   * (the image under `file`) — see `socialApi.uploadAvatar` for why core cannot
   * build it and why the Content-Type is explicit. `onProgress` gets 0..1.
   * 400 `not_an_image` / `too_large` / `too_many_pixels`, 409 `too_many_pending`.
   */
  uploadMedia: (body: FormData, onProgress?: (fraction: number) => void) =>
    soulHttp
      .post<SoulPostMediaUpload>("/me/social/media/", body, {
        headers: { "Content-Type": "multipart/form-data" },
        onUploadProgress: onProgress
          ? (e) => onProgress(e.total ? Math.min(1, e.loaded / e.total) : 0)
          : undefined,
      })
      .then((r) => r.data),
  /** Drop an uploaded image that was not posted (file and row are deleted). */
  removeMedia: (id: string) => soulHttp.delete(`/me/social/media/${id}/`).then(() => undefined),
  post: (id: string) => get<SoulPost>(`/me/social/posts/${id}/`),
  deletePost: (id: string) => soulHttp.delete(`/me/social/posts/${id}/`).then(() => undefined),
  comments: (postId: string, page?: number) =>
    get<PaginatedSoulComments>(`/me/social/posts/${postId}/comments/`, { page }),
  comment: (postId: string, content: string, parent?: string, txnId?: string) =>
    soulHttp
      .post<SoulComment>(`/me/social/posts/${postId}/comments/`, { content, ...(parent ? { parent } : {}), ...(txnId ? { txn_id: txnId } : {}) })
      .then((r) => r.data),
  deleteComment: (id: string) => soulHttp.delete(`/me/social/comments/${id}/`).then(() => undefined),
  /**
   * One reaction per soul per post: same type again removes it, a different type switches.
   * ETERNAL_LIGHT is final — after it, any call is 409 `eternal_light_locked`.
   */
  react: (postId: string, reaction_type: SoulReactionType = "LIKE") =>
    soulHttp.post<SoulReactionState>(`/me/social/posts/${postId}/reaction/`, { reaction_type }).then((r) => r.data),
  /** Display name (contains) or soul code (exact). The code is never returned. */
  /** The server answers a bare list; a full page (20) may have a next one, ask for `page + 1` until one comes back short. */
  search: (q: string, page = 1) => get<SoulSearchResult[]>("/me/social/search/", { q, ...(page > 1 ? { page } : {}) }),
  /**
   * Change this soul's circle display name. Refusals, all leaving the old name in place:
   * 400 `display_name_length` (2–20 after trim), 400 `display_name_sensitive` (never saved
   * as pending), 400 `display_name_reserved` (reads as a hall or an officer), 409 `display_name_taken` (another
   * current soul here has it, any case), 429 `rename_limit` (three a day).
   */
  rename: (display_name: string) =>
    soulHttp.patch<SoulCard>("/me/social/profile/", { display_name }).then((r) => r.data),
  profile: (userId: number) => get<SoulProfile>(`/me/social/users/${userId}/`),
  follow: (userId: number) => soulHttp.post(`/me/social/users/${userId}/follow/`).then(() => true),
  unfollow: (userId: number) => soulHttp.delete(`/me/social/users/${userId}/follow/`).then(() => false),
  following: (page?: number) => get<PaginatedSoulCards>("/me/social/following/", { page }),
  followers: (page?: number) => get<PaginatedSoulCards>("/me/social/followers/", { page }),
  /** `counted` false: this soul already reported it (idempotent, costs nothing). 429 `report_limit`. */
  report: (target_type: SoulReportTarget, target_id: string | number, reason: SoulReportReason, detail = "") =>
    soulHttp
      .post<SoulReportResult>("/me/social/reports/", { target_type, target_id: String(target_id), reason, detail })
      .then((r) => r.data),
};
