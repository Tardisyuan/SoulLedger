"use client";

import { localName } from "@soulledger/core/domain/localName";
import { memo, useId } from "react";
import { Permission, Role } from "@soulledger/core/api";
import { ADMIN_ONLY_CODENAMES, ADMIN_ROLE_NAME, ROLE_FORBIDDEN_CODENAMES, capabilityForbids, isAdminRole } from "@soulledger/core/api/perm";
import { matrixCellKey } from "@soulledger/core/hooks/usePermissionMatrix";
import { useI18n } from "@/src/contexts/I18nContext";
import { roleLabel } from "@/src/lib/domainNames";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import type { CellFailure } from "./useMatrixCells";
import { ROW_HOVER } from "@/components/ui/data-table";

/**
 * 权限格 PermCell(Design A6,2026-10-02 起;v3 的画法,取代 E-11a / C15):
 *
 *   ■ 已授 — 墨色实心方块        □ 未授 — ink3 空框
 *   ＋ 待授 / − 待撤 — 44 × 44 的格子,7% 墨底 + 2px 墨色强调环 + 600 字形
 *   ! 失败 — 1px danger 框、danger 字,原因在描述里(aria-describedby)与 title 上
 *   ◇ 冲突 — 1px 墨色虚线框 + 2px 墨色强调环;这次改动会让某条审批流的某一步无人可批
 *   始终 — ADMIN 整列:只有 11px ink3 的「始终」二字。服务端对 ADMIN 在读授权之前就答
 *          「有」(`admin_always_all`),所以这里点不动,悬停 / 聚焦说明原因
 *   禁授 — 11px ink3 字 + 135° 细斜线底。服务端禁止授予该角色的格子,一开始就摆明。原因三种(`denyReason`),提示各说各的:
 *          只限管理员(`ADMIN_ONLY_CODENAMES`)、角色禁项(`ROLE_FORBIDDEN_CODENAMES`)、按能力的「设计流程的人不审批」
 *          (这一列此刻(含未保存的勾)持有设计码时的审批码格,持有审批码时的设计码格)。
 *          不用反馈色 —— 禁授是规则,「!」失败才是事后结果
 *
 * 格子里没有文明色,也不再借警示 / 强调色:未保存与冲突靠环与字形,不靠色相。
 *
 * State is never colour alone: every non-plain state carries a glyph, and the
 * same word goes to the accessible description.
 */
export type CellState = "on" | "off" | "grant" | "revoke" | "failed" | "conflict" | "lock" | "deny";

/** A cell the server decides by rule, whatever is ticked: 「始终」 for ADMIN, 「! 禁授」 for a forbidden grant.
 *  `held` = the role's codenames as ticked now (unsaved included), for the design-vs-approve rule. */
export function ruleState(role: string, codename: string, held: ReadonlySet<string> = new Set()): "lock" | "deny" | null {
  if (isAdminRole(role)) return "lock";
  return denyReason(role, codename, held) ? "deny" : null;
}

/** Why the server refuses this grant — each reason has its own hint and refusal code. ADMIN is never refused. */
export type DenyReason = "admin_only" | "role" | "capability";
export function denyReason(role: string, codename: string, held: ReadonlySet<string> = new Set()): DenyReason | null {
  if (isAdminRole(role)) return null;
  if (ADMIN_ONLY_CODENAMES.includes(codename)) return "admin_only";
  if (ROLE_FORBIDDEN_CODENAMES[role]?.includes(codename)) return "role";
  return capabilityForbids(role, codename, held) ? "capability" : null;
}

/** The hint key and the server's refusal code for each reason. */
const DENY_WORDS: Record<DenyReason, { hint: string; code: string }> = {
  admin_only: { hint: "permissions.matrix.deny_hint_admin_only", code: "admin_only_permission" },
  role: { hint: "permissions.matrix.deny_hint", code: "role_forbidden_permission" },
  capability: { hint: "permissions.matrix.deny_hint_capability", code: "role_forbidden_permission" },
};

export function cellState({
  granted,
  pending,
  failure,
  conflict,
}: {
  granted: boolean;
  pending: boolean;
  failure: boolean;
  conflict: boolean;
}): CellState {
  if (failure) return "failed";
  if (conflict) return "conflict";
  if (pending) return granted ? "grant" : "revoke";
  return granted ? "on" : "off";
}

const GLYPH: Record<Exclude<CellState, "lock" | "deny">, string> = { on: "", off: "", grant: "＋", revoke: "−", failed: "!", conflict: "◇" };

/** The 44 × 44 box the marked states draw (待授 / 待撤 / 失败 / 冲突 / 禁授). */
const BOX = "size-11";
const RING = "bg-[oklch(var(--color-ink)/0.07)] ring-2 ring-[oklch(var(--color-ink))] text-lg font-semibold text-[oklch(var(--color-ink))]";

const CELL_CLASS: Record<CellState, string> = {
  on: "size-3.5 bg-[oklch(var(--color-ink))]",
  off: "size-3.5 border border-[oklch(var(--color-ink-subtle))]",
  grant: `${BOX} ${RING}`,
  revoke: `${BOX} ${RING}`,
  failed: `${BOX} border border-[oklch(var(--color-danger))] text-sm font-semibold text-[oklch(var(--color-danger))]`,
  conflict: `${BOX} border border-dashed border-[oklch(var(--color-ink))] ring-2 ring-[oklch(var(--color-ink))] text-sm text-[oklch(var(--color-ink))]`,
  lock: "text-2xs text-[oklch(var(--color-ink-subtle))]",
  deny: `${BOX} text-2xs bg-[repeating-linear-gradient(135deg,oklch(var(--color-line))_0_1px,transparent_1px_5px)]`,
};

/** 「禁授」字垫一块 canvas 实底(左右 4px),不压斜纹;斜纹照常铺满整格(Design 第六十三批)。 */
const DENY_WORD = "bg-[oklch(var(--color-canvas))] px-1 text-[oklch(var(--color-ink-muted))]";

/** The drawn square, also used by the legend. */
export function PermGlyph({ state, className }: { state: CellState; className?: string }) {
  const { t } = useI18n();
  const word = state === "lock" ? t("permissions.matrix.lock_word") : state === "deny" ? t("permissions.matrix.deny_word") : null;
  return (
    <span
      aria-hidden="true"
      data-cell-state={state}
      className={cn(
        "inline-flex shrink-0 items-center justify-center leading-none",
        word && "whitespace-nowrap",
        CELL_CLASS[state],
        className
      )}
    >
      {state === "deny" ? <span className={DENY_WORD}>{word}</span> : (word ?? GLYPH[state as keyof typeof GLYPH])}
    </span>
  );
}

export interface MatrixCellInfo {
  granted: (role: string, permId: number) => boolean;
  pending: (key: string) => boolean;
  failure: (key: string) => CellFailure | null;
  conflict: (key: string) => boolean;
  /** Words for a failure's reason, from its code. */
  failureReason: (f: CellFailure) => string;
  /** The role's codenames as ticked now (unsaved included) — the design-vs-approve 禁授 reads it. */
  heldCodenames?: (role: string) => ReadonlySet<string>;
}

/** What one cell draws, worked out by its row so the memoised cell compares strings, not the `info` closures. */
function describeCell(info: MatrixCellInfo, role: string, perm: Permission, t: ReturnType<typeof useI18n>["t"], locale?: string) {
  const key = matrixCellKey(role, perm.id);
  const failure = info.failure(key);
  const held = info.heldCodenames?.(role);
  const rule = ruleState(role, perm.codename, held);
  const reason = rule === "deny" ? denyReason(role, perm.codename, held) : null;
  const deny = reason ? DENY_WORDS[reason] : null;
  const state =
    rule ??
    cellState({
      granted: info.granted(role, perm.id),
      pending: info.pending(key),
      failure: failure !== null,
      conflict: info.conflict(key),
    });
  const words =
    state === "lock"
      ? `${t("permissions.matrix.lock_word")} · ${ADMIN_ROLE_NAME}　${t("permissions.matrix.lock_hint")}`
      : deny
        ? `${t("permissions.matrix.deny_word")}　${t(deny.hint, { perm: localName(perm, locale) || perm.codename })} ${deny.code}`
        : state === "failed" && failure
      ? `${t("permissions.matrix.state.failed")}: ${info.failureReason(failure)}`
      : state === "on" || state === "off"
        ? ""
        : t(`permissions.matrix.state.${state}`);
  // 「始终」 and 「! 禁授」 are rules, not choices: the cell says what the server enforces and does not toggle.
  const granted = state === "lock" ? true : state === "deny" ? false : info.granted(role, perm.id);
  return { state, words, granted };
}

/**
 * One cell, memoised (R2, 2026-10-30): it takes its drawn state as plain values and a toggle that is stable across
 * renders, so ticking one box re-renders that box — not the ~1500 others, which it used to, since every cell got the
 * page's freshly built `info` object and its own inline `() => onToggle(role, id)`.
 */
const MatrixCell = memo(function MatrixCell({
  role,
  perm,
  state,
  words,
  granted,
  disabled,
  onToggle,
  variant,
}: {
  role: string;
  perm: Permission;
  state: CellState;
  words: string;
  granted: boolean;
  disabled: boolean;
  onToggle: (role: string, permId: number) => void;
  variant: "grid" | "switch";
}) {
  const { locale } = useI18n();
  const descId = useId();
  const key = matrixCellKey(role, perm.id);
  const ruled = state === "lock" || state === "deny";
  return (
    <>
      <button
        type="button"
        role={variant === "grid" ? "checkbox" : "switch"}
        aria-checked={granted}
        aria-label={variant === "grid" ? `${role} — ${perm.codename}` : `${localName(perm, locale)} ${perm.codename}`}
        aria-describedby={words ? descId : undefined}
        title={words || undefined}
        data-cell={key}
        disabled={disabled && !ruled}
        aria-disabled={ruled || undefined}
        data-rule={ruled ? state : undefined}
        onClick={ruled ? undefined : () => onToggle(role, perm.id)}
        className={cn(
          "flex size-(--control-h-sm) items-center justify-center",
          variant === "grid" && "mx-auto",
          ruled
            ? "cursor-help"
            : disabled
              ? "cursor-not-allowed opacity-70"
              : "cursor-pointer hover:bg-[oklch(var(--color-ink)/0.07)]"
        )}
      >
        <PermGlyph state={state} />
      </button>
      {words && (
        <span id={descId} className="sr-only">
          {words}
        </span>
      )}
    </>
  );
});

/**
 * 类别整列「全选 / 全不选」(rbac-snowy 2026-10-29)。对象是这个类别里当前看得见、且不是规则格的码;
 * 都已勾上就是「全不选」,否则「全选」。一个都没有(全是规则格,如 ADMIN 列)就不出现。
 */
function CategoryToggle({
  role,
  category,
  visible,
  info,
  disabled,
  onSetCategory,
}: {
  role: string;
  category: string;
  visible: Permission[];
  info: MatrixCellInfo;
  disabled: boolean;
  onSetCategory: (role: string, perms: Permission[], on: boolean) => void;
}) {
  const { t } = useI18n();
  const free = visible.filter((p) => !ruleState(role, p.codename));
  if (free.length === 0) return null;
  const allOn = free.every((p) => info.granted(role, p.id));
  return (
    <button
      type="button"
      disabled={disabled}
      data-category-toggle={`${role}:${category}`}
      aria-label={t(allOn ? "permissions.matrix.category_none_label" : "permissions.matrix.category_all_label", { category, role })}
      onClick={() => onSetCategory(role, free, !allOn)}
      className="tap ml-1 text-2xs text-[oklch(var(--color-accent-ink))] hover:underline disabled:cursor-not-allowed disabled:opacity-60"
    >
      {t(allOn ? "permissions.matrix.category_none" : "permissions.matrix.category_all")}
    </button>
  );
}

/**
 * 角色 × 权限矩阵。桌面是表格(冻结首列,理由见下方注释);393 px 下改成
 * 「先选角色,再逐行开关」—— 五列方格在手机上既点不准也看不全。两种版式都在
 * DOM 里、按断点显隐,各自是完整的一份控件:网格里是 checkbox(名字是
 * 「角色 — 代码」),手机上是 switch(名字是权限名),两者不重名。
 */
export function PermissionMatrixTable({
  matrixReady,
  roleNames,
  roleMeta,
  categories,
  isSaving,
  isVisible,
  onToggle,
  onSetCategory,
  categoryTally,
  info,
  mobileRole,
  onMobileRoleChange,
}: {
  matrixReady: boolean;
  roleNames: string[];
  roleMeta: Record<string, Role>;
  categories: { category: string; perms: Permission[] }[];
  isSaving: boolean;
  isVisible: (perm: Permission) => boolean;
  onToggle: (role: string, permId: number) => void;
  onSetCategory: (role: string, perms: Permission[], on: boolean) => void;
  categoryTally: (perms: Permission[], role: string) => string;
  info: MatrixCellInfo;
  mobileRole: string;
  onMobileRoleChange: (role: string) => void;
}) {
  const { t, locale } = useI18n();

  if (!matrixReady) {
    return (
      <div className="space-y-2" aria-busy="true">
        {[1, 2, 3, 4, 5].map((i) => (
          <Skeleton key={i} className="h-8 w-full" />
        ))}
      </div>
    );
  }

  if (roleNames.length === 0) {
    return <p className="text-sm text-[oklch(var(--color-ink-muted))]">{t("permissions.matrix.no_roles")}</p>;
  }

  const shown = categories
    .map(({ category, perms }) => ({ category, perms, visible: perms.filter(isVisible) }))
    .filter((c) => c.visible.length > 0);
  const visibleCount = shown.reduce((n, c) => n + c.visible.length, 0);
  const totalCount = categories.reduce((n, c) => n + c.perms.length, 0);
  const role = roleNames.includes(mobileRole) ? mobileRole : roleNames[0];

  return (
    <>
      <p className="mb-2 font-mono text-2xs text-[oklch(var(--color-ink-subtle))]" aria-live="polite">
        {t("permissions.matrix.showing", { shown: String(visibleCount), total: String(totalCount) })}
      </p>

      {visibleCount === 0 && (
        <p className="py-6 text-sm text-[oklch(var(--color-ink-muted))]">{t("permissions.matrix.no_differences")}</p>
      )}

      {/* ── ≥ md: the grid ──
          冻结首列:sticky 挂在**单元格**上(不是 <tr>),表格用
          `border-separate border-spacing-0`(不是 border-collapse)。挂在 <tr>
          上时表头行、分类行、正文行是三个互不比较 z-index 的层叠上下文,冻结列
          的角单元格压不住表头;collapse 下边框归表格,sticky 单元格滚动时边框
          留在原地。滚到第 8 个角色时,第一列必须还在说这一行是哪条权限。
          冻结列右侧那道 6% 黑的投影是「后面还有内容在滚」的提示,没有对应的阴影令牌(raised / overlay / card
          都是浮起,不是边缘);深色底上几乎看不见,只在浅色起作用,两主题都不会画错。 */}
      {visibleCount > 0 && (
        <div className="v4-card rounded-panel hidden max-h-[65vh] overflow-auto border border-[oklch(var(--color-line))] bg-[oklch(var(--color-surface-1))] md:block">
          {/* Design A6:表头 56、类别头 44、权限行 48(格内开关仍是 44 的点击区)。 */}
          <table className="w-full border-separate border-spacing-0 text-sm">
            <thead>
              <tr className="h-14">
                <th className="sticky top-0 left-0 z-40 w-[280px] min-w-[240px] border-b border-[oklch(var(--color-line-strong))] bg-[oklch(var(--color-surface-1))] px-4 text-left text-2xs font-normal text-[oklch(var(--color-ink-subtle))] shadow-[2px_0_6px_oklch(0_0_0/0.06)]">
                  {t("permissions.matrix.codename_col")}
                </th>
                {roleNames.map((r) => (
                  <th
                    key={r}
                    className="sticky top-0 z-30 min-w-[96px] border-b border-l border-[oklch(var(--color-line-strong))] border-l-[oklch(var(--color-line))] bg-[oklch(var(--color-surface-1))] px-2 text-center font-medium text-[oklch(var(--color-ink))] shadow-[0_2px_6px_oklch(0_0_0/0.08)]"
                  >
                    <div>{roleLabel(t, r, roleMeta[r])}</div>
                    <div className="font-mono text-2xs font-normal text-[oklch(var(--color-ink-muted))]">{r}</div>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {shown.map(({ category, perms, visible }) => (
                <MatrixGroup
                  key={category}
                  category={category}
                  perms={perms}
                  visible={visible}
                  roleNames={roleNames}
                  isSaving={isSaving}
                  onToggle={onToggle}
                  onSetCategory={onSetCategory}
                  categoryTally={categoryTally}
                  info={info}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* ── < md: pick a role, then toggle rows ── */}
      {visibleCount > 0 && (
        <div className="md:hidden">
          <label className="flex min-h-(--control-h-md) items-center gap-2 rounded-control border border-[oklch(var(--color-line-strong))] bg-[oklch(var(--color-surface-1))] pl-3 text-sm">
            <span className="text-2xs text-[oklch(var(--color-ink-muted))]">{t("permissions.matrix.role_picker")}</span>
            <select
              aria-label={t("permissions.matrix.role_picker")}
              value={role}
              onChange={(e) => onMobileRoleChange(e.target.value)}
              className="min-h-(--control-h-md) flex-1 bg-transparent px-2 text-sm font-medium"
            >
              {roleNames.map((r) => (
                <option key={r} value={r}>
                  {r} · {roleLabel(t, r, roleMeta[r])}
                </option>
              ))}
            </select>
          </label>
          {shown.map(({ category, perms, visible }) => (
            /* 一类一折:八十一条全展开有八屏长。筛过之后直接展开,结果不藏在折起来的类别里。 */
            <details key={`${category}-${visible.length < perms.length}`} open={visible.length < perms.length} aria-label={category} className="group mt-3 border-y border-[oklch(var(--color-line))] bg-[oklch(var(--color-surface-1))]">
              <summary className="flex min-h-11 cursor-pointer items-center justify-between bg-[oklch(var(--color-surface-2))] px-4 text-2xs uppercase font-semibold text-[oklch(var(--color-ink-muted))]">
                <span><span aria-hidden="true" className="inline-block group-open:rotate-90">▸</span> {category}</span>
                <span className="font-mono font-normal normal-case">{categoryTally(perms, role)}</span>
              </summary>
              {/* 在折叠头外面:按钮嵌在 <summary> 里读屏软件读不到,点它还会一起折叠。 */}
              <div className="flex justify-end border-t border-[oklch(var(--color-line))] px-4 py-2 empty:hidden">
                <CategoryToggle role={role} category={category} visible={visible} info={info} disabled={isSaving} onSetCategory={onSetCategory} />
              </div>
              <ul>
                {visible.map((perm) => (
                  <li key={perm.id} className="flex min-h-12 items-center justify-between gap-3 border-t border-[oklch(var(--color-line))] px-4 py-0.5">
                    <span className="min-w-0">
                      <span className="block text-sm font-medium text-[oklch(var(--color-ink))]">{localName(perm, locale)}</span>
                      <span className="block font-mono text-2xs text-[oklch(var(--color-ink-muted))]">{perm.codename}</span>
                    </span>
                    <MatrixCell
                      role={role}
                      perm={perm}
                      {...describeCell(info, role, perm, t, locale)}
                      disabled={isSaving}
                      onToggle={onToggle}
                      variant="switch"
                    />
                  </li>
                ))}
              </ul>
            </details>
          ))}
        </div>
      )}
    </>
  );
}

function MatrixGroup({
  category,
  perms,
  visible,
  roleNames,
  isSaving,
  onToggle,
  onSetCategory,
  categoryTally,
  info,
}: {
  category: string;
  perms: Permission[];
  visible: Permission[];
  roleNames: string[];
  isSaving: boolean;
  onToggle: (role: string, permId: number) => void;
  onSetCategory: (role: string, perms: Permission[], on: boolean) => void;
  categoryTally: (perms: Permission[], role: string) => string;
  info: MatrixCellInfo;
}) {
  const { t, locale } = useI18n();
  return (
    <>
      {/* 类别头(Design A6):44 高、s2 底、「类别 · 条数」;每列是「已授 / 总数」,ADMIN 列写「全部」。
          `top-14` 对着表头那一行的 h-14。 */}
      <tr className="h-11">
        <th
          scope="colgroup"
          className="sticky top-14 left-0 z-30 bg-[oklch(var(--color-surface-2))] px-4 text-left text-2xs font-semibold text-[oklch(var(--color-ink-muted))] shadow-[2px_0_6px_oklch(0_0_0/0.06)]"
        >
          {category} · {perms.length}
        </th>
        {roleNames.map((role) => (
          <td
            key={role}
            className="sticky top-14 z-20 border-l border-[oklch(var(--color-line))] bg-[oklch(var(--color-surface-2))] px-2 text-center font-mono text-2xs text-[oklch(var(--color-ink-muted))]"
          >
            {isAdminRole(role) ? (
              t("filter.all")
            ) : (
              <>
                {categoryTally(perms, role)}
                <CategoryToggle role={role} category={category} visible={visible} info={info} disabled={isSaving} onSetCategory={onSetCategory} />
              </>
            )}
          </td>
        ))}
      </tr>
      {visible.map((perm) => {
        // 有未保存 / 失败 / 冲突格的行整行 4% 墨底,让人在宽矩阵里找到改过的那几行。
        const touched = roleNames.some((role) => {
          const key = matrixCellKey(role, perm.id);
          return info.pending(key) || info.failure(key) !== null || info.conflict(key);
        });
        return (
        <tr key={perm.id} data-touched={touched || undefined} className={`group h-12 ${touched ? "bg-[oklch(var(--color-ink)/0.04)]" : ROW_HOVER}`}>
          <th
            scope="row"
            className="sticky left-0 z-10 border-t border-[oklch(var(--color-line))] bg-[oklch(var(--color-surface-1))] px-4 text-left font-normal shadow-[2px_0_6px_oklch(0_0_0/0.06)]"
          >
            <div className="text-sm font-medium text-[oklch(var(--color-ink))]">{localName(perm, locale)}</div>
            <div className="font-mono text-2xs text-[oklch(var(--color-ink-muted))]">{perm.codename}</div>
          </th>
          {roleNames.map((role) => (
            <td key={role} className="border-t border-l border-[oklch(var(--color-line))] p-0 text-center">
              <MatrixCell
                role={role}
                perm={perm}
                {...describeCell(info, role, perm, t, locale)}
                disabled={isSaving}
                onToggle={onToggle}
                variant="grid"
              />
            </td>
          ))}
        </tr>
        );
      })}
    </>
  );
}

/** The legend draws each mark at 20px; the cells draw them at 44. */
const SMALL: Partial<Record<CellState, string>> = {
  grant: "size-5 text-xs ring-1",
  revoke: "size-5 text-xs ring-1",
  failed: "size-5 text-xs",
  conflict: "size-5 text-xs ring-1",
  deny: "h-5 w-auto px-1",
};

/** ■ 已授 □ 未授 ＋ − 未保存 ! 失败 ◇ 冲突 始终 禁授 */
export function PermLegend() {
  const { t } = useI18n();
  const items: [CellState, string][] = [
    ["on", "permissions.matrix.legend.on"],
    ["off", "permissions.matrix.legend.off"],
    ["grant", "permissions.matrix.legend.unsaved"],
    ["failed", "permissions.matrix.legend.failed"],
    ["conflict", "permissions.matrix.legend.conflict"],
    ["lock", "permissions.matrix.legend.lock"],
    ["deny", "permissions.matrix.legend.deny"],
  ];
  return (
    <ul className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[oklch(var(--color-ink-muted))]">
      {items.map(([state, key]) => (
        <li key={state} className="flex items-center gap-1">
          {state !== "lock" && <PermGlyph state={state} className={SMALL[state]} />}
          {state === "grant" && <PermGlyph state="revoke" className={SMALL.revoke} />}
          {t(key)}
        </li>
      ))}
    </ul>
  );
}
