"use client";

import { useMenuIcon } from "@/src/lib/menuIcons";
import { useI18n } from "@/src/contexts/I18nContext";
import { RequirePermission } from "@/src/components/rbac/RequirePermission";
import { Button } from "@/src/components/ui/Button";
import { Badge } from "@/src/components/ui/Badge";
import { TreeName } from "@/src/components/ui/TreeRow";
import { menuGlossParts } from "@/src/lib/menuI18n";
import type { MenuItemFull } from "./menuTypes";

/** One menu row's seven `<td>`s — DataTable supplies the surrounding `<tr>`. */
export function MenuRowCells({
  menu,
  depth = 0,
  onEdit,
  onDelete,
  fold,
}: {
  menu: MenuItemFull;
  /** Tree depth within the page (see `flattenTree`); 0 draws no elbow. */
  depth?: number;
  onEdit: (menu: MenuItemFull) => void;
  onDelete: (menu: MenuItemFull) => void;
  /** 窄屏:带下级的根在名字后面有一枚展开钮。 */
  fold?: { count: number; open: boolean; onToggle: () => void };
}) {
  const { t, locale } = useI18n();
  // Same resolution as the sidebar (static table first, whole of lucide only for a name outside it).
  const MenuIcon = useMenuIcon(menu.icon);
  // Deleted-row state (Stage 4 §4.7): ink-subtle text, strikethrough
  // on the name only, plus a "已删除" badge — never hidden data,
  // just de-emphasized. Only reachable when showDeleted is on,
  // since the backend only returns these rows with ?show_deleted=true.
  const isDeleted = Boolean(menu.is_deleted);

  return (
    <>
      <td className={`px-4 py-3 ${isDeleted ? "text-[oklch(var(--color-ink-subtle))]" : ""}`}>
        <TreeName depth={depth}>
          {MenuIcon ? (
            <MenuIcon className="w-4 h-4 shrink-0 text-[oklch(var(--color-accent-ink))]" />
          ) : null}
          <span className={`font-medium whitespace-nowrap ${isDeleted ? "line-through text-[oklch(var(--color-ink-subtle))]" : "text-[oklch(var(--color-ink))]"}`}>
            {menuGlossParts(menu, locale, t).primary}
          </span>
          {isDeleted && (
            <Badge className="shrink-0" glyph="↺">
              {t("menus.deleted_badge")}
            </Badge>
          )}
          {fold && (
            <button
              type="button"
              aria-expanded={fold.open}
              onClick={fold.onToggle}
              className="tap whitespace-nowrap text-xs text-[oklch(var(--color-ink-muted))]"
            >
              {t(fold.open ? "audit.repeat_collapse" : "audit.repeat_expand")} · {fold.count}
            </button>
          )}
        </TreeName>
      </td>
      {/* Paths are identifiers — the 02 step, and monospaced. */}
      <td className="px-4 py-3 text-xs font-mono text-[oklch(var(--color-ink-muted))]">{menu.path}</td>
      <td data-phone-hide="" className="px-4 py-3">
        <Badge>{t(`menus.menu_types.${menu.menu_type ?? "MENU"}`)}</Badge>
      </td>
      <td data-phone-hide={menu.roles.length ? undefined : ""} className="px-4 py-3">
        <div className="flex flex-wrap gap-1">
          {menu.roles.map((role) => (
            <Badge key={role}>
              {t(`users.roles.${role}`)}
            </Badge>
          ))}
        </div>
      </td>
      <td data-phone-hide="" className="px-4 py-3 text-right font-mono text-[oklch(var(--color-ink-muted))]">{menu.order}</td>
      <td className="px-4 py-3">
        <div className="flex items-start gap-1 md:flex-col">
          {/* is_active and visible are gates being in force or not —
              a system state, so the tone table applies here. */}
          <Badge tone={menu.is_active ? "success" : "neutral"} glyph={menu.is_active ? "✓" : "○"}>
            {menu.is_active ? t("menus.active") : t("menus.inactive")}
          </Badge>
          <Badge>
            {menu.visible !== false ? t("menus.shown_label") : t("menus.hidden_label")}
          </Badge>
        </div>
      </td>
      <td className="px-4 py-3 text-right">
        {/* See app/permissions/page.tsx: inline siblings concatenate
            their labels in the accessibility tree and on copy. */}
        <div className="flex justify-end gap-1">
          {!isDeleted && (
            <>
              <RequirePermission permissions="menu.manage">
                <Button type="button" size="sm" variant="ghost" onClick={() => onEdit(menu)}>
                  {t("menus.edit")}
                </Button>
              </RequirePermission>
              <RequirePermission permissions="menu.manage">
                <Button type="button" size="sm" variant="ghost" className="text-[oklch(var(--color-danger))]" onClick={() => onDelete(menu)}>
                  {t("menus.delete")}
                </Button>
              </RequirePermission>
            </>
          )}
          {isDeleted && (
            <span className="text-xs text-[oklch(var(--color-ink-subtle))]">
              {t("recycle_bin.manage_from_bin")}
            </span>
          )}
        </div>
      </td>
    </>
  );
}
