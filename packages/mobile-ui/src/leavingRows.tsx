/**
 * A row that leaves a list fades for `rowOut` (160; Design batch 68 六, the web's `useRowTransitions`) and only
 * then gives up its place: the rows under it do not move while it is still being read. Under reduce motion the
 * same fade takes 80 (`REDUCED_FADES`). A new row is not animated.
 *
 *   const shown = useLeavingRows(rows, (r) => r.id);
 *   shown.map(({ key, item, leaving }) => <RowOut key={key} leaving={leaving}>…</RowOut>)
 *
 * `null` rows (not loaded, another list) start over, and so does a list with no row in common with the last one:
 * nothing left it, it was replaced.
 */
import { useEffect, useState, type ReactNode } from "react";
import { Animated } from "react-native";

import { EASE, useReducedMotionDurations } from "./ui";

export interface ShownRow<T> {
  key: string;
  item: T;
  leaving: boolean;
}

const keysOf = (rows: readonly { key: string }[]) => JSON.stringify(rows.map((r) => r.key));

/** `now` with the rows of `before` that are gone, each after the row it stood under. */
export function withLeaving<T>(before: readonly ShownRow<T>[], now: readonly ShownRow<T>[]): ShownRow<T>[] {
  const here = new Set(now.map((r) => r.key));
  if (now.length > 0 && !before.some((r) => here.has(r.key))) return [...now];
  const out = [...now];
  before.forEach((row, i) => {
    if (here.has(row.key)) return;
    const above = i === 0 ? -1 : out.findIndex((r) => r.key === before[i - 1].key);
    out.splice(above + 1, 0, { ...row, leaving: true });
  });
  return out;
}

export function useLeavingRows<T>(rows: readonly T[] | null | undefined, keyOf: (item: T) => string): ShownRow<T>[] {
  const { rowOut } = useReducedMotionDurations();
  const now = (rows ?? []).map((item) => ({ key: keyOf(item), item, leaving: false }));
  const [held, setHeld] = useState<{ loaded: boolean; keys: string; rows: ShownRow<T>[] }>({ loaded: !!rows, keys: keysOf(now), rows: now });
  let shown = held.rows;
  // Set while rendering (React's "adjusting state when a prop changes"), on the keys only: callers filter inline,
  // so the array is new every time.
  if (held.keys !== keysOf(now) || held.loaded !== !!rows) {
    shown = rows && held.loaded ? withLeaving(held.rows, now) : now;
    setHeld({ loaded: !!rows, keys: keysOf(now), rows: shown });
  }
  const going = shown.some((r) => r.leaving);
  useEffect(() => {
    if (!going) return;
    const timer = setTimeout(() => setHeld((h) => ({ ...h, rows: h.rows.filter((r) => !r.leaving) })), rowOut);
    return () => clearTimeout(timer);
  }, [going, held.keys, rowOut]);
  // The rows still here as they are now; `held` may carry an older copy of them.
  const fresh = new Map(now.map((r) => [r.key, r]));
  return shown.map((r) => fresh.get(r.key) ?? r);
}

/** One row of `useLeavingRows`. On its way out it takes no touch and a screen reader does not find it. */
export function RowOut({ leaving, children }: { leaving: boolean; children: ReactNode }) {
  const { rowOut } = useReducedMotionDurations();
  const [opacity] = useState(() => new Animated.Value(1));
  useEffect(() => {
    if (!leaving) {
      opacity.setValue(1); // back before it was gone (an undo)
      return;
    }
    const fade = Animated.timing(opacity, { toValue: 0, duration: rowOut, easing: EASE.exit, useNativeDriver: true });
    fade.start();
    return () => fade.stop();
  }, [leaving, opacity, rowOut]);
  return (
    <Animated.View
      style={{ opacity }}
      pointerEvents={leaving ? "none" : "auto"}
      accessibilityElementsHidden={leaving}
      importantForAccessibility={leaving ? "no-hide-descendants" : "auto"}
    >
      {children}
    </Animated.View>
  );
}

/** `useLeavingRows` for one of several lists drawn in a loop, where a hook cannot be called. */
export function LeavingRows<T>({ rows, keyOf, children }: { rows: readonly T[]; keyOf: (item: T) => string; children: (shown: ShownRow<T>[]) => ReactNode }) {
  return <>{children(useLeavingRows(rows, keyOf))}</>;
}
