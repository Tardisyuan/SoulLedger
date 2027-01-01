/**
 * Event-to-UI Mapping Layer — deterministic event → handler registry.
 *
 * Maps ALL backend EventBus events to pure UI handler functions.
 * Rules:
 *   - No event may be unhandled
 *   - All handlers are pure functions (no side effects beyond cache/toast)
 *   - Replay-safe: idempotent execution produces same result
 *   - Event drift detection: unknown events logged and tracked
 *
 * The payload/handler types live in `./eventTypes` and the handler bodies in
 * `./eventHandlers`. Both are re-exported below, so this module is still the
 * single import path every caller uses and no consumer had to change.
 */

import {
  eventLabel,
  handleAppealEvent,
  handleCityGodEvent,
  handleConclusionWithdrawn,
  handleCrossJudgmentEvent,
  handleDeathSyncEvent,
  handleDispatchEvent,
  handleDispatchStateChanged,
  handleDispositionEvent,
  handleJudgmentEvent,
  handleNotificationEvent,
  handleSchedulerEvent,
  handleSentencePlanEvent,
  handleSocialEvent,
  handleSoulAccountEvent,
  handleSoulCreated,
  handleSoulEvent,
  handleSoulStateChanged,
  handleUnknownEvent,
  handleWangsiEvent,
  handleWorkflowEvent,
} from "./eventHandlers";
export { REALTIME_KEY_FAMILIES } from "./eventHandlers";
import type { InvalidateQueryFilters, Query, QueryClient } from "@tanstack/react-query";

import type { EventContext, EventHandler, EventPayload, HandlerResult } from "./eventTypes";

// Only the three imported through this module (the payload types live in `./eventTypes`).
export type { EventContext, EventPayload, SchedulerEventPayload } from "./eventTypes";


// ── Event Registry ─────────────────────────────────────────────────────

/**
 * Domain → event_type → handler mapping.
 *
 * Structure:
 *   domain.event_type → handler function
 *
 * Fallback chain:
 *   1. domain.event_type (specific handler)
 *   2. domain.* (domain-wide handler)
 *   3. *.event_type (cross-domain handler)
 *   4. unknown event handler
 */
const EVENT_REGISTRY: Record<string, Record<string, EventHandler>> = {
  // Soul domain
  soul: {
    SOUL_CREATED: handleSoulCreated,
    STATE_CHANGED: handleSoulStateChanged,
    RECORD_ADDED: handleSoulEvent,
    // 超度回向由另一名官员确认或不予确认(backend/apps/judgment/late_records.py::decide_dedication)。
    DEDICATION_DECIDED: handleSoulEvent,
    JUDGMENT_INITIATED: handleJudgmentEvent,
    JUDGMENT_CONCLUDED: handleJudgmentEvent,
    // The sealing judge took the seal back before any approver acted: its disposition is voided (weighing.withdraw_conclusion).
    JUDGMENT_CONCLUSION_WITHDRAWN: handleConclusionWithdrawn,
    DISPOSITION_CREATED: handleDispositionEvent,
    // The daily expiry check (backend apps/disposition/expiry.py).
    DISPOSITION_EXPIRED: handleDispositionEvent,
    DISPOSITION_EXECUTED: handleDispositionEvent,
    CROSS_JUDGMENT_CONVENED: handleCrossJudgmentEvent,
    CROSS_JUDGMENT_ENDED: handleCrossJudgmentEvent,
    REINCARNATION_TRIGGERED: handleSoulEvent,
    // complete_rebirth (apps/reincarnation/services.py): the soul starts its next life.
    REINCARNATION_COMPLETED: handleSoulStateChanged,
    REBIRTH_ARRIVED: handleSoulStateChanged,
    // A place in the month's rebirth quota (backend/apps/reincarnation/seats.py).
    REBIRTH_SEAT_TAKEN: handleSoulEvent,
    REBIRTH_PATH_PROPOSED: handleSoulAccountEvent,
    REBIRTH_PATH_DECIDED: handleSoulAccountEvent,
    KARMA_RECALCULATED: handleSoulEvent,
    // `Soul.correct_settlement` writes this. Without a handler it fell to
    // `handleUnknownEvent`, which shows a bare English toast and **invalidates
    // nothing** -- so a corrected settlement left the timeline showing the
    // superseded state, which is precisely what the event was added to
    // prevent (see the docstring on that method).
    SETTLEMENT_CORRECTED: handleSoulStateChanged,
    // Soul accounts & rebirth applications (apps/soul_accounts). They land on
    // the soul's timeline, and on the credential / application lists.
    SOUL_ACCOUNT_CREATED: handleSoulAccountEvent,
    SOUL_ACCOUNT_RETIRED: handleSoulAccountEvent,
    REBIRTH_APPLICATION_SUBMITTED: handleSoulAccountEvent,
    REBIRTH_STATUS_CHANGED: handleSoulAccountEvent,
    REBIRTH_CROSS_CIV_DECIDED: handleSoulAccountEvent,
    COOLDOWN_SHORTENING_REQUESTED: handleSoulAccountEvent,
    COOLDOWN_SHORTENING_DECIDED: handleSoulAccountEvent,
    // 申诉(backend/apps/judgment/appeals.py):同样落在灵魂时间线上。
    JUDGMENT_APPEAL_FILED: handleAppealEvent,
    JUDGMENT_APPEAL_WITHDRAWN: handleAppealEvent,
    JUDGMENT_APPEAL_DECIDED: handleAppealEvent,
    // 城隍初审(backend/apps/judgment/city_gods.py):收案 / 解送 / 退回,落在灵魂时间线上。
    CITY_GOD_RECEIVED: handleCityGodEvent,
    CITY_GOD_SENT_ON: handleCityGodEvent,
    CITY_GOD_RETURNED: handleCityGodEvent,
    // 孟婆汤(backend/apps/reincarnation/services.py::drink_soup):地府转世前饮汤,落在灵魂时间线上。
    MENGPO_SOUP_TAKEN: handleSoulEvent,
    PURGATORY_ASCENDED: handleSoulEvent,
    // 封圣审查通过、异端审判有了裁定(backend/apps/workflow/subjects.py)。
    SOUL_CANONIZED: handleSoulEvent,
    HERESY_TRIAL_DECIDED: handleSoulEvent,
    // 官员交接(backend/apps/judgment/handover.py::commit)与杜阿特行程改动(Soul.follow_duat_passage)。
    OFFICER_HANDOVER: handleJudgmentEvent,
    DUAT_PASSAGE_CHANGED: handleSoulEvent,
    // 希腊:死后补记已葬 / 渡资,或标回未葬(Soul.follow_ferry_passage)。
    FERRY_PASSAGE_CHANGED: handleSoulEvent,
    // 地府十三站(backend/apps/souls/stations.py)与勾魂牒(backend/apps/dispatch/capture.py)。
    DIYU_STATION_CHANGED: handleSoulEvent,
    CAPTURE_WARRANT_ISSUED: handleSoulEvent,
    SOUL_CAPTURED: handleSoulEvent,
    CAPTURE_HANDED_OVER: handleCityGodEvent,
    CAPTURE_WARRANT_CANCELLED: handleSoulEvent,
    // 枉死城的冤情申诉(backend/apps/judgment/wangsi.py):提出 / 属实即提前释放 / 不属实。
    WANGSI_GRIEVANCE_FILED: handleWangsiEvent,
    WANGSI_GRIEVANCE_UPHELD: handleWangsiEvent,
    WANGSI_GRIEVANCE_REJECTED: handleWangsiEvent,
    WANGSI_GRIEVANCE_DELIVERED: handleWangsiEvent,
    // 埃及四十二条否定告白整轮记完(backend/apps/judgment/confessions.py):一轮一条汇总。
    NEGATIVE_CONFESSION_HEARD: handleJudgmentEvent,
  },

  // Workflow domain
  workflow: {
    WORKFLOW_CREATED: handleWorkflowEvent,
    WORKFLOW_ASSIGNED: handleWorkflowEvent,
    WORKFLOW_APPROVED: handleWorkflowEvent,
    WORKFLOW_REJECTED: handleWorkflowEvent,
    WORKFLOW_TERMINATED: handleWorkflowEvent,
  },

  // Notification domain
  notification: {
    NOTIFICATION_CREATED: handleNotificationEvent,
  },

  // Dispatch domain
  dispatch: {
    DISPATCH_CREATED: handleDispatchEvent,
    DISPATCH_APPROVED: handleDispatchEvent,
    DISPATCH_REJECTED: handleDispatchEvent,
    DISPATCH_EXECUTED: handleDispatchEvent,
    DISPATCH_STATUS_CHANGED: handleDispatchEvent,
    // 调拨自己的时间线事件(backend DispatchService,2026-10-30 收口进事件总线):`action` 区分提议 / 批准 / …
    STATE_CHANGED: handleDispatchStateChanged,
  },

  // 受刑计划(backend apps/sentence_plan/services.py::record_event,2026-10-30 起走 sentence_plan 域,
  // 此前只写 SoulEvent、不推送)。落在灵魂时间线上,另刷新受刑计划与待办。
  sentence_plan: {
    SENTENCE_PLAN_CREATED: handleSentencePlanEvent,
    SENTENCE_NODE_ACTIVATED: handleSentencePlanEvent,
    SENTENCE_NODE_WAITING: handleSentencePlanEvent,
    SENTENCE_NODE_COMPLETED: handleSentencePlanEvent,
    SENTENCE_NODE_REFUSED: handleSentencePlanEvent,
    SENTENCE_NODE_REDISPATCHED: handleSentencePlanEvent,
    SENTENCE_PLAN_AMENDED: handleSentencePlanEvent,
    SENTENCE_REQUEST_CREATED: handleSentencePlanEvent,
    SENTENCE_REQUEST_DECIDED: handleSentencePlanEvent,
    SENTENCE_PLAN_COMPLETED: handleSentencePlanEvent,
    SENTENCE_PLAN_CANCELLED: handleSentencePlanEvent,
  },

  // Death sync domain
  deathsync: {
    DEATH_SYNC_RECEIVED: handleDeathSyncEvent,
    DEATH_SYNC_PROCESSED: handleDeathSyncEvent,
  },

  // Social domain
  social: {
    POST_CREATED: handleSocialEvent,
    POST_UPDATED: handleSocialEvent,
    POST_DELETED: handleSocialEvent,
    COMMENT_CREATED: handleSocialEvent,
    COMMENT_DELETED: handleSocialEvent,
    // No sender in the backend (EventType keeps the members, so `detectEventDrift` needs a row):
    // `handleSocialEvent` does nothing for them. A reaction is a REST toggle that updates itself.
    REACTION_ADDED: handleSocialEvent,
    REACTION_REMOVED: handleSocialEvent,
    USER_FOLLOWED: handleSocialEvent,
    USER_UNFOLLOWED: handleSocialEvent,
  },

  // Scheduler domain (backend/apps/scheduler/realtime.py)
  scheduler: {
    SCHEDULER_RUN_UPDATED: handleSchedulerEvent,
    SCHEDULER_JOB_UPDATED: handleSchedulerEvent,
    SCHEDULER_JOBS_REBUILT: handleSchedulerEvent,
    // The EventType member (tenant runs that reached FAILURE / LOST); on the
    // socket it arrives next to the RUN_UPDATED frame for the same save, so it
    // only refreshes — the scheduler page toasts off RUN_UPDATED.
    SCHEDULER_RUN_FAILED: handleSchedulerEvent,
  },
};

// ── Public API ─────────────────────────────────────────────────────────

/**
 * Dispatch an event to the appropriate handler.
 *
 * @param payload - The event payload from the EventBus
 * @param context - QueryClient and showToast for UI updates
 * @returns HandlerResult with success status and invalidated keys
 */
/**
 * Invalidations are coalesced: handlers ask, and `INVALIDATION_BATCH_MS` after the first ask of a burst every
 * distinct filter is sent once (2026-10-30). A batch judgment or a sentence plan advancing several nodes arrives as
 * a run of frames in a few milliseconds; before this each frame refetched everything it touched, so ten frames meant
 * ten rounds of the same requests. Merging is by key: equal keys collapse (predicates OR together), and a key whose
 * whole prefix is already being invalidated without a predicate is dropped.
 * Toasts are not delayed — only the cache work is.
 */
export const INVALIDATION_BATCH_MS = 250;

type Pending = { filters: InvalidateQueryFilters[]; timer: ReturnType<typeof setTimeout> };
const pendingInvalidations = new Map<QueryClient, Pending>();

function isPrefixOf(prefix: readonly unknown[], key: readonly unknown[]): boolean {
  return prefix.length <= key.length && prefix.every((seg, i) => JSON.stringify(seg) === JSON.stringify(key[i]));
}

function flushClient(client: QueryClient): void {
  const batch = pendingInvalidations.get(client);
  if (!batch) return;
  pendingInvalidations.delete(client);
  clearTimeout(batch.timer);

  // ponytail: only `queryKey` / `predicate` survive the merge — no handler passes other filter options today.
  const byKey = new Map<string, { queryKey: readonly unknown[]; predicates: ((q: Query) => boolean)[] | null }>();
  for (const { queryKey = [], predicate } of batch.filters) {
    const id = JSON.stringify(queryKey);
    const seen = byKey.get(id);
    if (!predicate) byKey.set(id, { queryKey, predicates: null });
    else if (!seen) byKey.set(id, { queryKey, predicates: [predicate] });
    else seen.predicates?.push(predicate);
  }
  const entries = [...byKey.values()];
  for (const entry of entries) {
    const covered = entries.some(
      (other) => other !== entry && other.predicates === null && isPrefixOf(other.queryKey, entry.queryKey),
    );
    if (covered) continue;
    const { queryKey, predicates } = entry;
    // Sent from a timer, so a throw here would surface as an uncaught error with no frame to blame; one bad key
    // must not keep the rest of the burst from going out either.
    try {
      void client.invalidateQueries(
        predicates ? { queryKey, predicate: (q) => predicates.some((p) => p(q)) } : { queryKey },
      );
    } catch (err) {
      console.error("[EventRegistry] invalidation failed:", err);
    }
  }
}

/** Send every pending invalidation now (tests; or a caller that must not wait out the window). */
export function flushEventInvalidations(client?: QueryClient): void {
  if (client) flushClient(client);
  else for (const c of [...pendingInvalidations.keys()]) flushClient(c);
}

/** The context's client, with `invalidateQueries` routed into this burst's batch. */
function batching(context: EventContext): EventContext {
  const client = context.queryClient;
  const enqueue = (filters: InvalidateQueryFilters = {}) => {
    let batch = pendingInvalidations.get(client);
    if (!batch) {
      batch = { filters: [], timer: setTimeout(() => flushClient(client), INVALIDATION_BATCH_MS) };
      pendingInvalidations.set(client, batch);
    }
    batch.filters.push(filters);
    return Promise.resolve();
  };
  const queryClient = new Proxy(client, {
    get(target, prop) {
      if (prop === "invalidateQueries") return enqueue;
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { ...context, queryClient };
}

export function dispatchEvent(
  payload: EventPayload,
  rawContext: EventContext,
): HandlerResult {
  const { domain, event } = payload;
  const context = batching(rawContext);

  // 1. Try domain-specific handler
  const domainHandlers = EVENT_REGISTRY[domain];
  if (domainHandlers) {
    const handler = domainHandlers[event];
    if (handler) {
      try {
        return handler(payload, context);
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        console.error(`[EventRegistry] Handler error for ${domain}.${event}:`, errorMsg);
        return { success: false, invalidatedKeys: [], error: errorMsg };
      }
    }
  }

  // 2. Unknown event — log and show warning
  return handleUnknownEvent(payload, context);
}

/**
 * Get all registered event types for a domain.
 */
export function getRegisteredEvents(domain: string): string[] {
  return Object.keys(EVENT_REGISTRY[domain] || {});
}

/**
 * Get all registered domains.
 */
export function getRegisteredDomains(): string[] {
  return Object.keys(EVENT_REGISTRY);
}

/**
 * Check if an event type is registered.
 */
export function isEventRegistered(domain: string, event: string): boolean {
  return !!(EVENT_REGISTRY[domain]?.[event]);
}

/**
 * Get event label for display.
 */
export function getEventLabel(eventType: string): string {
  return eventLabel(eventType) ?? eventType;
}

// ── Event Drift Detection ──────────────────────────────────────────────

/**
 * Known event types from backend EventType enum.
 * Used to detect drift between frontend registry and backend events.
 */
export const BACKEND_EVENT_TYPES = [
  // Soul
  "SOUL_CREATED",
  // Emitted by Soul.correct_settlement (apps/souls/models.py). It was
  // missing from this list, from EVENT_REGISTRY.soul and from all three
  // bundles -- and `detectEventDrift()` uses THIS list as its picture of the
  // backend, so the detector was structurally unable to see its own gap.
  "SETTLEMENT_CORRECTED", "STATE_CHANGED", "RECORD_ADDED", "DEDICATION_DECIDED",
  "JUDGMENT_INITIATED", "JUDGMENT_CONCLUDED", "JUDGMENT_CONCLUSION_WITHDRAWN",
  "DISPOSITION_CREATED", "DISPOSITION_EXPIRED", "REINCARNATION_TRIGGERED", "REINCARNATION_COMPLETED", "REBIRTH_ARRIVED", "KARMA_RECALCULATED",
  "DISPOSITION_EXECUTED", "CROSS_JUDGMENT_CONVENED", "CROSS_JUDGMENT_ENDED",
  // Workflow
  "WORKFLOW_CREATED", "WORKFLOW_ASSIGNED", "WORKFLOW_APPROVED", "WORKFLOW_REJECTED", "WORKFLOW_TERMINATED",
  // Dispatch
  "DISPATCH_CREATED", "DISPATCH_APPROVED", "DISPATCH_REJECTED",
  "DISPATCH_EXECUTED", "DISPATCH_STATUS_CHANGED",
  // Death sync
  "DEATH_SYNC_RECEIVED", "DEATH_SYNC_PROCESSED",
  // Social (planned)
  "POST_CREATED", "POST_UPDATED", "POST_DELETED",
  "COMMENT_CREATED", "COMMENT_DELETED",
  "REACTION_ADDED", "REACTION_REMOVED",
  "USER_FOLLOWED", "USER_UNFOLLOWED",
  // Notification
  "NOTIFICATION_CREATED",
  // Soul accounts
  "SOUL_ACCOUNT_CREATED", "SOUL_ACCOUNT_RETIRED",
  "REBIRTH_APPLICATION_SUBMITTED", "REBIRTH_STATUS_CHANGED",
  "REBIRTH_CROSS_CIV_DECIDED",
  "COOLDOWN_SHORTENING_REQUESTED", "COOLDOWN_SHORTENING_DECIDED",
  // Sentence plans (受刑计划)
  "SENTENCE_PLAN_CREATED",
  "SENTENCE_NODE_ACTIVATED",
  "SENTENCE_NODE_WAITING",
  "SENTENCE_NODE_COMPLETED",
  "SENTENCE_NODE_REFUSED",
  "SENTENCE_NODE_REDISPATCHED",
  "SENTENCE_PLAN_AMENDED",
  "SENTENCE_REQUEST_CREATED",
  "SENTENCE_REQUEST_DECIDED",
  "SENTENCE_PLAN_COMPLETED",
  "SENTENCE_PLAN_CANCELLED",
  // Judgment appeals (申诉)
  "JUDGMENT_APPEAL_FILED",
  "JUDGMENT_APPEAL_WITHDRAWN",
  "JUDGMENT_APPEAL_DECIDED",
  // City god preliminary review (城隍初审)
  "CITY_GOD_RECEIVED",
  "CITY_GOD_SENT_ON",
  "CITY_GOD_RETURNED",
  // Mengpo soup (孟婆汤, Diyu only)
  "MENGPO_SOUP_TAKEN",
  "REBIRTH_SEAT_TAKEN",
  "REBIRTH_PATH_PROPOSED",
  "REBIRTH_PATH_DECIDED",
  // Purgatory → heaven (European only)
  "PURGATORY_ASCENDED",
  // Canonized; heresy trial ruled (European only)
  "SOUL_CANONIZED",
  "HERESY_TRIAL_DECIDED",
  // Officer handover; Duat passage changed after death (Egyptian only)
  "OFFICER_HANDOVER",
  "DUAT_PASSAGE_CHANGED",
  // Burial or fare changed after death (Greek only)
  "FERRY_PASSAGE_CHANGED",
  // Diyu thirteen stations; capture warrants (Diyu only)
  "DIYU_STATION_CHANGED",
  "CAPTURE_WARRANT_ISSUED",
  "SOUL_CAPTURED",
  "CAPTURE_HANDED_OVER",
  "CAPTURE_WARRANT_CANCELLED",
  // 枉死城 grievances (Diyu only)
  "WANGSI_GRIEVANCE_FILED",
  "WANGSI_GRIEVANCE_UPHELD",
  "WANGSI_GRIEVANCE_REJECTED",
  "WANGSI_GRIEVANCE_DELIVERED",
  "NEGATIVE_CONFESSION_HEARD",
  // Scheduler (only the failure is an EventType; see REALTIME_ONLY below)
  "SCHEDULER_RUN_FAILED",
] as const;

type BackendEventType = (typeof BACKEND_EVENT_TYPES)[number];

/**
 * 「灵魂事件」页(/events)事件类型下拉的五个大类(第三十七批 W-13,组名 `events.groups.<key>`)。
 * 只收会记在灵魂时间线上的类型;社交、通知、调度失败没有灵魂,不写 SoulEvent。
 * `eventGroups.test.ts` 守着:时间线上的每个类型恰在一组里,组里没有后端没有的类型。
 * `NEVER_WRITTEN_EVENTS` 不列:选了只会是空页(调拨的进展记作 STATE_CHANGED)。
 */
export const SOUL_EVENT_GROUPS = {
  lifecycle: [
    "SOUL_CREATED", "STATE_CHANGED", "KARMA_RECALCULATED", "SETTLEMENT_CORRECTED", "RECORD_ADDED", "DEDICATION_DECIDED",
    "JUDGMENT_INITIATED", "CITY_GOD_RECEIVED", "CITY_GOD_RETURNED", "CITY_GOD_SENT_ON", "DUAT_PASSAGE_CHANGED",
    "FERRY_PASSAGE_CHANGED",
    "OFFICER_HANDOVER", "CAPTURE_WARRANT_ISSUED", "SOUL_CAPTURED", "CAPTURE_HANDED_OVER",
    "CAPTURE_WARRANT_CANCELLED", "DIYU_STATION_CHANGED",
    "JUDGMENT_CONCLUDED", "JUDGMENT_CONCLUSION_WITHDRAWN", "JUDGMENT_APPEAL_FILED", "JUDGMENT_APPEAL_WITHDRAWN",
    "JUDGMENT_APPEAL_DECIDED", "WANGSI_GRIEVANCE_FILED", "WANGSI_GRIEVANCE_UPHELD", "WANGSI_GRIEVANCE_REJECTED",
    "WANGSI_GRIEVANCE_DELIVERED", "NEGATIVE_CONFESSION_HEARD", "CROSS_JUDGMENT_CONVENED", "CROSS_JUDGMENT_ENDED",
    "DISPOSITION_CREATED", "DISPOSITION_EXECUTED", "DISPOSITION_EXPIRED",
    "REINCARNATION_TRIGGERED", "MENGPO_SOUP_TAKEN", "REBIRTH_SEAT_TAKEN", "REBIRTH_PATH_PROPOSED", "REBIRTH_PATH_DECIDED", "REINCARNATION_COMPLETED", "REBIRTH_ARRIVED",
    "PURGATORY_ASCENDED", "SOUL_CANONIZED", "HERESY_TRIAL_DECIDED",
  ],
  workflow: ["WORKFLOW_CREATED", "WORKFLOW_ASSIGNED", "WORKFLOW_APPROVED", "WORKFLOW_REJECTED", "WORKFLOW_TERMINATED"],
  death_sync: ["DEATH_SYNC_PROCESSED"],
  account: [
    "SOUL_ACCOUNT_CREATED", "SOUL_ACCOUNT_RETIRED", "REBIRTH_APPLICATION_SUBMITTED", "REBIRTH_STATUS_CHANGED",
    "REBIRTH_CROSS_CIV_DECIDED", "COOLDOWN_SHORTENING_REQUESTED", "COOLDOWN_SHORTENING_DECIDED",
  ],
  punishment: [
    "SENTENCE_PLAN_CREATED", "SENTENCE_NODE_ACTIVATED", "SENTENCE_NODE_WAITING", "SENTENCE_NODE_COMPLETED",
    "SENTENCE_NODE_REFUSED", "SENTENCE_NODE_REDISPATCHED", "SENTENCE_PLAN_AMENDED", "SENTENCE_REQUEST_CREATED",
    "SENTENCE_REQUEST_DECIDED", "SENTENCE_PLAN_COMPLETED", "SENTENCE_PLAN_CANCELLED",
  ],
} as const satisfies Record<string, readonly BackendEventType[]>;

/** `EventType` 里留着、但没有任何路径写入的类型(backend/apps/events/models.py)。 */
export const NEVER_WRITTEN_EVENTS: readonly BackendEventType[] = [
  "DISPATCH_CREATED", "DISPATCH_APPROVED", "DISPATCH_REJECTED", "DISPATCH_EXECUTED", "DISPATCH_STATUS_CHANGED",
  "DEATH_SYNC_RECEIVED",
];

export type SoulEventGroup = keyof typeof SOUL_EVENT_GROUPS;

/**
 * 系统做的事:actor 为空或 "system"(`EventService.log*` 不给 actor 时写的值)。
 * 与后端 `apps/events/views.py::SYSTEM_ACTOR` 同一个定义 —— /events 不勾「含系统事件」时
 * 请求带 `exclude_system=1` 由后端排除,这里只决定「操作人」列写不写「系统」。
 */
export const isSystemActor = (actor: string | null | undefined): boolean => !actor || actor === "system";

/**
 * Events the backend publishes on the realtime bus by string, which are NOT
 * members of `apps.events.models.EventType` — so they cannot go in the array
 * above, whose backend contract test (`test_frontend_event_types_track_the_
 * backend.py`) rejects anything the enum lacks.
 *
 * Not an exemption list: the authority for these is
 * `backend/apps/scheduler/realtime.py`'s module constants, and
 * `eventRegistry.contract.test.ts` reads that file and requires this array to equal
 * them. Whether they should also become EventType members (the route
 * NOTIFICATION_CREATED took) is a backend decision, raised in the 2026-09-17
 * scheduler frontend report.
 */
export const REALTIME_ONLY_EVENT_TYPES = [
  "SCHEDULER_RUN_UPDATED",
  "SCHEDULER_JOB_UPDATED",
  "SCHEDULER_JOBS_REBUILT",
] as const;

/**
 * Check for event drift between frontend registry and backend events.
 */
export function detectEventDrift(): {
  missingInFrontend: string[];
  extraInFrontend: string[];
} {
  const registeredEvents = new Set<string>();
  for (const domain of Object.keys(EVENT_REGISTRY)) {
    for (const event of Object.keys(EVENT_REGISTRY[domain])) {
      registeredEvents.add(event);
    }
  }

  const backendEvents: readonly string[] = [...BACKEND_EVENT_TYPES, ...REALTIME_ONLY_EVENT_TYPES];
  const backendSet = new Set<string>(backendEvents);

  return {
    missingInFrontend: backendEvents.filter((e) => !registeredEvents.has(e)),
    extraInFrontend: [...registeredEvents].filter((e) => !backendSet.has(e)),
  };
}
