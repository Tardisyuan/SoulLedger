import { api } from "./client";
import type { components } from "./generated/schema";
import type { Problem } from "./problem";
import type { PaginatedResponse } from "./users";
import type { CrossJudgmentWorkflowSummary } from "./workflow";

export interface DispatchRecord {
  id: string;
  source_tenant: number;
  source_tenant_code: string;
  /** Null only on a DRAFT that has no target civilization yet. */
  target_tenant: number | null;
  target_tenant_code: string | null;
  /** Null only on a DRAFT that has no soul yet — a proposal always has both. */
  soul: string | null;
  soul_name: string | null;
  /** The realm of the target tenant the soul is put in on execution; null = not chosen. */
  target_realm: string | null;
  /**
   * The proposing user's **integer primary key**, or null.
   *
   * WAS `string`, AND THAT IS WHY `app/dispatch/[id]/page.tsx:202` RENDERS AN
   * ID. `DispatchRecord.dispatched_by` is a plain `ForeignKey` to
   * `authentication.User` with `on_delete=SET_NULL, null=True` and no `source=`
   * override, so DRF serialises it as the pk — a number. Two independent
   * derivations agree: the model declaration, and the generated
   * `components["schemas"]["DispatchRecord"]["dispatched_by"]`, which is
   * `number | null`.
   *
   * The page renders `{dispatch.dispatched_by_name || dispatch.dispatched_by}`.
   * `dispatched_by_name` is `CharField(source="dispatched_by.username",
   * allow_null=True)`, so when the proposing account is gone the fallback fires
   * and the screen shows a bare user id where a username belongs. Typing this
   * `string` is what made that read as a sensible fallback. The render site is
   * in `frontend/app/`, out of scope for this change and left alone
   * deliberately — the type now tells the truth, and the defect is visible.
   */
  dispatched_by: number | null;
  /** Null when the proposing account has been deleted — `allow_null=True` on
   *  `CharField(source="dispatched_by.username")`. */
  dispatched_by_name: string | null;
  /** `DRAFT` is visible only to its creator (and ADMIN); see `dispatchApi.createDraft`. */
  status: string;
  /** The proposer's own words, as proposed. Never carries a rejection / cancellation reason. */
  reason: string;
  /** On a DRAFT, when it was saved; set again when it is submitted. */
  proposed_at: string;
  decided_at: string | null;
  /** The user who approved / rejected / cancelled (integer pk), or null. */
  decided_by: number | null;
  decided_by_name: string | null;
  /** Why it was rejected or cancelled; "" when none was given (and always "" for an approval). */
  decision_reason: string;
  executed_at: string | null;
  /** When the residence ended and the soul went back to its home tenant (status RETURNED). */
  returned_at: string | null;
  create_time: string;
  update_time: string;
}

/**
 * CrossTenantJudgmentListSerializer (backend/apps/dispatch/serializers.py:148) —
 * the element type of GET /dispatch/cross-tenant-judgments/. `description`,
 * `participants` and `update_time` are detail-only; `create_time` is on both
 * (added to the list 2026-11-13 for the 总簿 「跨界往来」 卷).
 */
export interface CrossTenantJudgmentListItem {
  id: string;
  title: string;
  /** The initiating tenant's pk — an id, not something to show. */
  initiating_tenant: number;
  initiating_tenant_code: string;
  /** `Tenant.display_name`, beside the code (added 2026-09-24): the detail page
   *  printed the pk under 「发起方」 for want of it. */
  initiating_tenant_display_name: string;
  initiating_tenant_display_name_en?: string;
  status: string;
  concluded_at: string | null;
  conclusion_type: string | null;
  /** When the bench was opened (the model's `create_time`), read-only. */
  create_time: string;
}

/**
 * CrossTenantJudgmentSerializer — the DETAIL shape
 * (backend/apps/dispatch/serializers.py:125).
 */
export interface CrossTenantJudgment extends CrossTenantJudgmentListItem {
  description: string;
  /** The original judgment this bench sets a sentence plan for; null = a plain
   *  meeting with no soul and no sentence nodes (every pre-plan row). */
  judgment: string | null;
  participants: CrossTenantJudgmentParticipant[];
  update_time: string;
  /** 结束时的说明(第四十批 W-a;原审判页也显示)。存量行为空串。 */
  conclusion_note?: string;
  /** 取消时的理由;没取消为空串。 */
  cancel_reason?: string;
  /** 结束或取消它的人的显示名;还在进行为 null。 */
  ended_by_name?: string | null;
  /** 这位请求者能不能结束 / 取消(召集人或发起殿的管理员,且还在进行)。 */
  can_end?: boolean;
  /** 第四十三批 W-4:原审判结案时生成的审批流程的进度;还没生成为 null。 */
  workflow?: CrossJudgmentWorkflowSummary | null;
  /** 审批流程已生成:各域顺序锁定,`order` 答 409 `order_locked`;流程还在走时仍可入席(排最后),走完了入席也答 409。 */
  order_locked?: boolean;
}

export interface CrossTenantJudgmentParticipant {
  id: string;
  judgment: string;
  /** The seat tenant's pk — an id, not something to show. */
  participant_tenant: number;
  participant_tenant_code: string;
  /** `Tenant.display_name` of the seat's tenant (added 2026-09-24). */
  participant_tenant_display_name: string;
  participant_tenant_display_name_en?: string;
  participant_actor: string | null;
  participant_actor_name: string | null;
  participant_actor_name_en?: string | null;
  role: string;
  joined_at: string;
  /**
   * This seat's stop in the sentence plan (docs/ARCHITECTURE-sentence-plan.md
   * §2.2). The home tenant is always stop 1, so seats run from 2. Null for an
   * ADVISOR and on a bench with no judgment. The `sentence_*` fields are
   * written only through `sentence/` (the seat's own tenant); `is_eternal` and
   * `memory_reset` are copied from the realm server-side.
   */
  node_order: number | null;
  sentence_realm_code: string;
  sentence_years: number | null;
  sentence_is_eternal: boolean;
  sentence_memory_reset: string;
  sentence_notes: string;
  /** Null until the seat's tenant has filled its stop; `conclude` refuses until every node seat has. */
  sentence_submitted_at: string | null;
}

/**
 * `DispatchRecordSerializer.validate_reason`: a proposal's reason, trimmed,
 * must be at least this many characters (`DISPATCH_REASON_MIN_CHARS` in
 * backend/apps/dispatch/serializers.py).
 */
export const DISPATCH_REASON_MIN_CHARS = 20;

/**
 * The length the server counts: Python `len` of the trimmed str, i.e. code
 * points. `String.length` counts UTF-16 units and would call a 19-character
 * reason with one astral character 20.
 */
export const dispatchReasonLength = (reason: string) => [...reason.trim()].length;

/**
 * A draft body: every field optional and nullable. Nothing but the realm is
 * checked until `submitDraft` — the realm must belong to the target tenant, and
 * giving one without a target is a 400 keyed `target_realm`.
 */
export interface DispatchDraftInput {
  soul?: string | null;
  target_tenant?: number | null;
  target_realm?: string | null;
  reason?: string;
}

/** A row of `realm-options/`: a live realm of the target civilization's tenant. */
export type DispatchRealmOption = components["schemas"]["RealmLocalized"];

/** A row of `target-halls/`: every active hall, the caller's own and those that take no dispatch included. */
export type DispatchTargetHall = components["schemas"]["DispatchTargetHall"];

export const dispatchApi = {
  list: (params?: Record<string, string>) => api.get<PaginatedResponse<DispatchRecord>>("/dispatch/records/", { params }),
  /** CSV of the list ; same scope and filters (`settled` picks one of the page's two tables), `dispatch.read`. */
  exportCsv: (params?: Record<string, string>) =>
    api.get<Blob>("/dispatch/records/export/", { params, responseType: "blob" }),
  get: (id: string) => api.get<DispatchRecord>(`/dispatch/records/${id}/`),
  propose: (data: {
    source_tenant?: number;
    target_tenant?: number;
    source_tenant_code?: string;
    target_tenant_code?: string;
    // Soul PKs are UUIDs (see DispatchRecord.soul above); this was typed as
    // `number` and callers were doing parseInt() on a UUID, which sent NaN.
    soul: string;
    reason: string;
    target_realm?: string | null;
  }) => api.post<DispatchRecord>("/dispatch/records/", data),
  /** Save a new draft (status DRAFT): no approval flow, nobody notified. Source = the caller's tenant. */
  createDraft: (data: DispatchDraftInput) => api.post<DispatchRecord>("/dispatch/records/drafts/", data),
  /** Change the caller's own draft; only the fields given. 409 once it is no longer a draft. */
  updateDraft: (id: string, data: DispatchDraftInput) =>
    api.patch<DispatchRecord>(`/dispatch/records/${id}/draft/`, data),
  /**
   * DRAFT → PROPOSED. `data` (the form as it stands) is written first; then the
   * whole must be a complete proposal — soul, target, a reason of at least
   * `DISPATCH_REASON_MIN_CHARS` — or it is a field-keyed 400 and stays a draft.
   */
  submitDraft: (id: string, data: DispatchDraftInput) =>
    api.post<DispatchRecord>(`/dispatch/records/${id}/submit/`, data),
  /** Discard a draft: it moves to the recycle bin, where an ADMIN can restore it. */
  discardDraft: (id: string) => api.delete(`/dispatch/records/${id}/`),
  /** The halls a dispatch may name (`dispatch_enabled` false: listed, not selectable). */
  targetHalls: () => api.get<DispatchTargetHall[]>("/dispatch/records/target-halls/"),
  /** Realms of the target civilization a dispatch may name as its destination. */
  realmOptions: (targetTenantCode: string) =>
    api.get<DispatchRealmOption[]>("/dispatch/records/realm-options/", {
      params: { target_tenant_code: targetTenantCode },
    }),
  approve: (id: string) => api.post<DispatchRecord>(`/dispatch/records/${id}/approve/`),
  reject: (id: string, reason?: string) => api.post<DispatchRecord>(`/dispatch/records/${id}/reject/`, { reason }),
  execute: (id: string) => api.post<DispatchRecord>(`/dispatch/records/${id}/execute/`),
  /**
   * The SENDING hall withdraws a proposal before the target approves it (status PROPOSED only).
   * `reason` is required. 403 for the target hall; 409 `not_cancellable` (with the current `status`)
   * once the target has approved / rejected it. A draft is discarded with `discardDraft`, not this.
   */
  cancel: (id: string, reason: string) => api.post<DispatchRecord>(`/dispatch/records/${id}/cancel/`, { reason }),
  /** The TARGET hall withdraws its own approval (APPROVED → CANCELLED; F-DISP-01). `reason` required; 409 `not_cancellable`. */
  withdrawApproval: (id: string, reason: string) =>
    api.post<DispatchRecord>(`/dispatch/records/${id}/withdraw-approval/`, { reason }),
  // A dispatch is a residence, not a change of citizenship (2026-09-17). An
  // EXECUTED record is an ongoing residence; the soul goes home by itself when
  // its disposition there is executed. This ends it early. Home tenant or ADMIN
  // only (403 otherwise); `reason` is required and lands in the audit log.
  // `force`: void the residence's open judgment and recall the soul -- only when the 409 `open_judgment` said
  // `can_force` (every open judgment there is past that hall's deadline).
  returnHome: (id: string, reason: string, force = false) =>
    api.post<DispatchRecord>(`/dispatch/records/${id}/return-home/`, force ? { reason, force } : { reason }),
  // `/dispatch/records/proposed/`, not the list filtered by status. The list
  // returns both sides of a transfer — `Q(source_tenant=…) | Q(target_tenant=…)`
  // — while `approve` refuses anyone but the target. So filtering the list by
  // status built an approval inbox containing this tenant's own outgoing
  // proposals, each with an Approve button that could only ever 403 into a
  // generic toast. The dedicated action filters `target_tenant=<caller>` and
  // has existed, unused, the whole time.
  //
  // The predicate belongs on the server: expressing it here would mean the
  // client has to know its own tenant code to ask "what is waiting on me".
  proposed: (params?: Record<string, string>) => api.get<PaginatedResponse<DispatchRecord>>("/dispatch/records/proposed/", { params }),
};

/** `seatable-actors/`: a deity who may hold a seat, as the seat form needs it. */
export type SeatableActor = components["schemas"]["SeatableActor"];

export const crossTenantJudgmentsApi = {
  list: (params?: Record<string, string>) => api.get<PaginatedResponse<CrossTenantJudgmentListItem>>("/dispatch/cross-tenant-judgments/", { params }),
  /** CSV of the list: only the columns the list shows this hall (`cross_judgment.read`). Takes the list's filters
   *  (`status`, `side` = initiated | participating, `search` on the title). */
  exportCsv: (params?: Record<string, string>) =>
    api.get<Blob>("/dispatch/cross-tenant-judgments/export/", { params, responseType: "blob" }),
  get: (id: string) => api.get<CrossTenantJudgment>(`/dispatch/cross-tenant-judgments/${id}/`),
  /** `judgment`: the home tenant's own open ORIGINAL case this bench sets the stops for (fixed once given). */
  create: (data: { title: string; description: string; judgment?: string }) =>
    api.post<CrossTenantJudgment>("/dispatch/cross-tenant-judgments/", data),
  /**
   * Initiator only, while PROPOSED. The seat's tenant by id **or** by code — a
   * non-ADMIN cannot list other tenants' ids. `node_order` (2, 3, …) is required
   * for a CO_JUDGE / CHAIRMAN on a bench attached to a judgment, refused for an ADVISOR.
   */
  participate: (
    id: string,
    data: ({ participant_tenant: number } | { participant_tenant_code: string }) & {
      /** An Actor id (UUID) from `seatableActors` for the same tenant; anything else is 400. */
      participant_actor?: string;
      role?: string;
      node_order?: number | null;
    }
  ) =>
    api.post<CrossTenantJudgment>(`/dispatch/cross-tenant-judgments/${id}/participate/`, data),
  // `activate` was deleted 2026-08-31 because the backend had no such route
  // and the call 404'd. It is back 2026-09-12 with a real route behind it:
  // activation used to be a side effect of the first `participate`, which
  // capped the bench at one participant (BD-06). Now the initiating tenant
  // convenes explicitly, once at least one participant is seated. 403 for any
  // other tenant, 400 on an empty bench or a judgment past PROPOSED.
  activate: (id: string) => api.post<CrossTenantJudgment>(`/dispatch/cross-tenant-judgments/${id}/activate/`),
  /**
   * Initiator only, while PROPOSED: the invited tenant's active deities who may
   * hold this kind of seat (design doc D13) — CO_JUDGE / CHAIRMAN take JUDGE
   * actors only, ADVISOR any role. 403 for anyone else, 400 without a seat role.
   */
  seatableActors: (id: string, tenantCode: string, seatRole: "ADVISOR" | "CO_JUDGE" | "CHAIRMAN") =>
    api.get<SeatableActor[]>(`/dispatch/cross-tenant-judgments/${id}/seatable-actors/`, {
      params: { tenant_code: tenantCode, role: seatRole },
    }),
  /** The seat's own tenant fills its stop: a realm of its own civilization, and a term (null = unrecorded). */
  sentence: (id: string, data: { participant: string; realm_code: string; sentence_years: number | null; notes?: string }) =>
    api.post<CrossTenantJudgment>(`/dispatch/cross-tenant-judgments/${id}/sentence/`, data),
  /** Initiator only, while PROPOSED: every node seat's id in the new order; they become stops 2, 3, …
   *  400 when a filled eternal stop would not be last (Q5). */
  order: (id: string, participants: string[]) =>
    api.post<CrossTenantJudgment>(`/dispatch/cross-tenant-judgments/${id}/order/`, { participants }),
  /** `note`:结束说明,≤ 1000 字;网页弹层必填,接口上可省。 */
  conclude: (id: string, data: { conclusion_type: string; note?: string }) =>
    api.post<CrossTenantJudgment>(`/dispatch/cross-tenant-judgments/${id}/conclude/`, data),
  /** 召集人或发起殿的管理员取消(理由必填)。403 别人;409 `not_cancellable` 已结束 / 已取消。 */
  cancel: (id: string, reason: string) =>
    api.post<CrossTenantJudgment>(`/dispatch/cross-tenant-judgments/${id}/cancel/`, { reason }),
};

/** 勾魂牒(只地府,`/dispatch/capture-warrants/`):阳寿尽 → 发牒 → 拘到 → 交接(登记死亡)。 */
export type CaptureWarrant = components["schemas"]["CaptureWarrant"];
export type CaptureStatus = "ISSUED" | "CAPTURED" | "HANDED_OVER" | "CANCELLED";
/** 黑白无常 / 牛头马面(docs/02)。 */
export type CaptureEscort = "WUCHANG" | "NIUTOU_MAMIAN";
/** `due/` 的一行:阳寿已到、还在世、没有未了结勾魂牒的灵魂。 */
export type CaptureDueSoul = components["schemas"]["CaptureDueSoul"];
/** `due/` 的整份回答:`results` 最多 200 行,`count` 是全部待发的数。 */
export type CaptureDueList = components["schemas"]["CaptureDueList"];
/** 拒绝的 `code`:not_diyu / not_alive / lifespan_not_ended / warrant_open / wrong_status / reason_required。 */
export type CaptureRefusal = Problem;

export const captureWarrantsApi = {
  list: (params: { soul?: string; status?: CaptureStatus; page?: string } = {}) =>
    api.get<PaginatedResponse<CaptureWarrant>>("/dispatch/capture-warrants/", { params }),
  due: () => api.get<CaptureDueList>("/dispatch/capture-warrants/due/"),
  issue: (body: { soul: string; escort?: CaptureEscort }) =>
    api.post<CaptureWarrant>("/dispatch/capture-warrants/", body),
  capture: (id: string) => api.post<CaptureWarrant>(`/dispatch/capture-warrants/${id}/capture/`),
  handOver: (id: string, body: { location?: string } = {}) =>
    api.post<CaptureWarrant>(`/dispatch/capture-warrants/${id}/hand-over/`, body),
  cancel: (id: string, reason: string) =>
    api.post<CaptureWarrant>(`/dispatch/capture-warrants/${id}/cancel/`, { reason }),
};
