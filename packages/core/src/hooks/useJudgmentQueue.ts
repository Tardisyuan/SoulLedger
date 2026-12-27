"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

/** How long a staged verdict can be taken back before it is sent. */
export const UNDO_MS = 5000;

/** The four verdicts, as a value and not only as a type. */
export const VERDICT_CODES = ["PASSED", "FAILED", "PURGATORY", "RETRY"] as const;

export type VerdictCode = (typeof VERDICT_CODES)[number];

/**
 * A client-side undo window: `stage` holds one item and sends it when `ms` runs out, when another item is
 * staged, or when the component unmounts (the page is left); `undo` inside the window sends nothing and hands
 * the item back; `commit` sends it now. One item at a time.
 *
 * Why deferred and not "send, then reverse": `POST /judgment/{id}/conclude/` creates the disposition in the same
 * transaction as the verdict and there is no reversal endpoint, so the only honest undo is not having sent it yet.
 * The case desk (`/desk`) seals with it; the triage queue that shared it was merged into the desk on 2026-12-28.
 * `send` may change between renders; the latest one is used.
 */
export function useStagedCommit<S extends { id: string }>(send: (s: S) => void, ms: number = UNDO_MS) {
  const [staged, setStaged] = useState<S | null>(null);
  const stagedRef = useRef<S | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sendRef = useRef(send);
  useEffect(() => {
    sendRef.current = send;
  });

  const take = useCallback(() => {
    const s = stagedRef.current;
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    stagedRef.current = null;
    setStaged(null);
    return s;
  }, []);

  const commit = useCallback(() => {
    const s = take();
    if (s) sendRef.current(s);
  }, [take]);

  const stage = useCallback(
    (s: S) => {
      commit();
      stagedRef.current = s;
      setStaged(s);
      timer.current = setTimeout(commit, ms);
    },
    [commit, ms]
  );

  useEffect(() => () => commit(), [commit]);

  return useMemo(() => ({ staged, stagedRef, stage, commit, undo: take }), [staged, stage, commit, take]);
}
