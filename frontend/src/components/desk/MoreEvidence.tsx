"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { judgmentApi } from "@soulledger/core/api/judgment";
import { judgmentKeys } from "@soulledger/core/query_keys";
import { useI18n } from "@/src/contexts/I18nContext";
import { LedgerPanel, PriorCyclesPanel, RealmOptionsPanel } from "@/src/components/judgment/JudgmentQueueContext";
import s from "./desk.module.css";

/**
 * 摊开那一份底下的「可去往的界域 · 既往轮回 · 功过账簿」:此前只在分诊页(2026-12-28 并进案卷台)。
 * 收着,点开才取 `GET /judgment/next/?at=`:一屏一屏扫卷时不多发请求。服务端把 `at` 当偏好,回来的不是这一件
 * (他人手上、已结)就照实说读不到,不拿别人的账顶替。
 */
export function MoreEvidence({ judgmentId, civilization }: { judgmentId: string; civilization: string }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const { data, isPending } = useQuery({
    queryKey: [...judgmentKeys.queue([], judgmentId), "evidence"],
    queryFn: async () => (await judgmentApi.next({ at: judgmentId, includeDeferred: true })).data,
    enabled: open,
  });
  const card = data?.judgment?.id === judgmentId ? data : null;
  return (
    <details className={s.evidence} data-testid="desk-evidence" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className={s.juanTitle}>
        {[t("judgment.queue.realm_options"), t("judgment.queue.prior_cycles"), t("judgment.queue.ledger")].join(" · ")}
      </summary>
      {!open ? null : card?.ledger ? (
        <div className="grid gap-4 py-3 animate-content-in">
          <RealmOptionsPanel realms={card.realm_options} />
          <PriorCyclesPanel cycles={card.prior_cycles} />
          <LedgerPanel ledger={card.ledger} civilization={civilization} />
        </div>
      ) : (
        <p className={s.juanKey}>{isPending ? t("common.loading") : t("officer_app.case.load_failed")}</p>
      )}
    </details>
  );
}
