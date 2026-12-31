import { api } from "./client";
import type { components } from "./generated/schema";
import type { PaginatedResponse } from "./users";

/**
 * `/api/v1/social-moderation/` — the officer side of the soul circle.
 * backend/apps/social/moderation_{views,serializers}.py is the contract; every
 * endpoint needs the one codename `social.moderate`.
 *
 * Types come straight from the generated schema: this module is new, nothing
 * hand-written predates it that could drift.
 */
type Schemas = components["schemas"];
export type ModerationReport = Schemas["Report"];
export type ModeratedPost = Schemas["ModeratedPost"];
export type ModeratedComment = Schemas["ModeratedComment"];
export type SensitiveWord = Schemas["SensitiveWord"];
export type SocialMute = Schemas["SocialMute"];
export type ReportResolution = Schemas["ResolveReport"]["resolution"];
export type HandledContent = Schemas["HandledContent"];
/** Labels live in the bundles: `social_moderation.word_category.<member>` ("" → `NONE`). */
export type SensitiveWordCategory = Schemas["SocialSensitiveWordCategoryEnum"];
/** `social_moderation.word_action.<member>`. */
export type SensitiveWordAction = Schemas["SocialSensitiveWordActionEnum"];
/** Same list as a soul's report reasons; labels `social_moderation.reason.<member>`. */
export type ModerationReason = Schemas["SocialReportReasonEnum"];
/**
 * Why an officer hid or deleted something — pushed to the author (2026-10-16).
 * `reason_note` is required with OTHER (400 otherwise) and is then the text the author reads.
 */
export interface ModerationReasonInput {
  reason_code: ModerationReason;
  reason_note?: string;
}
export type ContentKind = "posts" | "comments";
export type ContentAction = "approve" | "hide" | "restore" | "delete";

export interface ModerationFilters {
  status?: string;
  moderation_status?: string;
  page?: number;
}

export interface NewSensitiveWord {
  word: string;
  /** Required on create since 2026-09-25; only words added before that are uncategorised (""). */
  category: SensitiveWordCategory;
  /** Omitted: REVIEW — what every word did before actions existed. */
  action?: SensitiveWordAction;
}

/** `PATCH sensitive-words/{id}/`: category every time (same rule as create); the rest keep their value when omitted. */
export interface SensitiveWordEdit {
  category: SensitiveWordCategory;
  action?: SensitiveWordAction;
  /** Same checks as create: trimmed, lower-cased, not empty; 409 `duplicate_word`. */
  word?: string;
}

/** The mute list's filters (E-08c). Unknown values answer an empty list. */
export interface MuteFilters {
  /** ACTIVE 禁言中 / EXPIRED 到期未解除 / LIFTED 已解除. */
  status?: "ACTIVE" | "EXPIRED" | "LIFTED";
  /** until − created_at: SHORT ≤ 7 days, MEDIUM 8–30, LONG > 30. */
  term?: "SHORT" | "MEDIUM" | "LONG";
  /** Executor's user id. */
  created_by?: number;
  /** Soul display name contains. */
  q?: string;
  page?: number;
}

/** A soul or an officer as the moderation API names them: id and display name, nothing else. */
export type ModerationPerson = Schemas["ModerationAuthor"];

export interface HandledFilters {
  type?: HandledContent["type"];
  handling?: HandledContent["handling"];
  page?: number;
  /** 处理日期闭区间,YYYY-MM-DD,按服务端时区切日。 */
  date_from?: string;
  date_to?: string;
}

export const socialModerationApi = {
  /** Default (no `status`): OPEN only — the queue, not the history. */
  reports: (params: ModerationFilters) =>
    api.get<PaginatedResponse<ModerationReport>>("/social-moderation/reports/", { params }),
  /** HIDE / DELETE act on the reported content; MUTE needs `mute_days`; 409 `already_resolved`. */
  resolveReport: (id: string, resolution: ReportResolution, note = "", muteDays?: number, why?: ModerationReasonInput) =>
    api.post<ModerationReport>(`/social-moderation/reports/${id}/resolve/`, {
      resolution,
      note,
      ...(muteDays ? { mute_days: muteDays } : {}),
      ...why,
    }),
  /** Default (no `moderation_status`): awaiting an officer — PENDING, plus HIDDEN by the word list and not yet confirmed. */
  content: <K extends ContentKind>(kind: K, params: ModerationFilters) =>
    api.get<PaginatedResponse<K extends "posts" ? ModeratedPost : ModeratedComment>>(
      `/social-moderation/${kind}/`,
      { params }
    ),
  /**
   * One post or comment in full — any moderation status, since the default
   * PENDING filter is list-only. 404 once it is deleted (the handled list's
   * `excerpt` is all that remains on this side).
   */
  item: <K extends ContentKind>(kind: K, id: string) =>
    api.get<K extends "posts" ? ModeratedPost : ModeratedComment>(`/social-moderation/${kind}/${id}/`),
  /** 409 `invalid_transition` when the row's current status does not allow it. */
  act: (kind: ContentKind, id: string, action: ContentAction, reason = "", why?: ModerationReasonInput) =>
    api.post(`/social-moderation/${kind}/${id}/${action}/`, { reason, ...why }),
  /** Each row carries `hits_30d` — hits over the last 30 days. */
  words: (params: { page?: number }) =>
    api.get<PaginatedResponse<SensitiveWord>>("/social-moderation/sensitive-words/", { params }),
  /** Stored trimmed and lower-cased; 409 `duplicate_word`; 400 without a category. */
  addWord: (word: NewSensitiveWord) => api.post<SensitiveWord>("/social-moderation/sensitive-words/", word),
  removeWord: (id: string) => api.delete(`/social-moderation/sensitive-words/${id}/`),
  updateWord: (id: string, edit: SensitiveWordEdit) =>
    api.patch<SensitiveWord>(`/social-moderation/sensitive-words/${id}/`, edit),
  /** 「改动作…」: all or nothing, 1–200 ids; 404 `not_found` with `missing`, like `removeWords`. */
  updateWords: (ids: string[], action: SensitiveWordAction) =>
    api.post<{ updated: number }>("/social-moderation/sensitive-words/batch-update/", { ids, action }),
  /** All or nothing, 1–200 ids; 404 `not_found` with `missing` when any id is not in this civilization's list. */
  removeWords: (ids: string[]) =>
    api.post<{ deleted: number }>("/social-moderation/sensitive-words/batch-delete/", { ids }),
  /**
   * ADMIN only (403 `admin_only` for anyone else): copy every word of another
   * civilization into the current one, keeping category and action. Words the
   * current list already has are skipped. The reply is two counts, never words.
   * `targetTenant`: the hall-less ADMIN must name the hall it copies into (400 `no_tenant` without it).
   * A hall's ADMIN gets 403 `shared_source_only` (2026-11-11): it may copy only from a shared site-wide list,
   * and there is none yet.
   */
  copyWords: (sourceTenant: string, targetTenant?: string) =>
    api.post<{ copied: number; skipped: number }>("/social-moderation/sensitive-words/copy-from/", {
      source_tenant: sourceTenant,
      ...(targetTenant ? { target_tenant: targetTenant } : {}),
    }),
  /** Hidden and officer-deleted posts and comments, newest first. */
  handled: (params: HandledFilters) =>
    api.get<PaginatedResponse<HandledContent>>("/social-moderation/handled/", { params }),
  mutes: (params: MuteFilters) => api.get<PaginatedResponse<SocialMute>>("/social-moderation/mutes/", { params }),
  /** 「禁言…」's picker: current-life souls now in this civilization, at most 20, by name. */
  muteSouls: (q: string) => api.get<ModerationPerson[]>("/social-moderation/mutes/souls/", { params: q ? { q } : {} }),
  /** Everyone who has muted someone in this civilization. */
  muteExecutors: () => api.get<ModerationPerson[]>("/social-moderation/mutes/executors/"),
  /** Only a soul currently in this civilization; 404 otherwise. 1–365 days, never permanent. */
  mute: (userId: number, days: number, reason = "") =>
    api.post<SocialMute>("/social-moderation/mutes/", { user_id: userId, days, reason }),
  /** 409 `already_lifted`. */
  liftMute: (id: string) => api.post<SocialMute>(`/social-moderation/mutes/${id}/lift/`),
};
