import { api } from "./client";
import type { components } from "./generated/schema";

/**
 * Business AI on the judging desk and the moderation queue (the business-AI design notes (not in this repo) part two,
 * points 1, 2 and 4). Every answer is a suggestion: citing still goes through `POST judgment/<id>/citations/`, the
 * verdict text through `PATCH judgment/<id>/draft/`, and moderation through the existing actions. What a person did
 * with a suggestion is reported with `officerAssistApi.decideDraft(draft_id, …)`.
 *
 * Contracts: backend/apps/judgment/ai_views.py and backend/apps/social/moderation_serializers.py
 * (`AIScreenResponse`).
 */
type Schemas = components["schemas"];

/** `text` is the article itself (the judge reads it before citing); `why` the model's reason, empty for a keyword match. */
export type StatuteSuggestion = Schemas["StatuteSuggestion"];

/** `dropped`: codes the model gave that it never saw, or that are already cited. `draft_id`: the AIDraft, null when
 *  nothing came from a model. `fallback`: no model answered; keyword matches only. */
export type StatuteSuggestions = Schemas["StatuteSuggestionsResponse"];

export type ChosenVerdict = Schemas["VerdictDraftRequest"]["verdict"];

/** `unknown_codes`: article codes in the text that are not among the adopted citations; `contrary_verdict_words`:
 *  words of a verdict other than the chosen one. */
export type VerdictDraftChecks = Schemas["VerdictDraftChecks"];

/** `fallback`: a template sentence, not a model. */
export type VerdictDraft = Schemas["VerdictDraftResponse"];

export type AIScreenSignal = Schemas["SignalsEnum"];

/** `score` 0–100, only ever used to sort; `reason` the model's one line, empty for a rule-only score. */
export type AIScreenScore = Schemas["AIScreenScore"];

export type AIScreenResult = Schemas["AIScreenResponse"];

export const judgmentAiApi = {
  /** 409 `concluded`; 403 `not_claimant` when someone else holds the case. */
  statuteSuggestions: (id: string) =>
    api.post<StatuteSuggestions>(`/judgment/${id}/statute-suggestions/`, {}).then((r) => r.data),
  /** Only once the judge has chosen `verdict`. The text goes into the editor, never straight into `notes`. */
  verdictDraft: (id: string, verdict: ChosenVerdict) =>
    api.post<VerdictDraft>(`/judgment/${id}/verdict-draft/`, { verdict }).then((r) => r.data),
};

export const moderationAiApi = {
  /** Scores the first 30 PENDING rows of the queue (stored ones are reused). Changes no row's status. */
  // Two literal paths, not `${kind}`: the schema serves exactly these two, and the endpoint contract test checks
  // each path the client can ask for.
  screen: (kind: "posts" | "comments") =>
    api
      .post<AIScreenResult>(kind === "posts" ? "/social-moderation/posts/ai-screen/" : "/social-moderation/comments/ai-screen/", {})
      .then((r) => r.data),
};
