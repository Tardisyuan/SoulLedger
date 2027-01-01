/**
 * iOS draws "↗" as a colour emoji unless it carries U+FE0E (text presentation); seen on the
 * officer app's 「忘记密码 ↗」 on an iOS 27 simulator (2026-10-09). Android drew it as text, so
 * only iOS showed the defect. Every such arrow in both apps' sources must be followed by ︎.
 * The same for "▪", the mark of the current step: iOS drew it as a glossy button, nearly invisible
 * in the dark theme (the waiting page, 2027-01-01). Only the quoted glyph counts; comments may name it.
 */
import fs from "fs";
import path from "path";

const ROOTS = [
  path.join(__dirname, ".."),
  path.join(__dirname, "..", "..", "..", "mobile-officer", "src"),
  path.join(__dirname, "..", "..", "..", "packages", "mobile-ui", "src"),
];
const EMOJI_CAPABLE = /↗(?!\\uFE0E|︎)|["'`]▪(?!\\uFE0E|︎)/;

function files(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === "__tests__" ? [] : files(full);
    return /\.tsx?$/.test(e.name) ? [full] : [];
  });
}

it("every ↗ and ▪ in the apps asks for text presentation", () => {
  const offenders = ROOTS.flatMap(files).flatMap((f) =>
    fs.readFileSync(f, "utf8").split("\n").flatMap((line, i) => (EMOJI_CAPABLE.test(line) ? [`${path.relative(path.join(__dirname, "..", "..", ".."), f)}:${i + 1}`] : [])),
  );
  expect(offenders).toEqual([]);
});

it("an arrow that comes from a language bundle is given text presentation by translate()", () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { translate } = require("@soulledger/mobile-ui/src/i18n") as typeof import("@soulledger/mobile-ui/src/i18n");
  for (const locale of ["zh-Hans", "en", "egy"] as const) {
    const text = translate(locale, "soul_app.scan.open_settings");
    expect(text).toContain("↗\uFE0E");
    expect(text).not.toMatch(/↗(?!\uFE0E)/);
    expect(text).not.toContain("\uFE0E\uFE0E");
  }
});
