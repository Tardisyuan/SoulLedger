import { flushSync } from "react-dom";
import { prefersReducedMotion } from "@/lib/motion";

/** The demo's home page swaps whole views without a route (home, 工程视角, the soul's phone): cross-faded by the browser,
 * like the change of underworld (`TenantContext`, globals.css `::view-transition-*`). Elsewhere it just swaps. */
export function swapView(update: () => void) {
  if (typeof document.startViewTransition !== "function" || prefersReducedMotion()) return update();
  document.startViewTransition(() => flushSync(update));
}
