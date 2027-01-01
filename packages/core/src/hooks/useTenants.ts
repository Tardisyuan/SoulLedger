"use client";

import { useQuery } from "@tanstack/react-query";
import { tenantsApi, type Tenant } from "../api/index";
import { collectPages } from "../api/client";
import { tenantKeys } from "../query_keys";

/** Every page of `/tenants/` — a list past 20 halls used to be cut at the first page. */
function allTenants(): Promise<Tenant[]> {
  return collectPages(async (page) => (await tenantsApi.list({ page })).data);
}

/**
 * Every hall the caller may see (ADMIN: all; otherwise its own), under one key for every picker,
 * filter and name lookup. Creating, deactivating or editing a hall invalidates `tenantKeys.all`,
 * which this sits under.
 */
export function useTenantNames(options: { enabled?: boolean } = {}) {
  return useQuery({ queryKey: tenantKeys.names, queryFn: allTenants, staleTime: 10 * 60_000, gcTime: 30 * 60_000, ...options });
}

/** What each open hall the caller administers still lacks. Never served stale: it is read right after filling a gap. */
export function useHallSetupGaps(options: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: tenantKeys.setupGaps,
    queryFn: async () => (await tenantsApi.setupGaps()).data,
    staleTime: 0,
    ...options,
  });
}
