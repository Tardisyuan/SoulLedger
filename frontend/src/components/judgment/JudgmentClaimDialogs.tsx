"use client";

import { useState } from "react";
import { useTenant } from "@/src/contexts/TenantContext";
import { DomainEnum } from "@/src/components/ui/DomainValue";
import { fieldControl } from "@/src/components/ui/Field";
import { cn } from "@/lib/utils";
import { judgmentApi, type AssignableOfficer, type JudgmentClaimRefusal } from "@soulledger/core/api";
import { useAssignableOfficers } from "@soulledger/core/hooks/useJudgments";
import { useI18n } from "@/src/contexts/I18nContext";
import { Modal } from "@/src/components/ui/Modal";
import { Drawer } from "@/src/components/ui/Drawer";
import { Button } from "@/src/components/ui/Button";
import { TextAreaField } from "@/src/components/ui/Field";
import { ROW_HOVER, ROW_SELECTED } from "@/components/ui/data-table";
import { responseCode, responseData, responseStatus } from "@soulledger/core/api/client";

/**
 * 认领一族(apps/judgment/claims.py)的两个弹层与一张拒绝码表。队列页的批量条和审判台的
 * D 键共用 —— 暂缓在两处是同一个动作、同一条「理由必填」,写两份就会有一份先漂。
 */

/** 服务端的稳定拒绝码(`JudgmentClaimRefusal.code`)。按码分支,不按 `error` 文案。 */
const REFUSAL_CODES = [
  "already_claimed",
  "not_claimed",
  "not_claimant",
  "not_pending",
  "already_deferred",
  "not_deferred",
  // 放进待定没写理由(v4 D5:理由仍必填)。理由框在发出前已拦,这里兜底。
  "defer_reason_required",
  "invalid_assignee",
  "assignee_out_of_scope",
  "not_found",
  "permission_denied",
  // 提请再审与答复(用户 2027-01-01,`components/judgment/Rehearing.tsx`)。
  "rehearing_needs_no_consent",
  "request_pending",
  "request_closed",
  "reason_required",
] as const;

type T = (key: string, params?: Record<string, string>) => string;

/** 一次被拒的认领 / 改派 / 暂缓,译成一句话。认不出的码落到通用句,不回显服务端英文。 */
export function claimRefusalMessage(err: unknown, t: T): string {
  const code = responseCode(err);
  const heldUntil = responseData<JudgmentClaimRefusal>(err)?.held_until;
  // 枉死城(第五十一批 F-3):候至阳寿那天,绕过队列直接认领时服务端 409 并带上日期。
  if (code === "held_until_fated_date" && heldUntil) return t("judgment.claim.held", { date: heldUntil });
  // 埃及入殿前(review P2-9):木乃伊 70 天未满,或灵魂到不了两真之殿。
  if (code === "embalming" && heldUntil) return t("judgment.claim.embalming", { date: heldUntil });
  // 每人在手件数到了上限(用户 2027-01-01,殿可调):带上是几件。
  if (code === "claim_limit") return t("judgment.claim.refused.claim_limit", { limit: String(responseData<{ limit?: number }>(err)?.limit ?? "") });
  if (code === "duat_unfinished") return t("judgment.claim.duat_unfinished");
  // 希腊(2026-10-28):未葬或无渡资,滞留阿刻戎岸边。
  if (code === "unferried") return t("judgment.claim.unferried");
  // 欧洲(2026-12-31):异端审判还没裁定,落印等它。
  if (code === "heresy_trial_open") return t("judgment.claim.heresy_trial_open");
  // 城隍初审中(第五十三批):解送之前十殿不能认领、改派、暂缓、结案。
  if (code === "at_city_god") return t("judgment.error.at_city_god");
  if (code &&(REFUSAL_CODES as readonly string[]).includes(code)) return t(`judgment.claim.refused.${code}`);
  if (responseStatus(err) === 403) return t("judgment.claim.refused.permission_denied");
  return t("judgment.claim.refused.generic");
}

/** 暂缓的理由上限,与 `JudgmentBatchPayload.reason` 的注释同一个数。 */
const REASON_MAX = 500;

/**
 * 一句必填的理由:暂缓一件或一批审判、不采信一条证据,都是这个形状。空白不算理由 ——
 * 服务端同样拒空理由,这里先拦,省一次往返。
 */
export function ReasonDialog({
  isOpen,
  title,
  hint,
  confirmText,
  pending,
  onCancel,
  onConfirm,
}: {
  isOpen: boolean;
  title: string;
  hint: string;
  confirmText: string;
  pending: boolean;
  onCancel: () => void;
  onConfirm: (reason: string) => void;
}) {
  const { t } = useI18n();
  const [reason, setReason] = useState("");
  const [touched, setTouched] = useState(false);
  const blank = reason.trim().length === 0;

  const close = () => {
    setReason("");
    setTouched(false);
    onCancel();
  };
  const submit = () => {
    setTouched(true);
    if (blank) return;
    onConfirm(reason.trim());
    setReason("");
    setTouched(false);
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={close}
      title={title}
      footer={
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={close} disabled={pending}>
            {t("common.cancel")}
          </Button>
          <Button type="button" variant="primary" onClick={submit} loading={pending}>
            {confirmText}
          </Button>
        </div>
      }
    >
      <TextAreaField
        label={t("judgment.claim.reason")}
        description={hint}
        error={touched && blank ? t("judgment.claim.reason_required") : null}
        required
        rows={3}
        maxLength={REASON_MAX}
        value={reason}
        onChange={(e) => setReason(e.target.value)}
      />
    </Modal>
  );
}

/** 暂缓:理由必填。`count` 只进标题 —— 一件与十件是同一个动作。 */
export function DeferDialog({
  count,
  ...rest
}: {
  isOpen: boolean;
  count: number;
  pending: boolean;
  onCancel: () => void;
  onConfirm: (reason: string) => void;
}) {
  const { t } = useI18n();
  return (
    <ReasonDialog
      {...rest}
      title={t("judgment.claim.defer_title", { n: String(count) })}
      hint={t("judgment.claim.defer_reason_hint")}
      confirmText={t("judgment.claim.defer")}
    />
  );
}

/**
 * 替别人放回(官员端 App O-a 的 `release_for` 底页在网页上的那一半):持 `judgment.assign` 的人放回别人手上的案子,
 * 理由必填 —— 原经办人收到通知(服务端 `_tell_holder`),理由随通知走。文案与 App 同一组键。
 */
export function ReleaseForDialog({
  holder,
  ...rest
}: {
  isOpen: boolean;
  holder: string;
  pending: boolean;
  onCancel: () => void;
  onConfirm: (reason: string) => void;
}) {
  const { t } = useI18n();
  return (
    <ReasonDialog
      {...rest}
      title={t("officer_app.case.release_for", { name: holder })}
      // 第五十九批 N6: the box's label already marks it required; the hint says what happens next.
      hint={t("judgment.claim.release_for_hint", { name: holder })}
      confirmText={t("officer_app.case.release_for", { name: holder })}
    />
  );
}

type RequestState = { kind: "idle" | "sent" | "failed" } | { kind: "limited"; minutes: number };

/**
 * 「请管理员改派」:每件案子发一次 `POST /judgment/{id}/request-reassign/`,服务端通知
 * 案子所在租户的 ADMIN。同一人同一件 10 分钟一次:全部被 429 挡下时说还要等几分钟
 * (取各件 `retry_after` 的最大值);有一件真的发出去就算已请。
 */
function RequestAdminButton({ ids }: { ids: readonly string[] }) {
  const { t } = useI18n();
  const [state, setState] = useState<RequestState>({ kind: "idle" });
  const [pending, setPending] = useState(false);

  const send = async () => {
    setPending(true);
    const results = await Promise.allSettled(ids.map((id) => judgmentApi.requestReassign(id)));
    setPending(false);
    const refusals = results.flatMap((r) => (r.status === "rejected" ? [r.reason as ApiError] : []));
    const limited = refusals.filter((e) => e?.response?.status === 429);
    if (limited.length < refusals.length) setState({ kind: "failed" });
    else if (refusals.length < results.length) setState({ kind: "sent" });
    else {
      const wait = Math.max(...limited.map((e) => e.response?.data?.retry_after ?? 600));
      setState({ kind: "limited", minutes: Math.max(1, Math.ceil(wait / 60)) });
    }
  };

  if (state.kind === "sent") {
    return (
      <p role="status" className="mt-2 text-[oklch(var(--color-ink))]">
        {t("judgment.claim.request_admin_sent")}
      </p>
    );
  }
  return (
    <div className="mt-3">
      <Button type="button" variant="secondary" size="sm" loading={pending} onClick={send}>
        {t("judgment.claim.request_admin")}
      </Button>
      {state.kind === "limited" && (
        <p role="status" className="mt-2 text-[oklch(var(--color-ink-muted))]">
          {t("judgment.claim.request_admin_limited", { minutes: String(state.minutes) })}
        </p>
      )}
      {state.kind === "failed" && (
        <p role="alert" className="mt-2 text-[oklch(var(--color-danger))]">
          <span aria-hidden="true">! </span>
          {t("judgment.claim.request_admin_failed")}
        </p>
      )}
    </div>
  );
}

type ApiError = { response?: { status?: number; data?: { retry_after?: number } } };

/**
 * 改派:选一位能接下这些案子的官员。
 *
 * 名单来自 `GET /judgment/assignable-officers/`,要的是 `judgment.assign` —— 与改派本身
 * 同一个码名。此前读的是 `/users/`(要 ADMIN 的 `user.manage`),于是恰恰是持改派码、不持用户管理码的人
 * (当时的殿主 MODERATOR)一打开就 403。服务端按案子的租户、用与 `reassign` 同一条
 * `claims.is_assignable` 筛好,这里不再自己按租户或在职过滤。那个端点也拒了(403 等)
 * 时照实说「名单读不到」,不给一个空下拉。
 *
 * 2026-10-01 起是右侧改派层(v3 `.reassign-layer`),不再是居中弹窗;内容不变。
 *
 * 第三类 F 组 2.7:搜索判官 + 名单(方形首字块、姓名、角色、右侧等宽「在手」件数,读
 * `in_hand`)。自己也列出但置灰、写「· 你」、件数「—」,不可选。除自己之外没有人时是
 * 虚线框的空状态,带边框按钮「请管理员改派」(`RequestAdminButton`)。
 */
export function ReassignDialog({
  isOpen,
  ids,
  count,
  pending,
  onCancel,
  onConfirm,
}: {
  isOpen: boolean;
  /** The cases about to be reassigned: the server reads their tenant, so ADMIN needs no tenant of its own. */
  ids: readonly string[];
  count: number;
  pending: boolean;
  onCancel: () => void;
  /** `toName`:所选官员的展示名 —— 队列页的 toast 要写「→ 谁」,名单只在这个弹层里。 */
  onConfirm: (to: number, toName: string) => void;
}) {
  const { t } = useI18n();
  const { user } = useTenant();
  const [to, setTo] = useState("");
  const [query, setQuery] = useState("");
  const [touched, setTouched] = useState(false);
  const { data: officers, isError, isLoading } = useAssignableOfficers(ids, isOpen);
  const nameOf = (u: AssignableOfficer) => u.display_name || u.username;
  const all = officers ?? [];
  const others = all.filter((u) => u.id !== user?.id);
  const q = query.trim().toLowerCase();
  const shown = q ? all.filter((u) => `${u.display_name} ${u.username}`.toLowerCase().includes(q)) : all;

  const close = () => {
    setTo("");
    setQuery("");
    setTouched(false);
    onCancel();
  };
  const submit = () => {
    setTouched(true);
    if (!to) return;
    const officer = all.find((u) => String(u.id) === to);
    onConfirm(Number(to), officer ? nameOf(officer) : "");
  };

  return (
    /* v3 `.reassign-layer`:桌面从右侧滑入、宽 390;手机从底部升起、高 78%(`Drawer` 的 layer;240 进 · 180 出),
       不是居中弹窗;选判官只换单选状态。 */
    <Drawer
      isOpen={isOpen}
      onClose={close}
      variant="layer"
      title={t("judgment.claim.reassign_title", { n: String(count) })}
      footer={
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={close} disabled={pending}>
            {t("common.cancel")}
          </Button>
          <Button type="button" variant="primary" onClick={submit} loading={pending} disabled={isError || others.length === 0}>
            {t("judgment.claim.reassign_confirm")}
          </Button>
        </div>
      }
    >
      {isError ? (
        <p role="alert" className="text-sm text-[oklch(var(--color-danger))]">
          <span aria-hidden="true">✕ </span>
          {t("judgment.claim.officers_unavailable")}
        </p>
      ) : isLoading ? (
        <p className="text-sm text-[oklch(var(--color-ink-subtle))]">{t("common.loading")}</p>
      ) : others.length === 0 ? (
        <div data-testid="reassign-empty" className="border border-dashed border-[oklch(var(--color-line))] px-4 py-3 text-sm">
          <p className="font-semibold text-[oklch(var(--color-ink))]">{t("judgment.claim.reassign_empty_title")}</p>
          <p className="mt-1 text-[oklch(var(--color-ink-muted))]">{t("judgment.claim.reassign_empty_body")}</p>
          <RequestAdminButton ids={ids} />
        </div>
      ) : (
        <div className="space-y-2">
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("judgment.claim.reassign_search")}
            aria-label={t("judgment.claim.reassign_search")}
            className={cn(fieldControl({ size: "md" }), "w-full")}
          />
          <div className="flex justify-between border-b border-[oklch(var(--color-block))] pb-1 font-mono text-2xs text-[oklch(var(--color-ink-subtle))]">
            <span>{t("judgment.claim.reassign_count", { n: String(others.length) })}</span>
            <span>{t("judgment.claim.in_hand")}</span>
          </div>
          <div role="radiogroup" aria-label={t("judgment.claim.reassign_to")} className="max-h-72 overflow-y-auto">
            {shown.map((u) => {
              const self = u.id === user?.id;
              const on = to === String(u.id);
              return (
                <label
                  key={u.id}
                  data-officer={u.id}
                  className={cn(
                    "flex min-h-11 items-center gap-3 border-b border-[oklch(var(--color-rule))] px-1 py-2 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-[oklch(var(--color-accent))]",
                    self ? "opacity-50" : `cursor-pointer ${on ? ROW_SELECTED : ROW_HOVER}`
                  )}
                >
                  <input
                    type="radio"
                    name="reassign-to"
                    value={u.id}
                    checked={on}
                    disabled={self}
                    onChange={() => setTo(String(u.id))}
                    className="sr-only"
                  />
                  {/* 方形首字块:画布画成了圆,规范是方形(第三类 F 组答复)。 */}
                  <span aria-hidden="true" className="flex size-8 flex-none items-center justify-center bg-[oklch(var(--color-surface-3))] text-sm font-medium text-[oklch(var(--color-ink))]">
                    {Array.from(nameOf(u))[0] ?? "?"}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span title={nameOf(u)} className="block truncate text-sm text-[oklch(var(--color-ink))]">{nameOf(u)}</span>
                    <span className="block text-xs text-[oklch(var(--color-ink-subtle))]">
                      <DomainEnum namespace="users.roles" value={u.role} />
                      {self && ` · ${t("judgment.claim.reassign_you")}`}
                    </span>
                  </span>
                  <span className="font-mono text-xs tabular-nums text-[oklch(var(--color-ink-muted))]">
                    {self ? "—" : t("judgment.claim.in_hand_n", { n: String(u.in_hand) })}
                  </span>
                </label>
              );
            })}
          </div>
          {touched && !to && (
            <p role="alert" className="text-xs text-[oklch(var(--color-danger))]">
              <span aria-hidden="true">✕ </span>
              {t("judgment.claim.officer_required")}
            </p>
          )}
        </div>
      )}
    </Drawer>
  );
}
