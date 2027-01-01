"use client";

import { useQuery } from "@tanstack/react-query";
import { reincarnationApi } from "@soulledger/core/api";
import { quotaIsFull, type RebirthQuotaUsage } from "@soulledger/core/api/reincarnation";
import { localMonth } from "@soulledger/core/domain/dates";
import { useI18n } from "@/src/contexts/I18nContext";
import { Badge } from "@/src/components/ui/Badge";
import { SIX_PATHS } from "@/src/components/souls/RebirthFormSelect";
import { rebirthFormNamespace } from "@/src/lib/domainNames";

/**
 * 转世月配额(第五十一批):`GET /reincarnation/quota/` —— 调用者这一殿、这个自然月、每道一行。
 * 登记页的那一行配额(Q-2)和办转世时的选道(Q-3)读的是同一份,一个 query key,办完一次两处一起刷新。
 */
export const REBIRTH_QUOTA_KEY = ["reincarnation", "quota"] as const;

export function useRebirthQuota(enabled = true) {
  return useQuery({
    queryKey: REBIRTH_QUOTA_KEY,
    queryFn: () => reincarnationApi.quota().then((r) => r.data),
    enabled,
  });
}

/** 格子的次序:六道按 `reincarnation.groups` 的顺序,「未归类」排最后。画哪几格由后端答的行决定(地府六道,希腊一格)。 */
const STRIP_ORDER: readonly string[] = [...SIX_PATHS, "OTHER"];

type Translate = (key: string, params?: Record<string, string>) => string;

/** 「（待办 y）」:占着名额还没办转生的那几个;没有就是空串。 */
export const heldNote = (held: number | undefined, t: Translate): string => (held ? t("rebirths.quota.held_note", { n: String(held) }) : "");

/** 一格里的数:有上限写「已占 / 上限」,不限写「已占 · 不限」;占着还没办的另说一句。 */
export function quotaUsedText(row: Pick<RebirthQuotaUsage, "limit" | "used" | "held">, t: Translate): string {
  const used = { used: String(row.used) };
  return (row.limit == null ? t("rebirths.quota.used_unlimited", used) : t("rebirths.quota.used_of", { ...used, limit: String(row.limit) })) + heldNote(row.held, t);
}

/**
 * 登记页表格上方的一行(Q-2):本殿的每道一格、等宽。满了的格子换 ink 框、加「已满」——
 * 不用 danger:满额是正常状态,不是错误。没拿到数(加载中 / 出错)就不画这一行。
 */
export function RebirthQuotaStrip({ civilization }: { civilization?: string }) {
  const { t, formatDate } = useI18n();
  const { data } = useRebirthQuota();
  if (!data?.length) return null;
  const rows = [...data].sort((a, b) => STRIP_ORDER.indexOf(a.rebirth_form) - STRIP_ORDER.indexOf(b.rebirth_form));
  return (
    <section aria-labelledby="rebirth-quota-title" data-testid="rebirth-quota-strip" className="pb-4">
      <h2 id="rebirth-quota-title" className="mb-2 text-2xs uppercase text-[oklch(var(--color-ink-muted))]">
        {t("rebirths.quota.title", { month: formatDate(`${localMonth()}-01T00:00`, { year: "numeric", month: "long" }) })}
      </h2>
      <ul className="m-0 grid list-none gap-2 p-0 max-sm:grid-flow-col max-sm:auto-cols-[9.5rem] max-sm:overflow-x-auto sm:grid-cols-4 lg:grid-cols-7">
        {rows.map((row) => {
          const form = row.rebirth_form;
          const name = t(`${rebirthFormNamespace(t, civilization, form)}.${form}`);
          const full = quotaIsFull(row);
          return (
            <li
              key={form}
              data-quota-cell={form}
              data-full={full ? "true" : undefined}
              className={`min-w-0 border px-3 py-2 ${full ? "border-[oklch(var(--color-ink))]" : "border-[oklch(var(--color-line))]"}`}
            >
              <span className="flex items-center justify-between gap-2 text-xs text-[oklch(var(--color-ink))]">
                <span className="truncate" title={name}>{name}</span>
                {full ? <Badge tone="ink">{t("rebirths.quota.full_badge")}</Badge> : null}
              </span>
              {/* 第三十批「卷宗」第 1 步第 5 条:这一道本月一个都还没办时,不写「0 / 20」,写一句「本月还没有 · 上限 20」。 */}
              {row.used === 0 && !full ? (
                <span data-zero="" className="mt-1 block text-sm text-[oklch(var(--color-ink-muted))]">
                  {row.limit == null ? t("rebirths.quota.none_unlimited") : t("rebirths.quota.none_of", { limit: String(row.limit) })}
                </span>
              ) : (
                <span className="mt-1 block font-mono text-sm tabular-nums text-[oklch(var(--color-ink))]">{quotaUsedText(row, t)}</span>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
