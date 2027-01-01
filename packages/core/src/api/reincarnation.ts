import { api, responseCode, responseData, responseStatus } from "./client";
import type { HistoricalDate } from "../domain/dates";
import type { PaginatedResponse } from "./users";
import type { components } from "./generated/schema";

export interface Reincarnation {
  id: string;
  soul: string;
  soul_name?: string;
  /** 灵魂编号(没开过号的为 null);转生登记簿的「灵魂」列。 */
  soul_code?: string | null;
  /** 登记这次转生的殿的文明(CHINESE / GREEK …);全局登记簿的「形态」列按它选词。 */
  civilization?: string | null;
  disposition: string | null;
  /** Code of the realm this life was served in, not where the soul went. */
  target_realm: string;
  /** Its name in the reader's language; null when the row links no disposition for it. */
  target_realm_name?: string | null;
  rebirth_form: string;
  cycle_count: number;
  previous_realm: string;
  new_identity: string;
  notes: string;
  reincarnated_at: string;
  /** The hall of another civilization an old rebirth went to (rebirth stays home since 2027-01-01); null for the rest. */
  to_hall?: { code: string; display_name: string } | null;
}

/**
 * One row of `GET /reincarnation/quota/` (2026-10-24): this calendar month's rebirths on a path against
 * its limit — `null` = no limit, 0 = none this month. The paths of the hall's own civilization: the six of
 * Diyu, `OTHER` for the Greeks, none where nobody is reborn. A plain list: the schema calls it paginated only because the viewset has a paginator; the action does not use it.
 */
export type RebirthQuotaUsage = components["schemas"]["RebirthQuotaUsage"];

/** One row of `GET /reincarnation/awaiting/`: approved, the rebirth still to be done (longest waiting first). */
export type AwaitingRebirth = components["schemas"]["AwaitingRebirth"];

/** The 409 `reborn` answers when the chosen path is full this month; the soul stays where it was. */
export interface RebirthQuotaFull {
  code: "rebirth_quota_full";
  rebirth_form: string;
  limit: number;
  used: number;
}

/** The 409 body when `error` is a rebirth refused for a full path; null for anything else. */
export function rebirthQuotaFullOf(error: unknown): RebirthQuotaFull | null {
  const d = responseData<RebirthQuotaFull>(error);
  if (responseStatus(error) !== 409 || responseCode(error) !== "rebirth_quota_full" || typeof d?.rebirth_form !== "string") return null;
  return { code: "rebirth_quota_full", rebirth_form: d.rebirth_form, limit: Number(d.limit), used: Number(d.used) };
}

/** 409 `reborn` / `complete` answers for a soul of Diyu that has not drunk Mengpo's soup; the soul stays awaiting rebirth. */
export function soupNotTakenOf(error: unknown): boolean {
  return responseStatus(error) === 409 && responseCode(error) === "soup_not_taken";
}

/** 409 `reborn` / `complete` answers when the business forbids the rebirth (2026-10-27); the soul stays where it was.
 *  `term_not_served` (2026-10-29) also carries `term_end` — see `rebirthTermEndOf`. `disposition_not_executed`
 *  (2026-10-29): a disposition of this life was never executed. `origin_flow_open` (2026-10-29, review R): an
 *  original judgment's approval workflow is still running. `open_judgment` (2026-11-01): the soul still has an open
 *  judgment (carries `open_judgment_ids`). `rebirth_seat_required` (2027-01-01): the path's places left this month are
 *  for souls ahead in line, or, for 7 days from the opening, to be taken in the App. */
export function rebirthBlockedOf(
  error: unknown
):
  | "plan_in_progress"
  | "eternal_sentence"
  | "rebirth_not_approved"
  | "term_not_served"
  | "disposition_not_executed"
  | "origin_flow_open"
  | "open_judgment"
  | "rebirth_seat_required"
  | null {
  const c = responseCode(error);
  return responseStatus(error) === 409 &&
    (c === "plan_in_progress" || c === "eternal_sentence" || c === "rebirth_not_approved" || c === "term_not_served" ||
      c === "disposition_not_executed" || c === "origin_flow_open" || c === "open_judgment" ||
      c === "rebirth_seat_required")
    ? c
    : null;
}

/** The `term_end` of a 409 `term_not_served`, or null. */
export function rebirthTermEndOf(error: unknown): HistoricalDate | null {
  const end = responseData<{ term_end: HistoricalDate }>(error)?.term_end;
  return responseCode(error) === "term_not_served" && end ? end : null;
}

/** 400 `rebirth_form_reason_required` (2026-10-29): the chosen path differs from the soul's approved wish
 *  (`desired`) or, with no application, from what the merit balance suggests (`suggested`, 2027-01-01), and no reason
 *  was given. null for any other error. */
export function rebirthReasonRequiredOf(error: unknown): { desired: string | null; suggested: string | null } | null {
  if (responseStatus(error) !== 400 || responseCode(error) !== "rebirth_form_reason_required") return null;
  const d = responseData<{ desired_form: string | null; suggested_form: string | null }>(error);
  return { desired: d?.desired_form || null, suggested: d?.suggested_form || null };
}

/** 409 `rebirth_path_consent_required` (2027-01-01): the path the soul asked for has no place for it now, so another
 *  path needs its own consent first (`reincarnationApi.proposePath`). */
export const rebirthConsentRequiredOf = (error: unknown): boolean =>
  responseStatus(error) === 409 && responseCode(error) === "rebirth_path_consent_required";

const PROPOSE_REFUSALS = ["rebirth_not_approved", "rebirth_path_same", "rebirth_seat_held"] as const;

/** Why `proposePath` was refused; null for a code this build does not know. */
export function proposePathRefusalOf(error: unknown): (typeof PROPOSE_REFUSALS)[number] | null {
  const c = responseCode(error);
  return PROPOSE_REFUSALS.find((known) => known === c) ?? null;
}

/** The refusal code of `drinkSoup` (409: `not_diyu` / `not_reincarnating` / `soup_already_taken`), else null. */
export function soupRefusalOf(error: unknown): "not_diyu" | "not_reincarnating" | "soup_already_taken" | null {
  const c = responseCode(error);
  return responseStatus(error) === 409 && (c === "not_diyu" || c === "not_reincarnating" || c === "soup_already_taken") ? c : null;
}

/** A path is full when it has a limit and this month's count has reached it (0 = full from the first day). */
export const quotaIsFull = (row: Pick<RebirthQuotaUsage, "limit" | "used"> | undefined): boolean =>
  row != null && row.limit != null && row.used >= row.limit;

export const reincarnationApi = {
  /** 筛选只有后端已有的:`soul`、`rebirth_form`(单值)、`cycle_count`;`ordering` 可按 `reincarnated_at` / `cycle_count`。 */
  list: (params?: Record<string, string>) => api.get<PaginatedResponse<Reincarnation>>("/reincarnation/", { params }),
  reborn: (data: object) => api.post<Reincarnation>("/reincarnation/reborn/", data),
  /** Ask the soul to take another path (it answers in the App). A second request replaces the first. */
  proposePath: (soulId: string, rebirthForm: string, reason: string) =>
    api.post<components["schemas"]["ProposePathResult"]>("/reincarnation/propose-path/", {
      soul_id: soulId,
      rebirth_form: rebirthForm,
      reason,
    }),
  /** 登记这一世已饮孟婆汤。没有撤销:登记后只会在转世完成时清空。 */
  drinkSoup: (soulId: string) => api.post<{ soul_id: string; soup_taken_at: string }>("/reincarnation/drink-soup/", { soul_id: soulId }),
  awaiting: () => api.get<PaginatedResponse<AwaitingRebirth>>("/reincarnation/awaiting/"),
  /** The caller's hall, this month, per path. */
  quota: () => api.get<RebirthQuotaUsage[]>("/reincarnation/quota/"),
};
