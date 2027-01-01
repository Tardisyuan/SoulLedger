"use client";

import { localName } from "@soulledger/core/domain/localName";
import { Suspense, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { usersApi, handoverApi, openWorkOf, PAGE_SIZE, type User } from "@soulledger/core/api";
import { userKeys } from "@soulledger/core/query_keys";
import { useRoles } from "@soulledger/core/hooks/usePermissionMatrix";
import { useDebouncedValue } from "@soulledger/core/hooks/useDebouncedValue";
import { useI18n } from "@/src/contexts/I18nContext";
import { roleLabel, tenantLabel } from "@/src/lib/domainNames";
import { usePlaque } from "@/src/components/plaque/Plaque";
import { useHall } from "@/src/components/plaque/useHall";
import { ConfirmDialog } from "@/src/components/ui/Modal";
import { UserModal } from "@/src/components/users/UserModal";
import { UserDeleteDialog } from "@/src/components/users/UserDeleteDialog";
import { UserRolesDialog } from "@/src/components/users/UserRolesDialog";
import { UserRoleChips } from "@/src/components/users/UserRoleChips";
import { UserOrgFilter, UserOrgFilterChip } from "@/src/components/users/UserOrgFilter";
import { UserBatchBar, useUserSelection, type HeldOfficer, type SkippedOfficer } from "@/src/components/users/UserBatchBar";
import { MfaResetDialog } from "@/src/components/users/MfaResetDialog";
import { PasswordResetDialog } from "@/src/components/users/PasswordResetDialog";
import { ExportCsvButton } from "@/src/components/ExportCsvButton";
import { UserImportDialog } from "@/src/components/users/UserImportDialog";
import { OfficerInviteDialog } from "@/src/components/users/OfficerInviteDialog";
import { OfficerHandoverDialog, previewTotal } from "@/src/components/users/OfficerHandoverDialog";
import { toastRefusal, useSecondFactor } from "@/src/components/users/SecondFactorPrompt";
import { MigrateCivilizationDialog } from "@/src/components/users/MigrateCivilizationDialog";
import { ImpersonateDialog } from "@/src/components/impersonation/ImpersonateDialog";
import { useTenant } from "@/src/contexts/TenantContext";
import { showToast } from "@/src/components/ui/Toast";
import { RequirePermission } from "@/src/components/rbac/RequirePermission";
import { usePermissions } from "@/src/hooks/usePermissions";
import { DataTable, parseOrdering, type DataTableColumn } from "@/components/ui/data-table";
import { ActionsMenu, ColumnMenu, useColumnVisibility } from "@/components/ui/data-grid";
import { MenuGloss } from "@/src/components/layout/MenuGloss";
import { PageShell } from "@/src/components/ui/PageShell";
import { Button } from "@/src/components/ui/Button";
import { PhoneFold } from "@/src/components/ui/PhoneFold";
import { Badge } from "@/src/components/ui/Badge";
import { fieldControl } from "@/src/components/ui/Field";
import { MissingValue } from "@/src/components/ui/DomainValue";
import { cn } from "@/lib/utils";
import { useInitialUrlFilters, useUrlFilters, type UrlFieldRule } from "@/src/lib/useUrlFilters";
import { FilterRow, FilterChipSelect } from "@/src/components/ui/FilterChip";
import { EvalIdentityTag } from "@/src/components/assist-admin/parts";
import { PermissionDenied } from "@/src/components/rbac/PermissionDenied";
import { isAdminRole } from "@soulledger/core/api/perm";

/**
 * The row `?username=` located: s2 底(选中行),**不加行首色标** —— 规范 v2 B12 把行首色标
 * 定为「待我处理」专用、只在审判的两个列表上;这里曾是一道 inset 阴影画的 accent 竖条,
 * 同时也违反「全站无阴影」。
 */
const LOCATED_BG = "bg-[oklch(var(--color-surface-2))]";

/**
 * 筛选、排序与页码都在地址里(`useUrlFilters`,2026-11-15)。角色、MFA、状态三个下拉和排序另记在本浏览器,
 * 地址里一项都没写时才用;搜索框的字、机构和 `?username=` 带来的账号不记。
 */
const USERS_FILTERS_KEY = "soulledger.users.filters";
/** 列菜单的偏好,一个列表一份。 */
const USERS_COLUMNS_KEY = "soulledger.users.columns";
/** 横屏平板(1024–1279)收起的次要列:八列要 1067,留着它们操作列就在屏外。更窄时整行成块,列都在。 */
const WIDE_ONLY = "lg:max-xl:hidden";
const USERS_URL_FIELDS = {
  q: "text",
  role: /^[A-Z_]{1,40}$/,
  mfa: ["enabled", "disabled", "missing"],
  status: ["true", "false"],
  organization: /^\d{1,10}$/,
  ordering: /^-?(username|email|role)$/,
  // 只为「地址带了它就不读本浏览器记住的筛选」:它的值仍由 `located` 直接读。
  username: "text",
} satisfies Record<string, UrlFieldRule>;

export default function UsersPage() {
  // useSearchParams needs a Suspense boundary under the App Router build (as app/death-sync/page.tsx).
  // 页级门(rbac-web L-1):按码 `user.manage`,与后端 `UserViewSet`(CodenamePermission)、菜单行、
  // 帮助文档同一个码;不是管理员的持有人只看得到本殿的人(服务端收窄)。代看、动另一位管理员仍按 isAdmin 判。
  return (
    <RequirePermission permissions="user.manage" fallback={<PermissionDenied permission="user.manage" />}>
      <Suspense fallback={null}>
        <UsersRoute />
      </Suspense>
    </RequirePermission>
  );
}

function UsersRoute() {
  const { t, locale } = useI18n();
  const hall = useHall(t("plaque.office.rules"));
  usePlaque({ hall });
  const router = useRouter();
  // `?username=<u>`: the password-help notification's 「去用户页」 (第三类 F 组 2.6) lands on
  // exactly that account — an exact-match filter on the server, and the row highlighted.
  // No such account → the normal empty result.
  const searchParams = useSearchParams();
  const located = searchParams.get("username") ?? "";
  // `?organization=<id>`: 机构页「查看人员」落在这里;左侧机构树也改它。服务端含下级机构(2026-10-29)。
  const { values: fromUrl, page: urlPage } = useInitialUrlFilters(USERS_URL_FIELDS);
  const [organization, setOrganization] = useState(fromUrl.organization);
  /** 账号状态:"" 全部 / "true" 启用 / "false" 已停用(服务端 `is_active`)。 */
  const [statusFilter, setStatusFilter] = useState(fromUrl.status);
  const queryClient = useQueryClient();

  const [page, setPage] = useState(urlPage);
  const [search, setSearch] = useState(fromUrl.q);
  const [roleFilter, setRoleFilter] = useState(fromUrl.role);
  const [ordering, setOrdering] = useState(fromUrl.ordering);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [isImportOpen, setIsImportOpen] = useState(false);
  const [isInviteOpen, setIsInviteOpen] = useState(false);
  const [handoverUser, setHandoverUser] = useState<User | null>(null);
  /** 手上有事的官员:停用要经交接对话框(选接手人,交接与停用同一个事务)。 */
  const [deactivateWith, setDeactivateWith] = useState<User | null>(null);
  const [confirmDeactivate, setConfirmDeactivate] = useState<User | null>(null);
  const [held, setHeld] = useState<HeldOfficer[]>([]);
  const [skipped, setSkipped] = useState<SkippedOfficer[]>([]);
  const [editingUser, setEditingUser] = useState<User | null>(null);
  const [deleteUser, setDeleteUser] = useState<User | null>(null);
  const [rolesUser, setRolesUser] = useState<User | null>(null);
  // 批量启用 / 停用与设置角色同一道门:服务端 `user.manage`(只有管理员持有)。没有它就没有勾选列。
  const { hasPermission, isAdmin, isSystemAdmin } = usePermissions();
  const canManage = hasPermission("user.manage");
  const myId = useTenant().user?.id;
  const [impersonateUser, setImpersonateUser] = useState<User | null>(null);
  const [mfaFilter, setMfaFilter] = useState(fromUrl.mfa);
  useUrlFilters({
    storageKey: USERS_FILTERS_KEY,
    fields: USERS_URL_FIELDS,
    remember: ["role", "mfa", "status", "ordering"],
    values: { q: search, role: roleFilter, mfa: mfaFilter, status: statusFilter, organization, ordering, username: located },
    page,
    restore: (v, p) => {
      setSearch(v.q);
      setRoleFilter(v.role);
      setMfaFilter(v.mfa);
      setStatusFilter(v.status);
      setOrganization(v.organization);
      setOrdering(v.ordering);
      setPage(p);
    },
  });
  const [resetMfaUser, setResetMfaUser] = useState<User | null>(null);
  const [resetPasswordUser, setResetPasswordUser] = useState<User | null>(null);
  // 迁移文明(SYSTEM_ADMIN,Design 第五十四批 H1):完成后这一行底色高亮 2 秒,一眼找到刚改的那一行。
  const [migrateUser, setMigrateUser] = useState<User | null>(null);
  const [justMoved, setJustMoved] = useState<number | null>(null);

  // 搜索停手 300ms 才进查询键;输入框仍绑原值。
  const debouncedSearch = useDebouncedValue(search);
  // Fetch users list — params live in the queryKey, so filter/sort/page changes refetch on their own.
  // `placeholderData`:翻页 / 换筛选时留着上一页，不闪骨架。
  const { data, isLoading, isError, error: listError, refetch } = useQuery({
    queryKey: userKeys.list({ page, search: debouncedSearch, role: roleFilter, ordering, username: located, mfa: mfaFilter, organization, active: statusFilter }),
    placeholderData: (previous) => previous,
    queryFn: async () => {
      const res = await usersApi.list({
        page,
        search: debouncedSearch,
        role: roleFilter || undefined,
        ordering: ordering || undefined,
        username: located || undefined,
        mfa: mfaFilter || undefined,
        organization: organization || undefined,
        is_active: statusFilter || undefined,
      });
      return res.data;
    },
  });

  // The filter's options come from the role table (see UserModal for why a
  // fixed list is wrong now that custom roles can be held). Built-ins keep
  // their translated label via `users.roles.*`; a custom role shows its
  // server-side display_name, which is data rather than UI copy.
  const rolesQuery = useRoles();
  const roleFilterOptions = (rolesQuery.data ?? []).map((r) => ({
    value: r.name,
    label: roleLabel(t, r.name, r),
  }));
  // The same table, by name, for the badge in each row. A custom role has no
  // `users.roles.*` entry and cannot — its name is data, not UI copy — so
  // `DomainEnum` rendered it as "unrecognised", italic, with the name hidden in
  // `title`. The filter above already reads `display_name` for it; the badge
  // is the same decision one column over. `UsersPage.roleBadge.test.tsx`.
  const customRoleLabel = (roleName: string): string | null => {
    const role = rolesQuery.data?.find((r) => r.name === roleName);
    return role && !role.is_builtin ? role.display_name || role.name : null;
  };

  // Toggle user status mutation
  // Deactivating another administrator needs the caller's own code (decision 8).
  const [toggleTarget, setToggleTarget] = useState("");
  const secondFactor = useSecondFactor(toggleTarget);
  const toggleStatusMutation = useMutation({
    mutationFn: ({ id, isActive }: { id: string; isActive: boolean }) =>
      isActive ? usersApi.activate(id) : secondFactor.run((proof) => usersApi.deactivate(id, undefined, proof)),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: userKeys.all });
      showToast(t("users.status_updated"), "success");
    },
    onError: (error) => {
      if (!openWorkOf(error)) toastRefusal(t, error, t("users.status_update_error"));
    },
  });

  // 邀请重发:一直可点、不弹确认(界面不知道邮件到底发没发出去)。旧链接在被接受或 7 天内仍有效。
  const resendMutation = useMutation({
    mutationFn: (user: User) =>
      usersApi.invite({ email: user.email, role: user.role, username: user.username, ...(user.tenant?.code ? { tenant: user.tenant.code } : {}) }),
    onSuccess: (res, user) => {
      queryClient.invalidateQueries({ queryKey: userKeys.all });
      showToast(t(res.status === 200 ? "officerInvite.resent_toast" : "officerInvite.sent_toast", { email: user.email }), "success");
    },
    onError: (error) => toastRefusal(t, error, t("officerInvite.resend_failed")),
  });

  /**
   * 停用前先问一次「他手上有没有在途的事」(交接预览,只读,每次点停用只调一次):有就打开交接对话框的停用模式。
   * 没有、或预览本身失败,问一句再停用 —— 后端仍会对手上有事的人答 409 `officer_has_open_work`,那时同样打开对话框。
   */
  const requestDeactivate = async (user: User) => {
    if (user.role !== "SOUL" && user.id !== myId) {
      try {
        const { data: preview } = await handoverApi.preview(user.id);
        if (previewTotal(preview) > 0) {
          setDeactivateWith(user);
          return;
        }
      } catch {
        /* 预览不可用 = 交给后端判断 */
      }
    }
    setConfirmDeactivate(user);
  };
  const deactivate = (user: User) => {
    setToggleTarget(user.username);
    toggleStatusMutation.mutate(
      { id: String(user.id), isActive: false },
      { onSettled: () => setConfirmDeactivate(null), onError: (error) => openWorkOf(error) && setDeactivateWith(user) },
    );
  };

  const users = data?.results ?? [];
  const selection = useUserSelection(JSON.stringify({ page, search: debouncedSearch, roleFilter, ordering, located, mfaFilter, organization, statusFilter }), users);

  const allColumns: DataTableColumn[] = [
    { key: "username", header: t("users.username"), sortable: true, pinned: true },
    { key: "email", header: t("users.email"), sortable: true, headerClassName: WIDE_ONLY },
    { key: "role", header: t("users.role"), sortable: true },
    { key: "tenant", header: t("users.tenant"), headerClassName: WIDE_ONLY },
    { key: "organization", header: t("users.organization_column") },
    { key: "status", header: t("users.status") },
    { key: "mfa", header: t("mfa.admin.column") },
    { key: "actions", header: t("users.actions"), align: "right", srOnlyHeader: true, pinned: true },
  ];
  const columnVis = useColumnVisibility(USERS_COLUMNS_KEY, allColumns);
  const show = (key: string) => columnVis.isVisible(key);

  const orgFilter = {
    value: organization ? Number(organization) : null,
    onChange: (id: number | null) => {
      setOrganization(id == null ? "" : String(id));
      setPage(1);
    },
  };

  return (
    /* `page` (1200px), up from the `max-w-6xl` (1152) this page picked for
       itself. Six columns, one of which is a three-button action group. */
    <PageShell
      variant="full"
      title={
        <>
          {t("users.title")}
          <MenuGloss path="/users" />
        </>
      }
      actions={
        <RequirePermission permissions="user.manage">
          <PhoneFold label={t("nav.more")}>
          {/* 后端导出的是全部用户、不跟列表筛选走,所以不给 `count`(带数的写法会说「按当前筛选导出」)。 */}
          <ExportCsvButton fetchCsv={() => usersApi.export()} page={t("users.title")} hall={hall} />
          <Button type="button" variant="secondary" onClick={() => setIsImportOpen(true)}>
            {t("users.import.button")}
          </Button>
          <Button type="button" variant="secondary" onClick={() => setIsInviteOpen(true)}>
            {t("officerInvite.action")}
          </Button>
          </PhoneFold>
          <Button type="button" variant="primary" onClick={() => setIsModalOpen(true)}>
            {t("users.create_user")}
          </Button>
        </RequirePermission>
      }
      filters={
        /* The search box takes the shared `fieldControl` skin rather than
           `Field` (the role filter is a chip, below): the row is 32px of content height and a `Field` stacks a
           visible label above its control, which does not fit and would push
           the sticky bar to twice its height. The accessible name therefore
           rides on `aria-label` — the same call `app/souls/page.tsx` already
           documents for its own filter row, now spelled the same way in both
           places instead of two (`bg-surface-1` here, `bg-surface-2
           ` there). */
        <FilterRow
          active={[organization, roleFilter, mfaFilter, statusFilter].filter(Boolean).length}
          search={
            <input
              type="text"
              placeholder={t("users.search_placeholder")}
              aria-label={t("users.search_placeholder")}
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
              className={cn(fieldControl({ size: "md" }), "flex-1 min-w-[200px]")}
            />
          }
        >
          <UserOrgFilterChip {...orgFilter} />
          {/* 筛选签(规范 v1 §2)。选项仍来自角色表,不是写死的清单:
              MODERATOR 曾经从一份手写清单里漏掉,整行无法筛选。 */}
          <FilterChipSelect
            label={t("users.role")}
            value={roleFilter}
            options={[{ value: "", label: t("users.all_roles") }, ...roleFilterOptions]}
            clearLabel={t("filter.clear_one", { name: t("users.role") })}
            onChange={(v) => {
              setRoleFilter(v);
              setPage(1);
            }}
          />
          {/* 两步验证(A12):三态筛选,`missing` = 角色被要求而没开。 */}
          <FilterChipSelect
            label={t("mfa.admin.column")}
            value={mfaFilter}
            options={[
              { value: "", label: t("mfa.admin.filter_all") },
              { value: "enabled", label: t("mfa.admin.filter_on") },
              { value: "disabled", label: t("mfa.admin.filter_off") },
              { value: "missing", label: t("mfa.admin.filter_missing") },
            ]}
            clearLabel={t("filter.clear_one", { name: t("mfa.admin.column") })}
            onChange={(v) => {
              setMfaFilter(v);
              setPage(1);
            }}
          />
          <FilterChipSelect
            label={t("users.status")}
            value={statusFilter}
            options={[
              { value: "", label: t("users.status_filter.all") },
              { value: "true", label: t("users.active") },
              { value: "false", label: t("users.inactive") },
            ]}
            clearLabel={t("filter.clear_one", { name: t("users.status") })}
            onChange={(v) => {
              setStatusFilter(v);
              setPage(1);
            }}
          />
          <ColumnMenu
            className="ml-auto"
            columns={allColumns.map((c) => ({ key: c.key, header: String(c.header), pinned: c.pinned }))}
            visibility={columnVis}
            buttonLabel={t("list.columns.button", { shown: String(columnVis.shown), total: String(columnVis.total) })}
            pinnedLabel={t("list.columns.pinned")}
            hintLabel={t("list.columns.hint")}
            resetLabel={t("list.columns.reset")}
          />
        </FilterRow>
      }
    >
      {/* No `pagination` slot — DataTable renders its own <Pagination>
          (components/ui/data-table.tsx:288) from the four props at the end. */}
      {/* `compact` (~36px rows) because this page is scan-and-find: the operator
          is looking for a row, not deciding on each one. Decision surfaces
          (the judgment list) stay `comfortable`. */}
      {/* 机构树放在表格左边只从 1440 起:1280 时两栏留给表格 869px,而八列要 1067(中文),「机构·职务」被压成一字一行、
          「两步验证」截在右边。更窄时收进筛选行的「机构」签,表格拿到整行(用户 2026-12-28:树摆在表格上面时平板第一行用户在 717px 处)。 */}
      <div className="grid gap-4 min-[1440px]:grid-cols-[240px_minmax(0,1fr)]">
      <aside aria-label={t("users.org_filter.label")} className="max-[1439px]:hidden">
        <UserOrgFilter {...orgFilter} />
      </aside>
      <div className="min-w-0">
      <DataTable<User>
        caption={t("users.title")}
        phone="tablet"
        columns={allColumns.filter((c) => show(c.key))}
        data={users}
        selection={canManage ? selection.tableSelection : undefined}
        isLoading={isLoading}
        isError={isError}
        error={listError}
        onRetry={() => refetch()}
        keyExtractor={(user) => String(user.id)}
        renderRow={(user) => (
          <>
            <td
              data-located={user.username === located ? "" : undefined}
              className={cn(
                "px-3 py-3 text-[oklch(var(--color-ink))] font-medium",
                (user.username === located || user.id === justMoved) && LOCATED_BG
              )}
            >
              {/* 用户名最长 150 字(邀请时取邮箱前缀):截断,全名在提示里,不把后面几列挤出表格(5-小3)。 */}
              <span title={user.username} className="block max-w-44 truncate">{user.username}</span>
              {/* 顶栏、移交名单里叫的是显示名,按它也搜得到(搜索含显示名)。 */}
              {user.display_name && user.display_name !== user.username ? (
                <span title={user.display_name} className="block max-w-44 truncate text-xs font-normal text-[oklch(var(--color-ink-muted))]">{user.display_name}</span>
              ) : null}
            </td>
            {show("email") && <td title={user.email || undefined} className={cn(WIDE_ONLY, "max-w-44 truncate px-3 py-3 text-[oklch(var(--color-ink-muted))]", (user.username === located || user.id === justMoved) && LOCATED_BG)}>
              {user.email}
            </td>}
            {show("role") && <td className={cn("whitespace-nowrap px-3 py-3", (user.username === located || user.id === justMoved) && LOCATED_BG)}>
              {/* 规范 v1 §2「徽章 · 只有常态」:无底色,字与 1 px 边同色。角色是身份,
                  不是系统状态,所以不借反馈色 —— 一律中性,名字本身区分。 */}
              <UserRoleChips role={user.role} extraRoles={user.extra_roles} customLabelOf={customRoleLabel} />
            </td>}
            {show("tenant") && <td data-phone-hide={user.tenant || user.civilization ? undefined : ""} className={cn(WIDE_ONLY, "whitespace-nowrap px-3 py-3 text-[oklch(var(--color-ink-muted))]", (user.username === located || user.id === justMoved) && LOCATED_BG)}>
              {tenantLabel(t, user.tenant, locale) ||
                (user.civilization ? t(`tenant.civilizations.${user.civilization}`) : <MissingValue kind="unrecorded" />)}
            </td>}
            {/* 机构与职务只由管理员在编辑弹层里设(`PATCH /users/{id}/`);此前列表上没有,机构页的「查看人员」因此总是空的也没人看得出。 */}
            {show("organization") && <td data-testid="user-organization" data-phone-hide={user.organization || user.position ? undefined : ""} className={cn("whitespace-nowrap px-3 py-3 text-[oklch(var(--color-ink-muted))]", (user.username === located || user.id === justMoved) && LOCATED_BG)}>
              {[localName(user.organization, locale), user.position].filter(Boolean).join(" · ") || <MissingValue kind="unrecorded" />}
            </td>}
            {show("status") && <td className={cn("px-3 py-3", (user.username === located || user.id === justMoved) && LOCATED_BG)}>
              {/* 状态 = 颜色 + 字形(规范 v1 §1.2),不只靠颜色。 */}
              {/* 等着接受邀请的人还登录不了:只写「待接受邀请」,不再先写一个「启用」。 */}
              {user.invite_pending && user.is_active ? null : (
                <Badge tone={user.is_active ? "success" : "neutral"} glyph={user.is_active ? "✓" : "○"}>
                  {user.is_active ? t("users.active") : t("users.inactive")}
                </Badge>
              )}
              {user.is_eval_identity && <EvalIdentityTag />}
              {user.invite_pending ? (
                <span className={cn("inline-flex items-center gap-1 whitespace-nowrap", !user.is_active && "ml-2")} data-testid="invite-pending">
                  {user.invite_expired ? (
                    <Badge tone="warning" glyph="!" data-testid="invite-expired">{t("officerInvite.expired_badge")}</Badge>
                  ) : (
                    <Badge tone="neutral" glyph="✉">{t("officerInvite.pending_badge")}</Badge>
                  )}
                </span>
              ) : null}
              {/* 过期的邀请在格里就能重发(5-U4),放在徽章下面一行,不加宽这一列。 */}
              {canManage && user.invite_expired ? (
                <button
                  type="button"
                  className="tap mt-1 block text-xs text-[oklch(var(--color-accent-ink))] underline underline-offset-2"
                  disabled={resendMutation.isPending}
                  onClick={() => resendMutation.mutate(user)}
                >
                  {t("officerInvite.resend")}
                </button>
              ) : null}
              {user.password_reset_pending ? (
                <span className="mt-1 block text-xs text-[oklch(var(--color-ink-muted))]" data-testid="password-reset-pending">
                  {t("users.password_reset_pending")}
                </span>
              ) : null}
            </td>}
            {show("mfa") && <td className={cn("px-3 py-3", (user.username === located || user.id === justMoved) && LOCATED_BG)}>
              {/* 三态,字形 + 文字(A12):✓ 已开启 + 日期 / ○ 未开启 · 角色不要求 / ! 要求开启 · 未开启。 */}
              {user.mfa ? (
                <MfaCell mfa={user.mfa} />
              ) : null}
            </td>}
            <td className={cn("px-3 py-3 text-right", (user.username === located || user.id === justMoved) && LOCATED_BG)}>
              {/* 一行九颗按钮(review-2026-11-01 Web 6)→ 一个主动作「编辑」+「⋯」菜单。
                  出现条件与原来逐颗相同;删除、停用照旧走各自的确认框。 */}
              <ActionsMenu
                menuLabel={t("users.row_menu", { name: user.username })}
                primary={canManage ? { label: t("common.edit"), onSelect: () => setEditingUser(user) } : undefined}
                items={[
                  // 还没过期的邀请只在菜单里重发;过期的在状态格里另有一颗(换行放,不撑宽 1440 的八列)。
                  ...(canManage && user.invite_pending ? [{ key: "resend", label: t("officerInvite.resend"), onSelect: () => resendMutation.mutate(user) }] : []),
                  ...(canManage && user.mfa?.enabled ? [{ key: "mfa", label: t("mfa.admin.reset"), onSelect: () => setResetMfaUser(user) }] : []),
                  // 以此人身份查看(W6):只给管理员(ADMIN / SYSTEM_ADMIN);另一位管理员、自己、停用与灵魂账号的行不出现。
                  ...(isAdmin && !isAdminRole(user.role) && user.role !== "SOUL" && user.is_active && user.id !== myId
                    ? [{ key: "impersonate", label: t("admin.users.impersonate"), onSelect: () => setImpersonateUser(user) }]
                    : []),
                  // 自己的密码走「修改密码」:重置会把自己也退出去。
                  // 迁移文明:只给 SYSTEM_ADMIN;灵魂账号(只经跨文明调拨换文明)与 SYSTEM_ADMIN 自己(不属任何文明)没有这一项。
                  ...(isSystemAdmin && user.role !== "SOUL" && user.role !== "SYSTEM_ADMIN"
                    ? [{ key: "migrate-civ", label: t("users.migrate_civ.menu"), onSelect: () => setMigrateUser(user) }]
                    : []),
                  ...(canManage && user.id !== myId
                    ? [{ key: "password", label: t("users.reset_password.action"), onSelect: () => setResetPasswordUser(user) }]
                    : []),
                  ...(hasPermission("judgment.assign") && user.role !== "SOUL" && user.is_active
                    ? [{ key: "handover", label: t("officerHandover.action"), onSelect: () => setHandoverUser(user) }]
                    : []),
                  ...(canManage
                    ? [
                        { key: "roles", label: t("users.edit_roles"), onSelect: () => setRolesUser(user) },
                        {
                          key: "status",
                          label: user.is_active ? t("users.deactivate") : t("users.activate"),
                          disabled: toggleStatusMutation.isPending,
                          onSelect: () =>
                            user.is_active
                              ? void requestDeactivate(user)
                              : toggleStatusMutation.mutate({ id: String(user.id), isActive: true }),
                        },
                        // 不上冷玫红:红只给系统出错与「输入名称以确认」里的危险键(规范 v2 A1)。
                        { key: "delete", label: t("common.delete"), onSelect: () => setDeleteUser(user) },
                      ]
                    : []),
                ]}
              />
            </td>
          </>
        )}
        sort={parseOrdering(ordering)}
        onSortChange={(next) => {
          setOrdering(next ? `${next.direction === "desc" ? "-" : ""}${next.key}` : "");
          setPage(1);
        }}
        isFiltered={Boolean(search || roleFilter || located || mfaFilter || organization || statusFilter)}
        onClearFilters={() => {
          setSearch("");
          setRoleFilter("");
          setMfaFilter("");
          setStatusFilter("");
          setOrganization("");
          setPage(1);
          if (located) router.replace("/users");
        }}
        emptyMessage={t("users.no_users")}
        page={page}
        totalPages={Math.ceil((data?.count || 0) / PAGE_SIZE)}
        totalCount={data?.count}
        onPageChange={setPage}
      />
      </div>
      </div>

      {canManage && <UserBatchBar selection={selection} onHeld={setHeld} onSkipped={setSkipped} />}
      {canManage && skipped.length > 0 && (
        <ul aria-label={t("users.batch.skipped_region")} className="mt-2 divide-y divide-[oklch(var(--color-block))] border border-[oklch(var(--color-block))]">
          {skipped.map((s) => (
            <li key={s.id} className="px-4 py-2 text-sm">
              {t("users.batch.skipped_row", { name: s.username || `#${s.id}`, reason: t(`users.batch.skipped_reason.${s.reason}`) })}
            </li>
          ))}
        </ul>
      )}
      {canManage && held.length > 0 && (
        <ul aria-label={t("users.batch.held_region")} className="mt-2 divide-y divide-[oklch(var(--color-block))] border border-[oklch(var(--color-block))]">
          {held.map((h) => {
            const n = previewTotal(h.open_work);
            const row = users.find((u) => String(u.id) === String(h.id));
            return (
              <li key={h.id} className="flex items-center gap-3 px-4 py-2 text-sm">
                <span className="flex-1">{t("users.batch.held_row", { name: h.username, n: String(n) })}</span>
                {row ? (
                  <Button type="button" size="sm" onClick={() => { setHeld((rest) => rest.filter((x) => x.id !== h.id)); setDeactivateWith(row); }}>
                    {t("officerHandover.submit_and_deactivate_n", { n: String(n) })}
                  </Button>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}

      <UserRolesDialog user={rolesUser} onClose={() => setRolesUser(null)} />

      {/* Create/Edit Modal */}
      <UserImportDialog isOpen={isImportOpen} onClose={() => setIsImportOpen(false)} />
      <OfficerInviteDialog isOpen={isInviteOpen} onClose={() => setIsInviteOpen(false)} />
      {handoverUser ? <OfficerHandoverDialog from={handoverUser} onClose={() => setHandoverUser(null)} /> : null}
      <ConfirmDialog
        isOpen={confirmDeactivate !== null}
        title={t("users.deactivate_title", { name: confirmDeactivate?.username ?? "" })}
        message={t("users.deactivate_body")}
        confirmText={t("users.deactivate")}
        confirmLoading={toggleStatusMutation.isPending}
        onCancel={() => setConfirmDeactivate(null)}
        onConfirm={() => confirmDeactivate && deactivate(confirmDeactivate)}
      />
      {deactivateWith ? <OfficerHandoverDialog from={deactivateWith} deactivate onClose={() => setDeactivateWith(null)} /> : null}
      <UserModal
        isOpen={isModalOpen || !!editingUser}
        onClose={() => {
          setIsModalOpen(false);
          setEditingUser(null);
        }}
        user={editingUser}
      />

      {/* Delete Confirmation Dialog */}
      <UserDeleteDialog
        user={deleteUser}
        isOpen={!!deleteUser}
        onClose={() => setDeleteUser(null)}
      />

      {impersonateUser ? <ImpersonateDialog user={impersonateUser} onClose={() => setImpersonateUser(null)} /> : null}
      {migrateUser ? (
        <MigrateCivilizationDialog
          user={migrateUser}
          onClose={() => setMigrateUser(null)}
          onDone={(moved) => {
            setJustMoved(moved.id);
            window.setTimeout(() => setJustMoved((id) => (id === moved.id ? null : id)), 2000);
          }}
        />
      ) : null}
      {resetPasswordUser ? <PasswordResetDialog user={resetPasswordUser} onClose={() => setResetPasswordUser(null)} /> : null}
      {secondFactor.prompt}
      {resetMfaUser ? <MfaResetDialog user={resetMfaUser} onClose={() => setResetMfaUser(null)} /> : null}
    </PageShell>
  );
}

/** 用户列表的「两步验证」格:三态。 */
function MfaCell({ mfa }: { mfa: NonNullable<User["mfa"]> }) {
  const { t, formatDate } = useI18n();
  if (mfa.enabled) {
    return (
      <span className="flex flex-wrap items-center gap-2" data-mfa="on">
        <Badge tone="success" glyph="✓">{t("mfa.admin.state_on")}</Badge>
        {mfa.confirmed_at ? (
          <span className="text-xs text-[oklch(var(--color-ink-muted))]">
            {formatDate(mfa.confirmed_at)}
            {mfa.last_used_at ? ` · ${formatDate(mfa.last_used_at)}` : ""}
          </span>
        ) : null}
      </span>
    );
  }
  if (mfa.required) {
    return (
      <Badge tone="warning" glyph="!" data-mfa="missing">
        {t("mfa.admin.state_missing")}
      </Badge>
    );
  }
  return (
    <span className="flex flex-wrap items-center gap-2" data-mfa="off">
      <Badge tone="neutral" glyph="○">{t("mfa.admin.state_off")}</Badge>
      <span className="text-xs text-[oklch(var(--color-ink-subtle))]">{t("mfa.admin.state_off_note")}</span>
    </span>
  );
}
