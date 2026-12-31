/**
 * @jest-environment node
 *
 * CSS 文件里的 padding / margin / gap 只用间距档(AGENTS.md §1.3)。ESLint 的 `design-system/spacing-rhythm`
 * 只看 Tailwind 类名,`.css` 里的 10 / 14 / 18 它看不见,2026-12-31 清理时攒了 49 处。
 */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

import { FRONTEND_ROOT } from "./support/globalsCssTokens";

/** RHYTHM_OK 的 px 值,加 v4 版面用到的 64 / 80。 */
const SCALE = new Set([0, 1, 2, 4, 8, 12, 16, 24, 32, 48, 64, 80]);

/** 不是间距的:把点按区域往外扩、按字形对齐。「文件 声明」→ 理由。 */
const EXEMPT: Record<string, string> = {
  "app/globals.css margin: -11px -10px": "`.toast-close`:22 px 的叉用负外边距补成 44 的点按区域",
  "src/components/layout/doors.module.css margin-left: -7px": "门名下划线居中:自身宽度的一半",
};

function cssFiles(dir: string): string[] {
  return readdirSync(path.join(FRONTEND_ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) return e.name === "node_modules" ? [] : cssFiles(rel);
    return e.name.endsWith(".css") ? [rel] : [];
  });
}

function offScale(css: string): string[] {
  const code = css.replace(/\/\*[\s\S]*?\*\//g, "");
  return [...code.matchAll(/(?<![\w-])((?:padding|margin|gap|row-gap|column-gap)[a-z-]*)\s*:\s*([^;}]+)/g)]
    .filter(([, , value]) =>
      [...value.matchAll(/(-?\d*\.?\d+)(px|rem)\b/g)].some(([, n, unit]) => !SCALE.has(Math.abs(Number(n)) * (unit === "rem" ? 16 : 1)))
    )
    .map(([, prop, value]) => `${prop}: ${value.trim()}`);
}

const files = ["app", "components", "src"].flatMap(cssFiles);
const found = files.flatMap((f) => offScale(readFileSync(path.join(FRONTEND_ROOT, f), "utf8")).map((d) => `${f} ${d}`));

test("the scan reads the stylesheets and sees an off-scale value", () => {
  expect(files).toEqual(expect.arrayContaining(["app/globals.css", "src/components/desk/desk.module.css"]));
  expect(offScale(".a { padding: 8px 10px; /* gap: 7px */ gap: 0.5rem; margin: -11px }")).toEqual(["padding: 8px 10px", "margin: -11px"]);
});

test("spacing in CSS files stays on the scale", () => {
  expect(found.filter((d) => !(d in EXEMPT))).toEqual([]);
});

test("every exemption still names a real declaration", () => {
  expect(Object.keys(EXEMPT).filter((d) => !found.includes(d))).toEqual([]);
});
