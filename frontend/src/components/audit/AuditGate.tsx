"use client";

import { usePermissions } from "@/src/hooks/usePermissions";
import { PermissionDenied } from "@/src/components/rbac/PermissionDenied";
import { PermissionsPending } from "@/src/components/rbac/RequirePermission";

/**
 * What the four audit pages show without `audit.read`: the same 403 as every other page, with a way back (2026-12-28;
 * it used to be an empty state of its own). Each page's default export still asks the codename itself,
 * `if (!canReadAudit) return <AuditRefusal />`: `backend/tests/test_page_gates_match_the_backend.py` reads that early
 * return from the default export, and the content below it then runs only for a reader who holds the code, so it needs
 * no `enabled: canReadAudit` of its own. Until the permissions have loaded it is the pending state, not a refusal.
 */
export function AuditRefusal() {
  const { permissionsReady } = usePermissions();
  return permissionsReady === false ? <PermissionsPending /> : <PermissionDenied permission="audit.read" />;
}
