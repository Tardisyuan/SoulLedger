/**
 * @jest-environment node
 *
 * 守卫的守卫:packages/mobile-ui/eslint.design-guard.config.js 的三条规则(字号 / 十六进制颜色 / 间距)与三份遗留基线
 * (mobile、mobile-officer、packages/mobile-ui 各一份 eslint.design-guard-baseline.json)。网页的同一份是
 * frontend/src/__tests__/designGuardContract.test.ts,这里照它的形状写:
 *   - 驱动**真正的 ESLint**(子进程,读各包自己的 eslint.config.js)去 lint 一段故意违规的代码,三条规则都必须报 error;
 *     规则被删、降成 warn、某个包没挂上 —— 这里红。一段合规代码与一个测试文件路径必须一条都不报(反对照)。
 *   - 基线只能记**遗留**:每个键都是 git 已跟踪、仍然存在的文件,额度是正整数。文件删掉后 ESLint 不会再 lint 它,
 *     那条额度就静默留着,直到有人新建同名文件凭空继承 —— 规则自己发现不了这件事,只有这里能。
 *   额度与实况不符(多了或少了)由规则自己报红,`npm run lint` 就会红,不在这里重复。
 */
import { execFileSync } from "child_process";
import { existsSync, readFileSync } from "fs";
import path from "path";

const REPO = path.join(__dirname, "..", "..", "..");
const PACKAGES = ["mobile", "mobile-officer", path.join("packages", "mobile-ui")];
const BASELINE_FILE = "eslint.design-guard-baseline.json";
const GUARD = path.join(REPO, "packages", "mobile-ui", "eslint.design-guard.config.js");
const RULES = ["design-system/font-size", "design-system/no-hex-colour", "design-system/spacing-scale"];

type Msg = { ruleId: string | null; severity: number; fatal?: boolean; message: string };

// 子进程:flat config 由 ESLint 动态 import,在 jest 的 CJS 运行时里会抛。非零退出(配置崩了,ESLint 退出码 2)
// 时 execFileSync 抛异常,所以「配置没跑起来」在这里也是红的。
const RUNNER = `
(async () => {
  const { ESLint } = require("eslint");
  const e = new ESLint({ cwd: process.cwd() });
  const out = [];
  for (const [code, filePath] of JSON.parse(process.argv[1])) out.push((await e.lintText(code, { filePath }))[0].messages);
  process.stdout.write(JSON.stringify(out));
})();
`;
function lint(pkg: string, cases: [string, string][]): Msg[][] {
  const raw = execFileSync(process.execPath, ["-e", RUNNER, JSON.stringify(cases)], {
    cwd: path.join(REPO, pkg),
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
  });
  const all: Msg[][] = JSON.parse(raw);
  for (const msgs of all) {
    const fatal = msgs.find((m) => m.fatal);
    if (fatal) throw new Error(`probe failed to parse: ${fatal.message}`);
  }
  return all;
}

const OFFENDING = 'export const s = { a: { fontSize: 13, color: "#abcdef", marginTop: 5 } };\n';
// 刻度上的间距(含 0 与负外边距)、具名颜色、从 TYPE 展开的字号:全都放行。
const CLEAN = 'import { TYPE } from "@soulledger/mobile-ui/src/ui";\nexport const s = { a: { ...TYPE.body, padding: 8, margin: -16, gap: 0, rowGap: 48, color: "red" } };\n';
// 新文件:不在任何一份基线里,额度 0。
const PROBE = "src/__design_guard_probe__.tsx";

describe.each(PACKAGES)("%s 的设计系统守卫", (pkg) => {
  let offending: Msg[];
  let clean: Msg[];
  let inTest: Msg[];
  beforeAll(() => {
    [offending, clean, inTest] = lint(pkg, [
      [OFFENDING, PROBE],
      [CLEAN, PROBE],
      [OFFENDING, "src/__tests__/__design_guard_probe__.test.tsx"],
    ]);
  }, 60_000);

  it.each(RULES)("%s 抓得住,而且是 error", (rule) => {
    const hits = offending.filter((m) => m.ruleId === rule);
    expect(hits.length).toBe(1);
    expect(hits[0].severity).toBe(2);
  });

  it("放行刻度上的值(否则规则只会被整条删掉)", () => {
    expect(clean.filter((m) => m.ruleId?.startsWith("design-system/"))).toEqual([]);
  });

  it("不管测试文件(反对照:没有这一条,一个对任何路径都报错的配置也能让上面全绿)", () => {
    expect(inTest.filter((m) => m.ruleId?.startsWith("design-system/"))).toEqual([]);
  });

  describe("LEGACY 基线", () => {
    const root = path.join(REPO, pkg);
    const baseline: Record<string, Record<string, number>> = JSON.parse(readFileSync(path.join(root, BASELINE_FILE), "utf8"));
    const tracked = new Set(
      execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8" }).split("\n").filter(Boolean),
    );

    it("eslint.config.js 挂的就是这份守卫,守卫读的就是这份基线", () => {
      expect(readFileSync(path.join(root, "eslint.config.js"), "utf8")).toMatch(/\.\.\.designGuard\(__dirname\)/);
      expect(readFileSync(GUARD, "utf8")).toContain(`"${BASELINE_FILE}"`);
    });

    // 2026-12-28 起三份基线都是空的(`it.each([])` 会抛,所以写成一条)。
    it("每个键仍然存在,而且是 git 已跟踪的遗留文件", () => {
      expect(Object.keys(baseline).filter((rel) => !existsSync(path.join(root, rel)) || !tracked.has(rel))).toEqual([]);
    });

    it("额度都是正整数,键只有 font / hex / space", () => {
      for (const [rel, budgets] of Object.entries(baseline)) {
        for (const [key, n] of Object.entries(budgets)) {
          expect({ rel, key, ok: ["font", "hex", "space"].includes(key) && Number.isInteger(n) && n > 0 }).toEqual({ rel, key, ok: true });
        }
      }
    });
  });
});
