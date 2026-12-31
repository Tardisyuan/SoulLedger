"use client";
import { use, useState } from "react";
import { useRouter } from "next/navigation";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { dispatchApi } from "@soulledger/core/api";
import { cn } from "@/lib/utils";
import { useTenant } from "@/src/contexts/TenantContext";
import { useTenantNames } from "@soulledger/core/hooks/useTenants";
import { tenantLabel } from "@/src/lib/domainNames";
import { usePermissions } from "@/src/hooks/usePermissions";
import { useI18n } from "@/src/contexts/I18nContext";
import { usePlaque } from "@/src/components/plaque/Plaque";
import { useCourtOffice, useHall } from "@/src/components/plaque/useHall";
import { useMenuButtonConfig } from "@/src/hooks/useMenuButtonConfig";
import { useToast } from "@/src/contexts/ToastContext";
import { Skeleton } from "@/components/ui/skeleton";
import { RequirePermission } from "@/src/components/rbac/RequirePermission";
import { resolveEnumDisplay } from "@/src/lib/domainDisplay";
import { MissingValue } from "@/src/components/ui/DomainValue";
import { PageShell } from "@/src/components/ui/PageShell";
import { BackLink } from "@/src/components/ui/BackLink";
import { Button } from "@/src/components/ui/Button";
import { TextAreaField } from "@/src/components/ui/Field";
import { EmptyState } from "@/src/components/ui/EmptyState";
import { QueryError } from "@/src/components/ui/PageError";
import { BaseModal } from "@/src/components/ui/Modal";
import { badgeVariants } from "@/src/components/ui/Badge";
import { HandledBy } from "@/src/components/ui/HandledBy";
import { FLOW_GLYPH } from "@/src/components/ui/StatusBadge";
import { PageSection } from "@/components/ui/page-section";
import { CancelDispatchButton } from "@/src/components/dispatch/CancelDispatchButton";
import { responseCode } from "@soulledger/core/api/client";
import { dispatchKeys } from "@soulledger/core/query_keys";

/** Refusals of approve / execute the toast names in the reader's language (the server's `detail` is English). */
const DISPATCH_REFUSAL_KEYS: Record<string, string> = {
  target_dispatch_disabled: "dispatch.target_tenant_closed",
  dispatch_frozen: "dispatch.frozen",
  // 提案挂着期间来源殿有人认领了案子:执行被拒(`withdraw_source_cases`)。
  soul_has_pending_judgment: "dispatch.soul_has_pending_judgment",
};

const STATUS_COLORS: Record<string, string> = {
  // 规范 v3:等待审批不是风险、被驳回不是错误 —— 两个都是墨色,字形(◐ / ✕)把它们分开。
  PROPOSED: "text-[oklch(var(--color-ink-muted))] border-[oklch(var(--color-ink-muted))]",
  APPROVED: "text-[oklch(var(--color-status-success))] border-[oklch(var(--color-status-success))]",
  REJECTED: "text-[oklch(var(--color-ink-muted))] border-[oklch(var(--color-ink-muted))]",
  EXECUTED: "text-[oklch(var(--color-status-info))] border-[oklch(var(--color-status-info))]",
  RETURNED: "text-[oklch(var(--color-status-success))] border-[oklch(var(--color-status-success))]",
  CANCELLED: "text-[oklch(var(--color-status-lost))] border-[oklch(var(--color-status-lost))]",
};

const STATUS_LABELS: Record<string, string> = {
  PROPOSED: "Pending Approval",
  APPROVED: "Approved",
  REJECTED: "Rejected",
  EXECUTED: "Executed",
  RETURNED: "Returned home",
  CANCELLED: "Cancelled",
};

/**
 * Badge geometry from `Badge`, fill from the table above.
 *
 * `tone: null` skips the variant *and* its default, so the five token pairs
 * above are the only colours in the class list — nothing to lose a merge
 * against. `border-transparent` because those pairs name no border colour
 * while `Badge`'s base carries `border`, which is a width: without it the
 * badge inherits `borderColor.DEFAULT` and grows a hairline this row never
 * had. Same helper, same reasoning as `app/death-sync/page.tsx`.
 *
 * The table stays a `--color-status-*` map rather than moving to a tone.
 * `src/__tests__/statusTokenLayering.test.ts` registers it by name —
 * "PROPOSED/APPROVED/REJECTED/EXECUTED/CANCELLED — the state of a request
 * being processed, not a judgement about a soul" — and that register is
 * checked in both directions, so quietly converting it here would delete a
 * recorded decision as a side effect of a layout change. The two lists on
 * `app/dispatch/page.tsx` are new code and go through tones instead.
 */
function statusBadgeClass(status: string): string {
  return cn(badgeVariants({ tone: null }), STATUS_COLORS[status] || "border-dashed text-[oklch(var(--color-ink-muted))]");
}

/** 账行:dt / dd 一对,行线分隔(与灵魂详情「甲 · 身份」同一份写法)。 */
const DT = "py-2 border-b border-[oklch(var(--color-rule))] text-[oklch(var(--color-ink-subtle))]";
const DD = "py-2 border-b border-[oklch(var(--color-rule))] text-[oklch(var(--color-ink))] min-w-0";
const DD_TIME = `${DD} font-mono text-xs tabular-nums`;

export default function DispatchDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const { t, locale, formatDateTime } = useI18n();
  // 题字自己报:壳的默认是面包屑末段,在这一页是「详情」。
  usePlaque({ title: t("dispatch.detail_title"), hall: useHall(useCourtOffice()) });
  const buttonOn = useMenuButtonConfig();
  const { user } = useTenant();
  // 四个种子殿读语言包;后来建的殿要名册里有,没有时退回代码。
  const tenantNames = useTenantNames({ enabled: !!user, staleTime: 60_000 });
  const hallName = (code: string | null) => tenantLabel(t, tenantNames.data?.find((h) => h.code === code) ?? { code }, locale);
  const { ownsHall } = usePermissions();
  const { showToast } = useToast();
  const router = useRouter();
  const queryClient = useQueryClient();
  const [rejectReason, setRejectReason] = useState("");
  const [showApproveModal, setShowApproveModal] = useState(false);
  const [showRejectModal, setShowRejectModal] = useState(false);
  const [showExecuteModal, setShowExecuteModal] = useState(false);
  const [showReturnModal, setShowReturnModal] = useState(false);
  const [returnReason, setReturnReason] = useState("");
  const [canForceReturn, setCanForceReturn] = useState(false);
  const closeReturnModal = () => {
    setShowReturnModal(false);
    setReturnReason("");
    setCanForceReturn(false);
  };

  const { data: dispatch, isLoading, isError, error: listError, refetch } = useQuery({
    queryKey: dispatchKeys.detail(id),
    queryFn: () => dispatchApi.get(id).then(r => r.data),
    enabled: !!user && !!id,
    staleTime: 0,
  });

  /* THE CONFIRMATION STAYS UP UNTIL THE REQUEST COMES BACK.
   *
   * Each of these three used to be `onClick={() => { m.mutate(); setShowX(false); }}`
   * — the dialog unmounted in the same synchronous callback that started the
   * request, i.e. before `isPending` had flipped. So the `loading={m.isPending}`
   * on each dialog's own confirm button never rendered once; it was dead the
   * day it was written. And the buttons that brought the dialog up carry no
   * `loading` either (only approve's, at the `dispatch.approve` trigger), so
   * between "confirm" and the toast a cross-tenant reject or execute left no
   * mark on the screen at all: the dialog vanished and the page sat still.
   * An operator with nothing to look at presses the button again.
   *
   * Closing on error rather than holding the dialog open keeps the previous
   * behaviour on that path, and `rejectReason` is left alone — only the
   * dialog's own `onClose` clears it — so reopening after a failure still has
   * the typed reason in it. */
  const approveMutation = useMutation({
    mutationFn: () => dispatchApi.approve(id),
    onSuccess: () => {
      setShowApproveModal(false);
      showToast(t("dispatch.approved_success"), "success");
      queryClient.invalidateQueries({ queryKey: dispatchKeys.all });
      router.push("/dispatch");
    },
    onError: (err: unknown) => {
      setShowApproveModal(false);
      showToast(t(DISPATCH_REFUSAL_KEYS[responseCode(err) ?? ""] ?? "dispatch.approve_error"), "error");
    },
  });

  const rejectMutation = useMutation({
    mutationFn: () => dispatchApi.reject(id, rejectReason),
    onSuccess: () => {
      setShowRejectModal(false);
      showToast(t("dispatch.rejected_success"), "success");
      queryClient.invalidateQueries({ queryKey: dispatchKeys.all });
      router.push("/dispatch");
    },
    onError: () => {
      setShowRejectModal(false);
      showToast(t("dispatch.reject_error"), "error");
    },
  });

  const executeMutation = useMutation({
    mutationFn: () => dispatchApi.execute(id),
    onSuccess: () => {
      setShowExecuteModal(false);
      showToast(t("dispatch.executed_success"), "success");
      queryClient.invalidateQueries({ queryKey: dispatchKeys.all });
      router.push("/dispatch");
    },
    onError: (err: unknown) => {
      setShowExecuteModal(false);
      showToast(t(DISPATCH_REFUSAL_KEYS[responseCode(err) ?? ""] ?? "dispatch.execute_error"), "error");
    },
  });

  const returnMutation = useMutation({
    mutationFn: () => dispatchApi.returnHome(id, returnReason.trim(), canForceReturn),
    onSuccess: () => {
      closeReturnModal();
      showToast(t("dispatch.return_home_success"), "success");
      queryClient.invalidateQueries({ queryKey: dispatchKeys.all });
    },
    onError: (err: unknown) => {
      // 那边的审判已过期限(`can_force`):弹窗不关,改成说明后果的「强制召回」,再点一次才真的召回。
      const data = (err as { response?: { data?: { can_force?: boolean } } })?.response?.data;
      if (data?.can_force && !canForceReturn) {
        setCanForceReturn(true);
        return;
      }
      setShowReturnModal(false);
      setCanForceReturn(false);
      // 2026-09-18:灵魂仍有未结案审判时后端答 409 + code=open_judgment。说清原因,
      // 否则官员只看到「失败」,会一直重试。
      const code = responseCode(err);
      showToast(
        t(code === "open_judgment" ? "dispatch.return_home_blocked_open_judgment" : "dispatch.return_home_error"),
        "error",
      );
    },
  });

  /* The back control goes in PageShell's `backLink` slot as a real <Link>.
     It was a bare `←` glued to the label in a flex row above the title; the
     slot puts it on the same line as the eyebrow, where every detail page's
     back control now sits. */
  const backLink = (
    <BackLink href="/dispatch">{t("common.back_to_list")}</BackLink>
  );

  if (isLoading) {
    return (
      <PageShell variant="prose" backLink={backLink} title={t("dispatch.detail_title")}>
        <Skeleton className="h-48 w-full" />
      </PageShell>
    );
  }

  // Split, and in this order. There was one branch: `!dispatch` rendered
  // "Dispatch not found." — hardcoded English — for a 500, a dropped
  // connection and a cross-tenant 403 alike, so the page told an operator who
  // had pasted someone else's URL exactly what it told an operator who had
  // typo'd an id. The error branch comes first because `dispatch` is also
  // undefined when the request failed.
  if (isError) {
    return (
      <PageShell variant="prose" backLink={backLink} title={t("dispatch.detail_title")}>
        <QueryError onRetry={() => refetch()} error={listError} />
      </PageShell>
    );
  }

  if (!dispatch) {
    return (
      <PageShell variant="prose" backLink={backLink} title={t("dispatch.detail_title")}>
        <EmptyState title={t("dispatch.not_found")} />
      </PageShell>
    );
  }

  const isProposed = dispatch.status === "PROPOSED";
  const isApproved = dispatch.status === "APPROVED";
  // EXECUTED is an ongoing residence (2026-09-17: a dispatch is not a change of
  // citizenship). The backend decides who may end it — home tenant or ADMIN —
  // and a 403 is reported, not hidden; the codename gate only avoids offering
  // it to roles that never could.
  const isResiding = dispatch.status === "EXECUTED";
  // 哪一方(rbac-web M-1):批准 / 驳回 / 执行只给目标殿,送回只给原属殿 —— 与 `dispatch/views.py` 的
  // `_not_target_or_403`、`return_home` 同一判定;SYSTEM_ADMIN 两边都算,文明 ADMIN 算本文明的殿(后端 `reaches_hall`),绑殿 ADMIN 只算本殿。
  // 原属殿用 `source_tenant_code`:暂居中的灵魂不能再被移交(`DispatchService.propose` 拒 `is_residing`),
  // 所以执行中的那一条的发起殿就是灵魂的原属殿。
  const isTargetHall = ownsHall(dispatch.target_tenant_code);
  const isHomeHall = ownsHall(dispatch.source_tenant_code);
  // STATUS_LABELS is real copy and beats the convention's generic
  // "unrecognized" wording, but the raw member is never the fallback (§4.6).
  const statusResolved = resolveEnumDisplay(t, "dispatch.states", dispatch.status);
  const statusLabel =
    statusResolved.state === "known"
      ? statusResolved.label
      : STATUS_LABELS[dispatch.status] || statusResolved.label || t("common.value.unrecorded");

  /* Hoisted out of the `actions=` slot deliberately. The §4.6 contract test
     reads the three lines above a string-form enum render looking for
     `title={rawMember}`, and inside the slot the nearest `title=` above
     `{statusLabel}` was PageShell's own `title` PROP — a page heading, not an
     HTML attribute, and `t(...)` rather than the member. The check reported it
     and was right to: two different things spelled `title=` within three lines
     is exactly as ambiguous to a reader as to the regex. */
  const statusBadge = (
    <span title={dispatch.status} className={statusBadgeClass(dispatch.status)}>
      <span aria-hidden="true">{FLOW_GLYPH[dispatch.status] ?? "?"}</span>
      {statusLabel}
    </span>
  );

  return (
    <PageShell
      variant="page"
      backLink={backLink}
      title={t("dispatch.detail_title")}
      actions={
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          {statusBadge}
          {/* 第五十九批 N14. A name the reader may not see (decision 24) is the deciding hall's: approve / reject are
              the target hall's. A withdrawal is either side's, or the system's, so without a name it names no one. */}
          <HandledBy
            name={dispatch.decided_by_name}
            hall={dispatch.status !== "CANCELLED" ? dispatch.target_tenant_code : null}
            at={dispatch.decided_at}
          />
        </div>
      }
    >
      {/* 规范 v3 详情(灵魂详情同一种分法):两栏面板,393 px 折单栏;面板是 surface-1 底 +
          结构线,标题 20 px 界面字体。v2 的分节纹撤掉。时间一律等宽。 */}
      <div className="grid grid-cols-1 lg:grid-cols-[1fr_1.3fr] gap-4 lg:gap-6">
        <PageSection title={t("dispatch.detail_title")}>
          <dl className="grid grid-cols-[7rem_1fr] text-sm">
            <dt className={DT}>{t("dispatch.soul")}</dt>
            {/* 缺键 = 字段权限藏了灵魂姓名(P-11)。 */}
            <dd className={`${DD} font-medium`}>
              {dispatch.soul_name === undefined ? <MissingValue kind="unrecorded" reason={t("souls.field_withheld")} /> : dispatch.soul_name || dispatch.soul}
            </dd>
            <dt className={DT}>{t("dispatch.status")}</dt>
            <dd title={dispatch.status} className={DD}>{statusLabel}</dd>
            <dt className={DT}>{t("dispatch.source_tenant")}</dt>
            <dd className={DD}>{hallName(dispatch.source_tenant_code)}</dd>
            <dt className={DT}>{t("dispatch.target_tenant")}</dt>
            <dd className={DD}>{hallName(dispatch.target_tenant_code)}</dd>
            <dt className={DT}>{t("dispatch.proposed_by")}</dt>
            {/* `MissingValue`, NOT `|| dispatch.dispatched_by`.
                `dispatched_by` is the proposing user's integer primary key —
                `ForeignKey(User, on_delete=SET_NULL)` with no `source=`
                override, so DRF sends the pk. `dispatched_by_name` is
                `CharField(source="dispatched_by.username", allow_null=True)`,
                so it is null exactly when that account has been deleted, and
                the old `||` fallback fired precisely then: a bare user id
                printed where a person's name belongs.

                That is IDENTIFIER_POLICY clause 4 — an id standing where a
                name should be — which no exception suspends. "Nobody recorded
                this name" is a fact worth showing; a primary key is not. Same
                shape as `app/judgment/page.tsx`'s `soul_name`. */}
            {/* 跨殿读只给对方殿名(决定 24):目标殿读到的发起人名字是 null,那时写发起殿,不写「账号已删」。 */}
            <dd className={DD}>
              {dispatch.dispatched_by_name ? (
                dispatch.dispatched_by_name
              ) : user?.tenant?.code && user.tenant.code !== dispatch.source_tenant_code ? (
                hallName(dispatch.source_tenant_code)
              ) : (
                <MissingValue kind="unrecorded" reason={t("dispatch.proposer_account_removed")} />
              )}
            </dd>
          </dl>
        </PageSection>

        <div className="flex min-w-0 flex-col gap-4 lg:gap-6">
          <PageSection title={t("dispatch.flow.title")}>
          <dl className="grid grid-cols-[7rem_1fr] text-sm">
            <dt className={DT}>{t("dispatch.proposed_at")}</dt>
            <dd className={DD_TIME}>{formatDateTime(dispatch.proposed_at)}</dd>
            {dispatch.decided_at && (
              <>
                <dt className={DT}>{t("dispatch.decided_at")}</dt>
                <dd className={DD_TIME}>{formatDateTime(dispatch.decided_at)}</dd>
              </>
            )}
            {dispatch.executed_at && (
              <>
                <dt className={DT}>{t("dispatch.executed_at")}</dt>
                <dd className={DD_TIME}>{formatDateTime(dispatch.executed_at)}</dd>
              </>
            )}
            {dispatch.returned_at && (
              <>
                <dt className={DT}>{t("dispatch.returned_at")}</dt>
                <dd className={DD_TIME}>{formatDateTime(dispatch.returned_at)}</dd>
              </>
            )}
          </dl>
          </PageSection>

          {dispatch.reason && (
            <PageSection title={t("dispatch.reason")}>
              {/* 理由是人写的话:衬线(DESIGN.md「Things a person said」)。 */}
              <p className="max-w-[72ch] font-serif text-sm text-[oklch(var(--color-ink))] text-pretty">
                {dispatch.reason}
              </p>
            </PageSection>
          )}

          {/* 驳回 / 取消时对方写的理由:独立字段 `decision_reason`(`reason` 是发起时的原文,不再被追加)。 */}
          {dispatch.decision_reason && (dispatch.status === "REJECTED" || dispatch.status === "CANCELLED") && (
            <PageSection title={t(dispatch.status === "REJECTED" ? "dispatch.reject_reason" : "dispatch.cancel_reason")}>
              <p data-testid="dispatch-decision-reason" className="max-w-[72ch] font-serif text-sm text-[oklch(var(--color-ink))] text-pretty">
                {dispatch.decision_reason}
              </p>
            </PageSection>
          )}

          {/* 操作:仍是三道权限门各管一个按钮,状态决定出现哪一组。 */}
          {(isProposed || isApproved || isResiding) && (
            <PageSection title={t("dispatch.actions")}>
              <div className="flex flex-wrap justify-end gap-2">
                {isProposed && (
                  <>
                    {/* 发起方撤回自己的提案(对方批准之前),次级按钮、排在动作区最左(mr-auto 与右侧主动作隔开,免得和它们挨着误点);不是本殿发起的、没有 dispatch.manage 时不渲染。 */}
                    <CancelDispatchButton dispatch={dispatch} triggerClassName="mr-auto" />
                    {isTargetHall && buttonOn("dispatch.reject") && <RequirePermission permissions="dispatch.reject">
                      <Button type="button" variant="secondary" onClick={() => setShowRejectModal(true)}>
                        {t("dispatch.reject")}
                      </Button>
                    </RequirePermission>}
                    {isTargetHall && buttonOn("dispatch.approve") && <RequirePermission permissions="dispatch.approve">
                      {/* Was `approveMutation.mutate()` fired straight from the click,
                          while reject and execute — on this same page — each opened a
                          confirmation. Approving is the cross-tenant handover: it is
                          the one of the three whose consequence reaches another
                          tenant's ledger. */}
                      <Button
                        type="button"
                        variant="primary"
                        onClick={() => setShowApproveModal(true)}
                        loading={approveMutation.isPending}
                      >
                        {t("dispatch.approve")}
                      </Button>
                    </RequirePermission>}
                  </>
                )}
                {isApproved && (
                  // 目标殿撤回自己的批准(F-DISP-01):执行不了时的出口;门在按钮自己里(目标殿 + dispatch.reject)。
                  <CancelDispatchButton dispatch={dispatch} withdrawApproval triggerClassName="mr-auto" />
                )}
                {isApproved && isTargetHall && (
                  <RequirePermission permissions="dispatch.execute">
                    <Button type="button" variant="primary" onClick={() => setShowExecuteModal(true)}>
                      {t("dispatch.execute")}
                    </Button>
                  </RequirePermission>
                )}
                {isResiding && isHomeHall && (
                  <RequirePermission permissions="dispatch.return">
                    <Button type="button" variant="secondary" onClick={() => setShowReturnModal(true)}>
                      {t("dispatch.return_home")}
                    </Button>
                  </RequirePermission>
                )}
              </div>
            </PageSection>
          )}
        </div>
      </div>

      {/* All three confirmations go through BaseModal (Base UI Dialog).
          The reject and execute dialogs were hand-rolled `fixed inset-0
          black/50 fill … z-index 50` overlays — a third scrim dialect alongside
          Modal.tsx's own `black/60 fill xs backdrop blur` and recycle-bin's
          `z-9999`, since renamed `z-dialog` — and being plain divs they had
          no focus trap, no Escape,
          and no `aria-modal`. Adding a third hand-rolled one for approve would
          have made the divergence permanent. */}
      <BaseModal
        isOpen={showApproveModal}
        onClose={() => setShowApproveModal(false)}
        title={t("dispatch.confirm_approve")}
        footer={
          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" onClick={() => setShowApproveModal(false)}>
              {t("common.cancel")}
            </Button>
            <Button
              type="button"
              variant="primary"
              onClick={() => approveMutation.mutate()}
              loading={approveMutation.isPending}
            >
              {t("dispatch.approve")}
            </Button>
          </div>
        }
      >
        <p className="text-sm text-[oklch(var(--color-ink-muted))]">
          {t("dispatch.approve_warning")}
        </p>
      </BaseModal>

      <BaseModal
        isOpen={showRejectModal}
        onClose={() => { setShowRejectModal(false); setRejectReason(""); }}
        title={t("dispatch.reject_reason")}
        footer={
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="secondary"
              onClick={() => { setShowRejectModal(false); setRejectReason(""); }}
            >
              {t("common.cancel")}
            </Button>
            <Button
              type="button"
              variant="secondary"
              disabled={!rejectReason.trim()}
              onClick={() => rejectMutation.mutate()}
              loading={rejectMutation.isPending}
            >
              {t("dispatch.confirm_reject")}
            </Button>
          </div>
        }
      >
        <TextAreaField
          label={t("dispatch.reason")}
          required
          value={rejectReason}
          onChange={e => setRejectReason(e.target.value)}
          rows={3}
          placeholder={t("dispatch.reject_placeholder")}
        />
      </BaseModal>

      <BaseModal
        isOpen={showExecuteModal}
        onClose={() => setShowExecuteModal(false)}
        title={t("dispatch.confirm_execute")}
        footer={
          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" onClick={() => setShowExecuteModal(false)}>
              {t("common.cancel")}
            </Button>
            <Button
              type="button"
              variant="primary"
              onClick={() => executeMutation.mutate()}
              loading={executeMutation.isPending}
            >
              {t("dispatch.confirm_execute")}
            </Button>
          </div>
        }
      >
        <p className="text-sm text-[oklch(var(--color-ink-muted))]">
          {t("dispatch.execute_warning")}
        </p>
      </BaseModal>

      <BaseModal
        isOpen={showReturnModal}
        onClose={closeReturnModal}
        title={t("dispatch.confirm_return_home")}
        footer={
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="secondary"
              onClick={closeReturnModal}
            >
              {t("common.cancel")}
            </Button>
            <Button
              type="button"
              variant="primary"
              onClick={() => returnMutation.mutate()}
              loading={returnMutation.isPending}
              disabled={!returnReason.trim()}
            >
              {canForceReturn ? t("dispatch.return_home_force") : t("dispatch.return_home")}
            </Button>
          </div>
        }
      >
        <p role={canForceReturn ? "alert" : undefined} className="text-sm text-[oklch(var(--color-ink-muted))] mb-3">
          {canForceReturn ? t("dispatch.return_home_can_force") : t("dispatch.return_home_warning")}
        </p>
        <TextAreaField
          label={t("dispatch.return_home_reason")}
          value={returnReason}
          onChange={e => setReturnReason(e.target.value)}
          rows={3}
        />
      </BaseModal>
    </PageShell>
  );
}
