import { useQueries } from "@tanstack/react-query";
import { workflowApi } from "@soulledger/core/api";

/**
 * Which case types a new flow or template may be made for. The server says (`GET /workflows/case-types/`): one it took
 * off the shelf (`SUSPENDED_CASE_TYPES`, backend/apps/workflow/templates.py) is not in its answer, and that set is the
 * only place to change. Until the answer is in — or when the reader may not ask — everything counts as offered.
 */
export function useOfferedCaseTypes(civilizations: readonly string[], enabled = true) {
  const answers = useQueries({
    queries: civilizations.map((civilization) => ({
      queryKey: ["workflows", "case-types", civilization],
      queryFn: async () => (await workflowApi.caseTypes({ civilization })).data,
      enabled,
      staleTime: Infinity,
      retry: false,
    })),
  });
  return (civilization: string, caseType: string): boolean => {
    const rows = answers[civilizations.indexOf(civilization)]?.data;
    return !rows || rows.some((row) => row.value === caseType);
  };
}
