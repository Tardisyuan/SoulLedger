"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useBatchRecycleSouls } from "@soulledger/core/hooks/useSouls";
import { soulBatchRecycleErrorOf, soulsApi, type SoulBatchRecycleError, type SoulListItem } from "@soulledger/core/api";
import { useI18n } from "@/src/contexts/I18nContext";
import { useToast } from "@/src/contexts/ToastContext";
import { saveBlob } from "@/src/lib/saveBlob";
import { Button } from "@/src/components/ui/Button";
import { TextAreaField } from "@/src/components/ui/Field";
import { Modal } from "@/src/components/ui/Modal";
import { BATCH_BAR, type DataTableSelection } from "@/components/ui/data-table";

/**
 * 规范 v1 §3.1「有接口」:/souls 的批量条 —— 已选 N · 移交… · 导出 · 移入回收站 · 取消选择。
 *
 * 2026-10-01 规范 v3:条是反相的(`BATCH_BAR`,ink 底、surface-1 字),条上按钮一律
 * `variant="inverse"`。「一次只能移交一个」仍是警示色 —— 它在 ink 底上不到 4.5:1
 * (深 2.65、浅 3.14),这件事等拍板,`v3DataDisplayContract.test.tsx` 钉着。
 *
 * 「移交…」打开既有的发起移交表单(`/dispatch/propose?soul=`),它一次只带**一个**灵魂:
 * 选了一个就带过去;选了几个,就在条上说明「一次只能移交一个」并停下,不替操作员挑。
 * 「导出」是所选灵魂的 CSV(`GET /souls/export/`),与列表同一个范围与码名。
 *
 * THE SELECTION BELONGS TO ONE QUERY. It is stored next to the key of the
 * query it was made on (`queryKey`: page, filters, sort), read back as empty
 * whenever the key on screen differs, and reset in that same render. So a page
 * turn or a filter change clears it by construction, not by an effect that
 * could run a render late: a box ticked on page 1 must never ride along into a
 * recycle issued from page 2, nor reappear on the way back.
 *
 * Names are captured at tick time, not looked up at refusal time: a refused id
 * is precisely one that may have vanished from the list by the time the 404
 * comes back, and the operator has to be told *which soul* in words.
 */
export function useSoulSelection(queryKey: string, souls: SoulListItem[]) {
  const { t } = useI18n();
  const [state, setState] = useState<{ key: string; names: Map<string, string> }>({
    key: queryKey,
    names: new Map(),
  });
  // A different question on screen: drop the old selection for good, not just
  // hide it — otherwise turning back to page 1 would bring page 1's ticks back.
  // (setState during render is React's own pattern for state derived from a
  // prop change; it re-renders before committing.)
  if (state.key !== queryKey) setState({ key: queryKey, names: new Map() });
  const names = state.key === queryKey ? state.names : new Map<string, string>();

  const set = (next: Map<string, string>) => setState({ key: queryKey, names: next });
  const clear = () => set(new Map());

  const tableSelection: DataTableSelection<SoulListItem> = {
    selected: new Set(names.keys()),
    onToggle: (key, soul, checked) => {
      const next = new Map(names);
      if (checked) next.set(key, soul.name);
      else next.delete(key);
      set(next);
    },
    onToggleAll: (checked) => {
      const next = new Map(names);
      for (const soul of souls) {
        if (checked) next.set(String(soul.id), soul.name);
        else next.delete(String(soul.id));
      }
      set(next);
    },
    rowLabel: (soul) => t("souls.batch.select_row", { name: soul.name }),
    allLabel: t("souls.batch.select_all"),
  };

  return { names, clear, tableSelection };
}

export type SoulSelection = ReturnType<typeof useSoulSelection>;

/** Is a dialog (the preview drawer, a confirm) open? Esc belongs to it then. */
function dialogIsOpen() {
  return document.querySelector('[role="dialog"], [role="alertdialog"]') !== null;
}

export function SoulBatchBar({
  selection,
  canRecycle,
  canDispatch,
  canExport,
}: {
  selection: SoulSelection;
  canRecycle: boolean;
  canDispatch: boolean;
  /** 菜单按钮配置 `souls.export` 允许且持 soul.read —— 与页头导出同一个判断。 */
  canExport: boolean;
}) {
  const { t } = useI18n();
  const { showToast } = useToast();
  const router = useRouter();
  const recycle = useBatchRecycleSouls();
  const [confirming, setConfirming] = useState(false);
  const [refusal, setRefusal] = useState<SoulBatchRecycleError | null>(null);
  const [reason, setReason] = useState("");
  const [missing, setMissing] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [transferNote, setTransferNote] = useState(false);
  const count = selection.names.size;
  // 选择变了,那句「一次只能移交一个」就不再说的是眼前这批。
  const [noteFor, setNoteFor] = useState(count);
  if (noteFor !== count) {
    setNoteFor(count);
    setTransferNote(false);
  }

  // 「取消选择 · Esc」. Not while typing, and not while a dialog owns Esc.
  useEffect(() => {
    if (count === 0) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || dialogIsOpen()) return;
      const el = e.target as HTMLElement | null;
      if (el && (el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName))) return;
      selection.clear();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [count, selection]);

  if (count === 0 && !confirming) return null;

  const close = () => {
    if (recycle.isPending) return;
    setConfirming(false);
    setRefusal(null);
  };

  const transfer = () => {
    if (count !== 1) {
      setTransferNote(true);
      return;
    }
    const [id] = selection.names.keys();
    router.push(`/dispatch/propose?soul=${encodeURIComponent(id)}`);
  };

  const exportCsv = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      const response = await soulsApi.export([...selection.names.keys()]);
      saveBlob(response.data, "souls_export.csv");
    } catch {
      showToast(t("souls.batch.export_failed"), "error");
    } finally {
      setExporting(false);
    }
  };

  const submit = () => {
    if (!reason.trim()) return setMissing(true);
    setRefusal(null);
    recycle.mutate(
      { ids: [...selection.names.keys()], reason: reason.trim() },
      {
        onSuccess: () => {
          setConfirming(false);
          setReason("");
          selection.clear();
        },
        // All or nothing: on a refusal NOTHING was recycled, so the selection
        // stays exactly as it was and the dialog stays open to say why.
        onError: (error) => setRefusal(soulBatchRecycleErrorOf(error)),
      }
    );
  };

  return (
    <>
      <div
        role="region"
        aria-label={t("souls.batch.region")}
        className={`sticky bottom-(--bottom-bar) z-10 mt-3 flex flex-wrap items-center gap-3 shadow-raised border-t border-[oklch(var(--color-block))] ${BATCH_BAR} px-4 py-2`}
      >
        <span className="font-mono text-xs" aria-live="polite">
          {t("souls.batch.selected", { n: String(count) })}
        </span>
        {transferNote && (
          // ink 反相条上警示色字不达标(2.65 / 3.14:1);用条本身的字色 + 警示档字形 ◐,
          // 2026-10-01 拍板。同一理由见 JudgmentClaimQueue 的批量条。
          <span role="status" className="text-xs">
            <span aria-hidden="true">◐ </span>
            {t("souls.batch.transfer_one_only", { n: String(count) })}
          </span>
        )}
        <span className="flex-1" />
        {canDispatch && (
          <Button type="button" variant="inverse" size="sm" onClick={transfer} disabled={count === 0}>
            {t("souls.batch.transfer")}
          </Button>
        )}
        {canExport && (
          <Button type="button" variant="inverse" size="sm" onClick={exportCsv} loading={exporting} disabled={count === 0}>
            {t("souls.batch.export")}
          </Button>
        )}
        {canRecycle && (
          <Button type="button" variant="inverse" size="sm" onClick={() => setConfirming(true)} disabled={count === 0}>
            {t("souls.detail.confirm_delete_action")}
          </Button>
        )}
        <Button type="button" variant="inverse" size="sm" onClick={selection.clear}>
          {t("souls.batch.clear")}
          <span aria-hidden="true" className="ml-1 font-mono text-2xs">· Esc</span>
        </Button>
      </div>

      <Modal
        isOpen={confirming}
        onClose={close}
        title={t("souls.batch.confirm_title", { n: String(count) })}
        footer={
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={close} disabled={recycle.isPending}>
              {t("common.cancel")}
            </Button>
            <Button type="button" variant="secondary" onClick={submit} loading={recycle.isPending}>
              {t("souls.detail.confirm_delete_action")}
            </Button>
          </div>
        }
      >
        <p className="text-sm text-[oklch(var(--color-ink-muted))]">{t("souls.detail.delete_confirm_message")}</p>
        <TextAreaField
          id="soul-batch-delete-reason"
          className="mt-4"
          label={t("records.archive.reason_required")}
          required
          error={missing ? t("judgment.claim.reason_required") : null}
          rows={2}
          maxLength={500}
          value={reason}
          onChange={(e) => { setReason(e.target.value); setMissing(false); }}
        />
        {refusal && (
          <div role="alert" className="mt-4 border-l-2 border-[oklch(var(--color-danger))] bg-[oklch(var(--color-danger-tint))] px-3 py-2 text-sm">
            <p className="text-[oklch(var(--color-danger))]">
              <span aria-hidden="true">! </span>
              {t("souls.batch.refused_title", { n: String(refusal.ids.length) })}
            </p>
            <p className="mt-1 text-xs text-[oklch(var(--color-ink-muted))]">
              {t(`souls.batch.refused_reason.${refusal.code}`)}
            </p>
            <ul className="mt-2 space-y-0.5" aria-label={t("souls.batch.refused_list")}>
              {refusal.ids.map((id) => {
                const name = selection.names.get(id);
                return (
                  <li key={id} className="text-[oklch(var(--color-ink))]">
                    {name ?? <span className="font-mono text-xs">{id}</span>}
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </Modal>
    </>
  );
}
