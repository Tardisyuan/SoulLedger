/**
 * The cold start: the soul app's animation (`packages/mobile-ui/src/coldStartView.tsx`, shared) in the
 * officer's colours -- INK strokes on a PAPER ground, or on the dark canvas in the system's dark (brand.ts), where
 * the soul app writes its metal. The system's scheme, not the one chosen in 我的: the native splash can only follow that.
 * Once per process; not under the OS "reduce motion" setting; a tap skips to the end.
 * The soul app's own shell (`mobile/src/coldStart.tsx`) is not imported: it reads the soul session
 * and the civilization welcome.
 */
import { useColorScheme } from "react-native";

import { OFFICER_SPLASH } from "./brand";
import { ColdStartView } from "./shared";

export { coldStart } from "./shared";

export function ColdStart({ booting }: { booting: boolean }) {
  const pair = OFFICER_SPLASH[useColorScheme() === "dark" ? "dark" : "light"];
  return <ColdStartView booting={booting} ground={pair.ground} mark={pair.mark} />;
}
