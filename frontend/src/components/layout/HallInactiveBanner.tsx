"use client";

import { useI18n } from "@/src/contexts/I18nContext";
import { useImpersonation } from "@/src/components/impersonation/useImpersonation";
import { useTenant } from "@/src/contexts/TenantContext";

/**
 * 本殿被停用后,殿里官员一直看到这条(用户 2026-12-31):此前没有任何提示,新建灵魂时才被拒。
 * 读 `user.tenant.is_active`,它随权限在加载与窗口聚焦时重取(`TenantContext.refreshFromServer`),停用与恢复都不必重新登录。
 * 代看别人时不出现:那时 user 仍是管理员自己。样子同 `MfaRequiredBanner`。
 */
export function HallInactiveBanner() {
  const { t } = useI18n();
  const { user } = useTenant();
  const viewing = useImpersonation();
  if (viewing || user?.tenant?.is_active !== false) return null;
  return (
    <div
      role="status"
      data-testid="hall-inactive-banner"
      className="flex min-h-9 items-center gap-3 border-b border-[oklch(var(--color-line))] border-t-2 border-t-[oklch(var(--color-warning))] bg-[oklch(var(--color-warning-tint))] px-4 py-1 text-xs text-[oklch(var(--color-warning))] md:px-8"
    >
      <span aria-hidden="true">!</span>
      <span className="min-w-0">{t("tenants.inactive_banner")}</span>
    </div>
  );
}
