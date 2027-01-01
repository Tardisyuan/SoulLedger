"use client";

import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { officerRefusalOf, usersApi, type OfficerInviteInput } from "@soulledger/core/api";
import { problemFieldErrors } from "@soulledger/core/api/client";
import { userKeys } from "@soulledger/core/query_keys";
import { useRoles } from "@soulledger/core/hooks/usePermissionMatrix";
import { useTenantNames } from "@soulledger/core/hooks/useTenants";
import { useI18n } from "@/src/contexts/I18nContext";
import { tenantLabel } from "@/src/lib/domainNames";
import { BaseModal } from "@/src/components/ui/Modal";
import { Button } from "@/src/components/ui/Button";
import { SelectField, TextField } from "@/src/components/ui/Field";
import { showToast } from "@/src/components/ui/Toast";
import { toastRefusal } from "@/src/components/users/SecondFactorPrompt";
import { usePermissions } from "@/src/hooks/usePermissions";
import { SYSTEM_ADMIN_ROLE_NAME } from "@soulledger/core/api/perm";

/**
 * 「邀请官员」(第五十四批 V-1):邮箱 + 角色(官员角色,不含灵魂与系统管理员;管理员只有能建管理员的人看得到,后端 `may_assign_role`)+ 选填的用户名与显示名。
 * 全局管理员(能选的殿不止一个)最前面多一个必填的「殿」。后端 400 的 `{code, field}` 挂在 `field` 指的字段下面;
 * 201 / 200 两句 toast:新邀请 / 同一个还没接受的邮箱再发一次(重发)。
 */
const FIELD_OF: Record<string, "email" | "role" | "username"> = {
  email_invalid: "email",
  role_invalid: "role",
  email_taken: "email",
  username_taken: "username",
};

export function OfficerInviteDialog({ isOpen, onClose, hall = "", initialRole = "" }: { isOpen: boolean; onClose: () => void; /** 先选好的殿(代号):刚建好的那一座。 */ hall?: string; initialRole?: string }) {
  const { t, locale } = useI18n();
  const queryClient = useQueryClient();
  const { isSystemAdmin, isCivilizationAdmin } = usePermissions();
  const mayInviteAdmin = isSystemAdmin || isCivilizationAdmin;
  const [email, setEmail] = useState("");
  const [role, setRole] = useState(initialRole);
  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [tenant, setTenant] = useState(hall);
  const [errors, setErrors] = useState<Partial<Record<"email" | "role" | "username" | "tenant", string>>>({});

  const rolesQuery = useRoles({ enabled: isOpen });
  const tenantsQuery = useTenantNames({ enabled: isOpen });
  const roleOptions = (rolesQuery.data ?? [])
    .filter((r) => r.name !== "SOUL" && r.name !== SYSTEM_ADMIN_ROLE_NAME && (r.name !== "ADMIN" || mayInviteAdmin))
    .map((r) => ({ value: r.name, label: r.is_builtin ? t(`users.roles.${r.name}`) : r.display_name || r.name }));
  const tenantChoices = tenantsQuery.data ?? [];
  const needsTenant = tenantChoices.length > 1;
  // 默认不给最高的那一档:没指定时取第一个非管理员角色。
  const roleValue = role || roleOptions.find((r) => r.value !== "ADMIN")?.value || "";

  const invite = useMutation({
    mutationFn: async (data: OfficerInviteInput) => usersApi.invite(data),
    onSuccess: (res, vars) => {
      void queryClient.invalidateQueries({ queryKey: userKeys.all });
      showToast(t(res.status === 200 ? "officerInvite.resent_toast" : "officerInvite.sent_toast", { email: vars.email }), "success");
      close();
    },
    onError: (error) => {
      const refusal = officerRefusalOf(error);
      const field = refusal?.field ? (refusal.field as keyof typeof errors) : refusal ? FIELD_OF[refusal.code] : undefined;
      if (refusal && field && FIELD_OF[refusal.code]) {
        setErrors({ [field]: t(`officerInvite.error.${refusal.code}`) });
      } else if (problemFieldErrors(error).email) {
        setErrors({ email: t("officerInvite.error.email_invalid") });
      } else {
        toastRefusal(t, error, t("users.create_error"));
      }
    },
  });

  const close = () => {
    setEmail("");
    setRole("");
    setUsername("");
    setDisplayName("");
    setTenant("");
    setErrors({});
    onClose();
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (invite.isPending) return;
    const next: typeof errors = {};
    if (!email.trim()) next.email = t("officerInvite.error.email_invalid");
    if (needsTenant && !tenant) next.tenant = t("common.field_required");
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    invite.mutate({
      email: email.trim(),
      role: roleValue,
      ...(username.trim() ? { username: username.trim() } : {}),
      ...(displayName.trim() ? { display_name: displayName.trim() } : {}),
      ...(needsTenant ? { tenant } : {}),
    });
  };

  const clear = (key: keyof typeof errors) => setErrors(({ [key]: _drop, ...rest }) => rest);

  return (
    <BaseModal
      isOpen={isOpen}
      onClose={() => !invite.isPending && close()}
      title={t("officerInvite.title")}
      footer={
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={close} disabled={invite.isPending}>
            {t("common.cancel")}
          </Button>
          <Button type="submit" form="officer-invite-form" variant="primary" loading={invite.isPending}>
            {t("officerInvite.send")}
          </Button>
        </div>
      }
    >
      <form id="officer-invite-form" onSubmit={submit} noValidate className="space-y-4">
        <p className="text-sm text-[oklch(var(--color-ink-muted))]">{t("officerInvite.body")}</p>
        {needsTenant && (
          <SelectField
            label={t("officerInvite.hall")}
            required
            value={tenant}
            error={errors.tenant}
            onChange={(e) => {
              clear("tenant");
              setTenant(e.target.value);
            }}
            options={[{ value: "", label: "" }, ...tenantChoices.map((x) => ({ value: x.code, label: tenantLabel(t, x, locale) }))]}
          />
        )}
        <TextField
          label={t("users.email")}
          type="email"
          required
          value={email}
          error={errors.email}
          onChange={(e) => {
            clear("email");
            setEmail(e.target.value);
          }}
        />
        <SelectField
          label={t("users.role")}
          value={roleValue}
          error={errors.role}
          onChange={(e) => {
            clear("role");
            setRole(e.target.value);
          }}
          options={roleOptions}
        />
        <TextField
          label={t("officerInvite.username_optional")}
          description={t("officerInvite.username_hint")}
          value={username}
          error={errors.username}
          onChange={(e) => {
            clear("username");
            setUsername(e.target.value);
          }}
        />
        <TextField
          label={t("officerInvite.display_name_optional")}
          value={displayName}
          onChange={(e) => setDisplayName(e.target.value)}
        />
      </form>
    </BaseModal>
  );
}
