/**
 * 「问一问」 on the officer console: `/api/v1/assist/*`, officer token, the
 * shared `api` client. backend/apps/soul_assist/views.py (the `Officer*`
 * views) is the contract; docs/ARCHITECTURE-officer-assist.md is the design.
 *
 * Same shape as the soul side (./soul-assist). `stream` is how the panel asks
 * (§13, ./assist-stream): stopping closes the connection and the server stores
 * the partial answer. `ask` is the one-shot JSON form (server gives up at 22 s).
 */
import type { GenericAbortSignal } from "axios";
import {
  refusalBody,
  streamAssist,
  type AssistStreamAbort,
  type AssistStreamEvent,
  type AssistStreamFetch,
} from "./assist-stream";
import { api } from "./client";
import type { components } from "./generated/schema";

type Schemas = components["schemas"];
export type OfficerAssistScreen = Schemas["OfficerScreenEnum"];
export type OfficerAssistAsk = Schemas["OfficerAssistAsk"];
export type OfficerAssistConversation = Schemas["OfficerAssistConversation"];
export type OfficerAssistAnswer = Schemas["AssistAnswer"];
export type OfficerAssistMessage = Schemas["AssistMessage"];

/**
 * 「这次怎么答的」 (作品集建议 B1): one answer's tools (names only, never their results), where the help entries came
 * from, tokens, timings and who answered. Only the administrator's try endpoint (`/assist-admin/try/`) reports it;
 * the officer and soul endpoints never do. The demo replays traces recorded through that endpoint under each answer
 * (`scripts/demo-record-assist.py`), so in production this is always absent.
 */
export type AssistTrace = Pick<
  Schemas["TryResult"],
  "tools_called" | "retrieval" | "retrieved_entries" | "latency_ms" | "first_token_ms" | "tokens" | "model" | "provider_role" | "fallback_reason"
>;
export type OfficerAssistTracedMessage = OfficerAssistMessage & { trace?: AssistTrace };

/** Canvas 1d: past this the console stops waiting and offers a retry with the question kept. */
export const ASSIST_TIMEOUT_MS = 25_000;

/**
 * `OFFICER_SCREENS` in backend/apps/soul_assist/models.py. A `Record` so `tsc`
 * refuses a missing member of the generated enum; the frontend drift test
 * holds the list equal to the backend tuple.
 */
const SCREEN_SET: Record<OfficerAssistScreen, true> = {
  about: true, actors: true, admin: true, audit: true, "city-god-cases": true, "city-gods": true, corpus: true, "cross-judgments": true, dashboard: true,
  "death-sync": true, dispatch: true, disposition: true, events: true, halls: true, judgment: true, ledger: true, menus: true,
  moderation: true, notifications: true, organizations: true, permissions: true, profile: true,
  realms: true, "rebirth-applications": true, rebirths: true, "recycle-bin": true, scheduler: true,
  "sentence-plans": true, "sentence-requests": true, social: true, "soul-credentials": true, "soul-inbox": true, souls: true,
  tenants: true, users: true, welcome: true, workflow: true, other: true,
};
export const OFFICER_SCREENS = Object.keys(SCREEN_SET) as OfficerAssistScreen[];

/** The route's top-level segment (`/workflow/12` → `workflow`), or `other`. */
export function officerAssistScreen(pathname: string): OfficerAssistScreen {
  const segment = pathname.split("/")[1] ?? "";
  return segment in SCREEN_SET ? (segment as OfficerAssistScreen) : "other";
}

/**
 * The `code`s `/assist/` answers with: `AssistError` in apps/soul_assist/service.py and
 * the throttle, the same `_AssistErrors` as the soul side. Not imported from
 * ./soul-assist on purpose: that module pulls in the soul client (./soul), which
 * the officer console never loads.
 */
export const OFFICER_ASSIST_ERROR_CODES = [
  // The three ways an assistant is off: never opened, turned off by the hall, this month's cap used up.
  "assistant_not_configured",
  "assistant_turned_off",
  "assistant_cap_reached",
  "assistant_unavailable",
  "rate_limited",
  "assistant_busy",
  "not_found",
] as const;
export type OfficerAssistErrorCode = (typeof OFFICER_ASSIST_ERROR_CODES)[number];

export function officerAssistErrorCode(error: unknown): OfficerAssistErrorCode | null {
  const code = refusalBody(error)?.code;
  return (OFFICER_ASSIST_ERROR_CODES as readonly unknown[]).includes(code) ? (code as OfficerAssistErrorCode) : null;
}

/** `retry_at` of a 429 `rate_limited`, or `null`. */
export function officerAssistRetryAt(error: unknown): string | null {
  const at = refusalBody(error)?.retry_at;
  return typeof at === "string" ? at : null;
}

/**
 * `OFFICER_EMPTY_ANSWER` in apps/soul_assist/service.py: the server's fixed
 * reply when the model returns nothing — the only answer the console can tell
 * is a "cannot answer" (canvas 1f ④). Pinned word for word by a frontend test.
 */
export const OFFICER_EMPTY_ANSWER: Record<"zh-Hans" | "en", string> = {
  "zh-Hans": "这个问题我答不了。这类问题请问管理员。",
  en: "I can't answer that. For questions like this, ask the administrator.",
};

export function isOfficerEmptyAnswer(content: string): boolean {
  return Object.values(OFFICER_EMPTY_ANSWER).includes(content.trim());
}

export const officerAssistApi = {
  ask: (body: OfficerAssistAsk, signal?: GenericAbortSignal) =>
    api.post<OfficerAssistAnswer>("/assist/", body, { timeout: ASSIST_TIMEOUT_MS, signal }).then((r) => r.data),
  /** Answered as it is written (§13); stop = `controller.abort()`, the server stores the partial answer. */
  stream: (fetch: AssistStreamFetch, body: OfficerAssistAsk, controller: AssistStreamAbort, onEvent: (event: AssistStreamEvent) => void) =>
    streamAssist({
      fetch,
      path: "/assist/",
      body,
      controller,
      onEvent,
      refresh: () => api.get("/assist/conversations/"),
    }),
  /** Newest first, each with its messages in order. */
  conversations: () => api.get<OfficerAssistConversation[]>("/assist/conversations/").then((r) => r.data),
  /** 204; someone else's (or a gone one) is 404 `not_found`. */
  deleteConversation: (id: string) => api.delete(`/assist/conversations/${id}/`).then(() => undefined),
  /**
   * What a person did with an AI draft (`AIDraft`, apps/soul_assist/drafts.py). `finalText` is what was finally
   * submitted through the ordinary write path; it only measures the edit and is not stored. 409 = already decided.
   */
  decideDraft: (id: number, adopted: boolean, finalText = "") =>
    api.post<AIDraftDecision>(`/assist/ai-drafts/${id}/decide/`, { adopted, final_text: finalText }).then((r) => r.data),
};

export type AIDraftDecision = components["schemas"]["DraftDecisionResult"];
