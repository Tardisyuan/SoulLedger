import type { InitialCredential } from "@soulledger/core/api";
import type { SoulAccountFailure } from "@soulledger/core/hooks/useSoulAccounts";
import { badgeVariants, type BadgeTone } from "@/src/components/ui/Badge";

/** Status → badge tone (Badge.tsx owns the tokens). Unlisted or unknown → neutral. */
const CREDENTIAL_TONE: Record<string, BadgeTone> = {
  PENDING: "warning",
  REVEALED: "info",
  DELIVERED: "success",
  SENT: "success",
  QUEUED: "info",
  VOID: "neutral",
};

/**
 * Design v4 第六十一批 四:异常处理中 warn(停住等人,不是灵魂的错);复议中与审批中同一个中性;
 * 已终止不用 neg(不是按实质驳回)—— Design 画的是 faint 描边次要字,标签只有四色(第三十批),落到中性(○)。
 */
const REBIRTH_TONE: Record<string, BadgeTone> = {
  UNDER_REVIEW: "info",
  RECONSIDERING: "info",
  EXCEPTION: "warning",
  APPEALING: "info",
  REJECTED: "error",
  APPEAL_REJECTED: "error",
  APPROVED: "success",
  TERMINATED: "neutral",
};

export const credentialTone = (status: string): BadgeTone => CREDENTIAL_TONE[status] ?? "neutral";
export const rebirthTone = (status: string): BadgeTone => REBIRTH_TONE[status] ?? "neutral";
export const rebirthBadgeClass = (status: string) => badgeVariants({ tone: rebirthTone(status) });

/** 不是凭证状态:过期没交到、要重置的那几份(`?reset_due=true`)。 */
export const RESET_DUE = "RESET_DUE";

/** The filter buttons on the pending-delivery page, in the order an officer works through them. */
export const CREDENTIAL_FILTERS = ["PENDING", "REVEALED", "DELIVERED", RESET_DUE, "VOID", ""] as const;

/** 缩短冷却申请的筛选签:待决定在前(默认),「全部」殿后。 */
export const COOLDOWN_FILTERS = ["PENDING", "APPROVED", "REJECTED", ""] as const;

/** 按流程先后(Design 第六十一批 四):全部 · 审批中 · 申诉中 · 已批准 · 已驳回 · 申诉被驳回 · 已终止。
 *  「复议中」「异常处理中」没有代码会写入,那两个筛选永远是空的,已去掉(用户 2026-12-31);标签与颜色留着。 */
export const REBIRTH_FILTERS = [
  "",
  "UNDER_REVIEW",
  "APPEALING",
  "APPROVED",
  "REJECTED",
  "APPEAL_REJECTED",
  "TERMINATED",
] as const;

/** Status → tone for 缩短冷却申请 (StatusBadge turns the tone into ◐ / ✓ / ✕). */
const COOLDOWN_TONE: Record<string, BadgeTone> = { PENDING: "warning", APPROVED: "success", REJECTED: "error" };
export const cooldownTone = (status: string): BadgeTone => COOLDOWN_TONE[status] ?? "neutral";

/** The cooldown behind a shortening request is over (the server sends no `cooldown_until` then). */
export const cooldownEnded = (r: { cooldown_until: string | null }) => r.cooldown_until === null;

/** 顺序由服务端定(待决按剩余从少到多、已结束其次、已决定最后),这里不再重排,翻页才不乱。 */

/** `2026-10-13` in the viewer's zone (the detail's 「冷却截止」); `-` shape, not locale-dependent. */
export const isoDay = (value: string) => new Date(value).toLocaleDateString("sv-SE");

/** 0-based `cycle` → the "第 N 世" number, same convention as SoulKarmaLedgerCard's `life.index + 1`. */
export const lifeNumber = (cycle: number) => String(cycle + 1);

export function isExpired(credential: Pick<InitialCredential, "expires_at">, now: number = Date.now()): boolean {
  return new Date(credential.expires_at).getTime() <= now;
}

/**
 * Why this credential is in front of an officer, as a copy key plus params.
 * A VOID row is split by time: the backend voids on expiry AND on reset /
 * soul password change / rebirth, and only the first one means "go reset".
 */
export function credentialReason(c: InitialCredential, now: number = Date.now()): { key: string; params?: Record<string, string> } {
  if (c.status === "VOID") {
    return isExpired(c, now) ? { key: "soul_accounts.credentials.reason.expired" } : { key: "soul_accounts.credentials.reason.voided" };
  }
  if (c.last_error) {
    return {
      key: "soul_accounts.credentials.reason.send_failed",
      params: { error: c.last_error, attempts: String(c.attempts) },
    };
  }
  if (!c.channel) return { key: "soul_accounts.credentials.reason.no_contact" };
  return { key: "soul_accounts.credentials.reason.channel", params: { channel: c.channel } };
}

/**
 * The toast copy for a failed soul-account write, by the backend's stable
 * `code`. An unlisted code falls back to the caller's generic key — a code this
 * build does not know is not guessed at.
 */
const FAILURE_KEYS: Record<string, string> = {
  credential_not_revealable: "soul_accounts.reveal.already_revealed",
  credential_expired: "soul_accounts.credentials.expired_go_reset",
  credential_not_revealed: "soul_accounts.credentials.deliver_not_revealed",
  credential_already_delivered: "soul_accounts.credentials.already_delivered",
  credential_not_pending: "soul_accounts.credentials.retry_not_pending",
  account_retired: "soul_accounts.account.retired_cannot_reset",
  soul_alive: "soul_accounts.account.soul_alive",
  not_found: "soul_accounts.account.soul_not_found",
  not_the_approver: "soul_accounts.rebirth.cross_not_approver",
  not_in_initial_review: "soul_accounts.rebirth.cross_not_in_initial",
  // 跨文明的目标殿(F-REB-11):四个码同一句
  cross_civilization_target_required: "soul_accounts.rebirth.cross_target_refused",
  cross_civilization_target_unknown: "soul_accounts.rebirth.cross_target_refused",
  cross_civilization_target_terminal: "soul_accounts.rebirth.cross_target_refused",
  cross_civilization_target_same: "soul_accounts.rebirth.cross_target_refused",
  // 关闭灵魂两步验证(SoulAccountMfaResetView)
  not_enabled: "soul_accounts.account.mfa_reset.not_enabled",
  // 查看、重置、交付与关闭两步验证同一条规则
  not_home_hall: "soul_accounts.not_home_hall",
  // 缩短冷却申请(OfficerCooldownShorteningViewSet approve/ reject/)
  already_decided: "soul_accounts.cooldown.already_decided",
  cooldown_over: "soul_accounts.cooldown.cooldown_over",
  invalid_days: "soul_accounts.cooldown.invalid_days",
  note_required: "soul_accounts.cooldown.note_required",
};

export function failureKey(failure: SoulAccountFailure, fallback: string): string {
  return (failure.code && FAILURE_KEYS[failure.code]) || fallback;
}
