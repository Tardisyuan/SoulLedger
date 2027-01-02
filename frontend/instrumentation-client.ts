/**
 * Client-side Sentry. **This file exists because the old one did nothing, and
 * it loads Sentry dynamically because the obvious version of the fix made
 * every build pay for it.**
 *
 * WHY THE OLD ONE DID NOTHING. `sentry.client.config.ts` was the convention up
 * to Next 14 and the SDK still documents it, with one caveat this project sits
 * squarely inside: Next 16 builds with Turbopack by default, and
 * @sentry/nextjs's own build code says in as many words that under Turbopack
 * `sentry.client.config.ts` will no longer work. Measured 2026-09-01 on a
 * production build with `SENTRY_DSN` set — `withSentryConfig` demonstrably
 * applied (the exported config grows `serverExternalPackages` and `webpack`):
 *
 *   files under .next containing `Sentry.init`        0
 *   client chunks mentioning sentry (of 130)          0
 *   server chunks mentioning sentry                   0
 *
 * So the dependency, the DSN plumbing in next.config.js and three config files
 * were all in place, and no error has ever been reported from a browser.
 *
 * WHY EVERY USE IS BEHIND THE DSN, AND THE IMPORT IS NOT DYNAMIC.
 * `instrumentation-client.ts` is a Next file convention: Next bundles it on
 * every build, whether or not `withSentryConfig` wrapped anything. With the SDK
 * called unconditionally, **143 KB gzipped** of it sat in the root bundle of
 * builds with no DSN — dev builds, and any deployment that never configured
 * Sentry (measured 2026-10-30 on a33e461f; perf A2). An `import()` would fix
 * that and open a window at start-up in which an error is not reported — not
 * accepted (user decision 2026-10-30).
 *
 * So the import stays static and every use sits behind
 * `process.env.NEXT_PUBLIC_SENTRY_DSN`, written out at each use: next.config.js
 * always defines that variable (empty when unset), so Next inlines it as a
 * literal, the condition folds to a constant, and — `@sentry/nextjs` declares
 * `sideEffects: false` — a DSN-less build drops the SDK entirely. With a DSN
 * the code is exactly what it was. A `require()` in a ternary was tried first
 * and is worse: the variable was not inlined (it was undefined at build time,
 * and Next only inlines what is defined), and `require` pulled the CommonJS
 * build, 374 KB gz into the root bundle (measured, same day).
 *
 * REPLAY IS LOADED LAZILY on top of that. It was in the synchronous
 * `integrations` array while `replaysSessionSampleRate` is 0.1, so nine
 * sessions in ten downloaded the heaviest part of the SDK and recorded
 * nothing. `lazyLoadIntegration` fetches it from Sentry's CDN on demand —
 * which is a network call this app, an internal console, may not be able to
 * make. Hence the `.catch`: failing to load replay must not take error
 * reporting down with it, and it is logged rather than toasted because no
 * operator can act on it.
 */
import * as Sentry from "@sentry/nextjs";
import { NAVIGATION_START } from "@/src/lib/navigationStart";

if (process.env.NEXT_PUBLIC_SENTRY_DSN) {
  Sentry.init({
    dsn: process.env.NEXT_PUBLIC_SENTRY_DSN,
    tracesSampleRate: 0.2,
    debug: false,
    replaysOnErrorSampleRate: 1.0,
    replaysSessionSampleRate: 0.1,
  });

  Sentry.lazyLoadIntegration("replayIntegration")
    .then((replayIntegration) => {
      Sentry.addIntegration(
        replayIntegration({ maskAllText: true, blockAllMedia: true })
      );
    })
    .catch((err) => {
      console.warn("[sentry] replay did not load; errors still report", err);
    });
}

/**
 * Next calls this as a navigation starts, before the new page is ready and before the address changes: the only such
 * moment the App Router offers. `RouteProgress` lights its bar from it; Sentry opens its navigation span (without it,
 * every route change after login is invisible to tracing).
 */
export function onRouterTransitionStart(...args: Parameters<typeof Sentry.captureRouterTransitionStart>) {
  window.dispatchEvent(new CustomEvent(NAVIGATION_START, { detail: { href: args[0], type: args[1] } }));
  if (process.env.NEXT_PUBLIC_SENTRY_DSN) Sentry.captureRouterTransitionStart(...args);
}
