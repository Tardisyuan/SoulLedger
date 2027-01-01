"use client";
import { Suspense, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useTenant } from "@/src/contexts/TenantContext";
import { usePermissions } from "@/src/hooks/usePermissions";
import { useI18n } from "@/src/contexts/I18nContext";
import { tenantLabel } from "@/src/lib/domainNames";
import { usePlaque } from "@/src/components/plaque/Plaque";
import { useHall } from "@/src/components/plaque/useHall";
import { tenantsApi, PAGE_SIZE, type Tenant } from "@soulledger/core/api";
import { tenantKeys } from "@soulledger/core/query_keys";
import { useHallSetupGaps } from "@soulledger/core/hooks/useTenants";
import { DataTable } from "@/components/ui/data-table";
import { PageShell } from "@/src/components/ui/PageShell";
import { Badge } from "@/src/components/ui/Badge";
import { MissingValue } from "@/src/components/ui/DomainValue";
import { MenuGloss } from "@/src/components/layout/MenuGloss";
import { RequireAdmin } from "@/src/components/rbac/RequirePermission";
import { PermissionDenied } from "@/src/components/rbac/PermissionDenied";
import { Button } from "@/src/components/ui/Button";
import { SealGlyphsDialog } from "@/src/components/tenants/SealGlyphsDialog";
import { TenantSettingsDialog } from "@/src/components/tenants/TenantSettingsDialog";
import { DEFAULT_SEAL_GLYPHS, type SealCiv } from "@/src/components/plaque/Seal";
import { civSkinOf } from "@/src/lib/civSkin";
import { OfficerInviteDialog } from "@/src/components/users/OfficerInviteDialog";
import { CreateHallDialog, DeactivateHallDialog, useHallActiveMutation } from "@/src/components/tenants/HallLifecycleDialogs";

function TenantsPageContent() {
  const { t, locale } = useI18n();
  usePlaque({ hall: useHall(t("plaque.office.rules")) });
  const { user } = useTenant();
  // `?hall=<代号>`:全局搜索点开的那一殿,只列它一行。
  const located = useSearchParams().get("hall") ?? "";
  const [page, setPage] = useState(1);
  const [editingSeal, setEditingSeal] = useState<Tenant | null>(null);
  const [editingSettings, setEditingSettings] = useState<Tenant | null>(null);
  // 第五十四批 K-1~K-3:新建殿、停用(确认)、重新启用(行尾直接给,可逆,不确认)。列表上没有删除。
  const [creating, setCreating] = useState(false);
  const [invitingTo, setInvitingTo] = useState<string | null>(null);
  const [deactivating, setDeactivating] = useState<Tenant | null>(null);
  const activate = useHallActiveMutation();
  // 建殿是 `IsGlobalAdminPermission`(tenants/views.py):只有 SYSTEM_ADMIN。停用 / 启用是 `IsHallLessAdminPermission`,
  // 对象经 `get_queryset`(`scope_to_tenant(field="pk")`)取:SYSTEM_ADMIN 每一殿,文明 ADMIN 本文明各殿(别的文明 404),
  // 绑殿 ADMIN 403 —— 按钮照这个画(P-07;分殿 1A)。
  const { isSystemAdmin, isCivilizationAdmin, ownsHall } = usePermissions();
  const mayToggle = (tenant: Tenant) => isSystemAdmin || (isCivilizationAdmin && ownsHall(tenant.code, tenant.civilization));

  const { data, isLoading, isError, error: listError, refetch } = useQuery({
    queryKey: located ? [...tenantKeys.all, "one", located] : tenantKeys.page(page),
    queryFn: async () => {
      if (!located) return (await tenantsApi.list({ page })).data;
      return { count: 1, next: null, previous: null, results: [(await tenantsApi.get(located)).data] };
    },
    enabled: !!user,
    placeholderData: located ? undefined : keepPreviousData,
  });

  const gaps = useHallSetupGaps();
  const gapsOf = (code: string) => gaps.data?.find((row) => row.code === code)?.missing ?? [];

  const tenants = data?.results ?? [];
  const count = data?.count ?? 0;
  const totalPages = data ? Math.ceil(count / PAGE_SIZE) : 0;

  return (
    <PageShell
      variant="full"
      title={
        <>
          {t("tenants.title") || "Tenants"}
          <MenuGloss path="/tenants" />
        </>
      }
      subtitle={t("tenants.subtitle") || "Tenant management"}
      actions={
        isSystemAdmin ? (
          <Button type="button" variant="primary" size="sm" data-testid="hall-create-open" onClick={() => setCreating(true)}>
            {t("halls.create")}
          </Button>
        ) : undefined
      }
    >
      {located ? (
        <Link href="/tenants" className="tap mb-2 inline-block text-sm text-[oklch(var(--color-accent-ink))] underline underline-offset-2">
          {t("tenants.show_all")}
        </Link>
      ) : null}
      {/* 单元格不折行:手机宽度上中文会被挤成一字一行,放不下由表格自己横滚。 */}
      {/* 账页(规范 v1 §2):卡片列换成表格 —— 名称、编号(等宽)、状态徽章。
          加载 / 失败 / 空三种状态交给 DataTable:失败时是「! 加载失败」加重试,
          空时是一句话,两者字面不同(2026-08-29 量过:此前 500 与空列表逐字相同)。
          分页也由它渲染,不再往壳的 `pagination` 槽里手拼上一页 / 下一页。
          没有租户详情路由,所以不是整行链接。 */}
      <DataTable<Tenant>
        caption={t("tenants.list")}
        columns={[
          { key: "display_name", header: t("menus.name") },
          { key: "code", header: t("tenants.code") || "Code" },
          { key: "status", header: t("menus.status") },
          { key: "seal_glyphs", header: t("tenants.seal.column") },
          { key: "actions", header: t("users.actions"), align: "right", srOnlyHeader: true },
        ]}
        data={tenants}
        isLoading={isLoading}
        isError={isError}
        error={listError}
        onRetry={() => refetch()}
        keyExtractor={(tenant) => String(tenant.id)}
        renderRow={(tenant) => (
          <>
            {/* 停用的殿整行灰字(K-1)。 */}
            <td className={`whitespace-nowrap px-4 py-3 font-medium ${tenant.is_active === false ? "text-[oklch(var(--color-ink-subtle))]" : "text-[oklch(var(--color-ink))]"}`}>
              {tenantLabel(t, tenant, locale)}
              {gapsOf(tenant.code).length > 0 ? (
                <span data-testid="hall-gaps" className="block text-xs font-normal text-[oklch(var(--color-ink-muted))]">
                  {t("halls.gaps.line", {
                    items: gapsOf(tenant.code).map((gap) => t(`halls.gaps.${gap}`)).join(locale === "zh-Hans" ? "、" : ", "),
                  })}
                </span>
              ) : null}
            </td>
            <td className="px-4 py-3 font-mono text-xs text-[oklch(var(--color-ink-muted))]">{tenant.code}</td>
            <td className="px-4 py-3">
              {/* `is_active` is in the same response and was going unread: every
                  tenant rendered a hardcoded green "Active", so a disabled
                  tenant looked enabled. */}
              <Badge tone={tenant.is_active ? "success" : "neutral"} glyph={tenant.is_active ? "✓" : "○"}>
                {tenant.is_active ? t("tenants.active") : t("tenants.inactive")}
              </Badge>
            </td>
            <td className="whitespace-nowrap px-4 py-3">
              <SealGlyphsCell tenant={tenant} />
            </td>
            <td className="whitespace-nowrap px-4 py-3 text-right">
              {!mayToggle(tenant) ? null : tenant.is_active === false ? (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  data-testid="hall-activate"
                  loading={activate.isPending && activate.variables?.tenant.code === tenant.code}
                  onClick={() => activate.mutate({ tenant, active: true })}
                >
                  {t("halls.activate")}
                </Button>
              ) : (
                <Button type="button" variant="ghost" size="sm" data-testid="hall-deactivate-open" onClick={() => setDeactivating(tenant)}>
                  {t("halls.deactivate")}
                </Button>
              )}
              <Button type="button" variant="ghost" size="sm" onClick={() => setEditingSettings(tenant)}>
                {t("tenants.settings.edit")}
              </Button>
              <Button type="button" variant="ghost" size="sm" onClick={() => setEditingSeal(tenant)}>
                {t("tenants.seal.edit")}
              </Button>
            </td>
          </>
        )}
        emptyMessage={t("tenants.no_tenants")}
        page={page}
        totalPages={totalPages}
        totalCount={count}
        onPageChange={setPage}
      />
      {/* 印字(补足 A6):只有管理员能改,这一页整页已在 RequireAdmin 后面。
          key 让每次打开都从这一行的现值起步,而不是上一次输入的残留。 */}
      {editingSeal ? (
        <SealGlyphsDialog key={editingSeal.code} tenant={editingSeal} onClose={() => setEditingSeal(null)} />
      ) : null}
      {/* 殿的设置(说明、调拨开关、三语殿名、转生冷却):同样只有管理员,同样按 key 从现值起步。 */}
      {editingSettings ? (
        <TenantSettingsDialog key={editingSettings.code} tenant={editingSettings} onClose={() => setEditingSettings(null)} />
      ) : null}
      {creating ? <CreateHallDialog onClose={() => setCreating(false)} onCreated={(hall) => setInvitingTo(hall.code)} /> : null}
      {/* 新殿的界域、神祇、条文建殿时已备好,只差官员:接着打开邀请,殿已选好,先请的是殿管理员;取消就是以后再说。 */}
      {invitingTo ? <OfficerInviteDialog isOpen hall={invitingTo} initialRole="ADMIN" onClose={() => setInvitingTo(null)} /> : null}
      {deactivating ? (
        <DeactivateHallDialog key={deactivating.code} tenant={deactivating} onClose={() => setDeactivating(null)} />
      ) : null}
    </PageShell>
  );
}

/** 印字一栏:配了就写配的字;没配写「默认「冥」」,淡色 —— 不配不是空,是文明默认。 */
function SealGlyphsCell({ tenant }: { tenant: Tenant }) {
  const { t } = useI18n();
  const glyphs = tenant.seal_glyphs ?? [];
  if (glyphs.length > 0) {
    return <span className="font-seal text-[oklch(var(--color-ink))]">{glyphs.join(" ")}</span>;
  }
  const skin = civSkinOf(tenant.code);
  const fallback = skin in DEFAULT_SEAL_GLYPHS ? DEFAULT_SEAL_GLYPHS[skin as SealCiv].join("") : null;
  // 印字用 ink、大一号:埃及的默认是一枚细长的圣书体羽毛,小字淡色时看不见。
  const [before, after] = t("tenants.seal.default", { glyph: "\n" }).split("\n");
  return (
    <span className="text-xs text-[oklch(var(--color-ink-subtle))]">
      {fallback ? <>{before}<span className="font-seal text-md text-[oklch(var(--color-ink))]">{fallback}</span>{after}</> : <MissingValue kind="inapplicable" />}
    </span>
  );
}

/* `RequireAdmin`,不是 `RequirePermission permissions="ADMIN"` —— 后者把角色名当
   码名用,只因为 `hasPermission` 对 ADMIN 短路才碰巧成立(见 RequirePermission.tsx
   里 RequireAdmin 的注释)。这两页对应的后端确实是硬编码的 ADMIN,不是某个码名。 */
export default function TenantsPage() {
  return (
    <RequireAdmin fallback={<PermissionDenied wholeCivilization />}>
      <Suspense fallback={null}>
        <TenantsPageContent />
      </Suspense>
    </RequireAdmin>
  );
}
