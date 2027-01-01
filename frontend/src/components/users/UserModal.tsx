"use client";

import { useState, useEffect, useId, useMemo, useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { actorsApi, usersApi, type User, type CreateUserInput, type UpdateUserInput } from "@soulledger/core/api";
import { getLocale } from "@soulledger/core/platform";
import { ACTOR_CACHE, userKeys } from "@soulledger/core/query_keys";
import { useRoles } from "@soulledger/core/hooks/usePermissionMatrix";
import { useAllOrganizations } from "@soulledger/core/hooks/useOrganizations";
import { useTenantNames } from "@soulledger/core/hooks/useTenants";
import { usePermissions } from "@/src/hooks/usePermissions";
import { HALL_CIVILIZATIONS } from "@/src/components/tenants/HallLifecycleDialogs";
import { BaseModal } from "@/src/components/ui/Modal";
import { useI18n } from "@/src/contexts/I18nContext";
import { roleLabel, tenantLabel } from "@/src/lib/domainNames";
import { showToast } from "@/src/components/ui/Toast";
import { problemFieldCodes, problemFieldErrors, responseCode } from "@soulledger/core/api/client";
import { OfficerHandoverDialog } from "./OfficerHandoverDialog";
import { toastRefusal, useSecondFactor } from "./SecondFactorPrompt";
import { Button } from "@/src/components/ui/Button";
import { SelectField, TextField } from "@/src/components/ui/Field";
import { useSubmitErrorFocus } from "@/src/lib/submitErrorFocus";
import { OrgTreeSelect } from "@/src/components/organizations/OrgTreeSelect";
import { SYSTEM_ADMIN_ROLE_NAME, isAdminRole } from "@soulledger/core/api/perm";

interface UserModalProps {
  isOpen: boolean;
  onClose: () => void;
  user?: User | null;
}

/**
 * Rendered only while open, keyed by the user: the form starts from `user` (or empty for a new account) on every open
 * (a `key`, not an effect that copies props into state; audit 2026-11-26 §2.5). The two effects left below fill
 * defaults that arrive later, from queries (the only tenant, the hall's root organization).
 */
export function UserModal(props: UserModalProps) {
  return props.isOpen ? <UserForm key={props.user?.id ?? "new"} {...props} /> : null;
}

function UserForm({ isOpen, onClose, user }: UserModalProps) {
  const { t, locale } = useI18n();
  const queryClient = useQueryClient();
  const isEditing = !!user;

  // Unique prefix so field ids never collide across multiple UserModal
  // instances mounted at once.
  const formId = useId();
  const usernameId = `${formId}-username`;
  const emailId = `${formId}-email`;
  const passwordId = `${formId}-password`;
  const roleId = `${formId}-role`;
  const firstNameId = `${formId}-first-name`;
  const lastNameId = `${formId}-last-name`;
  const positionId = `${formId}-position`;
  const actorId = `${formId}-actor`;
  const tenantId = `${formId}-tenant`;

  const [formData, setFormData] = useState<CreateUserInput>(() =>
    user
      ? {
          username: user.username,
          email: user.email,
          password: "",
          role: user.role,
          first_name: user.first_name || "",
          last_name: user.last_name || "",
          tenant: user.tenant?.id,
          organization: user.organization?.id,
          position: user.position || "",
          actor: user.actor?.id ?? null,
        }
      : {
          username: "",
          email: "",
          password: "",
          role: "VIEWER",
          first_name: "",
          last_name: "",
          tenant: undefined,
        }
  );

  const createMutation = useMutation({
    mutationFn: (data: CreateUserInput) => usersApi.create(data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: userKeys.all });
      showToast(t("users.create_success") || "用户创建成功", "success");
      onClose();
    },
    onError: (error) => {
      // 重名(含只差大小写的)挂在字段上;停用的殿不收新人。
      if (problemFieldErrors(error).username) setFieldErrors({ username: t("officerInvite.error.username_taken") });
      else if (problemFieldCodes(error).tenant?.includes("hall_inactive")) showToast(t("users.refusal.hall_inactive"), "error");
      else toastRefusal(t, error, t("users.create_error"));
    },
  });

  // Editing another administrator needs the caller's own code (decision 8): an email change followed by an
  // email reset would be a takeover, so every field counts.
  const secondFactor = useSecondFactor(user?.username ?? "");
  /** 换的角色办不了他手上的事(409 `officer_has_open_work`):留着这次要存的,交接对话框选了接手人再存一次。 */
  const [heldUpdate, setHeldUpdate] = useState<UpdateUserInput | null>(null);
  const update = (id: string, data: UpdateUserInput) => secondFactor.run((proof) => usersApi.update(id, data, proof));
  const updateMutation = useMutation({
    mutationFn: ({ id, data }: { id: string; data: UpdateUserInput }) => update(id, data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: userKeys.all });
      showToast(t("users.update_success") || "用户更新成功", "success");
      onClose();
    },
    onError: (error, { data }) => {
      if (responseCode(error) === "officer_has_open_work") setHeldUpdate(data);
      else toastRefusal(t, error, t("users.update_error"));
    },
  });

  /**
   * 逐字段的错误,取代三条指名了字段却只弹 toast 的校验。
   *
   * 原来是 `showToast(t("users.username_empty"), "error")` 然后 `return`。
   * 那三条**知道是哪个字段**(它们的键就叫 username / email / password),却把
   * 这个信息扔进一条会飘走的横幅里,而字段本身既没有 `aria-invalid` 也没有
   * 可读的说明,焦点还留在提交按钮上 —— 在 `BaseModal` 可滚动的正文里,出错的
   * 那一栏可能就在视野之外。
   *
   * 三个 `<input>` 一并换成 `TextField`:`Field` 已经把 `aria-invalid`、
   * 链式 `aria-describedby` 和 `role="alert"` 接好了(`Field.tsx:164-247`),
   * 手写一遍等于再造一个方言。
   */
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const formRef = useRef<HTMLFormElement>(null);
  useSubmitErrorFocus(Object.keys(fieldErrors).length > 0, formRef);

  /**
   * The role list comes from the role table, not from a restated enum.
   *
   * This select used to hard-code four options — and was missing MODERATOR,
   * the fourth copy of that omission this repo has recorded. Since 2026-09-12
   * `User.role` is validated against `perm.Role` (a role created on the
   * permissions screen can be held), so any fixed list here is wrong the
   * moment an admin creates one. Labels go through `roleLabel`, as the filter's do.
   *
   * While the list is loading (or if it fails) the current value is kept as
   * the only option so the form never shows a blank select and a save never
   * silently changes the role.
   */
  const rolesQuery = useRoles({ enabled: isOpen });
  const roleOptions =
    rolesQuery.data && rolesQuery.data.length > 0
      ? rolesQuery.data
          // SYSTEM_ADMIN 由系统建,不给分配;编辑的正是系统管理员时留着当前值。
          .filter((r) => r.name !== SYSTEM_ADMIN_ROLE_NAME || r.name === formData.role)
          .map((r) => ({ value: r.name, label: roleLabel(t, r.name, r) }))
      : [{ value: formData.role ?? "VIEWER", label: roleLabel(t, formData.role ?? "VIEWER") }];

  /**
   * 所属机构与职务(2026-10-16 起只由管理员在这里设,`PATCH /users/{id}/`;新建也可,`POST /users/`)。
   * 编辑时按账号的租户;新建时要先选了租户才出现,换租户清空已选机构,因为机构必须与账号同租户。机构取全部页、再按租户筛 ——
   * ADMIN 的机构列表跨租户,后端会拒绝别的租户的机构,这里就不让它出现在选项里。
   * 与机构页共用 `["organizations"]` 这把键,机构增删改后两边一起刷新。
   */
  const userTenant = isEditing ? user?.tenant?.id : formData.tenant;
  // 担任神祇:只列本殿的;四十二审判官不是审批站,不列。
  const actorsQuery = useQuery({
    queryKey: ["actors", getLocale(), "of-hall", userTenant],
    queryFn: async () => (await actorsApi.list({ tenant: String(userTenant) })).data.results,
    enabled: isOpen && userTenant != null,
    ...ACTOR_CACHE,
  });
  const actorOptions = [
    { value: "", label: t("users.actor_none") },
    ...(actorsQuery.data ?? [])
      .filter((a) => a.assessor_index == null)
      .map((a) => ({ value: a.id, label: a.display_name || a.name })),
  ];
  // 读到名单之前(或没读到)也显示现在担任的那一位,不显示成「不担任」。
  if (formData.actor && !actorOptions.some((o) => o.value === formData.actor)) {
    actorOptions.push({ value: formData.actor, label: user?.actor?.name ?? formData.actor });
  }
  const orgsQuery = useAllOrganizations({ enabled: isOpen && userTenant != null });
  // 新建时租户在这里选(只有选了才出现机构与职务);只有一个可选租户(非管理员)就直接选上。
  const tenantsQuery = useTenantNames({ enabled: isOpen && !isEditing });
  const tenantChoices = useMemo(() => tenantsQuery.data ?? [], [tenantsQuery.data]);
  useEffect(() => {
    if (!isEditing && tenantChoices.length === 1) {
      setFormData((f) => (f.tenant == null ? { ...f, tenant: tenantChoices[0].id } : f));
    }
  }, [isEditing, tenantChoices]);
  // 管理员没有殿就得有文明(文明管理员,只有系统管理员能任命);两样都没有的账号什么也看不到,后端同样拒绝。
  const { isSystemAdmin } = usePermissions();
  const adminWithoutHall = !isEditing && formData.role === "ADMIN" && formData.tenant == null;
  const tenantOrgs = useMemo(
    () => (orgsQuery.data ?? []).filter((o) => userTenant != null && o.tenant === userTenant),
    [orgsQuery.data, userTenant],
  );
  /**
   * 有殿的非管理员必须属于一个机构(数据范围按机构算)。缺省是殿根:`ROOT_` 开头的顶层机构;
   * 还没有根机构的殿(数据范围迁移之前)取排序最前的顶层机构。
   */
  const orgRequired = userTenant != null && !isAdminRole(formData.role);
  const defaultOrg = useMemo(() => {
    const tops = tenantOrgs.filter((o) => o.parent == null).sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0));
    return (tops.find((o) => o.code.startsWith("ROOT_")) ?? tops[0])?.id;
  }, [tenantOrgs]);
  useEffect(() => {
    if (isOpen && orgRequired && formData.organization == null && defaultOrg != null) {
      setFormData((f) => ({ ...f, organization: defaultOrg }));
    }
  }, [isOpen, orgRequired, formData.organization, defaultOrg]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    // 一次收齐,而不是逐条 return:三个都空的时候,操作员应该一次看见三条,
    // 而不是修一条、再提交、再被告知下一条。
    const next: Record<string, string> = {};
    if (!formData.username.trim()) next.username = t("users.username_empty");
    if (!formData.email?.trim()) next.email = t("users.email_empty");
    if (!isEditing && !formData.password) next.password = t("users.password_empty");
    if (orgRequired && formData.organization == null) next.organization = t("users.organization_required");
    if (adminWithoutHall && !formData.civilization) next.scope = t("users.admin_scope_required");
    setFieldErrors(next);
    if (Object.keys(next).length > 0) return;

    if (isEditing && user) {
      const updateData: UpdateUserInput = {
        email: formData.email,
        role: formData.role,
        first_name: formData.first_name,
        last_name: formData.last_name,
        // `null` 清空所属机构;后端校验机构与被编辑的账号同租户(`UserUpdateSerializer.validate_organization`)。
        organization: formData.organization ?? null,
        position: formData.position ?? "",
        actor: formData.actor ?? null,
      };
      updateMutation.mutate({ id: String(user.id), data: updateData });
    } else {
      createMutation.mutate({
        ...formData,
        position: formData.position || undefined,
        civilization: adminWithoutHall ? formData.civilization : undefined,
      });
    }
  };

  /**
   * 保存键此前是 `amber-500 fill` —— 和 `SoulEditModal` 里那一个,是同一处缺陷的
   * 两个副本。
   *
   * Tailwind 的 `amber-500` 是 `#f59e0b` = `hsl(38 92% 50%)`,而
   * `app/globals.css:322` 写的 `--color-accent` 恰好也是 `38 92% 50%` ——
   * **今天逐字节相同**,所以截图、对比度检查、人眼都看不出问题。
   *
   * 使它成为缺陷的是 `app/globals.css:334`:`--color-accent` 是**用户可在运行时
   * 配置**的。操作员一改强调色,全站主按钮跟着走,而这两个保存键留在琥珀色上 ——
   * 两个模态框的同一个动作,两种颜色,而没有任何东西会报红:调色板字面量追不上
   * token,而一个今天相等的值,没有任何断言能钉住它明天不相等。
   *
   * 换成 `Button variant="primary"`,顺带拿到手搓 `<svg className="animate-spin">`
   * 从来没有的 `aria-busy`、以及 190 个手搓按钮里 0 个有的 `active:` 反馈。
   */
  const footer = (
    <div className="flex justify-end gap-2">
      <Button
        type="button"
        variant="secondary"
        onClick={onClose}
        disabled={createMutation.isPending || updateMutation.isPending}
      >
        {t("common.cancel") || "取消"}
      </Button>
      <Button
        type="submit"
        form="user-form"
        variant="primary"
        loading={createMutation.isPending || updateMutation.isPending}
      >
        {createMutation.isPending || updateMutation.isPending
          ? (t("common.submitting") || "提交中...")
          : isEditing
            ? (t("common.save") || "保存")
            : (t("common.create") || "创建")}
      </Button>
    </div>
  );

  if (heldUpdate && user) {
    return (
      <>
        <OfficerHandoverDialog
          from={user}
          changeRole={(to) => update(String(user.id), { ...heldUpdate, handover_to: to })}
          onClose={onClose}
        />
        {secondFactor.prompt}
      </>
    );
  }

  return (
    <BaseModal
      isOpen={isOpen}
      onClose={onClose}
      title={isEditing ? (t("users.edit_user") || "编辑用户") : (t("users.create_user") || "创建用户")}
      footer={footer}
    >
      <form ref={formRef} id="user-form" onSubmit={handleSubmit} className="space-y-4">
        <TextField
          id={usernameId}
          label={t("users.username") || "用户名"}
          type="text"
          required
          autoFocus
          error={fieldErrors.username}
          value={formData.username}
          onChange={(e) => {
            setFieldErrors(({ username: _drop, ...rest }) => rest);
            setFormData({ ...formData, username: e.target.value });
          }}
          disabled={isEditing || createMutation.isPending || updateMutation.isPending}
          placeholder={t("users.username_placeholder") || "输入用户名"}
        />

        <TextField
          id={emailId}
          label={t("users.email") || "邮箱"}
          type="email"
          required
          error={fieldErrors.email}
          value={formData.email}
          onChange={(e) => {
            setFieldErrors(({ email: _drop, ...rest }) => rest);
            setFormData({ ...formData, email: e.target.value });
          }}
          disabled={createMutation.isPending || updateMutation.isPending}
          placeholder={t("users.email_placeholder") || "输入邮箱"}
        />

        {/* 密码只在创建时填:编辑不改密码(服务端会 400),要换密码走列表行的「重置密码」。 */}
        {!isEditing && (
          <TextField
            id={passwordId}
            label={t("users.password") || "密码"}
            type="password"
            required
            error={fieldErrors.password}
            value={formData.password}
            onChange={(e) => {
              setFieldErrors(({ password: _drop, ...rest }) => rest);
              setFormData({ ...formData, password: e.target.value });
            }}
            disabled={createMutation.isPending}
            placeholder={t("users.password_placeholder") || "输入密码"}
          />
        )}

        {/* 三个字段先前搬到了 `TextField`,另外三个没有 —— 于是同一张表单里
            两种标签写法(`text-2xs uppercase` 与 `text-xs`)、两套 focus 语义
            (`focus-visible:` 与 `focus:`)并排站着。补齐的是剩下三个,不是
            新的决定。`SelectField` 把四个 `<option>` 换成一个数组;`className`
            落在 `Field` 的外壳上,所以 `flex-1` 仍旧是那两栏各占一半。 */}
        <SelectField
          id={roleId}
          label={t("users.role") || "角色"}
          value={formData.role}
          onChange={(e) => setFormData({ ...formData, role: e.target.value })}
          disabled={createMutation.isPending || updateMutation.isPending || rolesQuery.isPending}
          options={roleOptions}
        />

        <div className="flex gap-3">
          <TextField
            id={firstNameId}
            className="flex-1"
            label={t("users.first_name") || "名"}
            type="text"
            value={formData.first_name}
            onChange={(e) => setFormData({ ...formData, first_name: e.target.value })}
            disabled={createMutation.isPending || updateMutation.isPending}
            placeholder={t("users.first_name_placeholder") || "名"}
          />
          <TextField
            id={lastNameId}
            className="flex-1"
            label={t("users.last_name") || "姓"}
            type="text"
            value={formData.last_name}
            onChange={(e) => setFormData({ ...formData, last_name: e.target.value })}
            disabled={createMutation.isPending || updateMutation.isPending}
            placeholder={t("users.last_name_placeholder") || "姓"}
          />
        </div>

        {!isEditing && tenantChoices.length > 1 && (
          <SelectField
            id={tenantId}
            label={t("users.tenant") || "租户"}
            value={formData.tenant != null ? String(formData.tenant) : ""}
            error={isSystemAdmin ? undefined : fieldErrors.scope}
            onChange={(e) => {
              setFieldErrors(({ scope: _drop, ...rest }) => rest);
              const next = e.target.value ? Number(e.target.value) : undefined;
              // 机构属于租户:换租户就不能留着旧租户的机构。
              setFormData({ ...formData, tenant: next, organization: undefined, actor: undefined });
            }}
            disabled={createMutation.isPending}
            options={[
              { value: "", label: t("users.tenant_pick") },
              ...tenantChoices.map((x) => ({ value: String(x.id), label: tenantLabel(t, x, locale) })),
            ]}
          />
        )}

        {adminWithoutHall && isSystemAdmin && (
          <SelectField
            label={t("halls.civilization")}
            description={t("users.admin_scope_hint")}
            value={formData.civilization ?? ""}
            error={fieldErrors.scope}
            onChange={(e) => {
              setFieldErrors(({ scope: _drop, ...rest }) => rest);
              setFormData({ ...formData, civilization: (e.target.value || undefined) as CreateUserInput["civilization"] });
            }}
            disabled={createMutation.isPending}
            options={[
              { value: "", label: t("halls.civilization_pick") },
              ...HALL_CIVILIZATIONS.map((c) => ({ value: c, label: t(`tenant.civilizations.${c}`) })),
            ]}
          />
        )}

        {(isEditing || formData.tenant != null) && (
          <>
            <TextField
              id={positionId}
              label={t("users.position")}
              type="text"
              maxLength={100}
              value={formData.position ?? ""}
              onChange={(e) => setFormData({ ...formData, position: e.target.value })}
              disabled={createMutation.isPending || updateMutation.isPending}
            />
            <SelectField
              id={actorId}
              label={t("users.actor")}
              description={t("users.actor_hint")}
              value={formData.actor ?? ""}
              onChange={(e) => setFormData({ ...formData, actor: e.target.value || null })}
              disabled={createMutation.isPending || updateMutation.isPending}
              options={actorOptions}
            />
            <OrgTreeSelect
              mode="single"
              label={t("users.organization")}
              noneLabel={orgRequired ? undefined : t("users.organization_none")}
              organizations={tenantOrgs}
              value={formData.organization ?? null}
              error={fieldErrors.organization}
              disabled={createMutation.isPending || updateMutation.isPending}
              onChange={(id) => {
                setFieldErrors(({ organization: _drop, ...rest }) => rest);
                setFormData({ ...formData, organization: id ?? undefined });
              }}
            />
          </>
        )}
      </form>
      {secondFactor.prompt}
    </BaseModal>
  );
}
