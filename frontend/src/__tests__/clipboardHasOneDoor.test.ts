/**
 * @jest-environment node
 *
 * Only `src/hooks/useCopy.ts` writes to the clipboard: it clears its timer and reports a refusal.
 * A direct `navigator.clipboard.writeText` throws on plain http, where `clipboard` is undefined.
 */
import { WEB_SOURCES, stripComments } from "./support/webSources";

const DIRECT =
  /\.\s*clipboard\b|\[\s*["'`]clipboard["'`]|\{[^{}]*\bclipboard\b[^{}]*\}\s*=\s*(?:window\.)?navigator\b|\bexecCommand\(\s*["'`]copy/;
const DOOR = "src/hooks/useCopy.ts";

describe("the clipboard has one door", () => {
  it("the pattern sees every spelling, and not prose or a paste event", () => {
    for (const s of [
      "await navigator.clipboard.writeText(x);",
      "void navigator.clipboard?.writeText(x);",
      "navigator?.clipboard.write(items)",
      'navigator["clipboard"].writeText(x)',
      "const { clipboard } = navigator;",
      'document.execCommand("copy")',
      'const a = "image/*"; navigator.clipboard.writeText(a); /* x */',
    ])
      expect([s, DIRECT.test(stripComments(s))]).toEqual([s, true]);
    for (const s of ["// navigator.clipboard", "/* navigator.clipboard */", 'e.clipboardData.getData("text")'])
      expect([s, DIRECT.test(stripComments(s))]).toEqual([s, false]);
  });

  it("only the hook uses it", () => {
    expect(WEB_SOURCES.length).toBeGreaterThan(300);
    // Use `useCopy()` instead.
    expect(WEB_SOURCES.filter((f) => DIRECT.test(f.source)).map((f) => f.file)).toEqual([DOOR]);
  });
});
