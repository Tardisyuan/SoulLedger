/** Window event `instrumentation-client.ts` sends when a client-side navigation starts. */
export const NAVIGATION_START = "sl:navigation-start";
export type NavigationStart = CustomEvent<{ href: string; type: string }>;
