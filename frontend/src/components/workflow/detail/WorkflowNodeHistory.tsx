"use client";

import { localNodeName } from "@soulledger/core/domain/localName";
import { type ApprovalNode } from "@soulledger/core/api";
import { isAutoRouteBranches, originRegionLabel, routedRegion } from "@soulledger/core/domain/originRegion";
import { useI18n } from "@/src/contexts/I18nContext";
import { DomainEnum, DomainText, MissingValue } from "@/src/components/ui/DomainValue";
import { Badge } from "@/src/components/ui/Badge";
import { EmptyState } from "@/src/components/ui/EmptyState";

interface HistoryRow {
  node: ApprovalNode;
  /** 第几次退回收走的那次决定;节点现在的决定没有。 */
  round?: number;
  status: string;
  verdict: string | null;
  notes: string;
  decidedAt: string | null;
  approverId: number | null;
  approver: string | null;
}

const text = (value: unknown) => (typeof value === "string" && value ? value : null);

/**
 * 「历史」画的每一行,页签上的计数也数它:每个节点现在的决定,加上退回时收进 `decision_history` 的各轮决定
 * (`ApprovalWorkflow._return_to`;超时记录没有 `round`,不是决定,不画)。按决定时间排。
 */
export function historyRows(nodes: ApprovalNode[]): HistoryRow[] {
  return nodes
    .flatMap((node): HistoryRow[] => [
      ...(node.decision_history ?? []).flatMap((e) =>
        typeof e.round === "number"
          ? [{
              node,
              round: e.round,
              status: text(e.status) ?? "",
              verdict: text(e.verdict),
              notes: text(e.notes) ?? "",
              decidedAt: text(e.decided_at),
              approverId: typeof e.approver_id === "number" ? e.approver_id : null,
              approver: text(e.approver_name),
            }]
          : []
      ),
      ...(node.status === "PENDING" ? [] : [{
        node,
        status: node.status,
        verdict: node.verdict || null,
        notes: node.notes ?? "",
        decidedAt: node.decided_at,
        approverId: node.approver,
        approver: node.approver_display_name || node.approver_username || null,
      }]),
    ])
    .sort((a, b) => (a.decidedAt ? Date.parse(a.decidedAt) : 0) - (b.decidedAt ? Date.parse(b.decidedAt) : 0));
}

/**
 * /workflow/[id] 的「历史」页签面板。原先长在 app/workflow/[id]/page.tsx 的
 * return 里，那个文件越过仓库 500 行的上限之后搬到这里；标记逐字未改，只把页面里的
 * `sortedNodes` 换成 prop `nodes`、`VERDICT_COLORS` 换成 prop `verdictColors`。
 *
 * 那张表本身**没有**跟着搬，留在页面里，这里只收它。2026-11-07(规范 v4)起它叫 `VERDICT_BADGE`,
 * 全是 ink 的 `DOMAIN_BADGE`(字形 + 文字，不靠颜色),statusTokenLayering 的登记随之删掉。
 *
 * 切页签的那条 tab 条也留在页面 body 里，不在 PageShell 的 `tabs` 槽 —— 理由写在
 * 页面里那条注释上，别顺手"修正"。
 */
export function WorkflowNodeHistory({
  nodes,
  verdictColors,
  verdictGlyphs,
  statusGlyphs,
  currentNode,
}: {
  nodes: ApprovalNode[];
  /** 分流去处正在审时它还是 PENDING:靠当前站认出走的是哪条。 */
  currentNode?: string | null;
  verdictColors: Record<string, string>;
  verdictGlyphs: Record<string, string>;
  /** 没有判决的站(跳过、越级、自动经过)按状态取字形。 */
  statusGlyphs: Record<string, string>;
}) {
  const { t, locale, formatDateTime } = useI18n();
  const rows = historyRows(nodes);
  // 自动分流那一步(第四十五批 W-5):没有判决可写,记成「按出身地域分流：欧洲 → 初审 · Aeacus」。
  const autoRouted = (node: ApprovalNode) => {
    if (!isAutoRouteBranches(node.kind, node.branches_json)) return null;
    const routed = routedRegion(node, nodes, currentNode);
    return routed
      ? t("workflow.history.auto_routed", {
          region: originRegionLabel(t, routed.region, locale),
          node: localNodeName(routed.target, locale, t),
        })
      : null;
  };

  return (
    <ol>
      {rows
        .map(({ node, ...row }) => !row.round && autoRouted(node) !== null ? (
          <li key={node.id} data-auto-routed="" className="py-3 border-b border-[oklch(var(--color-rule))]">
            <p className="text-sm text-[oklch(var(--color-ink))] break-words">{autoRouted(node)}</p>
            <div className="text-xs text-[oklch(var(--color-ink-muted))]">
              {t("workflow.detail.decided_at")}: <DomainText className="font-mono" value={node.decided_at ? formatDateTime(node.decided_at) : null} />
            </div>
          </li>
        ) : (
          <li key={`${node.id}-${row.round ?? ""}`} data-round={row.round} className="py-3 border-b border-[oklch(var(--color-rule))]">
            <div className="flex items-center justify-between mb-1">
              <span className="text-sm font-medium text-[oklch(var(--color-ink))]">
                {localNodeName(node, locale, t)}
                {row.round ? <span className="text-xs font-normal text-[oklch(var(--color-ink-muted))]"> · {t("workflow.history.round", { n: String(row.round) })}</span> : null}
              </span>
              {/* <DomainEnum> sets its own `title` from the raw member —
                  that is the whole point of the component — so this one
                  needs no hand-rolled attribute, unlike the string-form
                  badge in the Nodes tab above. It nests inside Badge for
                  the same reason the status badge does. */}
              <Badge className={verdictColors[row.verdict ?? ""] || ""} glyph={verdictGlyphs[row.verdict ?? ""] ?? statusGlyphs[row.status] ?? "?"}>
                {row.verdict
                  ? <DomainEnum namespace="workflow.verdicts" value={row.verdict} />
                  : <DomainEnum namespace="workflow.status" value={row.status} />}
              </Badge>
            </div>
            <div className="text-xs text-[oklch(var(--color-ink-muted))]">
              {t("workflow.detail.decided_at")}: <DomainText className="font-mono" value={row.decidedAt ? formatDateTime(row.decidedAt) : null} />
            </div>
            {row.notes && (
              <p className="text-sm text-[oklch(var(--color-ink-muted))] mt-2 italic">&ldquo;{row.notes}&rdquo;</p>
            )}
            {row.approverId != null && (
              <p className="text-xs text-[oklch(var(--color-ink-subtle))] mt-1">
                {t("workflow.detail.approver")}:{" "}
                {/* Decided by someone whose name this reader is not given is not the same as undecided: the tooltip says so. */}
                {row.approver ?? <MissingValue kind="unrecorded" reason={t("workflow.detail.approver_name_absent")} />}
              </p>
            )}
          </li>
        ))}
      {rows.length === 0 && (
        /* Was a centred `py-8` (32px — not a step on the ladder) div.
           EmptyState is left-aligned by design: "nothing has been decided
           yet" is a note in the file, not a poster. */
        <EmptyState title={t("workflow.detail.no_history")} />
      )}
    </ol>
  );
}
