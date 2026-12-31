"use client";

import { useMutation } from "@tanstack/react-query";
import { usersApi, type User } from "@soulledger/core/api";
import { userKeys } from "@soulledger/core/query_keys";
import { NameConfirmDialog } from "@/src/components/admin/NameConfirmDialog";
import { RoleName } from "@/src/components/users/RoleName";
import { useI18n } from "@/src/contexts/I18nContext";
import { useQueryClient } from "@tanstack/react-query";
import { showToast } from "@/src/components/ui/Toast";
import { toastRefusal, useSecondFactor } from "./SecondFactorPrompt";

interface UserDeleteDialogProps {
  user: User | null;
  isOpen: boolean;
  onClose: () => void;
  onConfirm?: () => void;
}

/**
 * 删除用户:进回收站,能恢复(DECISIONS 5-U8),恢复的账号是停用的,要再启用。人仍立即下线、登录不了,
 * 所以照旧「输入名称以确认」:输入用户名,危险按钮在名字对上之前禁用。
 */
export function UserDeleteDialog({ user, isOpen, onClose, onConfirm }: UserDeleteDialogProps) {
  const { t } = useI18n();
  const queryClient = useQueryClient();

  // Another administrator: the caller's own code first (decision 8).
  const secondFactor = useSecondFactor(user?.username ?? "");
  const deleteMutation = useMutation({
    mutationFn: (id: string) => secondFactor.run((proof) => usersApi.delete(id, proof)),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: userKeys.all });
      showToast(t("users.delete_success"), "success");
      onClose();
      onConfirm?.();
    },
    onError: (error) => toastRefusal(t, error, t("users.delete_error")),
  });

  return (
    <>
    <NameConfirmDialog
      isOpen={isOpen}
      title={t("users.delete_title")}
      name={user?.username ?? ""}
      actionLabel={t("common.delete")}
      isPending={deleteMutation.isPending}
      onCancel={onClose}
      onConfirm={() => {
        if (user) deleteMutation.mutate(String(user.id));
      }}
      message={
        <div className="space-y-4">
          <p>{t("users.delete_confirm")}</p>
          <p className="text-[oklch(var(--color-ink-muted))]">{t("users.delete_note")}</p>
          {user && (
            <div className="border border-[oklch(var(--color-line))] p-3 space-y-1">
              <p className="font-medium">
                <span className="text-[oklch(var(--color-ink-subtle))]">{t("users.username")}: </span>
                {user.username}
              </p>
              <p>
                <span className="text-[oklch(var(--color-ink-subtle))]">{t("users.email")}: </span>
                {user.email}
              </p>
              <p>
                <span className="text-[oklch(var(--color-ink-subtle))]">{t("users.role")}: </span>
                <RoleName value={user.role} />
              </p>
            </div>
          )}
        </div>
      }
    />
    {secondFactor.prompt}
    </>
  );
}
