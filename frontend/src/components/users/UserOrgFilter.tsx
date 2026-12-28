"use client";

import { useState } from "react";
import { localName } from "@soulledger/core/domain/localName";
import { useAllOrganizations } from "@soulledger/core/hooks/useOrganizations";
import { useTenantNames } from "@soulledger/core/hooks/useTenants";
import { useI18n } from "@/src/contexts/I18nContext";
import { tenantLabel } from "@/src/lib/domainNames";
import { Drawer } from "@/src/components/ui/Drawer";
import { filterChipClass } from "@/src/components/ui/FilterChip";
import { cn } from "@/lib/utils";
import { OrgTreeSelect } from "@/src/components/organizations/OrgTreeSelect";

interface Props {
  value: number | null;
  onChange: (id: number | null) => void;
}

/**
 * 用户页左侧的机构树筛选(rbac-snowy 2026-10-29,对照 Snowy 用户页)。点一个机构 = 它与全部下级机构里的人
 * (服务端 `?organization=` 含下级);「全部机构」= 不筛。与机构页、用户弹层共用 `["organizations"]` 这把键。
 */
export function UserOrgFilter({ value, onChange }: Props) {
  const { t, locale } = useI18n();
  const orgs = useAllOrganizations();
  const tenants = useTenantNames();
  const tenantNames = new Map((tenants.data ?? []).map((x) => [x.id, tenantLabel(t, x, locale)]));
  return (
    <OrgTreeSelect
      mode="single"
      label={t("users.org_filter.label")}
      noneLabel={t("users.org_filter.all")}
      organizations={orgs.data ?? []}
      tenantNames={tenantNames}
      value={value}
      onChange={onChange}
    />
  );
}

/** 1440 以下的同一个筛选:筛选行里一枚签,点开是装着整棵树的抽屉。树直接摆在表格上面会占满首屏。选了就收起。 */
export function UserOrgFilterChip({ value, onChange }: Props) {
  const { t, locale } = useI18n();
  const [open, setOpen] = useState(false);
  const orgs = useAllOrganizations();
  const org = orgs.data?.find((o) => o.id === value);
  return (
    <>
      <button
        type="button"
        aria-haspopup="dialog"
        data-filter-chip=""
        onClick={() => setOpen(true)}
        className={cn(filterChipClass(value !== null), "min-[1440px]:hidden")}
      >
        {value !== null && <span aria-hidden="true">✓</span>}
        {org ? localName(org, locale) : t("users.org_filter.all")}
        <span aria-hidden="true">▾</span>
      </button>
      <Drawer isOpen={open} onClose={() => setOpen(false)} variant="layer" title={t("users.org_filter.label")}>
        <UserOrgFilter value={value} onChange={(id) => { onChange(id); setOpen(false); }} />
      </Drawer>
    </>
  );
}
