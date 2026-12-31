"use client";
import { Suspense, useRef, useState } from "react";
import { useUnsavedGuard } from "@/src/hooks/useUnsavedGuard";
import { useRouter, useSearchParams } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { useDebouncedValue } from "@soulledger/core/hooks/useDebouncedValue";
import {
  DISPATCH_REASON_MIN_CHARS,
  dispatchApi,
  dispatchReasonLength,
  soulsApi,
  type DispatchDraftInput,
} from "@soulledger/core/api";
import { useTenant } from "@/src/contexts/TenantContext";
import { useI18n } from "@/src/contexts/I18nContext";
import { tenantLabel } from "@/src/lib/domainNames";
import { usePlaque } from "@/src/components/plaque/Plaque";
import { useCourtOffice, useHall, useHallCivilization } from "@/src/components/plaque/useHall";
import { civKey } from "@soulledger/core/domain/sentenceNodeStates";
import { useToast } from "@/src/contexts/ToastContext";
import { RequirePermission } from "@/src/components/rbac/RequirePermission";
import { drfFieldErrors, drfNonFieldError } from "@soulledger/core/validations/drfErrors";
import { responseCode } from "@soulledger/core/api/client";
import { resolveEnumDisplay } from "@/src/lib/domainDisplay";
import { PageShell } from "@/src/components/ui/PageShell";
import { PageSection } from "@/components/ui/page-section";
import { Button } from "@/src/components/ui/Button";
import { SelectField, TextAreaField, type SelectOption } from "@/src/components/ui/Field";
import { SearchSelectField } from "@/src/components/ui/SearchSelectField";
import { focusFirstInvalid } from "@/src/lib/submitErrorFocus";
import { ConfirmDialog } from "@/src/components/ui/Modal";
import { useSoul } from "@soulledger/core/hooks/useSouls";
import {
  useDiscardDispatchDraft,
  useDispatchRealmOptions,
  useDispatchRecord,
  useDispatchTargetHalls,
  useSaveDispatchDraft,
  useSubmitDispatchDraft,
} from "@soulledger/core/hooks/useDispatchDrafts";
import { getCivilizationFromTenantCode } from "@soulledger/core/config/civilizations";
import { NUMBERING_SAMPLE } from "@/src/lib/civilizationIdentity";
import { cn } from "@/lib/utils";
import { PermissionDenied } from "@/src/components/rbac/PermissionDenied";
import { dispatchKeys } from "@soulledger/core/query_keys";

// `useSearchParams` needs a Suspense boundary under the App Router build.
export default function ProposeDispatchPage() {
  // 页级门(rbac-web L-1):提案、草稿、领域选项都要 dispatch.manage。
  return (
    <RequirePermission permissions="dispatch.manage" fallback={<PermissionDenied permission="dispatch.manage" />}>
      <Suspense fallback={null}>
        <ProposeDispatchForm />
      </Suspense>
    </RequirePermission>
  );
}

function ProposeDispatchForm() {
  const { t, locale } = useI18n();
  const hallCiv = useHallCivilization();
  // 题字自己报:壳的默认是面包屑末段,而这一页的末段是路径段 `propose`(原样印在了身份带上)。
  usePlaque({ title: t("dispatch.propose"), hall: useHall(useCourtOffice()) });
  const { user } = useTenant();
  const { showToast } = useToast();
  const router = useRouter();
  const [loading, setLoading] = useState(false);
  /**
   * Per-field errors. This form had three `required` controls and passed no
   * `error` to any of them, so every rejection — a blank reason, a
   * cross-tenant refusal, a DRF field error — arrived as the same generic
   * toast ("发起调度失败") with nothing saying which control the server
   * refused. `Field` has carried the whole apparatus (aria-invalid,
   * role="alert", describedby chaining) the entire time; nobody passed it
   * anything.
   */
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const formRef = useRef<HTMLFormElement>(null);
  /**
   * 规范 v1「发起移交」: the soul is carried in from its detail page and is not
   * editable there (`?soul=<id>`). Without the parameter the search field below
   * is the way in, as before. If the carried soul cannot be loaded the form
   * says so and falls back to the search field rather than proposing blind.
   */
  const searchParams = useSearchParams();
  /**
   * 存草稿 (设计稿「发起移交」): `?draft=<id>` reopens the caller's own draft and
   * pre-fills the form from it. Only a record that is still a DRAFT counts —
   * once submitted it is a proposal, and this form no longer edits it.
   */
  const draftId = searchParams.get("draft") ?? "";
  const draftQuery = useDispatchRecord(draftId);
  const draft = draftQuery.data?.status === "DRAFT" ? draftQuery.data : undefined;
  // A draft's soul is carried like one from the detail page: shown, not re-searched.
  const carriedSoulId = searchParams.get("soul") ?? draft?.soul ?? "";
  const carried = useSoul(carriedSoulId);
  const carriedSoul = carriedSoulId && !carried.isError ? carried.data : undefined;
  const [discardOpen, setDiscardOpen] = useState(false);
  // Everything downstream reads this, never `form.soul_id` directly.
  const soulId = carriedSoul ? carriedSoulId : "";
  const [form, setForm] = useState({
    soul_id: "",
    target_tenant_code: "",
    target_realm: "",
    reason: "",
  });
  // Pre-fill once per draft, during render (React's "adjust state when a prop
  // changes"), so a refetch of the same draft never overwrites what is typed.
  const [prefilledFrom, setPrefilledFrom] = useState<string | null>(null);
  if (draft && prefilledFrom !== draft.id) {
    setPrefilledFrom(draft.id);
    setForm({
      soul_id: "",
      target_tenant_code: draft.target_tenant_code ?? "",
      target_realm: draft.target_realm ?? "",
      reason: draft.reason,
    });
  }
  const saveDraft = useSaveDispatchDraft();
  const submitDraft = useSubmitDispatchDraft();
  const discardDraft = useDiscardDispatchDraft();

  /**
   * SERVER-SIDE SEARCH, NOT ONE PAGE.
   *
   * This was `soulsApi.list({ page: 1 })` feeding a plain `<select>`, and DRF's
   * PAGE_SIZE is 20 — so a tenant's twenty-first soul could not be nominated
   * for a dispatch at all. There was no pagination, no search and no count, so
   * a truncated list looked exactly like a complete one. Same root cause as
   * `5e8f580`, in the shape that scan missed because it only looked at tables.
   *
   * `search` goes to the server because the client is the one thing that does
   * NOT hold the whole collection; filtering here would narrow the twenty rows
   * it happens to have and present that as the answer.
   */
  const [soulSearchInput, setSoulSearchInput] = useState("");
  // 300ms, the same debounce app/souls/page.tsx uses for its own search box.
  const soulSearch = useDebouncedValue(soulSearchInput);

  // `isError` on BOTH feeders below, and neither had it. This page renders
  // neither an empty-state component nor a data grid, so neither rule in
  // `src/__tests__/errorIsNotAnEmptyState.test.ts` ever looked at it — the
  // failure was invisible to the guard written for exactly this shape.
  //
  // (Those two component names are deliberately NOT spelled with their angle
  // brackets here. That guard matches source TEXT, so writing the tag in prose
  // puts this file into the subject list it is describing itself as absent
  // from — which is what the first draft of this comment did, and both rules
  // duly failed on a page that renders neither component. Same shape as the
  // Tailwind-scans-prose note in this repo.)
  //
  // What it looked like: a failed soul search rendered `SearchSelectField`'s
  // `emptyText` ("no matches"), and a failed tenants call rendered a
  // `SelectField` holding only its placeholder. Both said "there is nothing to
  // pick" for "the request failed", on the page where the consequence is a
  // dispatch that cannot be proposed and no way to tell why.
  const { data: soulsResponse, isLoading: soulsLoading, isPlaceholderData: soulsStale, isError: soulsError } = useQuery({
    // `soulSearch` is IN the key. Without it every query would read the first
    // search's cached page and the box would look broken rather than slow.
    queryKey: [...dispatchKeys.all, "souls", soulSearch],
    queryFn: () => soulsApi.list({ page: 1, search: soulSearch || undefined }),
    enabled: !!user,
    // Keeps the previous page on screen while the next search resolves, so the
    // list does not blank between keystrokes.
    placeholderData: (previous) => previous,
  });

  // Paginated list — `results` is always present, so the old
  // `|| soulsResponse?.data` fallback was unreachable.
  const souls = soulsResponse?.data?.results ?? [];
  const soulCount = soulsResponse?.data?.count ?? souls.length;

  // Every active hall, not the ledger overview: an officer's overview holds its own hall alone, so there was never a
  // target to pick (flow walk 2026-12-30 S3).
  const { data: tenants = [], isLoading: tenantsLoading, isError: tenantsError } = useDispatchTargetHalls({ enabled: !!user });

  // 目标界域: only the chosen target civilization's realms (`realm-options/`).
  const realmQuery = useDispatchRealmOptions(form.target_tenant_code);
  const realmOptions: SelectOption[] = [
    {
      value: "",
      label: form.target_tenant_code ? t("dispatch.target_realm_placeholder") : t("dispatch.target_realm_pick_tenant_first"),
    },
    ...(realmQuery.data ?? []).map((realm) => ({ value: realm.id, label: realm.display_name })),
  ];

  /**
   * An `<option>` can hold no child element, so the soul's lifecycle state is
   * the one place on this page where the enum stays a bare string — the
   * exception `src/__tests__/domainDisplayContract.test.tsx` records for this
   * file. Moving from a hand-written `<select>` to `<SelectField>` does not
   * change that: the label is still a string, it is just assembled here rather
   * than between the option tags.
   */
  const soulOptions: SelectOption[] = souls.map((s) => ({
    value: String(s.id),
    label: `${s.name} (${resolveEnumDisplay(t, "souls.states", s.current_state).label ?? t("common.value.unrecorded")})`,
  }));

  /**
   * The civilizations as a radio list (规范 v1「目标文明」): every tenant, the
   * source one included but disabled and marked 「来源」, so the reader sees the
   * whole set rather than "all but one". Each row carries its civilization's
   * numbering sample — identity by numbering law, not by colour (§1.8).
   */
  const sourceCode = user?.tenant?.code;
  // A proposal leaves from the officer's own hall: an account bound to none has nothing to send it from.
  const hallless = !!user && !sourceCode;
  const tenantName = (tn: { tenant_code: string; tenant_name: string; tenant_name_en?: string }) =>
    tenantLabel(t, { code: tn.tenant_code, display_name: tn.tenant_name, display_name_en: tn.tenant_name_en }, locale);
  // 关了调拨的殿(`dispatch_enabled=false`)仍列出来但禁用,右侧写原因;后端的
  // `check_target_accepts` 是真正的门,这里只是不让人填了再被拒。
  const closed = (tn: { dispatch_enabled?: boolean }) => tn.dispatch_enabled === false;
  const sourceTenantRow = tenants.find((tn) => tn.tenant_code === sourceCode);
  const targetTenantRow = tenants.find((tn) => tn.tenant_code === form.target_tenant_code);
  const dirty = Boolean(form.reason.trim() || form.target_tenant_code || (!soulId && form.soul_id));
  // 关标签页前先问(设计参照 2026-11-15 §9);站内返回走下面的「放弃?」确认框。
  useUnsavedGuard(dirty);

  /** The form as a draft body. Empty controls go as null: a draft may be incomplete. */
  const draftBody = (): DispatchDraftInput => ({
    soul: soulId || form.soul_id || null,
    target_tenant: targetTenantRow?.tenant_id ?? null,
    target_realm: form.target_realm || null,
    reason: form.reason,
  });
  // Live, as the operator types (设计「! 至少 20 字，现在 N 字」). Empty is left
  // to the submit-time required check rather than shouting before anything
  // was written. Counted the way the server counts: code points, trimmed.
  const reasonLength = dispatchReasonLength(form.reason);
  const reasonTooShort =
    reasonLength > 0 && reasonLength < DISPATCH_REASON_MIN_CHARS
      ? t("dispatch.reason_too_short", { min: String(DISPATCH_REASON_MIN_CHARS), count: String(reasonLength) })
      : undefined;

  /**
   * Server field name → the control that holds it. The form keys and the API
   * keys differ (`soul_id` vs `soul`, `target_tenant_code` vs `target_tenant`),
   * so a DRF error keyed by the API name has to be translated back or it lands
   * on nothing.
   */
  const FIELD_OF: Record<string, string> = {
    soul: "soul_id",
    target_tenant: "target_tenant_code",
    source_tenant: "target_tenant_code",
    reason: "reason",
    target_realm: "target_realm",
  };

  /** Field-keyed rejections under their controls; anything else as a toast. */
  const showServerErrors = (err: unknown, fallbackKey: string) => {
    const byField = drfFieldErrors(err);
    const mapped = Object.fromEntries(
      Object.entries(byField)
        .filter(([apiField]) => FIELD_OF[apiField])
        .map(([apiField, message]) => [FIELD_OF[apiField], message])
    );
    // 目标殿在填表期间关了调拨:后端答 400 + code,翻译后放到目标殿那一栏下。
    // problem 的 `code` 在正文顶层,不在字段表里。
    const code = responseCode(err);
    if (code === "target_dispatch_disabled") mapped.target_tenant_code = t("dispatch.target_tenant_closed");
    // 灵魂不在冥府(在世、轮回中、终局、失踪)或受刑计划进行中:放到灵魂那一栏下(2026-11-01)。
    if (code === "soul_not_in_underworld") mapped.soul_id = t("dispatch.soul_not_in_underworld");
    if (code === "soul_has_pending_judgment") mapped.soul_id = t("dispatch.soul_has_pending_judgment");
    if (code === "sentence_plan_active") mapped.soul_id = t(civKey(t, "dispatch.soul_on_sentence_plan", hallCiv));
    setFieldErrors(mapped);
    if (Object.keys(mapped).length > 0) {
      queueMicrotask(() => focusFirstInvalid(formRef.current));
    } else if (code === "dispatch_frozen") {
      showToast(t("dispatch.frozen"), "error"); // 423 during a cut-over: nothing about this form is wrong
    } else {
      showToast(drfNonFieldError(err, t(fallbackKey)), "error");
    }
  };

  /** 存草稿: nothing is required yet; the server checks only the realm. */
  const handleSaveDraft = async () => {
    setFieldErrors({});
    try {
      const saved = await saveDraft.mutateAsync({ id: draft?.id, data: draftBody() });
      showToast(t("dispatch.draft_saved"), "success");
      // From here on the form edits that draft, and a reload reopens it.
      if (!draft) router.replace(`/dispatch/propose?draft=${saved.id}`);
    } catch (err) {
      showServerErrors(err, "dispatch.draft_save_error");
    }
  };

  /**
   * 放弃并移入回收站. What is on the form is kept: an unsaved form is saved as a
   * draft first, so 「已填写的理由一并保留」 is true of it too.
   */
  const handleDiscard = async () => {
    setDiscardOpen(false);
    try {
      const id = draft?.id ?? (await saveDraft.mutateAsync({ data: draftBody() })).id;
      await discardDraft.mutateAsync(id);
      router.push("/dispatch");
    } catch (err) {
      showToast(drfNonFieldError(err, t("dispatch.discard_error")), "error");
    }
  };

  /**
   * Focus the first control the operator has to fix, so the fix is one key
   * away rather than a scroll-and-hunt.
   *
   * Now the shared one. This used to carry
   * `order = ["soul_id", "target_tenant_code", "reason"]` — a hand-written
   * list that had to stay in step with the form's structure, with nothing to
   * report it if they drifted. `src/lib/submitErrorFocus.ts` asks the document
   * instead (`[aria-invalid="true"]`, first in DOM order), which is the same
   * answer for this form and is also the answer for every other form that
   * renders through `Field`.
   */

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user?.tenant?.code) return;

    // Submit-time required check. `Field` turns `required` into
    // `aria-required` only — there is no native or client-side gate — so an
    // untouched select used to round-trip to the server just to be told.
    const missing: Record<string, string> = {};
    if (!(soulId || form.soul_id)) missing.soul_id = t("common.field_required");
    if (!form.target_tenant_code) missing.target_tenant_code = t("common.field_required");
    if (!form.reason.trim()) missing.reason = t("common.field_required");
    else if (reasonTooShort) missing.reason = reasonTooShort;
    if (Object.keys(missing).length > 0) {
      setFieldErrors(missing);
      // The attributes have to be in the document first, so this runs after
      // the render `setFieldErrors` schedules — hence a microtask, not a call.
      queueMicrotask(() => focusFirstInvalid(formRef.current));
      return;
    }
    setFieldErrors({});

    // Backend requires numeric source_tenant/target_tenant FK ids (tenant codes
    // are read-only output fields on this endpoint), so resolve them from the
    // hall list already fetched.
    const sourceTenantCode = user.tenant.code;
    const sourceTenant = tenants.find((tn) => tn.tenant_code ===sourceTenantCode);
    const targetTenant = tenants.find((tn) => tn.tenant_code ===form.target_tenant_code);
    if (!sourceTenant || !targetTenant) {
      showToast(t("dispatch.propose_error"), "error");
      return;
    }

    setLoading(true);
    try {
      if (draft) {
        // The draft becomes the proposal (DRAFT → PROPOSED), with the form as it stands.
        await submitDraft.mutateAsync({ id: draft.id, data: draftBody() });
      } else {
        await dispatchApi.propose({
          source_tenant: sourceTenant.tenant_id,
          target_tenant: targetTenant.tenant_id,
          soul: soulId || form.soul_id,
          reason: form.reason,
          target_realm: form.target_realm || null,
        });
      }
      router.push("/dispatch");
    } catch (err) {
      // Field-keyed rejections go under the controls; object-level ones stay a
      // toast, because the server did not name a control for them.
      showServerErrors(err, "dispatch.propose_error");
    } finally {
      setLoading(false);
    }
  };

  const tenantError =
    fieldErrors.target_tenant_code ?? (tenantsError ? t("dispatch.tenants_error") : undefined);

  return (
    <PageShell variant="page" title={t("dispatch.propose")} subtitle={t("dispatch.propose_subtitle")}>
      {hallless ? (
        <p role="status" className="mb-4 text-sm text-[oklch(var(--color-ink))]">{t("dispatch.propose_needs_hall")}</p>
      ) : null}
      {draftId && draftQuery.isError ? (
        <p role="alert" className="mb-4 text-sm text-[oklch(var(--color-danger))]">
          <span aria-hidden="true">! </span>
          {t("dispatch.draft_load_error")}
        </p>
      ) : null}
      <div className="grid gap-x-8 gap-y-6 lg:grid-cols-[minmax(0,560px)_minmax(0,1fr)]">
      <form ref={formRef} onSubmit={handleSubmit} className="flex flex-col gap-4">
        {carriedSoul ? (
          // Read-only, in the disabled pair (规范 v1 输入框「只读同此」).
          <div className="flex flex-col gap-2">
            <span className="text-xs font-medium text-[oklch(var(--color-ink))]">{t("dispatch.target_soul")}</span>
            <div
              aria-readonly="true"
              className="flex min-h-(--control-h-md) items-center gap-3 border border-[oklch(var(--color-line))] bg-[oklch(var(--color-disabled-surface))] px-3 text-sm text-[oklch(var(--color-ink-muted))]"
            >
              {carriedSoul.name}
              <span className="font-mono text-2xs text-[oklch(var(--color-ink-subtle))]" title={carriedSoul.id}>
                {carriedSoul.id.slice(0, 8)}
              </span>
            </div>
            <span className="text-xs text-[oklch(var(--color-ink-subtle))]">{t("dispatch.soul_from_detail")}</span>
          </div>
        ) : (
        /* While the list is in flight the control stays in place, disabled,
            holding a single "Loading…" option. The skeleton it replaces sat
            *beside* the label rather than under it, so the field's own label
            vanished for as long as the query took and the row changed height
            when it came back. */
        <SearchSelectField
          id="soul_id"
          name="soul_id"
          label={t("dispatch.target_soul")}
          required
          // A field-level error, so it goes through `Field`'s existing
          // `aria-invalid` + `aria-describedby` + `role="alert"` wiring rather
          // than being a second, quieter way of saying something went wrong.
          // A server-side validation error on this field still wins: that one
          // is about what the operator typed, this one about whether the list
          // is trustworthy at all.
          error={
            fieldErrors.soul_id ??
            (soulsError
              ? t("dispatch.soul_search_error")
              : carriedSoulId && carried.isError
                ? t("dispatch.soul_from_detail_error")
                : undefined)
          }
          value={form.soul_id}
          onValueChange={(next) => {
            setFieldErrors(({ soul_id: _drop, ...rest }) => rest);
            setForm({ ...form, soul_id: next });
          }}
          options={soulOptions}
          searchText={soulSearchInput}
          onSearchTextChange={setSoulSearchInput}
          loading={soulsLoading || (Boolean(carriedSoulId) && carried.isLoading)}
          searching={soulsStale}
          placeholder={t("dispatch.soul_search_placeholder")}
          loadingText={t("common.loading")}
          // The dropdown's own copy has to change too. Leaving "no matches"
          // under an error message would be the page saying both things at
          // once, and "no matches" is the one that reads as settled.
          emptyText={soulsError ? t("dispatch.soul_search_error") : t("dispatch.soul_search_empty")}
          // Only when the server says it is holding more than it sent. Shown
          // unconditionally it would read as "there is more" on a list that is
          // already complete.
          moreText={
            soulCount > souls.length
              ? t("dispatch.soul_search_more", {
                  shown: String(souls.length),
                  count: String(soulCount),
                })
              : undefined
          }
        />
        )}

        <fieldset
          aria-describedby={tenantError ? "target_tenant_code-error" : undefined}
          aria-busy={tenantsLoading || undefined}
          className="flex flex-col gap-2"
        >
          <legend className="mb-2 text-xs font-medium text-[oklch(var(--color-ink))]">
            {t("dispatch.target_tenant")}
            <span aria-hidden="true" className="ml-1 text-[oklch(var(--color-status-error))]">*</span>
          </legend>
          <div className="flex flex-col border-t border-[oklch(var(--color-block))]">
            {tenants.map((tn) => {
              const isSource = tn.tenant_code === sourceCode;
              const isClosed = !isSource && closed(tn);
              const checked = form.target_tenant_code === tn.tenant_code;
              return (
                <label
                  key={tn.tenant_code}
                  className={cn(
                    "flex min-h-(--control-h-sm) items-center gap-3 border-b border-[oklch(var(--color-rule))] px-2 text-sm",
                    isSource || isClosed
                      ? "cursor-not-allowed text-[oklch(var(--color-disabled-ink))]"
                      : "cursor-pointer text-[oklch(var(--color-ink))] hover:bg-[oklch(var(--color-surface-2))]",
                    checked && "bg-[oklch(var(--color-surface-2))]"
                  )}
                >
                  <input
                    type="radio"
                    name="target_tenant_code"
                    value={tn.tenant_code}
                    checked={checked}
                    disabled={isSource || isClosed}
                    // Not on a disabled row: focusFirstInvalid takes the
                    // first `[aria-invalid]` in DOM order, and a disabled radio
                    // cannot take focus.
                    aria-invalid={tenantError && !isSource && !isClosed ? true : undefined}
                    onChange={() => {
                      setFieldErrors(({ target_tenant_code: _drop, target_realm: _realm, ...rest }) => rest);
                      // A realm belongs to one civilization: changing the target clears it.
                      setForm({ ...form, target_tenant_code: tn.tenant_code, target_realm: "" });
                    }}
                    // Square box, square 6 px accent mark when chosen (规范 v1: 方角).
                    className="size-3.5 shrink-0 appearance-none border border-[oklch(var(--color-line))] checked:border-[oklch(var(--color-block))] checked:bg-[oklch(var(--color-accent))] checked:shadow-[inset_0_0_0_3px_oklch(var(--color-canvas))] disabled:border-[oklch(var(--color-disabled-ink))]"
                  />
                  {tenantName(tn)}
                  <span className={cn("ml-auto", isSource || isClosed ? "text-xs" : "font-mono text-xs text-[oklch(var(--color-ink-subtle))]")}>
                    {isSource
                      ? t("dispatch.source_label")
                      : isClosed
                        ? t("dispatch.target_tenant_closed")
                        : NUMBERING_SAMPLE[getCivilizationFromTenantCode(tn.tenant_code)] ?? ""}
                  </span>
                </label>
              );
            })}
            {tenantsLoading && (
              <span className="flex min-h-(--control-h-sm) items-center px-2 text-sm text-[oklch(var(--color-ink-subtle))]">{t("common.loading")}</span>
            )}
          </div>
          {tenantError ? (
            <span id="target_tenant_code-error" role="alert" className="text-xs text-[oklch(var(--color-danger))]">
              <span aria-hidden="true">! </span>
              {tenantError}
            </span>
          ) : null}
        </fieldset>

        <SelectField
          id="target_realm"
          name="target_realm"
          label={t("dispatch.target_realm")}
          value={form.target_realm}
          disabled={!form.target_tenant_code || realmQuery.isLoading}
          error={fieldErrors.target_realm ?? (realmQuery.isError ? t("dispatch.target_realm_error") : undefined)}
          onChange={(e) => {
            setFieldErrors(({ target_realm: _drop, ...rest }) => rest);
            setForm({ ...form, target_realm: e.target.value });
          }}
          options={realmOptions}
        />

        <TextAreaField
          id="reason"
          name="reason"
          label={t("dispatch.reason")}
          required
          error={fieldErrors.reason ?? reasonTooShort}
          value={form.reason}
          onChange={e => {
            setFieldErrors(({ reason: _drop, ...rest }) => rest);
            setForm({ ...form, reason: e.target.value });
          }}
          rows={4}
          placeholder={t("dispatch.reason_placeholder")}
        />

        {/* 提交审批 / 存草稿 / 放弃… (设计稿). A draft is DRAFT on the server
            (backend/apps/dispatch/models.py): only its author sees it, and
            nothing is checked but the realm until it is submitted. */}
        <div className="flex flex-wrap gap-2 border-t border-[oklch(var(--color-block))] pt-3">
          <RequirePermission permissions="dispatch.manage">
            <Button type="submit" variant="primary" loading={loading} disabled={hallless}>
              {loading ? t("dispatch.submitting") : t("dispatch.submit_proposal")}
            </Button>
            <Button type="button" variant="secondary" loading={saveDraft.isPending} disabled={hallless} onClick={handleSaveDraft}>
              {t("dispatch.save_draft")}
            </Button>
          </RequirePermission>
          <Button
            type="button"
            variant="ghost"
            onClick={() => (dirty || draft ? setDiscardOpen(true) : router.back())}
          >
            {t("dispatch.discard")}
          </Button>
        </div>
      </form>

      {/* 审批流 — what actually happens to this record, per the state machine
          in backend/apps/dispatch/models.py: PROPOSED → the target approves
          (views.py: "Only target tenant can approve") → the target executes. */}
      {/* 规范 v3 面板(surface-1 底 + 结构线,20 px 面板标题);v2 的分节纹撤掉。 */}
      <aside aria-label={t("dispatch.flow.title")} className="self-start">
      <PageSection title={t("dispatch.flow.title")}>
        <ol className="text-sm border-t border-[oklch(var(--color-line))]">
          {[
            [t("dispatch.flow.step_propose", { tenant: sourceTenantRow ? tenantName(sourceTenantRow) : sourceCode ?? "" }), t("dispatch.flow.pending_submit")],
            [t("dispatch.flow.step_approve", { tenant: targetTenantRow ? tenantName(targetTenantRow) : t("dispatch.flow.target_unchosen") }), t("dispatch.flow.not_yet")],
            [t("dispatch.flow.step_execute"), t("dispatch.flow.not_yet")],
          ].map(([step, when], i) => (
            <li key={i} className="grid grid-cols-[24px_1fr_auto] border-b border-[oklch(var(--color-rule))] py-2">
              <span className="font-mono text-[oklch(var(--color-ink-subtle))]">{i + 1}</span>
              <span className="text-[oklch(var(--color-ink))]">{step}</span>
              <span className="text-[oklch(var(--color-ink-subtle))]">{when}</span>
            </li>
          ))}
        </ol>
      </PageSection>
      </aside>
      </div>

      <ConfirmDialog
        isOpen={discardOpen}
        title={t("dispatch.discard_title")}
        message={t("dispatch.discard_message")}
        cancelText={t("dispatch.discard_keep")}
        confirmText={t("dispatch.discard_confirm")}
        onCancel={() => setDiscardOpen(false)}
        onConfirm={handleDiscard}
      />
    </PageShell>
  );
}
