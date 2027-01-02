"use client";

import { useEffect, useLayoutEffect, useRef } from "react";
import { usePathname } from "next/navigation";

import { NAVIGATION_START, type NavigationStart } from "@/src/lib/navigationStart";
import { aimEntrance, markArrived, pageArrived, watchMarks } from "@/src/lib/slidingMark";

/** Runs `slidingMark.ts` for the whole app. Draws nothing. */
export function MarkMotion() {
  const pathname = usePathname();
  const last = useRef(pathname);
  useEffect(() => watchMarks(document.body), []);
  useEffect(() => {
    const aim = (e: Event) => aimEntrance((e as NavigationStart).detail.href);
    window.addEventListener(NAVIGATION_START, aim);
    return () => window.removeEventListener(NAVIGATION_START, aim);
  }, []);
  useLayoutEffect(() => {
    if (last.current === pathname) return;
    markArrived(last.current);
    pageArrived();
    last.current = pathname;
  }, [pathname]);
  return null;
}
