"use client";

import { hasRebirth } from "@/src/lib/hasRebirth";
import { hasSixPaths } from "@soulledger/core/domain/sixPaths";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { tenantsApi, CLAIM_LIMIT_SETTING, REBIRTH_COOLDOWN_SETTING, REBIRTH_QUOTA_SETTING, SOUL_EMAIL_SELF_SERVICE_SETTING, WANGSI_REFILE_SETTING, VISIT_SETTING_LIMITS, type Tenant, type TenantMfaRoleRow, type TenantSettingsPatch } from "@soulledger/core/api";
import { problemErrors, responseStatus } from "@soulledger/core/api/client";
import { dispatchKeys, tenantKeys } from "@soulledger/core/query_keys";
import { useI18n } from "@/src/contexts/I18nContext";
import { tenantLabel } from "@/src/lib/domainNames";
import { useTenant } from "@/src/contexts/TenantContext";
import { useToast } from "@/src/contexts/ToastContext";
import { Switch } from "@/src/components/ui/Switch";
import { SIX_PATHS } from "@/src/components/souls/RebirthFormSelect";
import { heldNote, REBIRTH_QUOTA_KEY, useRebirthQuota } from "@/src/components/souls/RebirthQuota";
import { cn } from "@/lib/utils";
import { userKeys } from "@soulledger/core/query_keys";
import { BaseModal } from "@/src/components/ui/Modal";
import { Button } from "@/src/components/ui/Button";
import { TextAreaField, TextField, fieldControl } from "@/src/components/ui/Field";
import { MissingValue } from "@/src/components/ui/DomainValue";

type FieldName = keyof TenantSettingsPatch;
const FIELDS: FieldName[] = ["display_name_en", "description_en", "hall_name", "hall_name_en", "hall_name_egy", "description", "dispatch_enabled", "soul_rebirth_cooldown_days", "wangsi_refile_days", "mfa_required_roles", "visit_address", "visit_hours", "visit_phone", "rebirth_monthly_quota", "judgment_claim_limit"];

/** 400 校验问题的 `errors`;只认已知字段,每个字段的消息摊平成一句(配额按道给,`rebirth_monthly_quota.HUMAN`,也归到它)。 */
export function tenantSettingsErrors(error: unknown): Partial<Record<FieldName, string>> {
  if (responseStatus(error) !== 400) return {};
  const out: Partial<Record<FieldName, string>> = {};
  for (const e of problemErrors(error)) {
    const f = e.field?.split(".")[0] as FieldName | undefined;
    if (f && FIELDS.includes(f)) out[f] = out[f] ? `${out[f]} ${e.detail}` : e.detail;
  }
  return out;
}

/** 冷却天数的上限,与 `TenantSettingsSerializer` 的 `max_value` 同一个数。 */
export const COOLDOWN_DAYS_MAX = 365;

/** 输入框里的冷却天数 → 请求体:空 = `null`(删键,回默认);非整数、负数或超过 365 不出门,留给字段错误。 */
export function parseCooldownDays(value: string): number | null | undefined {
  const s = value.trim();
  if (s === "") return null;
  if (!/^\d+$/.test(s)) return undefined;
  const n = Number(s);
  return n > COOLDOWN_DAYS_MAX ? undefined : n;
}

/** 每位官员在手件数的上限,与 `TenantSettingsSerializer.judgment_claim_limit` 同一个范围(1–100)。 */
export function parseClaimLimit(value: string): number | null | undefined {
  const s = value.trim();
  if (s === "") return null;
  const n = /^\d+$/.test(s) ? Number(s) : 0;
  return n >= 1 && n <= 100 ? n : undefined;
}

/** 转世配额存得下的键:六道(地府)与 OTHER(希腊)。画哪几行按本殿的文明,后端只收走得到的道。 */
const QUOTA_FORMS = [...SIX_PATHS, "OTHER"] as const;
/** 与 `TenantSettingsSerializer.rebirth_monthly_quota` 的 `max_value` 同一个数。 */
export const QUOTA_MAX = 100000;

/** 输入框里的每月上限 → 请求体:空 = `null`(不限);0 或正整数照收;别的不出门。 */
export function parseQuotaLimit(value: string): number | null | undefined {
  const s = value.trim();
  if (s === "") return null;
  if (!/^\d+$/.test(s)) return undefined;
  const n = Number(s);
  return n > QUOTA_MAX ? undefined : n;
}

/** 殿 `settings` 里存的配额 → 每道一格输入框的初值(没设 = 空 = 不限)。 */
function initialQuota(tenant: Tenant): Record<string, string> {
  const raw = (tenant.settings?.[REBIRTH_QUOTA_SETTING] ?? {}) as Record<string, unknown>;
  return Object.fromEntries(QUOTA_FORMS.map((f) => [f, typeof raw[f] === "number" ? String(raw[f]) : ""]));
}

/**
 * 殿的设置(ADMIN):三语殿司展示名、说明、调拨开关、转生冷却天数。
 * 调 `PATCH /tenants/{code}/settings/` —— 只发这几个已知字段;`settings` 里别的键(助手开关等)后端合并保留。
 * 400 的字段信息原样显示在各自字段下。
 */
export function TenantSettingsDialog({ tenant, onClose }: { tenant: Tenant; onClose: () => void }) {
  const { t, locale } = useI18n();
  const { showToast } = useToast();
  const queryClient = useQueryClient();
  const initialCooldown = tenant.settings?.[REBIRTH_COOLDOWN_SETTING];
  const initialClaimLimit = tenant.settings?.[CLAIM_LIMIT_SETTING];
  const initialRefile = tenant.settings?.[WANGSI_REFILE_SETTING];
  // 枉死城只有地府有。
  const hasWangsi = tenant.civilization === "CHINESE";
  const [form, setForm] = useState({
    hall_name: tenant.hall_name ?? "",
    hall_name_en: tenant.hall_name_en ?? "",
    hall_name_egy: tenant.hall_name_egy ?? "",
    display_name_en: tenant.display_name_en ?? "",
    description: tenant.description ?? "",
    description_en: tenant.description_en ?? "",
    dispatch_enabled: Boolean(tenant.dispatch_enabled),
    cooldown: typeof initialCooldown === "number" ? String(initialCooldown) : "",
    claimLimit: typeof initialClaimLimit === "number" ? String(initialClaimLimit) : "",
    refile: typeof initialRefile === "number" ? String(initialRefile) : "",
    visit_address: String(tenant.settings?.visit_address ?? ""),
    visit_hours: String(tenant.settings?.visit_hours ?? ""),
    visit_phone: String(tenant.settings?.visit_phone ?? ""),
    // 缺省 = 开:只有明确的 false 才是关(与后端 `self_service` 同一条规则)。
    soulEmailSelf: tenant.settings?.[SOUL_EMAIL_SELF_SERVICE_SETTING] !== false,
  });
  const [errors, setErrors] = useState<Partial<Record<FieldName, string>>>({});
  // 转世配额(第五十一批 Q-1):初值是这一殿 `settings` 里存的上限;「本月已占」取 `/reincarnation/quota/`,
  // 那个接口只答调用者自己的殿 —— 改的是别的殿时不画这一列,免得把自己殿的数写到别人名下。
  // 埃及、欧洲没有转世,整段不画,也不发这个字段。
  const { tenantCode } = useTenant();
  const rebirth = hasRebirth(tenant.civilization);
  // Only Diyu is reborn into a path (core sixPaths.ts). Greece is stored as OTHER and counted as one row:
  // a Greek hall sets one monthly limit, not one per path it does not have (wording review SH-4).
  const sixPaths = hasSixPaths(tenant.civilization);
  const quotaForms: readonly string[] = sixPaths ? SIX_PATHS : ["OTHER"];
  const [quotaStart] = useState(() => initialQuota(tenant));
  const [quota, setQuota] = useState<Record<string, string>>(quotaStart);
  const ownHall = tenantCode === tenant.code;
  const quotaUsage = useRebirthQuota(rebirth && ownHall);
  const usageOf = (form: string) => quotaUsage.data?.find((r) => r.rebirth_form === form);
  // 安全 · 两步验证(A12):每角色一行,开关写 `mfa_required_roles`。行从 /tenants/{code}/mfa-roles/ 来;
  // 没拉到就不发这个字段,免得把一份空清单写进去。
  const mfaRoles = useQuery({ queryKey: tenantKeys.mfaRoles(tenant.code), queryFn: () => tenantsApi.mfaRoles(tenant.code).then((r) => r.data) });
  // The operator's choice once they tick a row; until then the server's set, derived from the rows rather than
  // copied into state by an effect (audit 2026-11-26 §2.5). null = rows not loaded, so nothing is sent.
  const [pickedRoles, setRequiredRoles] = useState<Set<string> | null>(null);
  const requiredRoles =
    pickedRoles ?? (mfaRoles.data ? new Set(mfaRoles.data.filter((r) => r.required && !r.always).map((r) => r.role)) : null);
  const set = <K extends keyof typeof form>(k: K, v: (typeof form)[K]) => {
    setForm((f) => ({ ...f, [k]: v }));
    setErrors((e) => ({ ...e, [k === "cooldown" ? "soul_rebirth_cooldown_days" : k === "claimLimit" ? "judgment_claim_limit" : k === "refile" ? "wangsi_refile_days" : k]: undefined }));
  };

  const save = useMutation({
    mutationFn: (patch: TenantSettingsPatch) => tenantsApi.updateSettings(tenant.code, patch).then((r) => r.data),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: tenantKeys.all });
      void queryClient.invalidateQueries({ queryKey: dispatchKeys.targetHalls() });
      void queryClient.invalidateQueries({ queryKey: userKeys.all });
      void queryClient.invalidateQueries({ queryKey: REBIRTH_QUOTA_KEY });
      showToast(t("tenants.settings.saved"), "success");
      onClose();
    },
    onError: (e) => {
      const fieldErrors = tenantSettingsErrors(e);
      if (Object.keys(fieldErrors).length) setErrors(fieldErrors);
      else showToast(t("tenants.settings.save_failed"), "error");
    },
  });

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const days = parseCooldownDays(form.cooldown);
    if (days === undefined) {
      setErrors({ soul_rebirth_cooldown_days: t("tenants.settings.cooldown_invalid") });
      return;
    }
    const claimLimit = parseClaimLimit(form.claimLimit);
    if (claimLimit === undefined) {
      setErrors({ judgment_claim_limit: t("tenants.settings.claim_limit_invalid") });
      return;
    }
    const refile = parseCooldownDays(form.refile);
    if (refile === undefined) {
      setErrors({ wangsi_refile_days: t("tenants.settings.cooldown_invalid") });
      return;
    }
    const quotaPatch: Record<string, number | null> = {};
    for (const f of rebirth ? quotaForms : []) {
      const next = parseQuotaLimit(quota[f]);
      if (next === undefined) {
        setErrors({ rebirth_monthly_quota: t("tenants.settings.rebirth_quota_invalid") });
        return;
      }
      if (next !== parseQuotaLimit(quotaStart[f])) quotaPatch[f] = next;
    }
    setErrors({});
    save.mutate({
      hall_name: form.hall_name.trim(),
      hall_name_en: form.hall_name_en.trim(),
      hall_name_egy: form.hall_name_egy.trim(),
      display_name_en: form.display_name_en.trim(),
      description: form.description.trim(),
      description_en: form.description_en.trim(),
      dispatch_enabled: form.dispatch_enabled,
      soul_rebirth_cooldown_days: days,
      judgment_claim_limit: claimLimit,
      ...(hasWangsi ? { wangsi_refile_days: refile } : {}),
      visit_address: form.visit_address.trim(),
      visit_hours: form.visit_hours.trim(),
      visit_phone: form.visit_phone.trim(),
      soul_contact_email_self_service: form.soulEmailSelf,
      ...(requiredRoles ? { mfa_required_roles: [...requiredRoles].sort() } : {}),
      // 只发改过的道:没动的道不碰,后端按道合并。
      ...(Object.keys(quotaPatch).length ? { rebirth_monthly_quota: quotaPatch } : {}),
    });
  };

  return (
    <BaseModal
      isOpen
      onClose={() => !save.isPending && onClose()}
      title={t("tenants.settings.title", { name: tenantLabel(t, tenant, locale) })}
      footer={
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose} disabled={save.isPending}>
            {t("common.cancel")}
          </Button>
          <Button type="submit" form="tenant-settings-form" variant="primary" loading={save.isPending}>
            {t("common.save")}
          </Button>
        </div>
      }
    >
      <form id="tenant-settings-form" className="space-y-4" onSubmit={submit}>
        <TextField
          label={t("tenants.settings.hall_name")}
          description={t("tenants.settings.hall_name_hint")}
          error={errors.hall_name}
          value={form.hall_name}
          onChange={(e) => set("hall_name", e.target.value)}
          maxLength={60}
          disabled={save.isPending}
        />
        <TextField
          label={t("tenants.settings.hall_name_en")}
          error={errors.hall_name_en}
          value={form.hall_name_en}
          onChange={(e) => set("hall_name_en", e.target.value)}
          maxLength={80}
          disabled={save.isPending}
        />
        <TextField
          label={t("tenants.settings.hall_name_egy")}
          error={errors.hall_name_egy}
          value={form.hall_name_egy}
          onChange={(e) => set("hall_name_egy", e.target.value)}
          maxLength={80}
          disabled={save.isPending}
        />
        <TextAreaField
          label={t("tenants.settings.description")}
          error={errors.description}
          rows={3}
          value={form.description}
          onChange={(e) => set("description", e.target.value)}
          disabled={save.isPending}
        />
        <TextAreaField
          label={t("common.description_en")}
          error={errors.description_en}
          rows={3}
          value={form.description_en}
          onChange={(e) => set("description_en", e.target.value)}
          disabled={save.isPending}
        />
        <TextField
          label={t("common.name_en")}
          error={errors.display_name_en}
          value={form.display_name_en}
          onChange={(e) => set("display_name_en", e.target.value)}
          maxLength={200}
          disabled={save.isPending}
        />
        <TextField
          label={t("tenants.settings.cooldown_days")}
          description={t("tenants.settings.cooldown_hint")}
          error={errors.soul_rebirth_cooldown_days}
          inputMode="numeric"
          value={form.cooldown}
          onChange={(e) => set("cooldown", e.target.value)}
          disabled={save.isPending}
        />
        <TextField
          label={t("tenants.settings.claim_limit")}
          description={t("tenants.settings.claim_limit_hint")}
          error={errors.judgment_claim_limit}
          inputMode="numeric"
          value={form.claimLimit}
          onChange={(e) => set("claimLimit", e.target.value)}
          disabled={save.isPending}
        />
        {hasWangsi ? (
          <TextField
            label={t("tenants.settings.wangsi_refile_days")}
            description={t("tenants.settings.wangsi_refile_hint")}
            error={errors.wangsi_refile_days}
            inputMode="numeric"
            value={form.refile}
            onChange={(e) => set("refile", e.target.value)}
            disabled={save.isPending}
          />
        ) : null}
        <label className="flex items-center gap-2 text-sm text-[oklch(var(--color-ink))]">
          <input
            type="checkbox"
            checked={form.dispatch_enabled}
            onChange={(e) => set("dispatch_enabled", e.target.checked)}
            disabled={save.isPending}
          />
          {t("tenants.settings.dispatch_enabled")}
        </label>
        {errors.dispatch_enabled ? (
          <p role="alert" className="text-xs text-[oklch(var(--color-danger))]">{errors.dispatch_enabled}</p>
        ) : null}

        {/* 转世配额 (第五十一批 Q-1):每道一行,道 / 每月上限 / 本月已占(待办几个);跟整页一起保存。
            调到比已占还低不拦,旁边说一句;0 是「本月不办这一道」,也说一句。 */}
        {rebirth ? (
          <section className="flex flex-col gap-3 border-t border-[oklch(var(--color-block))] pt-6" data-testid="tenant-rebirth-quota">
            <h3 className="m-0 font-[family-name:var(--font-title)] text-lg text-[oklch(var(--color-ink))]">{t("tenants.settings.rebirth_quota_title")}</h3>
            <p className="m-0 text-xs text-[oklch(var(--color-ink-muted))]">{t(sixPaths ? "tenants.settings.rebirth_quota_body" : "tenants.settings.rebirth_quota_body_single")}</p>
            {errors.rebirth_monthly_quota ? (
              <p role="alert" className="m-0 text-xs text-[oklch(var(--color-danger))]">{errors.rebirth_monthly_quota}</p>
            ) : null}
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-[oklch(var(--color-line))] text-left text-2xs text-[oklch(var(--color-ink-subtle))]">
                  <th scope="col" className="py-1 pr-2 font-normal">{t("rebirths.col_form")}</th>
                  <th scope="col" className="py-1 pr-2 font-normal">{t("tenants.settings.rebirth_quota_limit_col")}</th>
                  {ownHall ? <th scope="col" className="py-1 text-right font-normal">{t("tenants.settings.rebirth_quota_used_col")}</th> : null}
                </tr>
              </thead>
              <tbody>
                {quotaForms.map((form) => {
                  const limit = parseQuotaLimit(quota[form]);
                  const usage = usageOf(form);
                  const used = usage?.used;
                  const note =
                    limit === undefined
                      ? t("tenants.settings.rebirth_quota_invalid")
                      : limit === 0
                        ? t("tenants.settings.rebirth_quota_zero")
                        : limit !== null && used !== undefined && limit < used
                          ? t("tenants.settings.rebirth_quota_below_used")
                          : null;
                  const label = sixPaths ? t(`reincarnation.forms.${form}`) : t("tenants.settings.rebirth_quota_single_row");
                  return (
                    <tr key={form} data-quota-form={form} className="border-b border-[oklch(var(--color-rule))]">
                      <th scope="row" className="py-2 pr-2 text-left font-normal text-[oklch(var(--color-ink))]">{label}</th>
                      <td className="py-2 pr-2">
                        <input
                          inputMode="numeric"
                          aria-label={`${label} · ${t("tenants.settings.rebirth_quota_limit_col")}`}
                          aria-invalid={limit === undefined || undefined}
                          placeholder={t("tenants.settings.rebirth_quota_unlimited")}
                          value={quota[form]}
                          onChange={(e) => {
                            const value = e.target.value;
                            setQuota((q) => ({ ...q, [form]: value }));
                            setErrors((er) => ({ ...er, rebirth_monthly_quota: undefined }));
                          }}
                          disabled={save.isPending}
                          className={cn(fieldControl({ size: "sm", invalid: limit === undefined }), "w-24 font-mono tabular-nums")}
                        />
                        {note ? (
                          <span
                            data-quota-note=""
                            className={`mt-1 block text-2xs ${limit === undefined ? "text-[oklch(var(--color-danger))]" : "text-[oklch(var(--color-ink-muted))]"}`}
                          >
                            {note}
                          </span>
                        ) : null}
                      </td>
                      {ownHall ? (
                        <td className="py-2 text-right font-mono text-xs tabular-nums text-[oklch(var(--color-ink-muted))]">
                          {usage ? `${usage.used}${heldNote(usage.held, t)}` : <MissingValue kind="unrecorded" />}
                        </td>
                      ) : null}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </section>
        ) : null}

        {/* 到殿办理 (第四十一批 H-a): 书信没开时灵魂 App 帮助页显示;三项选填,没填的不显示。 */}
        <section className="flex flex-col gap-3 border-t border-[oklch(var(--color-block))] pt-6" data-testid="tenant-visit">
          <h3 className="m-0 font-[family-name:var(--font-title)] text-lg text-[oklch(var(--color-ink))]">{t("hall_settings.visit.title")}</h3>
          <p className="m-0 text-xs text-[oklch(var(--color-ink-muted))]">{t("hall_settings.visit.hint")}</p>
          {tenant.letters_on ? (
            <p className="m-0 text-xs text-[oklch(var(--color-ink-muted))]" data-testid="tenant-visit-letters-on">{t("hall_settings.visit.letters_on")}</p>
          ) : null}
          {(
            [
              ["visit_address", "hall_settings.visit.address"],
              ["visit_hours", "hall_settings.visit.hours"],
              ["visit_phone", "hall_settings.visit.phone"],
            ] as const
          ).map(([key, label]) => (
            <TextField
              key={key}
              label={`${t(label)} · ${t("hall_settings.visit.optional")}`}
              error={errors[key]}
              value={form[key]}
              onChange={(e) => set(key, e.target.value)}
              maxLength={VISIT_SETTING_LIMITS[key]}
              disabled={save.isPending}
            />
          ))}
        </section>

        {/* 灵魂账号: 两行说明一直显示,不随开关切换。关开关只拦下新开始的改动,在途的照常完成。 */}
        <section className="flex flex-col gap-3 border-t border-[oklch(var(--color-block))] pt-6" data-testid="tenant-soul-accounts">
          <h3 className="m-0 font-[family-name:var(--font-title)] text-lg text-[oklch(var(--color-ink))]">{t("hall_settings.soul_accounts")}</h3>
          <label className="flex items-center gap-2 text-sm text-[oklch(var(--color-ink))]">
            <input
              type="checkbox"
              checked={form.soulEmailSelf}
              onChange={(e) => set("soulEmailSelf", e.target.checked)}
              disabled={save.isPending}
            />
            {t("hall_settings.soul_email_self")}
          </label>
          <p className="m-0 text-xs text-[oklch(var(--color-ink-muted))]">{t("hall_settings.soul_email_on")}</p>
          <p className="m-0 text-xs text-[oklch(var(--color-ink-muted))]">{t("hall_settings.soul_email_off")}</p>
        </section>

        {/* 安全 (A14 §4): the group sits at the bottom behind a 1px rule and its own title; a tab
            only when security settings reach two groups. */}
        <div className="flex flex-col gap-3 border-t border-[oklch(var(--color-block))] pt-6" data-testid="tenant-security">
        <h3 id="tenant-security-title" className="m-0 font-[family-name:var(--font-title)] text-lg text-[oklch(var(--color-ink))]">
          {t("tenants.settings.security")}
        </h3>
        <section aria-labelledby="tenant-mfa-roles-title" className="flex flex-col gap-2" data-testid="tenant-mfa-roles">
          <h4 id="tenant-mfa-roles-title" className="m-0 text-sm font-medium text-[oklch(var(--color-ink))]">{t("mfa.admin.roles_title")}</h4>
          <p className="text-xs text-[oklch(var(--color-ink-muted))]">{t("mfa.admin.roles_hint")}</p>
          {mfaRoles.isError ? (
            <p role="alert" className="text-xs text-[oklch(var(--color-danger))]">{t("mfa.admin.roles_load_failed")}</p>
          ) : null}
          {errors.mfa_required_roles ? (
            <p role="alert" className="text-xs text-[oklch(var(--color-danger))]">{errors.mfa_required_roles}</p>
          ) : null}
          <ul className="m-0 list-none divide-y divide-[oklch(var(--color-rule))] p-0">
            {(mfaRoles.data ?? []).map((row) => (
              <MfaRoleRow
                key={row.role}
                row={row}
                checked={row.always || (requiredRoles?.has(row.role) ?? row.required)}
                disabled={row.always || save.isPending || requiredRoles === null}
                onChange={(on) =>
                  setRequiredRoles((prev) => {
                    const next = new Set(prev ?? requiredRoles ?? []);
                    if (on) next.add(row.role);
                    else next.delete(row.role);
                    return next;
                  })
                }
              />
            ))}
          </ul>
        </section>
        </div>
      </form>
    </BaseModal>
  );
}

/** 一行一个角色(56 高):角色名、「已开启/总数 · N 人待设置」、开关「要求/不要求」;ADMIN 写「始终」,开关禁用。 */
function MfaRoleRow({ row, checked, disabled, onChange }: { row: TenantMfaRoleRow; checked: boolean; disabled: boolean; onChange: (on: boolean) => void }) {
  const { t } = useI18n();
  const name = row.role in BUILTIN_ROLE_KEYS ? t(`users.roles.${row.role}`) : row.role;
  const pending = checked ? row.total - row.enabled : 0;
  return (
    <li className="flex min-h-14 items-center gap-3 py-2" data-role={row.role}>
      <div className="min-w-0 flex-1">
        <p className="text-sm text-[oklch(var(--color-ink))]">{name}</p>
        <p className="text-xs text-[oklch(var(--color-ink-muted))]">
          {t("mfa.admin.role_stat", { enabled: String(row.enabled), total: String(row.total), pending: String(pending) })}
        </p>
      </div>
      {row.always ? (
        <span className="text-xs text-[oklch(var(--color-ink-subtle))]">{t("mfa.admin.always")}</span>
      ) : (
        <Switch
          checked={checked}
          label={`${name} · ${t(checked ? "mfa.admin.require" : "mfa.admin.not_require")}`}
          disabled={disabled}
          onChange={onChange}
        >
          {t(checked ? "mfa.admin.require" : "mfa.admin.not_require")}
        </Switch>
      )}
    </li>
  );
}

const BUILTIN_ROLE_KEYS: Record<string, true> = { SYSTEM_ADMIN: true, ADMIN: true, MODERATOR: true, JUDGE: true, GUARDIAN: true, VIEWER: true };
