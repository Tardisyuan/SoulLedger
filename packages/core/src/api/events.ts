import { api } from "./client";
import type { components } from "./generated/schema";
import type { PaginatedResponse } from "./users";

/**
 * SoulEventSerializer (backend/apps/events/serializers.py). The timestamp key is `create_time`. `payload` is a
 * JSONField, `unknown` in the schema; it is always an object. `event_type` stays `string`, not EventTypeEnum: a
 * client built before a new type was added still receives it, and the timeline renders such a row rather than
 * dropping it (`soulLifecycleRows.test.ts` "SOME_FUTURE_EVENT_TYPE").
 */
export type SoulEvent = Omit<Required<components["schemas"]["SoulEvent"]>, "payload" | "event_type"> & {
  payload: Record<string, unknown>;
  event_type: string;
};

/** Why a `STATE_CHANGED` happened, in an officer's own words. A move the system made carries an English note with ids
 *  ("Judgment concluded: PASSED") instead; no screen reads that out, the two states and the rows around it say it. */
export const stateChangeReason = (e: Pick<SoulEvent, "actor" | "payload">): string =>
  e.actor && e.actor !== "system" && typeof e.payload?.reason === "string" ? e.payload.reason.trim() : "";

/**
 * `GET /events/` 的查询参数(backend/apps/events/views.py)。日期是 YYYY-MM-DD、两端都含;
 * `search` 按灵魂姓名 / 出生名包含、灵魂编号整串匹配;`exclude_system: "1"` 去掉系统事件。
 */
export interface SoulEventListParams {
  soul?: string;
  event_type?: string;
  actor?: string;
  search?: string;
  start_date?: string;
  end_date?: string;
  exclude_system?: "1";
  ordering?: string;
  page?: string;
}

export const eventsApi = {
  list: (params?: SoulEventListParams) => api.get<PaginatedResponse<SoulEvent>>("/events/", { params }),
  /** 「全部操作人」下拉:本殿出现过的非系统操作人(最多 200 个)。接受与 list 相同的日期参数。
   *  A bare array (`Response(list(names))`); the schema wraps it in a page envelope, which the view never sends. */
  actors: (params?: Pick<SoulEventListParams, "start_date" | "end_date">) => api.get<string[]>("/events/actors/", { params }),
};
