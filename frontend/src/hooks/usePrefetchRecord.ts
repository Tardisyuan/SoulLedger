"use client";

import { useEffect, useRef, type FocusEvent, type PointerEvent } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { judgmentApi, soulsApi } from "@soulledger/core/api";
import { judgmentKeys, soulKeys } from "@soulledger/core/query_keys";

/** 停在一行上这么久才预取:鼠标划过整张表不会一行发一次。 */
export const PREFETCH_DELAY_MS = 150;
const STALE_MS = 30_000;

/** 只认记录页的链接(`/souls/<uuid>`、`/judgment/<uuid>`),`/judgment/appeals` 之类不算。 */
const RECORD_HREF = /^\/(souls|judgment)\/([0-9a-f]{8}-[0-9a-f-]{27})(?:[?#]|$)/i;

function prefetchRecord(queryClient: QueryClient, kind: string, id: string) {
  if (kind === "souls") {
    void queryClient.prefetchQuery({ queryKey: soulKeys.detail(id), queryFn: async () => (await soulsApi.get(id)).data, staleTime: STALE_MS });
  } else {
    void queryClient.prefetchQuery({ queryKey: judgmentKeys.detail(id), queryFn: async () => (await judgmentApi.get(id)).data, staleTime: STALE_MS });
  }
}

/** 表格外框的事件:指针或焦点停在一行上,预取那一行打开后的详情。 */
export function useRowPrefetch() {
  const queryClient = useQueryClient();
  const pending = useRef<{ href: string; timer: number } | null>(null);
  const cancel = () => {
    if (pending.current) window.clearTimeout(pending.current.timer);
    pending.current = null;
  };
  useEffect(() => cancel, []);

  const over = (e: PointerEvent | FocusEvent) => {
    const row = (e.target as Element).closest("tr");
    const href = [...(row?.querySelectorAll("a[href]") ?? [])].map((a) => a.getAttribute("href") ?? "").find((h) => RECORD_HREF.test(h));
    // 同一行里换格子不重新计时。
    if (href && href === pending.current?.href) return;
    cancel();
    if (!href) return;
    const [, kind, id] = RECORD_HREF.exec(href)!;
    pending.current = { href, timer: window.setTimeout(() => prefetchRecord(queryClient, kind, id), PREFETCH_DELAY_MS) };
  };
  return { onPointerOver: over, onFocus: over, onPointerLeave: cancel, onBlur: cancel };
}

/** 审判详情页:停下来之后预取下一件与上一件。 */
export function usePrefetchNeighbours(...ids: (string | null)[]) {
  const queryClient = useQueryClient();
  const key = ids.filter(Boolean).join(",");
  useEffect(() => {
    if (!key) return;
    const timer = window.setTimeout(() => key.split(",").forEach((id) => prefetchRecord(queryClient, "judgment", id)), PREFETCH_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [key, queryClient]);
}
