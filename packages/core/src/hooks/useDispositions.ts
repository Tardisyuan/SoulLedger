"use client";

import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { dispositionApi, type DispositionListParams } from "../api/index";
import { responseCode } from "../api/client";
import { notify } from "../platform/index";
import { dispositionKeys } from "../query_keys";

export function useArchiveDisposition() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, reason }: { id: string; reason: string }) => dispositionApi.archive(id, reason).then((r) => r.data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: dispositionKeys.all });
      notify("records.archive.done", "success");
    },
    onError: (err) =>
      notify(responseCode(err) === "disposition_not_served" ? "disposition.archive_not_served" : "records.archive.failed", "error"),
  });
}

export function useUnarchiveDisposition() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => dispositionApi.unarchive(id).then((r) => r.data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: dispositionKeys.all });
      notify("records.archive.unarchived", "success");
    },
    onError: () => notify("records.archive.failed", "error"),
  });
}

/**
 * One page of dispositions. Pass `section` for one of the three sections; the
 * response's `section_counts` are the totals of all three under the same
 * filters, so a section tab can show its real count while another is open.
 */
export function useDispositions(params?: DispositionListParams, enabled = true) {
  return useQuery({
    queryKey: dispositionKeys.list(params),
    queryFn: async () => {
      const res = await dispositionApi.list(params);
      return res.data;
    },
    enabled,
    staleTime: 30_000,
  });
}
