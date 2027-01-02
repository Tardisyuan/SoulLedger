"use client";

import { useEffect, useRef } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import NProgress from "nprogress";
import { NAVIGATION_START, type NavigationStart } from "@/src/lib/navigationStart";

/**
 * The line at the top while the next page is on its way.
 *
 * There are no `loading.tsx` files (removed 2027-01-02): the page on screen stays until the next one is ready, where it
 * used to be swapped for a placeholder that React then held for 300 ms, blank, even when the page was already there. So
 * this line is the only sign that a slow navigation is under way.
 *
 * It starts from Next's own "navigation started" call (`instrumentation-client.ts`), which covers links, `router.push`
 * and back / forward. It cannot start from `history.pushState` any more: without a placeholder to show, Next changes
 * the address only once the new page is on screen. The pathname / query effect below ends it.
 *
 * WHAT DOES NOT START IT (审计 2026-11-26 B1). Only that effect ends the line, so a navigation that stays on the page
 * on screen (the same address, a hash) must not start one. A query-only `replace` is a filter or the case desk's J / K,
 * which already answer on screen. And it waits {@link ROUTE_PROGRESS_DELAY_MS}, so a quick page never flashes it.
 */
export const ROUTE_PROGRESS_DELAY_MS = 150;

export function RouteProgress() {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const pending = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** The route last put on screen. */
  const shown = useRef({ pathname: "", search: "" });

  useEffect(() => {
    NProgress.configure({ showSpinner: false, trickleSpeed: 120, minimum: 0.15 });

    function stop() {
      clearTimeout(pending.current);
      pending.current = undefined;
      NProgress.done();
    }
    function onStart(e: Event) {
      const { href, type } = (e as NavigationStart).detail;
      const to = new URL(href, window.location.href);
      const leaves = to.pathname !== shown.current.pathname || (type !== "replace" && to.search !== shown.current.search);
      // Back to the page still on screen while another was on its way: nothing will change, so nothing else ends it.
      if (!leaves) stop();
      else pending.current ??= setTimeout(() => NProgress.start(), ROUTE_PROGRESS_DELAY_MS);
    }
    window.addEventListener(NAVIGATION_START, onStart);
    return () => {
      window.removeEventListener(NAVIGATION_START, onStart);
      stop();
    };
  }, []);

  // The route is on screen; stop — and cancel a line still waiting out its delay.
  // Depends on the query string too, because a push may change only the query.
  useEffect(() => {
    clearTimeout(pending.current);
    pending.current = undefined;
    shown.current = { pathname: window.location.pathname, search: window.location.search };
    NProgress.done();
  }, [pathname, searchParams]);

  return null;
}
