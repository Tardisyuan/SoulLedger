/**
 * @jest-environment node
 *
 * Only `src/lib/browserStorage.ts` touches `localStorage` / `sessionStorage`. With site data blocked, naming
 * either one throws: `/login` and `TenantContext.setUser` did so with no try/catch until 2027-01-02.
 */
import { WEB_SOURCES, stripComments } from "./support/webSources";

const DIRECT = /\b(?:local|session)Storage\b/;

const ALLOWED: Record<string, string> = {
  "src/lib/browserStorage.ts": "the door",
  "lib/platform/web.ts": "the platform port: the access token and the persistent store, with its own rules",
  "app/layout.tsx": "THEME_BOOTSTRAP, an inline script that runs before any module loads",
};

describe("browser storage has one door", () => {
  it("the pattern sees every spelling, and not prose", () => {
    for (const s of [
      'localStorage.getItem("k")',
      'window.sessionStorage?.setItem("k", "v")',
      'window["localStorage"]',
      "const { sessionStorage: s } = window;",
      "read(() => localStorage)",
    ])
      expect([s, DIRECT.test(stripComments(s))]).toEqual([s, true]);
    for (const s of ["// localStorage", "/** kept in sessionStorage */", 'readStored("local", KEY)'])
      expect([s, DIRECT.test(stripComments(s))]).toEqual([s, false]);
  });

  it("only the allowed files use it, and each of them still does", () => {
    expect(WEB_SOURCES.length).toBeGreaterThan(300);
    // Use `readStored` / `writeStored` / `removeStored` / `readStoredJson` instead.
    expect(WEB_SOURCES.filter((f) => DIRECT.test(f.source)).map((f) => f.file).sort()).toEqual(Object.keys(ALLOWED).sort());
  });
});
