/**
 * 文明色只在名单上 —— 两个 App 的那一份(Design 第四十八批第三节;网页那份是 frontend/src/__tests__/civInkWhitelist.test.ts,
 * 同一句规则):文明色只用在顶线、印、行程脊、焦点环四处;例外是选文明的卡片与「一条系列一个文明」的图(App 里今天都没有)。
 *
 * App 里的文明色是主题的四个槽:`plaque`(v4 civT)、`plaqueFill`(v4 solid)、`glow`,以及第四十九批加进来的 `metal`
 * (只放行行程脊的当前点:「此生」里「你现在在这里」那一个金属色环;用在文字上就红)。扫 "mobile"、"mobile-officer" 与 packages/mobile-ui 的 src
 * (注释先剥掉;theme.ts / theme.generated.ts 定义这些槽，不算;两个 App 共用的文件在 packages/mobile-ui/src):
 *   `x.plaque` / `x?.glow` / `useTheme().plaqueFill` / `x["metal"]`,以及从主题解构出来的 `const { glow } = useTheme()`。
 * 记「文件 :: 槽」→ 次数。结果必须**等于**名单:名单外多一处就红;名单上的一处改掉了也红，直到从名单删掉 —— 名单只会变短。
 * 名单每一格是一个数组，逐处写明属于哪一类，数组长度就是次数。
 *
 * 两条 App 专属的放行(第四十八批):
 *   GLOW_TOP_HEAD   页头晕光 GlowTop,归入「印」;只铺页头，浓度不超过网页页头晕光(下面另有一条核对 --glowA)。
 *   TOPLINE_LOADER  画在页头顶线位置的加载线，算顶线。其余加载条一律用墨。
 * 第四十九批:原来三处 PENDING 按「画的是什么」归类 —— 锁屏的记号算印、进度条算行程脊(civT,系统深 / 浅底上不足 3:1 退墨)、
 * 标签底用系统底色;欢迎层大徽记算印(仅欢迎层，别处徽记仍按空态用墨);「你现在在这里」的点是 SPINE_HERE(metal),上方小字改墨。
 *
 * 变异(主会话验):把 chrome.tsx 底栏当前短线的 `t.ink` 改回 `t.plaque` → 「恰好是名单上的这些」红(chrome.tsx :: plaque 变 2);
 * 把 life.tsx 的 `<OutlineSeal … color={t.plaque}` 改成 `t.ink` → 同一条红(life.tsx :: plaque 变 2);
 * 把 emblems.tsx 的 GLOW_ALPHA.light 改回 0.24 → 「不超过网页」那条红。
 * 第四十九批:把 life.tsx「你现在在这里」小字的 `t.ink` 改回 `t.metal` → 「恰好是名单上的这些」(life.tsx :: metal 变 2)与
 * 「metal 只在当前点」两条红;把 ui.tsx Loading 的 `<Hero … stroke={t.inkSubtle}` 改成 `t.plaque` → 「全色徽记只在欢迎层」红;
 * 把 liveProgress.ts liveTint 的 `>= 3` 改成 `>= 30` → liveActivity.test 的「liveTint: markLight;markDark;barLight;barDark」那条红(进度条全变墨)。
 * 第五十一批:锁屏卡片换成四家共用的中性卡(底 / 字 / 未走段 / 标签底随系统深浅),只有记号(seal)与已走段(civT)带文明色。
 * 把 plugins/liveActivity.js CARD.light.tag 改成 `#6D4286`(欧洲 civT,2026-11-15 前是 #885A94)→ 「锁屏卡片的中性常量」那条红。
 * 第五十二批 E1:路走完时进度条整条 civT(不再画淡红 #F2849B);坏结局只有标签的字用 CARD.neg(浅 #A81E3C / 深 #F2849B)。
 */
import { readFileSync, readdirSync } from "fs";
import path from "path";

import { TEXTURE_ALPHA } from "@soulledger/mobile-ui/src/civHead";
import { GLOW_ALPHA, STAGE_MOTIF_OPACITY } from "@soulledger/mobile-ui/src/emblems";
import { seal, themeOf } from "@soulledger/mobile-ui/src/theme";

/* eslint-disable @typescript-eslint/no-require-imports */
const LIVE_CARD: Record<"light" | "dark", Record<string, string>> = require("../../plugins/liveActivity").CARD;
/* eslint-enable @typescript-eslint/no-require-imports */

const REPO = path.join(__dirname, "..", "..", "..");
const DIRS = [path.join("mobile", "src"), path.join("mobile-officer", "src"), path.join("packages", "mobile-ui", "src")];

type Kind = "TOPLINE" | "TOPLINE_RUN" | "SEAL" | "SPINE" | "SPINE_HERE" | "FOCUS" | "GLOW_TOP_HEAD" | "TOPLINE_LOADER";

/** 「文件 :: 槽」→ 每一处的类(数组长度 = 次数)。 */
const ALLOWED: Record<string, Kind[]> = {
  // 顶线四形(两个 App 页头都用它)。
  // …and its one run on a refresh of what is on screen (第五十八批 M8): it takes the top line, so it keeps the colour (A9).
  "packages/mobile-ui/src/civHead.tsx :: plaque": ["TOPLINE", "TOPLINE_RUN"],
  // 输入框的焦点环随文明,与网页一致(第六十八批 三)。
  "packages/mobile-ui/src/ui.tsx :: plaque": ["FOCUS"],
  // 灵魂端页头:晕光 + 殿印(38)。
  "mobile/src/chrome.tsx :: glow": ["GLOW_TOP_HEAD"],
  "mobile/src/chrome.tsx :: plaque": ["SEAL"],
  // 「此生」:页头晕光;大印，行程上「已走过」的点与线。
  "mobile/src/screens/life.tsx :: glow": ["GLOW_TOP_HEAD"],
  "mobile/src/screens/life.tsx :: plaque": ["SEAL", "SPINE", "SPINE"],
  // 「此生」行程脊的当前点:全图唯一的金属色环(第四十九批 B3)。上方小字是墨，不是 metal。
  "mobile/src/screens/life.tsx :: metal": ["SPINE_HERE"],
  // 官员端:页头晕光;页头顶线位置的加载线。
  "mobile-officer/src/kit.tsx :: glow": ["GLOW_TOP_HEAD"],
  "mobile-officer/src/kit.tsx :: plaque": ["TOPLINE_LOADER"],
  // 锁屏实时进度卡(第五十一批,liveTint):只放行两样 —— 记号是印，取各家 `seal`(theme.ts 的导出，不是槽，扫描不数它);
  // 进度条已走段是行程脊,civT(卡片底上不足 3:1 退墨)。卡片底、字、未走段、标签底是中性常量(plugins/liveActivity.js 的 CARD),
  // 下面「锁屏卡片的中性常量不是任何一家的文明色」核对它们。
  "mobile/src/liveProgress.ts :: plaque": ["SPINE"],
  // 欢迎层大徽记(96,第四十九批 B2):算印 —— 仅欢迎层;别处的徽记仍按空态规则用墨(下面「全色徽记只在欢迎层」)。
  "mobile/src/welcome.tsx :: plaque": ["SEAL"],
};

const SLOTS = ["plaque", "plaqueFill", "glow", "metal"] as const;

const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

/** 一份源码里四个槽各出现几次。`styles.plaque` 这类样式名不算。 */
function slotUses(code: string): Record<string, number> {
  const src = strip(code);
  const n: Record<string, number> = {};
  const add = (k: string) => (n[k] = (n[k] ?? 0) + 1);
  for (const m of src.matchAll(/(?:(?<![\w$])(?!styles\.)[A-Za-z_$][\w$]*|\))\??(?:\.(plaqueFill|plaque|glow|metal)(?![\w$])|\[["'`](plaqueFill|plaque|glow|metal)["'`]\])/g))
    add(m[1] ?? m[2]);
  for (const m of src.matchAll(/\{([^{}]*)\}\s*=\s*(?:useTheme\(\)|(?:theme|t)\b)/g))
    for (const part of m[1].split(",")) {
      const key = part.trim().split(/[\s:=]/)[0];
      if ((SLOTS as readonly string[]).includes(key)) add(key);
    }
  return n;
}

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === "__tests__" || e.name === "node_modules" ? [] : files(full);
    return /\.tsx?$/.test(e.name) ? [full] : [];
  });
}

const SOURCES = DIRS.flatMap((d) => files(path.join(REPO, d)))
  .map((f) => ({ rel: path.relative(REPO, f).split(path.sep).join("/"), code: readFileSync(f, "utf8") }))
  .filter((s) => !/\/theme(\.generated)?\.ts$/.test(s.rel));

const found: Record<string, number> = {};
for (const { rel, code } of SOURCES) for (const [slot, n] of Object.entries(slotUses(code))) found[`${rel} :: ${slot}`] = n;

describe("App 的文明色只在名单上(Design 第四十八批第三节)", () => {
  it("扫到了两个 App 的源码(空扫描会让一切放行)", () => {
    expect(SOURCES.length).toBeGreaterThan(80);
    expect(SOURCES.map((s) => s.rel)).toEqual(expect.arrayContaining(["mobile/src/chrome.tsx", "mobile/src/screens/life.tsx", "mobile-officer/src/kit.tsx", "mobile-officer/src/screens/swipe.tsx"]));
  });

  it("用到 plaque / plaqueFill / glow / metal 的位置恰好是名单上的这些", () => {
    // 多出来的:改成墨(t.ink;实心按钮的字用 t.s0,同 ui.tsx 的主按钮),或者它确实是四处之一 / 两条 App 放行，写进名单并注明类。
    // 少了的:那一处已经不用文明色，把它从名单里删掉。
    const want = Object.fromEntries(Object.entries(ALLOWED).map(([k, kinds]) => [k, kinds.length]));
    expect(found).toEqual(want);
  });

  it("metal 只在行程脊的当前点:一处，是「此生」路线上 here 那一点的环色，不上文字", () => {
    const lines = SOURCES.flatMap(({ rel, code }) => strip(code).split("\n").filter((l) => /\.metal(?![\w$])|\[["'`]metal["'`]\]/.test(l)).map((l) => `${rel} :: ${l.trim()}`));
    expect(lines).toEqual(['mobile/src/screens/life.tsx :: const mark = kind === "walked" ? t.plaque : kind === "here" ? (end ? t.neg : t.metal) : end ? t.neg : t.inkMuted;']);
    // 那个 `mark` 只给点的边框:不进任何 color。
    const life = strip(SOURCES.find((s) => s.rel === "mobile/src/screens/life.tsx")!.code);
    expect(life).not.toMatch(/color:\s*[^,}]*\bmark\b/);
    expect(life).toMatch(/borderColor: mark/);
  });

  it("全色徽记只在欢迎层:别处 <Hero> 的 stroke 不取文明色(空态规则：墨)", () => {
    const heroes = SOURCES.flatMap(({ rel, code }) => [...strip(code).matchAll(/<Hero\b[^>]*?stroke=\{([^}]+)\}/g)].map((m) => ({ rel, stroke: m[1].trim() })));
    expect(heroes.length).toBeGreaterThan(0);
    // 第六十二批: the welcome no longer draws a <Hero>; its emblem is the stamped seal. No <Hero> anywhere takes a
    // civilization colour now. 第六十三批 三 d: the welcome's seal is the 本世 header seal's colour, `plaque` (civT) —
    // it shrinks into that seal, so it must not change colour on the way — and no longer the `seal` token.
    expect(heroes.filter((h) => /\.(plaqueFill|plaque|glow|metal)\b/.test(h.stroke)).map((h) => `${h.rel} :: ${h.stroke}`)).toEqual([]);
    const welcome = strip(SOURCES.find((s) => s.rel === "mobile/src/welcome.tsx")!.code);
    expect(welcome).toMatch(/const color = to\.plaque;/);
    expect(welcome).not.toMatch(/\bseal\[/);
    const header = strip(SOURCES.find((s) => s.rel === "mobile/src/chrome.tsx")!.code);
    expect(header).toMatch(/<OutlineSeal\b[^>]*color=\{[^}]*\.plaque\}/);
  });

  it("plaqueFill(实心的文明色底)一处都没有了:实心按钮一律墨底", () => {
    expect(Object.keys(found).filter((k) => k.endsWith(":: plaqueFill"))).toEqual([]);
  });

  it("GlowTop 只在页头:每一处都画在 PlaqueFrame / 「此生」身份带 / 官员端身份带里", () => {
    const glowTops = SOURCES.flatMap(({ rel, code }) => [...strip(code).matchAll(/<GlowTop\b[^>]*testID=\{?[`"]([^`"]+)[`"]/g)].map((m) => `${rel} :: ${m[1]}`));
    expect(glowTops.sort()).toEqual(["mobile-officer/src/kit.tsx :: identity-band-glow", "mobile/src/chrome.tsx :: ${testID}-glow", "mobile/src/screens/life.tsx :: band-glow"]);
  });

  it("页头晕光不超过网页的页头晕光(globals.css 的 --glowA:深 / .light)", () => {
    const css = strip(readFileSync(path.join(REPO, "frontend", "app", "globals.css"), "utf8"));
    const dark = Number(/:root\s*\{[^}]*--glowA:\s*([\d.]+)/.exec(css)?.[1]);
    const light = Number(/\.light\s*\{[^}]*--glowA:\s*([\d.]+)/.exec(css)?.[1]);
    expect([dark, light].every((v) => v > 0)).toBe(true);
    expect(GLOW_ALPHA.dark).toBeLessThanOrEqual(dark);
    expect(GLOW_ALPHA.light).toBeLessThanOrEqual(light);
  });

  it("「此生」当前段的纹样(A7)与纸纹同浓度", () => {
    expect(STAGE_MOTIF_OPACITY).toEqual(TEXTURE_ALPHA);
  });

  it("锁屏卡片的中性常量不是任何一家的文明色(第五十一批:卡片底、字、未走段、标签底四家共用)", () => {
    // 四家各自的文明色:四个槽 + 印，深浅两套。neutral 不是文明(它的 civT 就是次字 #54575C / #B4B6BA),不算。
    const civColours = new Set<string>();
    for (const civ of ["cn", "eu", "eg", "gr"] as const)
      for (const scheme of ["light", "dark"] as const) {
        const t = themeOf(civ, scheme);
        for (const slot of SLOTS) civColours.add(String(t[slot]).toUpperCase());
        civColours.add(seal[civ][scheme].toUpperCase());
      }
    expect(civColours.size).toBeGreaterThan(20);
    // CARD.*.ground 与 liveProgress.ts 的 LOCK_GROUND 相等,由 liveActivity.test 核对。
    const neutrals = (["light", "dark"] as const).flatMap((scheme) =>
      Object.entries(LIVE_CARD[scheme]).map(([k, hex]) => `CARD.${scheme}.${k} ${hex.toUpperCase()}`)
    );
    // 第五十二批 E1:多一格 neg —— 结束的路(湮灭、永罚)只有标签的字用它，进度条仍是 civT。它是主题的 --neg,不是文明色。
    expect(neutrals).toHaveLength(12);
    expect(neutrals.filter((n) => civColours.has(n.split(" ")[1]))).toEqual([]);
    for (const scheme of ["light", "dark"] as const) expect(LIVE_CARD[scheme].neg.toUpperCase()).toBe(themeOf("neutral", scheme).neg.toUpperCase());
  });
});

describe("扫描抓得到它要抓的写法", () => {
  it("属性、可选链、调用结果、方括号、从主题解构都数;样式名、注释、别的对象的解构不数", () => {
    const code = `
      // t.plaque 在注释里
      /* theme.glow */
      const a = t.plaque;
      const b = theme?.plaqueFill;
      const c = useTheme().glow;
      const d = t["plaque"];
      const f = t.metal;
      const { glow, ink } = useTheme();
      const { plaqueFill: fill } = t;
      const s = styles.plaque;
      const { content, glow: tint } = latest.current;
      const e = t.plaqueText;`;
    expect(slotUses(code)).toEqual({ plaque: 2, plaqueFill: 2, glow: 2, metal: 1 });
  });
});
