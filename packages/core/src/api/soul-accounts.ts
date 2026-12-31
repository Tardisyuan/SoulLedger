import { api } from "./client";
import type { components } from "./generated/schema";
import type { PaginatedResponse } from "./users";

type Schemas = components["schemas"];

/**
 * `/api/v1/soul-accounts/` — the officer side of soul accounts.
 * backend/apps/soul_accounts/{views,serializers}.py is the contract.
 *
 * Unions are spelled out (not aliased from the generated schema) for the reason
 * `frontend/src/__tests__/enumsMatchTheSchema.test.ts` gives, which also holds
 * each one equal to its schema component.
 */

export type SoulAccountOrigin = "DEATH_SYNC" | "OFFICER" | "BACKFILL";

export type InitialCredentialStatus = "QUEUED" | "SENT" | "PENDING" | "REVEALED" | "DELIVERED" | "VOID";

/** Design v4 第六十一批 四: EXCEPTION / RECONSIDERING (the flow's APPEAL stage, not the soul's appeal) are open;
 *  TERMINATED is an administrator's termination -- not a refusal, not appealable, its cooldown still runs. */
export type RebirthApplicationStatus =
  | "UNDER_REVIEW"
  | "REJECTED"
  | "APPEALING"
  | "APPEAL_REJECTED"
  | "APPROVED"
  | "EXCEPTION"
  | "RECONSIDERING"
  | "TERMINATED";

export type RebirthApplicationForm = "DIVINE" | "HUMAN" | "ASURA" | "ANIMAL" | "HUNGRY_GHOST" | "HELL_BEING" | "OTHER";

/**
 * SoulAccountSerializer. Contacts arrive masked; the raw values never leave the server. `cycle` 0 is the first
 * life; `retired_at` is set when the life ended in rebirth (that account never logs in again). `email_not_synced`
 * "taken": the contact email is held by another account, so the soul cannot reset by email — only the hall can.
 * `mfa_enabled` / `_at`: a flag and a time only, never key material.
 */
export type SoulAccount = Omit<Schemas["SoulAccount"], "origin"> & { readonly origin: SoulAccountOrigin };

/** InitialCredentialSerializer. **No secret** — the plaintext only ever leaves through `revealCredential`.
 *  `channel`: "EMAIL" / "SMS", "" when the soul had no usable contact; `last_error`: the exception class name. */
export type InitialCredential = Omit<Schemas["InitialCredential"], "status"> & { readonly status: InitialCredentialStatus };

/** SoulCredentialSlipSerializer — what the delivery slip prints. **No password.** */
export type CredentialSlip = Schemas["SoulCredentialSlip"];

/** RevealedCredentialSerializer — served once, with `Cache-Control: no-store`. */
export type RevealedCredential = Schemas["RevealedCredential"];

/**
 * OfficerRebirthApplicationSerializer. `cross_civilization` null = the initial review has not decided;
 * `rejection_reason` is what the approver wrote FOR THE SOUL (never internal notes) and with `decided_at` is the
 * LATEST decision, `first_*` the initial review's when the soul appealed. `current_step`: the node's type and ROLE
 * (never who), null once closed. Read `can_decide_cross_civilization`; do not re-derive it from `current_step`.
 * `cross_civilization_targets` is empty unless it is true.
 */
export type OfficerRebirthApplication = Omit<Schemas["OfficerRebirthApplication"], "desired_form" | "status"> & {
  readonly desired_form: RebirthApplicationForm;
  readonly status: RebirthApplicationStatus;
};

/** A hall a cross-civilization rebirth can go to (F-REB-11). Name it with `tenantLabel` / `realmLabel`. */
export type RebirthTargetHall = Schemas["TargetHall"];

export type CooldownShorteningStatus = "PENDING" | "APPROVED" | "REJECTED";

/**
 * OfficerCooldownShorteningSerializer. A soul in rebirth cooldown asking for this cooldown to end earlier, one per
 * finally-rejected application; `approved_days` is how many days remain FROM the decision, so the hall setting is
 * never touched (`backend/apps/soul_accounts/rebirth.py` 「缩短冷却申请」). `remaining_days`: rounded up, an approval
 * must be LESS; `cooldown_end` survives the cooldown (`cooldown_until` is then null); `cooldown_original_until` is
 * the hall's own end date. `decided_by_username` is null while undecided.
 */
export type OfficerCooldownShortening = Omit<Schemas["OfficerCooldownShortening"], "status"> & {
  readonly status: CooldownShorteningStatus;
};

/** CooldownShorteningCountsSerializer: requests per status in this hall, unfiltered. */
export type CooldownShorteningCounts = Schemas["CooldownShorteningCounts"];

/** MeCurrentStepSerializer. */
export type RebirthCurrentStep = Schemas["MeCurrentStep"];

/** Optional contact update sent with provision / reset. Blank strings clear. */
export type SoulContactUpdate = Schemas["ResetRequest"];

export interface CredentialFilters {
  status?: string;
  /** Accounts whose initial password ran out before it reached the soul: what the batch reset takes. */
  reset_due?: boolean;
  soul?: string;
  page?: number;
}

export interface RebirthApplicationFilters {
  status?: string;
  soul?: string;
  page?: number;
}

export type CooldownShorteningFilters = RebirthApplicationFilters;

/** One account of a batch reset; `code` null = reset, else why it was left alone. Hand-written until the schema is regenerated. */
export interface BatchResetResult {
  account: string;
  soul_name: string | null;
  code: string | null;
}

/** Business refusals: `{detail, code}` with a stable `code`. */
export interface SoulAccountErrorBody {
  detail: string;
  code: string;
}

export const soulAccountsApi = {
  /** Paginated; `?soul=` gives one soul's chain in cycle order. */
  accounts: (params: { soul?: string; page?: number }) =>
    api.get<PaginatedResponse<SoulAccount>>("/soul-accounts/accounts/", { params }),
  /** 201 created / 200 the life already had an account (no new password sent). */
  provision: (soulId: string, contacts: SoulContactUpdate = {}) =>
    api.post<SoulAccount>("/soul-accounts/accounts/provision/", { soul_id: soulId, ...contacts }),
  /** New password, new 72 h, previous open credentials voided. 409 `account_retired`. */
  resetCredential: (accountId: string, contacts: SoulContactUpdate = {}) =>
    api.post<InitialCredential>(`/soul-accounts/accounts/${accountId}/reset-credential/`, contacts),
  /** At most 50 accounts, each decided on its own; an account whose password still works is left alone. */
  batchResetCredential: (accounts: string[]) =>
    api.post<{ results: BatchResetResult[] }>("/soul-accounts/accounts/batch-reset-credential/", { accounts }),
  /**
   * 官员替灵魂关闭两步验证 (`souls.mfa_reset`, the soul's own hall; a system administrator only when that hall has none). `reason` is required and goes into the
   * audit row. Closes only — there is no way to turn it on for a soul. 403 `not_home_hall`; 409 `not_enabled`.
   * Answers with the refreshed account row.
   */
  resetMfa: (accountId: string, reason: string) =>
    api.post<SoulAccount>(`/soul-accounts/accounts/${accountId}/reset-mfa/`, { reason }),
  credentials: (params: CredentialFilters) =>
    api.get<PaginatedResponse<InitialCredential>>("/soul-accounts/credentials/", { params }),
  /**
   * The plaintext, exactly once. 409 `credential_not_revealable` on any second
   * call; 410 `credential_expired`. Callers must not put the result anywhere
   * that outlives the dialog showing it — no query cache, no mutation cache,
   * no storage.
   */
  revealCredential: (id: string) => api.post<RevealedCredential>(`/soul-accounts/credentials/${id}/reveal/`),
  /**
   * The slip's content plus one `credentials.print_slip` audit row. Never the password, never a state change.
   * PENDING / REVEALED / DELIVERED only: 409 `credential_void` / `credential_expired` / `credential_not_printable`.
   */
  printSlip: (id: string) => api.post<CredentialSlip>(`/soul-accounts/credentials/${id}/print-slip/`),
  /** Only a REVEALED credential; 409 `credential_not_revealed`, 410 expired. */
  markDelivered: (id: string) => api.post<InitialCredential>(`/soul-accounts/credentials/${id}/mark-delivered/`),
  /** Only PENDING; 409 `credential_not_pending`. The 200 row says whether it went out (SENT) or not (PENDING). */
  retry: (id: string) => api.post<InitialCredential>(`/soul-accounts/credentials/${id}/retry/`),
  rebirthApplications: (params: RebirthApplicationFilters) =>
    api.get<PaginatedResponse<OfficerRebirthApplication>>("/soul-accounts/rebirth-applications/", { params }),
  /** 403 `not_the_approver`; 409 `not_in_initial_review`. Crossing needs `targetTenant` (a code from
   *  `cross_civilization_targets`): 400 `cross_civilization_target_required` / `_unknown` / `_terminal` / `_same`. */
  decideCrossCivilization: (id: string, crossCivilization: boolean, targetTenant = "") =>
    api.post<OfficerRebirthApplication>(`/soul-accounts/rebirth-applications/${id}/cross-civilization/`, {
      cross_civilization: crossCivilization,
      ...(crossCivilization ? { target_tenant: targetTenant } : {}),
    }),
  cooldownShortenings: (params: CooldownShorteningFilters) =>
    api.get<PaginatedResponse<OfficerCooldownShortening>>("/soul-accounts/cooldown-shortenings/", { params }),
  cooldownShortening: (id: string) =>
    api.get<OfficerCooldownShortening>(`/soul-accounts/cooldown-shortenings/${id}/`),
  cooldownShorteningCounts: () =>
    api.get<CooldownShorteningCounts>("/soul-accounts/cooldown-shortenings/counts/"),
  /** 400 `invalid_days` (must be 0 ≤ days < remaining_days); 409 `already_decided` / `cooldown_over`. */
  approveCooldownShortening: (id: string, approvedDays: number, note = "") =>
    api.post<OfficerCooldownShortening>(`/soul-accounts/cooldown-shortenings/${id}/approve/`, {
      approved_days: approvedDays,
      note,
    }),
  /** The note is required (the soul reads it). 409 `already_decided` / `cooldown_over`. */
  rejectCooldownShortening: (id: string, note: string) =>
    api.post<OfficerCooldownShortening>(`/soul-accounts/cooldown-shortenings/${id}/reject/`, { note }),
};
