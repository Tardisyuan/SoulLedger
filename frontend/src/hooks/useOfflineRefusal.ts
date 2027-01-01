"use client";

import { useCallback } from "react";
import { useI18n } from "@/src/contexts/I18nContext";
import { useToast } from "@/src/contexts/ToastContext";

/**
 * 断网时换页要不要拦:拦下就说一句并返回 true。Next 取不到页面数据会退回整页跳转,落到浏览器的错误页,
 * 原页没保存的内容一起丢掉。站内链接(`connection-status.tsx`)与搜索面板里的跳转共用这一处。
 */
export function useOfflineRefusal(): () => boolean {
  const { t } = useI18n();
  const { showToast } = useToast();
  return useCallback(() => {
    if (navigator.onLine !== false) return false;
    showToast(t("connection.offline_link"), "info");
    return true;
  }, [showToast, t]);
}
