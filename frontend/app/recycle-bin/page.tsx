"use client";

import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { recycleBinApi, type RecycleBinEntry } from "@soulledger/core/api";
import { cityGodKeys, judgmentAppealKeys } from "@soulledger/core/api/judgment";
import { tudiGodKeys } from "@soulledger/core/api/death-sync";
import {
  dispatchKeys, dispositionKeys, judgmentKeys, menuKeys, permKeys, recycleBinKeys, sentencePlanKeys, socialKeys, socialModerationKeys,
  soulAccountKeys, soulKeys, statuteKeys, todoKeys, userKeys, workflowKeys,
} from "@soulledger/core/query_keys";
import { formatListDate } from "@soulledger/core/domain/dates";
import { useI18n } from "@/src/contexts/I18nContext";
import { usePlaque } from "@/src/components/plaque/Plaque";
import { useHall } from "@/src/components/plaque/useHall";
import { useToast } from "@/src/contexts/ToastContext";
import { RequirePermission } from "@/src/components/rbac/RequirePermission";
import { usePermissions } from "@/src/hooks/usePermissions";
import { DomainEnum, DomainNumber, DomainText } from "@/src/components/ui/DomainValue";
import { resolveEnumDisplay } from "@/src/lib/domainDisplay";
import { DataTable } from "@/components/ui/data-table";
import { PageShell } from "@/src/components/ui/PageShell";
import { Button } from "@/src/components/ui/Button";
import { Modal } from "@/src/components/ui/Modal";
import { NameConfirmDialog } from "@/src/components/admin/NameConfirmDialog";
import { EmptyState } from "@/src/components/ui/EmptyState";
import { badgeVariants } from "@/src/components/ui/Badge";
import { ActionsMenu } from "@/components/ui/data-grid/ActionsMenu";
import { FilterChipSelect } from "@/src/components/ui/FilterChip";
import { fieldControl } from "@/src/components/ui/Field";
import { cn } from "@/lib/utils";
import { responseCode, responseData } from "@soulledger/core/api/client";

/** 审判、城隍、土地公恢复被拒的 code(backend/apps/judgment/recycle.py),各有一句 `recycle_bin.restore_refused.<code>`。 */
const RESTORE_REFUSALS = new Set([
  "open_case", "restore_soul_deleted", "restore_case_over", "name_taken", "region_taken", "restore_city_god_deleted",
  // 官员(5-U8):邮箱已给了别人,或原来的角色没有了
  "email_taken", "role_invalid",
]);

/** 恢复一条之后哪些缓存旧了,按 `entity_type`(登记表在 backend/apps/core/recycle_bin.py 与各 app 的 recycle.py)。 */
const RESTORED_KEYS: Record<string, readonly (readonly unknown[])[]> = {
  // 灵魂带着它的案子、发落与账号一起回来;案子上的引用也重新计数。
  soul: [soulKeys.all, judgmentKeys.all, judgmentAppealKeys.all, dispositionKeys.all, sentencePlanKeys.all, soulAccountKeys.all, statuteKeys.all, todoKeys.all],
  judgment: [judgmentKeys.all, judgmentAppealKeys.all, soulKeys.all, statuteKeys.all, todoKeys.all],
  user: [userKeys.all, permKeys.roles],
  role: [permKeys.roles, permKeys.allRolePermissions],
  menu: menuKeys.invalidateAll,
  workflow_template: [workflowKeys.templates.all],
  dispatch_draft: [dispatchKeys.all],
  city_god: [cityGodKeys.all],
  tudi_god: [tudiGodKeys.all],
  social_post: [socialKeys.all, socialModerationKeys.all],
  social_comment: [socialKeys.all, socialModerationKeys.all],
};

/**
 * Global recycle bin (Stage 4 §4.7) — one screen listing soft-deleted
 * PARENT rows across every registered entity type (souls, officers, roles,
 * menus … — see backend/apps/core/recycle_bin.py's registry), each with a
 * dependent count rather than its cascaded rows listed separately.
 *
 * ADMIN-only (recycle_bin.read/.restore/.hard_delete — see
 * backend/apps/core/recycle_bin_views.py), matching every other
 * administrative screen in this app.
 */
export default function RecycleBinPage() {
  const { t, locale } = useI18n();
  usePlaque({ hall: useHall(t("plaque.office.records")) });
  const { showToast } = useToast();
  const queryClient = useQueryClient();
  const [confirmHardDelete, setConfirmHardDelete] = useState<RecycleBinEntry | null>(null);

  // 门在下面的 JSX 里(拒绝时仍留页壳),所以列表请求自己看码:不持 recycle_bin.read 就不发(rbac-web L-6)。
  const { hasPermission } = usePermissions();
  const { data, isLoading, error } = useQuery({
    queryKey: ["recycle-bin"],
    queryFn: async () => (await recycleBinApi.list()).data,
    enabled: hasPermission("recycle_bin.read"),
  });
  const all = data?.results ?? [];
  // 原位置是文明时格子里印的是本地化的名字,搜索也要认它(「地府」),不只认代码。
  const locationName = (e: RecycleBinEntry) =>
    e.location?.kind === "civilization" ? resolveEnumDisplay(t, "souls.civilizations", e.location.value).label : null;
  // 类型与搜索都在本地筛:`GET /recycle-bin/` 一次返回全部条目(不分页,`recycle_bin_views.py` 的 list),
  // 再请求一次只会拿回同一份。搜索看条目名、删除理由、删除人与原位置(代码与本地化的名字)。
  const [typeFilter, setTypeFilter] = useState("");
  const [search, setSearch] = useState("");
  const needle = search.trim().toLowerCase();
  const entries = all.filter(
    (e) =>
      (!typeFilter || e.entity_type === typeFilter) &&
      (!needle ||
        [e.label, e.delete_reason, e.deleted_by, e.location?.value, locationName(e)].some((v) => v?.toLowerCase().includes(needle)))
  );
  const types = [...new Set(all.map((e) => e.entity_type))];
  const isFiltered = !!typeFilter || !!needle;

  // 殿里已又登记了同名同生辰的灵魂(400 `duplicate_soul`):问一句,点「仍要恢复」才带 allow_duplicate 再发。
  const [duplicate, setDuplicate] = useState<RecycleBinEntry | null>(null);
  const restoreMutation = useMutation({
    mutationFn: ({ cascadeId, allowDuplicate }: { cascadeId: string; allowDuplicate?: boolean }) =>
      recycleBinApi.restore(cascadeId, allowDuplicate),
    onSuccess: (_, { cascadeId }) => {
      const entityType = all.find((e) => e.cascade_id === cascadeId)?.entity_type ?? "";
      const officer = entityType === "user";
      setDuplicate(null);
      for (const queryKey of [recycleBinKeys.all, ...(RESTORED_KEYS[entityType] ?? [])]) {
        queryClient.invalidateQueries({ queryKey });
      }
      showToast(t(officer ? "recycle_bin.restore_success_user" : "recycle_bin.restore_success"), "success");
    },
    // `template_role_missing` (backend/apps/perm/matrix.py::template_restore_refusal):
    // a workflow template naming roles that are gone. Say which, not just "failed".
    onError: (err, { cascadeId }) => {
      const code = responseCode(err) ?? "";
      if (code === "duplicate_soul") {
        setDuplicate(all.find((e) => e.cascade_id === cascadeId) ?? null);
        return;
      }
      setDuplicate(null);
      showToast(
        RESTORE_REFUSALS.has(code)
          ? t(`recycle_bin.restore_refused.${code}`)
          : code === "template_role_missing"
          ? t("recycle_bin.restore_missing_roles", {
              roles: (responseData<{ missing_roles: string[] }>(err)?.missing_roles ?? []).join("、"),
            })
          : t("recycle_bin.restore_error"),
        "error"
      );
    },
  });

  const hardDeleteMutation = useMutation({
    mutationFn: (entry: RecycleBinEntry) => recycleBinApi.hardDelete(entry.entity_type, entry.id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["recycle-bin"] });
      showToast(t("recycle_bin.hard_delete_success"), "success");
      setConfirmHardDelete(null);
    },
    onError: () => {
      showToast(t("recycle_bin.hard_delete_error"), "error");
      setConfirmHardDelete(null);
    },
  });

  // `t(key) || entityType` never fired its fallback — t() returns the KEY on
  // a miss, which is truthy, so an uncovered entity type printed
  // "recycle_bin.entity_types.SOUL" at the user (BRIEF §4.6).
  const entityLabel = (entityType: string) =>
    resolveEnumDisplay(t, "recycle_bin.entity_types", entityType).label ?? t("common.value.unrecorded");

  return (
    <RequirePermission
      permissions="recycle_bin.read"
      fallback={
        /* Was a `min-h-screen flex items-center justify-center` line of text.
           AppLayout already gives the slot `min-h-[calc(100vh-4rem)]`, so the
           extra min-h-screen was 64px of dead scroll; and a user who cannot
           read this screen should still be told which screen refused them,
           which is what keeping the shell does. */
        <PageShell title={t("recycle_bin.title")} variant="full">
          <EmptyState title={t("recycle_bin.title")} reason={t("recycle_bin.no_access")} />
        </PageShell>
      }
    >
      {/* The intro sentence moves into the `subtitle` slot — it is one line
          saying what this screen is, which is exactly what that slot is for,
          and it was the only child above the table.

          The `pagination` slot is deliberately NOT filled: DataTable renders
          its own <Pagination> internally (data-table.tsx:288), and filling
          the slot as well would put two pagination bars on the page
          (PageShell.tsx:90). */}
      <PageShell
        title={t("recycle_bin.title")}
        variant="full"
        subtitle={t("recycle_bin.intro")}
        // 回收站是空的就没有可筛的:不画筛选条(手机上它会把一屏就够的空页撑出滚动)。
        filters={
          all.length === 0 ? undefined : (
          <>
            <input
              type="search"
              data-testid="bin-search"
              placeholder={t("recycle_bin.search")}
              aria-label={t("recycle_bin.search")}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className={cn(fieldControl({ size: "md" }), "flex-1 min-w-0")}
            />
            <FilterChipSelect
              label={t("recycle_bin.col_type")}
              value={typeFilter}
              options={[
                { value: "", label: t("recycle_bin.all_types") },
                ...types.map((v) => ({ value: v, label: entityLabel(v) })),
              ]}
              clearLabel={t("filter.clear_one", { name: t("recycle_bin.col_type") })}
              onChange={setTypeFilter}
            />
          </>
          )
        }
      >
        {/* `compact` (~36px rows) because this page is scan-and-find: the operator
          is looking for a row, not deciding on each one. Decision surfaces
          (the judgment list) stay `comfortable`. */}
      <DataTable<RecycleBinEntry>
          caption={t("recycle_bin.title")}
          columns={[
            { key: "type", header: t("recycle_bin.col_type") },
            { key: "label", header: t("recycle_bin.col_item"), phoneTitle: true },
            { key: "location", header: t("recycle_bin.col_location") },
            { key: "dependents", header: t("recycle_bin.col_dependents") },
            { key: "deleted", header: t("recycle_bin.col_deleted") },
            { key: "deleted_by", header: t("recycle_bin.col_deleted_by") },
            { key: "action", header: t("recycle_bin.col_action"), align: "right", srOnlyHeader: true },
          ]}
          data={entries}
          /* No sort and no pagination; the two local filters are part of the key so
             narrowing the list reads as a new question, while a restore or a hard
             delete — a row leaving the screen, the entire feedback the operator
             gets — still animates under an unchanged key. */
          transitionKey={`recycle-bin|${typeFilter}|${needle}`}
          isLoading={isLoading}
          isError={Boolean(error)}
          error={error}
          keyExtractor={(entry) => `${entry.entity_type}-${entry.id}`}
          renderRow={(entry) => (
            <>
              <td className="px-4 py-3">
                {/* DomainEnum takes the badge's classes and IS the badge, rather
                    than nesting inside a <Badge>: it renders exactly one span
                    and carries title={raw member} itself, which is the whole
                    point of the arrangement domainDisplayContract pins. */}
                <DomainEnum
                  namespace="recycle_bin.entity_types"
                  value={entry.entity_type}
                  className={badgeVariants({ tone: "neutral" })}
                />
              </td>
              <td className="px-4 py-3">
                <div className="font-medium text-[oklch(var(--color-ink))]">{entry.label}</div>
                {entry.delete_reason && (
                  <div className="text-xs text-[oklch(var(--color-ink-subtle))] mt-1">
                    {entry.delete_reason}
                  </div>
                )}
              </td>
              {/* 原位置: a soul's civilization (an enum, localised), otherwise the
                  name of the organization / parent it hung under — a name,
                  shown as written. Null is a top-level row: a missing value. */}
              <td className="px-4 py-3 text-[oklch(var(--color-ink-muted))]" data-testid="bin-location">
                {entry.location?.kind === "civilization" ? (
                  <DomainEnum namespace="souls.civilizations" value={entry.location.value} />
                ) : (
                  <DomainText value={entry.location?.value ?? null} />
                )}
              </td>
              <td className="px-4 py-3 text-[oklch(var(--color-ink-muted))]">
                {entry.dependent_count > 0
                  ? t("recycle_bin.dependent_count", {
                      type: entityLabel(entry.entity_type),
                      name: entry.label,
                      count: String(entry.dependent_count),
                    })
                  : <DomainNumber value={entry.dependent_count} />}
              </td>
              <td className="px-4 py-3 font-mono text-xs whitespace-nowrap text-[oklch(var(--color-ink-subtle))]">
                <DomainText value={entry.deleted_at ? formatListDate(entry.deleted_at, locale) : null} />
              </td>
              {/* 删除人 is its own column now (第三类 D 组答复). `deleted_by` is the
                  username or null — null is a row no session deleted (a cascade,
                  a command), so it renders as a missing value, not as "system". */}
              <td className="px-4 py-3 font-mono text-xs text-[oklch(var(--color-ink-subtle))]">
                <DomainText value={entry.deleted_by} />
              </td>
              <td className="px-4 py-3 text-right">
                <div className="flex justify-end gap-1">
                  <RequirePermission permissions="recycle_bin.restore">
                    <Button
                      variant="ghost"
                      size="sm"
                      type="button"
                      onClick={() => entry.cascade_id && restoreMutation.mutate({ cascadeId: entry.cascade_id })}
                      /* The spinner goes on the row that was clicked; the
                         disable still goes on all of them.
                         `restoreMutation` is one object shared by every row, so
                         `isPending` alone greyed out the entire column and said
                         nothing about which entry was being restored — on a page
                         whose `dependent_count` column exists precisely because
                         one restore moves several rows. Keeping the others
                         disabled preserves today's one-at-a-time behaviour;
                         reading `variables` is what tells the operator which
                         one is theirs. */
                      loading={restoreMutation.isPending && restoreMutation.variables?.cascadeId === entry.cascade_id}
                      disabled={!entry.cascade_id || restoreMutation.isPending}
                    >
                      {t("recycle_bin.restore")}
                    </Button>
                  </RequirePermission>
                  {/* 彻底删除 moved off the row into a ⋯ menu (第三类 D 组答复:行尾只留
                      「恢复」). Same gate as before, the one the backend enforces —
                      `recycle_bin.hard_delete` — so a caller without it gets no ⋯ at
                      all rather than a menu with a dead item. Only `reference` rows
                      can be hard-deleted (`recycle_bin.py::hard_delete`). The
                      "not eligible for N days" reason used to be a `title` on a
                      wrapper span; a disabled menu item cannot show a tooltip
                      either, so it is written into the item instead. */}
                  {entry.kind === "reference" && (
                    <RequirePermission permissions="recycle_bin.hard_delete">
                      <ActionsMenu
                        menuLabel={t("souls.detail.more_actions")}
                        items={[
                          {
                            key: "hard-delete",
                            tone: "danger",
                            disabled: !entry.hard_delete_eligible,
                            onSelect: () => setConfirmHardDelete(entry),
                            label: entry.hard_delete_eligible ? (
                              t("recycle_bin.hard_delete")
                            ) : (
                              <>
                                {t("recycle_bin.hard_delete")}
                                <span className="block text-2xs text-[oklch(var(--color-ink-subtle))]">
                                  {t("recycle_bin.hard_delete_not_yet_eligible", {
                                    days: String(entry.retention_days ?? 30),
                                  })}
                                </span>
                              </>
                            ),
                          },
                        ]}
                      />
                    </RequirePermission>
                  )}
                </div>
              </td>
            </>
          )}
          emptyMessage={isFiltered && all.length > 0 ? t("recycle_bin.no_match") : t("recycle_bin.empty")}
        />

        {/* 彻底删除是这个应用里最不可撤回的动作,所以走「输入名称以确认」(规范 v2 A1):
            逐字输入条目名之前危险按钮是禁用的。对话框本身是 BaseModal,焦点圈定、Esc、
            焦点归还都在那里;点遮罩不关(dismissOnOutsideClick=false)。 */}
        <Modal
          isOpen={duplicate !== null}
          onClose={() => setDuplicate(null)}
          title={t("recycle_bin.duplicate_title")}
          footer={
            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" onClick={() => setDuplicate(null)} disabled={restoreMutation.isPending}>
                {t("common.cancel")}
              </Button>
              <Button
                type="button"
                variant="primary"
                loading={restoreMutation.isPending}
                onClick={() => duplicate?.cascade_id && restoreMutation.mutate({ cascadeId: duplicate.cascade_id, allowDuplicate: true })}
              >
                {t("recycle_bin.duplicate_confirm")}
              </Button>
            </div>
          }
        >
          <p className="text-sm text-[oklch(var(--color-ink-muted))]">{t("recycle_bin.duplicate_message", { name: duplicate?.label ?? "" })}</p>
        </Modal>
        <NameConfirmDialog
          isOpen={confirmHardDelete !== null}
          title={t("recycle_bin.hard_delete_confirm_title")}
          message={
            confirmHardDelete
              ? t("recycle_bin.hard_delete_confirm_message", { name: confirmHardDelete.label })
              : ""
          }
          name={confirmHardDelete?.label ?? ""}
          actionLabel={t("recycle_bin.hard_delete")}
          isPending={hardDeleteMutation.isPending}
          onCancel={() => setConfirmHardDelete(null)}
          onConfirm={() => confirmHardDelete && hardDeleteMutation.mutate(confirmHardDelete)}
        />
      </PageShell>
    </RequirePermission>
  );
}
