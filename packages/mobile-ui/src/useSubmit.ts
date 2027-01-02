/**
 * A press that sends something: one at a time.
 *
 * `run(work)` starts the work, unless this screen is still sending: then the press is dropped and `run` answers
 * undefined. What stops the second press is a ref, set in the press itself. A `busy` state alone does not: it is one
 * render behind, so two quick taps both read "not busy" and both send (the letter reply did, 2026-10).
 *
 * `busy` is for the button; `running` says which one where a list shares the hook (`run(work, row.id)`).
 * An error goes to the caller, after both are cleared. Do not call `run` inside `run` of the same hook: it is dropped.
 */
import { useCallback, useRef, useState } from "react";

export function useSubmit<K extends string = string>() {
  const sending = useRef(false);
  const [state, setState] = useState<{ key: K | null } | null>(null);
  const run = useCallback(async <T>(work: () => Promise<T>, key: K | null = null): Promise<T | undefined> => {
    if (sending.current) return undefined;
    sending.current = true;
    setState({ key });
    try {
      return await work();
    } finally {
      sending.current = false;
      setState(null);
    }
  }, []);
  return { busy: state !== null, running: state?.key ?? null, run };
}
