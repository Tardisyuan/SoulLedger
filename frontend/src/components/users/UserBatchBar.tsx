"use client";

import { useState } from "react";
import type { SkippedOfficer, User, UserBatchDeactivateResult } from "@soulledger/core/api";
import { useBatchSetUsersActive } from "@soulledger/core/hooks/useUsers";
import { useI18n } from "@/src/contexts/I18nContext";
import { showToast } from "@/src/components/ui/Toast";
import { Button } from "@/src/components/ui/Button";
import { ConfirmDialog } from "@/src/components/ui/Modal";
import { BATCH_BAR, type DataTableSelection } from "@/components/ui/data-table";

/**
 * /users 的批量条:已选 N · 启用所选 · 停用所选 · 取消选择。仅管理员(页面按 `user.manage` 才挂载)。
 *
 * 选择属于一次查询:和选择一起存下那次查询的键,键变了(翻页 / 筛选 / 排序)就当场读成空
 * —— 不靠 effect,同 `useSoulSelection`。服务端批量不碰管理员账号与调用者自己,
 * 条上常驻一句说明;做完之后没动的人(`skipped`)由页面逐个列出、各说原因(5-小14)。
 */
export function useUserSelection(queryKey: string, users: User[]) {
  const { t } = useI18n();
  const [state, setState] = useState<{ key: string; ids: Set<string> }>({ key: queryKey, ids: new Set() });
  if (state.key !== queryKey) setState({ key: queryKey, ids: new Set() });
  const ids = state.key === queryKey ? state.ids : new Set<string>();
  const set = (next: Set<string>) => setState({ key: queryKey, ids: next });

  const tableSelection: DataTableSelection<User> = {
    selected: ids,
    onToggle: (key, _user, checked) => {
      const next = new Set(ids);
      if (checked) next.add(key);
      else next.delete(key);
      set(next);
    },
    onToggleAll: (checked) => {
      const next = new Set(ids);
      for (const u of users) {
        if (checked) next.add(String(u.id));
        else next.delete(String(u.id));
      }
      set(next);
    },
    rowLabel: (u) => t("users.batch.select_row", { name: u.username }),
    allLabel: t("users.batch.select_all"),
  };
  return { ids, clear: () => set(new Set()), tableSelection };
}

export type UserSelection = ReturnType<typeof useUserSelection>;

export type HeldOfficer = UserBatchDeactivateResult["held"][number];
export type { SkippedOfficer };

export function UserBatchBar({ selection, onHeld, onSkipped }: {
  selection: UserSelection;
  onHeld?: (held: HeldOfficer[]) => void;
  onSkipped?: (skipped: SkippedOfficer[]) => void;
}) {
  const { t } = useI18n();
  const batch = useBatchSetUsersActive();
  const [confirming, setConfirming] = useState(false);
  const count = selection.ids.size;
  if (count === 0) return null;

  const run = (active: boolean) =>
    batch.mutate(
      { ids: [...selection.ids], active },
      {
        onSuccess: (result) => {
          // 批量不做交接:手上还有在途的事的官员后端不停(`held`),点名让管理员逐个停用、停用时移交。
          // 一个都没停掉用 open_work,停了一部分用 open_work_partial;没停的人由页面逐行列出、各给一个移交入口。
          const held = "held" in result ? result.held : [];
          const skipped = result.skipped ?? [];
          onHeld?.(held);
          onSkipped?.(skipped);
          if (held.length) {
            showToast(result.updated
              ? t("users.batch.open_work_partial", { done: String(result.updated), n: String(held.length) })
              : t("users.batch.open_work", { n: String(held.length) }), "info");
          } else if (skipped.length) {
            showToast(t("users.batch.done_partial", { n: String(result.updated), m: String(skipped.length) }), "info");
          } else {
            showToast(t("users.batch.done", { n: String(result.updated) }), "success");
          }
          selection.clear();
        },
        onError: () => showToast(t("users.batch.failed"), "error"),
        onSettled: () => setConfirming(false),
      }
    );

  return (
    <div
      role="region"
      aria-label={t("users.batch.region")}
      className={`sticky bottom-(--bottom-bar) z-10 mt-3 flex flex-wrap items-center gap-3 shadow-raised border-t border-[oklch(var(--color-block))] ${BATCH_BAR} px-4 py-2`}
    >
      <span className="font-mono text-xs" aria-live="polite">
        {t("users.batch.selected", { n: String(count) })}
      </span>
      <span className="text-xs">{t("users.batch.skipped_note")}</span>
      <span className="flex-1" />
      <Button type="button" variant="inverse" size="sm" onClick={() => run(true)} disabled={batch.isPending}>
        {t("users.batch.activate")}
      </Button>
      <Button type="button" variant="inverse" size="sm" onClick={() => setConfirming(true)} disabled={batch.isPending}>
        {t("users.batch.deactivate")}
      </Button>
      <Button type="button" variant="inverse" size="sm" onClick={selection.clear} disabled={batch.isPending}>
        {t("users.batch.clear")}
      </Button>
      {/* 停用会让每个人当场下线并收到信,与单个停用同一个确认框;启用可逆,不问。 */}
      <ConfirmDialog
        isOpen={confirming}
        title={t("users.batch.deactivate_title", { n: String(count) })}
        message={t("users.batch.deactivate_body")}
        confirmText={t("users.batch.deactivate")}
        confirmLoading={batch.isPending}
        onCancel={() => setConfirming(false)}
        onConfirm={() => run(false)}
      />
    </div>
  );
}
