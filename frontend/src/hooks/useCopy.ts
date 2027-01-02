"use client";

import { useCallback, useEffect, useRef, useState } from "react";

export type CopyState = "idle" | "copied" | "failed";

/** How long "copied" / "failed" stays before going back to "idle". */
export const COPY_RESET_MS = 1500;

/**
 * The one place the web app writes to the clipboard (`clipboardHasOneDoor.test.ts`).
 * `copy` never rejects; it resolves to whether the text was copied, so the caller can word its toast.
 * A refusal and a missing `navigator.clipboard` (plain http) are both "failed".
 * `resetMs: null` keeps the state until the next copy or `reset()`.
 */
export function useCopy(resetMs: number | null = COPY_RESET_MS) {
  const [state, setState] = useState<CopyState>("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      clearTimeout(timer.current);
    };
  }, []);

  const reset = useCallback(() => {
    clearTimeout(timer.current);
    setState("idle");
  }, []);

  const copy = useCallback(
    async (text: string): Promise<boolean> => {
      let ok = true;
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        ok = false;
      }
      // The write may settle after the dialog closed: no state, no timer.
      if (!mounted.current) return ok;
      clearTimeout(timer.current);
      setState(ok ? "copied" : "failed");
      if (resetMs !== null) timer.current = setTimeout(() => setState("idle"), resetMs);
      return ok;
    },
    [resetMs]
  );

  return { state, copy, reset };
}
