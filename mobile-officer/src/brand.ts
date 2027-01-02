/**
 * The officer app's brand: the S-and-L balance mark in INK on a PAPER ground (the soul app is gold
 * on its deep brand ground -- `brand` in packages/mobile-ui/src/theme.ts). The values were v3's light ink and
 * canvas, the same two the splash in app.json and the icons (scripts/gen-officer-icons.mjs) are
 * painted with. v4 leaves the mark alone, as it does the soul app's, so they stay (2026-11-06).
 * For the cold start and the login mark only -- never a UI colour; the UI takes the hall's theme.
 * In the system's dark the cold start is ink on the dark canvas (2027-01-02, `OFFICER_SPLASH`): the paper ground
 * flashed white before a dark app. app.json's expo-splash-screen holds the same pair (coldStart.test.tsx).
 */
import { splash, themeFor } from "./shared";

export const OFFICER_BRAND = { mark: "#181A17", ground: "#EFEFEB" } as const;

export const OFFICER_SPLASH = { light: OFFICER_BRAND, dark: { mark: themeFor(null, "dark").ink, ground: splash.dark.ground } } as const;
