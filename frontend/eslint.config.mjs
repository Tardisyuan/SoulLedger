import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import tsPlugin from "@typescript-eslint/eslint-plugin";
import eslintParser from "@typescript-eslint/parser";
import reactHooks from "eslint-plugin-react-hooks";
import jsxA11y from "eslint-plugin-jsx-a11y";

// ─────────────────────────────────────────────────────────────────────────────
// Stage 11 · 设计系统守卫
//
// 第一波把八档字号、方角、四线宽写进了 tailwind.config.js。但 `theme.extend`
// 只能新增或覆盖,不能删除:`text-sm` 仍然解析,`p-5` 仍然解析,`rounded-lg`
// 仍然解析(只是解析成 0)。设计稿里的六档间距、八档字号、两种圆角全都是
// **限制**,而限制在 Tailwind 里没有表达方式 —— 只能由 lint 施加。
//
// 为什么是 `error` 而不是 `warn`:
//   写下这条时,`npm run lint` 还是裸 `eslint .`,没有 `--max-warnings`,而 ESLint
//   在只有 warning 时退出码是 0 —— 一条 warn 级规则在这个仓库里因此等于零:CI 照常
//   变绿,没有人会去读那几百行黄字。仓库里已经有一整条记录讲「验证机制会静默失效,
//   失败模式是沉默」;把新守卫设成 warn 就是主动再造一个。
//
//   2026-09-05 那个不对称关掉了(见下面 `--max-warnings 0` 那段),`package.json` 的
//   `lint` 现在是 `eslint . --max-warnings 0`。**但结论不跟着变**:退出码不再是
//   理由,而「几百行黄字没人读」仍然是。理由被推翻时要连结论一起重估一次,
//   这里重估过了,结论保留。
//
//   迁移期的出路因此不是降级,而是**基线**:LEGACY 记下每个文件当前的违规
//   条数,超出即报红,低于也报红(基线过期同样是静默失效的一种)。新文件没有
//   条目,额度为 0,第一处违规就红。第三波每迁移一个文件,顺手把数字改小或
//   删掉整行 —— 这是机械操作,且无法被悄悄绕过。
// ─────────────────────────────────────────────────────────────────────────────

// `fileURLToPath(import.meta.url)`, NOT `import.meta.dirname`.
//
// `import.meta.dirname` landed in Node 20.11. On anything older it is
// `undefined`, so `rel()` calls `path.relative(undefined, file)` and every rule
// throws `ERR_INVALID_ARG_TYPE` before it examines a single line. ESLint reports
// that as **exit code 2** — a fatal config error, not the exit 1 a violation
// produces — and `eslint … | tail; echo $?` collapses 2, 1 and 0 into the same
// 0. So on an older Node this whole file silently stops being a check while
// reading, through a pipe, exactly like a clean pass.
//
// This was not hypothetical: it was written and verified under Node 22, and the
// first run under this machine's default shell (v18.20.8) crashed on the first
// file. `fileURLToPath` has been stable since Node 10 and costs one import.
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const rel = (f) => path.relative(ROOT, f).split(path.sep).join("/");

// ── LEGACY 基线 ──────────────────────────────────────────────────────────────
// 每个键是**当前**该文件的违规条数,由 `npx eslint app src` 实测得出,不是估计。
// 超过 → 报红(有人在遗留文件里新增了违规);低于 → 也报红(基线过期)。
// 没有条目的文件额度是 0 —— 这就是「新文件一律 error」的实现。
// 第三波迁移完一个文件,把对应数字改小,或整行删掉。
//
// 数据搬到了 BASELINE_FILE,因为这份配置本身有 500 行上限,而那一大段是**数据**,
// 不是逻辑 —— 读配置的人要读的是规则怎么算,不是逐行的数字。
//
// **这里不复述条目数**:它每迁一个文件就变一次,而注释不会跟着变。此前这里写着
// 「35 个文件 / 564 条」,而实况是 28 / 94。要数就去数 JSON。
//
// 论证留在这里,理由同样明确:JSON 写不了注释,而上面那段「为什么是 error
// 不是 warn」「为什么低于基线也报红」是这套机制唯一的说明书,搬进数据文件就没了。
// 所以分界是:**为什么**在 .mjs 里,**多少**在 .json 里。
//
// 为什么是 .json 而不是 .mjs:src/__tests__/designGuardContract.test.ts 也要读它,
// 而那个测试跑在 jest 的 CJS 运行时里(没开 --experimental-vm-modules),
// `import()` 一个 .mjs 会直接抛 —— 该文件顶部那段注释就是为这件事写的。JSON 让
// 两边用**同一种方式读同一份字节**:fs.readFileSync + JSON.parse,没有第二条路径
// 可以和第一条产生分歧。
//
// 搬家引入了一个跨文件同步点,而这正是本仓反复出问题的形状,所以两个方向都堵死:
//   文件读不出来 / 不是合法 JSON → readFileSync 或 JSON.parse 当场抛 → ESLint
//     退出码 **2**(致命配置错误),几百个文件一个都没 lint。响的,不是静默的。
//   文件读成了 `{}` → 每个文件额度变 0,35 个遗留文件立刻爆红。同样是响的。
//   测试读的是**另一份**基线 → designGuardContract 有一条断言 eslint.config.mjs
//     的源码里确实出现了它读的那个文件名,所以两边不可能各读各的。
const BASELINE_FILE = "eslint.design-guard-baseline.json";
const LEGACY = JSON.parse(fs.readFileSync(path.join(ROOT, BASELINE_FILE), "utf8"));

// 字号档 = 2xs / xs / sm / md / lg / xl / display = 11/12/14/16/20/32/40(2026-11-15 十档,值在
// packages/core/tokens 的 `text`;另有 head 24、dossier 32 与两档 clamp 展示字号)
// (@theme 里 `--text-*: initial` 清掉了其余)。被禁的是 Tailwind 其余默认名、八档时代的
// 01…08,以及 v1 的 quote(A3 把它并进了 15 的 read 档)—— 这些都已不生成任何 CSS,
// 写了等于没写字号。
const LEGACY_TYPE = /^-?text-(?:base|[3-9]xl|2xl|0[1-8]|quote)$/;

// `text-display`(40/48)只给匾题字和登录页(A3「其他地方禁用」)。按**路径前缀**放行:
// 登录页一个文件;匾组件还没有(下一阶段),先把它要住的目录留在这里 —— 那个目录今天
// 不存在,所以这一条今天什么也不放行,而匾落地时不必再改守卫。加一项是一个决定,要写理由。
// `src/components/auth/LoginShell.tsx` 是登录页的两栏骨架与律条,从 `app/(auth)/login/page.tsx` 逐字搬出
// (A12 的 /login/verify 共用它);律条的 display 40 跟着搬,放行范围没有变大。
const DISPLAY_ALLOW = ["app/(auth)/login/", "src/components/auth/LoginShell.tsx", "src/components/plaque/"];
// 展示数字(用户 2026-10-02):律条语料页的条号与被引用数画 40(Design A3)。按**单个文件**
// 放行,不是目录 —— 语料的其他组件、审判台都仍然报红。加一项同样要写理由。
const DISPLAY_NUMERAL_ALLOW = ["app/corpus/page.tsx"];
// `text-display-xl`(88/92,规范 v4)只给「主角数字」:概览主卡的今日待审与冥界年报的总数。同样按单个文件放行。
const DISPLAY_XL_ALLOW = ["src/components/dashboard/HallOverview.tsx", "src/components/dashboard/AnnualReport.tsx"];

// 八档字号的第二个绕道:**任意值**。`text-sm` 抓得到,`text-[11px]` 抓不到 ——
// 后者绕开具名档位,直接把像素写进方括号,拿到的却是同一个「不在这套系统里的字号」。
// 这不是假想:全仓曾有 28 处,而基线诚实地报 `type: 0`,因为规则确实一次也没匹配上。
// 那不是漏报,是这条规则当时根本看不见那种形状 —— 和 `bg-[hsl(38,92%,50%)]` 绕开
// RAW_PALETTE 是同一件事,同一份配置里已经为颜色写过一次这个教训。
//
// 判据是**方括号里是不是一个长度字面量**,不是有没有方括号:
//   text-[11px] / text-[0.8rem]        → 红,写死的字号
//   text-[oklch(var(--color-ink))]       → 绿,这是**颜色**,`text-` 前缀在 Tailwind 里
//                                        同时管字号和字色,唯一的区分就是括号里的东西
//   text-[oklch(var(--x)/0.2)]           → 绿,同上
//
// 匹配 `chunk` 而不是 `bare`:bare 被 `split("/")[0]` 削过,会把带不透明度的颜色
// 从斜杠处截断,于是前缀锚不住 —— 所以变体前缀与 `!` 在正则里自己处理。
const ARBITRARY_TYPE = /(?:^|:)!?-?text-\[[\d.]+(?:px|r?em|pt|ch|vh|vw|%)\]/;

// 间距节奏 = 规范 v1 §1.6(4 px 基数):{0.5:2 1:4 1.5:6 2:8 3:12 4:16 6:24 8:32 10:40 14:56}。
// 此前的 16(64px)不在规范里,全库也没有一处在用。
// `0` / `px` / `auto` 不是节奏值,是「无」和「发丝」,放行。
// 只管**节奏类**工具(padding / margin / gap / space),不管尺寸类
// (w- / h- / max-w-):`w-64` 是一个盒子多宽,不是一次节奏决策。
const RHYTHM = /^-?(?:p[xytrbl]?|m[xytrbl]?|gap(?:-[xy])?|space-[xy])-(.+)$/;
// 规范 v2 A2 改成 2/4/8/12/16/24/32/48 = 0.5/1/2/3/4/6/8/12:去掉 v1 的 1.5 / 10 / 14,
// 加上 12。当时已有的 v1 用法(148 处)记进了 LEGACY 基线,逐页改版时还;新代码一处都不许。
// 刻度读 packages/core/tokens/semantic.tokens.json 的 `space`(App 的 `space` 同源):px / 4 就是 Tailwind 的档名。
// 读不出来照样是 ESLint 退出码 2,同上面的基线文件。
const SPACE = JSON.parse(fs.readFileSync(path.join(ROOT, "..", "packages/core/tokens/semantic.tokens.json"), "utf8")).space;
const RHYTHM_OK = new Set([
  "0",
  ...Object.keys(SPACE)
    .filter((k) => !k.startsWith("$"))
    .map((k) => String(SPACE[k].$value.value / 4)),
  "px",
  "auto",
]);

// 按**类名**豁免:「哪个文件的哪一个类名」,不按文件、不按条数(条数额度会把
// 同文件里别的违规一起吸收掉)。现在为空:唯一一条(Badge 的 py-0.5)在规范 v1
// 把 0.5 收进刻度后过期,已删。加一条是一个决定,要写理由。
/** @type {Record<string, Set<string>>} */
const RHYTHM_EXEMPT = {};

// borderRadius 现在整张表都是 0,只有 `full`(身份物)与 `focus`(2px 焦点环)
// 有值。所以下面这些类名是**死类名**:它们不产生视觉差异,但会让读代码的人
// 以为那里有圆角。
// 规范 v1 第 4 节表态 2:圆角只给头像。rounded-full 只允许出现在这几个文件:两处头像、
// 两处转圈(一个圆形的旋转指示不是「角」)。加一个文件是一个决定,要写理由。
const ROUND_ALLOW = new Set([
  "app/social/follows/page.tsx",
  "src/components/social/ProfileCard.tsx",
  // A5 朋友圈的首字头像(帖子 / 评论 / 关注行 / 个人页),同 ClaimAvatar:例外只覆盖这一个元素。
  "src/components/social/Avatar.tsx",
  "src/components/ui/Spinner.tsx",
  "app/admin/stats/page.tsx",
  // 审判队列的认领标:一位官员的头像(首字),规范 v1 第三类 A·02 画成圆形,属头像例外。
  // 单独成文件,好让例外只覆盖这一个元素,而不是整张队列表。
  "src/components/judgment/ClaimAvatar.tsx",
  // 演示里的灵魂端 App 画面(2026-11-07 起 demo/ 进守卫):照 App 自己的形状 —— 胶囊页签、路线站点圆点、
  // 实时活动的进度条,App 里都是 borderRadius 999(mobile/src/screens/life.tsx 的 routeDot 等)。
  "demo/DemoSoul.tsx",
  "demo/DemoSoulScreens.tsx",
  // 审批流画布的节点卡片与连线(Design v4 第十四批 §2):选中时左右两个 10px 连线圆点、出错的 18 / 16 圆「!」徽记、
  // 20 高的连线标签胶囊。选中与出错按**形状**分开(地府的强调色本身是红),圆是那个形状的一部分。
  "src/components/workflow/EditableNode.tsx",
  // 第三十批「卷宗」第 1 步第 4 条:393 窄屏筛选条的快捷 chip 高 44、圆角 22(Design 稿 `.chip`),是胶囊。
  // 只有 `FilterBar` 的快捷 chip 用 rounded-full;同文件的 `FilterChipSelect` / `FilterChipToggle` 仍是 4px 方角。
  "src/components/ui/FilterChip.tsx",
]);

// 规范 v2 A2:全站不用阴影,**浮层也不用**(v1 放行的 shadow-overlay 撤掉,弹层改 1px ink 框)。
// 允许的只有 shadow-none,以及用 inset 画的线(「当前」3 px 墨线、错误下划线)——它们是线,
// 不是高度。
// 规范 v3 推翻了 v1 §1.7 的「全站零阴影」,给了两档,用途是写死的:
//   shadow-raised   资料舱、批量操作条 —— 贴在页面上但要读出「浮起一层」
//   shadow-overlay  弹窗、抽屉 —— 盖住页面
// 1px 墨框不撤,阴影是加在它之上的第二层线索。除这两个之外仍然一律报错:
// `shadow-sm` / `shadow-lg` 这些 Tailwind 原生档不随主题走,也没有说明用途。
const SHADOW_OK = new Set(["shadow-none", "shadow-raised", "shadow-overlay"]);
const PAGE_SHADOW = /^shadow(?:-[a-z0-9]+|-\[(?!inset)[^\]]*\])?$/;

// 圆角任意值:A2 允许的值只有 0、9999px(胶囊)、50%(正圆),其余一律报错。
// 具名的胶囊与正圆是 rounded-full / rounded-circle,它们归 ROUND_ALLOW 管。
const ARBITRARY_RADIUS = /^rounded(?:-(?:t|r|b|l|s|e|tl|tr|br|bl|ss|se|es|ee))?-\[(?!(?:0|0px|9999px|50%)\])[^\]]*\]$/;

const DEAD_RADIUS =
  /^rounded(?:-(?:t|r|b|l|s|e|tl|tr|br|bl|ss|se|es|ee))?(?:-(?:none|sm|md|lg|xl|[23]xl))?$/;

// Tailwind 原生调色板 —— 绕开了主题感知的 token,浅色模式下失效或过淡。
const RAW_PALETTE =
  /^(?:bg|text|border|ring|ring-offset|divide|outline|fill|stroke|from|via|to|shadow|decoration|accent|caret|placeholder)(?:-(?:t|r|b|l|x|y|s|e|tl|tr|br|bl))?-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-(?:50|[1-9]00|950)$/;

const HEX = /#[0-9a-fA-F]{3}(?:[0-9a-fA-F]{3})?(?:[0-9a-fA-F]{2})?\b/g;

// 真值颜色的合法例外。这几处不是疏忽,是这些库不吃 CSS 变量:
//   - @xyflow/react 的 `markerEnd` / edge `style` 走 SVG <marker>,在一个
//     独立的 defs 树里渲染,`oklch(var(--color-accent))` 在那里解析不到。
//   - recharts 的 fill / stroke 是 prop 不是 class,同理(recharts 2026-10-30 已删)。
//   (SettingsDrawer 的强调色选择器曾是第三处;规范 v2 撤掉了用户自选强调色,
//    那一项随之删除。)
const HEX_ALLOW = [
  "src/components/workflow/",
  "src/components/charts/",
  // `app/global-error.tsx` 替换的是**根布局本身** —— 它渲染在
  // `app/layout.tsx` 失败之后,而 `globals.css`(以及里面每一个
  // `--color-*` token)正是根布局 import 的。那里没有 token 可用:
  // `oklch(var(--color-canvas))` 会解析成空,页面变成默认白底黑字,
  // 而这个文件存在的全部理由就是「其它一切都不可用时还能说人话」。
  //
  // 这是唯一一个「真值颜色合法」不是设计取舍、而是**运行时事实**的地方。
  "app/global-error.tsx",
  // 二维码(A12 向导)要给验证器 App 的相机看,不是给人看:黑白是扫码的对比度要求,
  // 深色主题也白底。Design 的话原文是「白底,深色下也白」。
  "src/components/auth/QrCode.tsx",
];

// 同一份清单要给**两条**规则用(no-hex-colour 与 no-raw-palette 的任意值分支),
// 所以抽成一个函数而不是各写各的 `HEX_ALLOW.some(...)`。理由不是省三行:这三处
// 论证的是「这个文件里真值颜色是合法的」,而不是「这个文件里 `#` 开头的写法是
// 合法的」。要是任意值分支不认这份清单,`#f59e0b` 在 SettingsDrawer 里放行、
// 同一个颜色写成 `hsl(38 92% 50%)` 就报红 —— 两条规则对同一个已经裁定过的例外
// 给出相反的答案,而下一个人只会挑那条不报红的写法绕过去。
const literalColourAllowed = (file) => HEX_ALLOW.some((p) => file.startsWith(p));

// RAW_PALETTE 的盲区:**任意值**。
//
// `bg-amber-500` 匹配得到,`bg-[hsl(38,92%,50%,0.2)]` 匹配不到 —— 后者绕开
// 具名色阶,直接把三元组写进方括号,拿到的却是同一个「不随主题走的死颜色」。
// app/organizations/page.tsx 曾经有 8 处这种写法,而 38° 正是 `--color-accent`:
// 中国文明被画成了全站按钮的颜色,整整一段时间里基线诚实地报 `palette: 0`,
// 因为规则确实一次也没匹配上。那不是漏报,是这条规则当时根本看不见那种形状。
//
// 判据是**方括号里有没有字面数字**,不是有没有 `hsl(`:
//   bg-[hsl(38,92%,50%,0.2)]              → 红,写死的三元组
//   bg-[oklch(var(--color-civ-mark-cn))]    → 绿,token,主题切换跟着走
//   shadow-[0_0_0_1px_oklch(var(--x))]      → 绿,同上
// 这正是 app/ 下几百处 `[oklch(var(--…))]` 的形状 —— 任意值本身不是问题,
// **任意值里锁死的颜色**才是。
//
// 匹配的是 `chunk`(整个空白分隔的 token)而不是 `bare`。bare 被
// `split(":").pop()` 和 `split("/")[0]` 削过:前者会把 `bg-[color:hsl(…)]` 削成
// `hsl(…)]`(前缀没了,锚不住),后者会把 `bg-[hsl(38_92%_50%/0.2)]` 从斜杠处
// 截断。所以前缀在正则里自己处理变体(`(?:^|:)`)与 `!` 重要标记。
//
// 不管 `#`:`bg-[#f59e0b]` 已经归 no-hex-colour —— 那条规则扫的是整个字符串,
// 不经过 classTokens,方括号拦不住它。两条规则各报一次同一处,只会让人以为
// 有两个问题。
const ARBITRARY_LITERAL_COLOUR =
  /(?:^|:)!?(?:bg|text|border|ring|ring-offset|divide|outline|fill|stroke|from|via|to|shadow|decoration|accent|caret|placeholder)(?:-(?:t|r|b|l|x|y|s|e|tl|tr|br|bl))?-\[[^\]]*?\b(?:hsla?|rgba?|oklch|oklab|lch|lab)\(\s*[.\d]/;

function classTokens(raw) {
  const out = [];
  const re = /\S+/g;
  for (let m = re.exec(raw); m; m = re.exec(raw)) {
    const chunk = m[0];
    // 去掉变体前缀(dark: / md: / hover: / [&>*]: …)与 `!` 重要标记,
    // 再去掉尾部不透明度(bg-red-500/20)。
    const bare = chunk.split(":").pop().replace(/^!/, "").split("/")[0];
    // `at` 是 chunk 在这个字符串里的字符偏移。必须带着它走:同一个字面量里
    // 完全可能出现两次 `text-xs`,只用 indexOf 会把两处都指到第一处的列号,
    // 于是「同一行报两次同一列」——一条看起来像重复输出、实际是定位错误的红。
    if (bare) out.push({ bare, chunk, at: m.index });
  }
  return out;
}

function locOf(context, node, chunk, at) {
  const sc = context.sourceCode;
  const text = sc.getText(node);
  // 字面量文本比它的值多一个引号/反引号前缀;模板元素则从 ` 或 } 之后开始。
  // 用 `at` 附近的窗口去找,而不是全文 indexOf,这样重复 token 也能落对列。
  const i = text.indexOf(chunk, Math.max(0, at));
  if (i < 0) return { node };
  return {
    loc: {
      start: sc.getLocFromIndex(node.range[0] + i),
      end: sc.getLocFromIndex(node.range[0] + i + chunk.length),
    },
  };
}

/**
 * 造一条「扫描所有字符串字面量里的类名」的规则,带按文件的遗留额度。
 * 扫全部字符串而不只是 className=,是因为这个仓库的类名大量住在 cva()、
 * 三元表达式、以及 {CIVILIZATION: "bg-amber-500"} 这样的映射对象里。
 */
function makeGuard(key, scan) {
  return {
    meta: { type: "problem", schema: [], docs: { description: `Stage 11 设计系统守卫: ${key}` } },
    create(context) {
      const file = rel(context.filename);
      const budget = LEGACY[file]?.[key] ?? 0;
      const hits = [];
      const visit = (node, raw) => {
        if (typeof raw !== "string" || !raw) return;
        // `file` is passed in rather than closed over: `scan` is defined at
        // module scope, where the linted filename does not exist. Closing over
        // it threw `ReferenceError: file is not defined` at lint time, which
        // ESLint reports as exit code 2 — a *fatal* error, distinct from the
        // exit 1 a rule violation produces. A check that crashes is not a
        // check that passes, and `| tail; echo $?` would have shown 0 for both.
        scan(raw, (chunk, at, msg) => hits.push({ node, chunk, at, msg }), file);
      };
      return {
        Literal(node) {
          if (typeof node.value === "string") visit(node, node.value);
        },
        TemplateElement(node) {
          visit(node, node.value.cooked);
        },
        "Program:exit"(program) {
          if (hits.length > budget) {
            // 只报超额的那几处(按出现顺序取末尾),不是整份清单。遗留文件
            // 有 13 处旧字号时,新增 1 处应该得到 1 条红字而不是 14 条 ——
            // 一条淹没在 13 条噪音里的红字,和没有这条红字是一回事。
            const tail = budget
              ? ` —— 本文件遗留额度 ${budget} 条,现在 ${hits.length} 条;标出的是超额的 ${hits.length - budget} 处(按出现顺序取末尾,不一定正是你刚写的那处)。不要抬高 ${BASELINE_FILE} 里的数字。`
              : "";
            for (const h of hits.slice(budget)) {
              context.report({ ...locOf(context, h.node, h.chunk, h.at), message: h.msg + tail });
            }
          } else if (hits.length < budget) {
            context.report({
              node: program,
              message: `LEGACY 基线过期:${BASELINE_FILE} 给本文件的 ${key} 留了 ${budget} 条额度,实际只剩 ${hits.length} 条。把数字改成 ${hits.length}${hits.length === 0 ? "(或删掉整行)" : ""} —— 留着高位等于给回归留了一个无人看守的缺口。`,
            });
          }
        },
      };
    },
  };
}

/**
 * 设计系统管的 CSS 属性。
 *
 * 不是「所有属性」:`display:flex` / `gap` / `width` 这些是布局,写在 cssText 里
 * 只是难读,不是绕过系统。这几样是 token 层真正拥有的东西 —— 圆角、动效、
 * 字体、颜色。
 */
const GOVERNED_CSS_PROPERTY =
  /(?:^|;|\s)(border-radius|animation|transition|font-family|font-size|color|background|background-color)\s*:/g;

/**
 * 允许用 cssText 的路径。
 *
 * 今天是空的,并且**故意断成空清单而不是具名清单** —— 这个仓库记过一次:
 * 门禁要断空列表,不断具名清单,否则清单本身会变成下一处失真。加一项进来是
 * 一个决定,要写理由。
 */
const CSSTEXT_ALLOW = [];

const designSystem = {
  rules: {
    "type-scale": makeGuard("type", (raw, report, file) => {
      for (const { bare, chunk, at } of classTokens(raw)) {
        if (LEGACY_TYPE.test(bare)) {
          report(chunk, at, `\`${bare}\` 不在七档字号里。用 text-2xs / xs / sm / md / lg / xl / display(11/12/13/15/20/28/40px,规范 v2 A3),见 app/globals.css 的 @theme;v1 的 text-quote 写成 \`font-serif text-md font-normal\``);
        } else if (ARBITRARY_TYPE.test(chunk)) {
          report(chunk, at, `\`${chunk}\` 把字号写死在任意值里,绕开了七档。用 text-2xs…text-xl(11/12/13/15/20/28px);没有恰好对应的档位,说明这里该重新选一档,而不是新造一个字号。注意 \`text-[oklch(var(--…))]\` 是**颜色**不是字号,不受这条限制`);
        } else if (bare === "text-display" && !DISPLAY_ALLOW.some((p) => file.startsWith(p)) && !DISPLAY_NUMERAL_ALLOW.includes(file)) {
          report(chunk, at, `\`text-display\`(40px)只给匾题字、登录页与律条语料页的展示数字(规范 v2 A3;DISPLAY_NUMERAL_ALLOW)。其他地方用 text-xl(28)或更小;真是匾组件,放进 src/components/plaque/`);
        } else if (bare === "text-display-xl" && !DISPLAY_XL_ALLOW.includes(file)) {
          report(chunk, at, `\`text-display-xl\`(88px)只给概览主卡与冥界年报的主角数字(规范 v4;DISPLAY_XL_ALLOW)。当前这一判用 text-display-lg(56)`);
        }
      }
    }),

    "spacing-rhythm": makeGuard("space", (raw, report, file) => {
      for (const { bare, chunk, at } of classTokens(raw)) {
        const m = RHYTHM.exec(bare);
        if (
          m &&
          !RHYTHM_OK.has(m[1]) &&
          !m[1].startsWith("[") &&
          !RHYTHM_EXEMPT[file]?.has(bare)
        ) {
          report(chunk, at, `\`${bare}\` 不在间距节奏里。允许的档位是 0.5/1/1.5/2/3/4/6/8/10/14(2/4/6/8/12/16/24/32/40/56px,规范 v1 §1.6),外加 0、px、auto`);
        }
      }
    }),

    "dead-radius": makeGuard("radius", (raw, report, file) => {
      for (const { bare, chunk, at } of classTokens(raw)) {
        if (DEAD_RADIUS.test(bare) || bare === "rounded-focus") {
          report(chunk, at, `\`${bare}\` 是死类名:borderRadius 表里 none/sm/md/lg/xl/2xl/3xl 与 DEFAULT 全部是 0(焦点环也是方角),它不产生任何圆角,只让读代码的人以为这里是圆的。删掉它`);
        } else if (/^rounded(?:-[a-z]+)?-(?:full|circle)$/.test(bare) && !ROUND_ALLOW.has(file)) {
          report(chunk, at, `\`${bare}\`:圆角只给胶囊(长明灯、抽屉把手)与正圆(单选钮、头像)—— 规范 v2 A2。状态点、进度条、徽章都用方角;真是这几样就把文件加进 eslint.config.mjs 的 ROUND_ALLOW 并写理由`);
        } else if (ARBITRARY_RADIUS.test(bare)) {
          report(chunk, at, `\`${bare}\`:圆角任意值只允许 0、9999px、50%(规范 v2 A2)。胶囊写 rounded-full,正圆写 rounded-circle`);
        }
      }
    }),

    "no-page-shadow": makeGuard("shadow", (raw, report) => {
      for (const { bare, chunk, at } of classTokens(raw)) {
        if (PAGE_SHADOW.test(bare) && !SHADOW_OK.has(bare)) {
          report(chunk, at, `\`${bare}\` 不在阴影的两档里。规范 v3 只有 shadow-raised(资料舱、批量操作条)与 shadow-overlay(弹窗、抽屉);要画线就用 border 或 inset 的 shadow-[inset_…],不要阴影就 shadow-none`);
        }
      }
    }),

    "no-raw-palette": makeGuard("palette", (raw, report, file) => {
      const literalOK = literalColourAllowed(file);
      for (const { bare, chunk, at } of classTokens(raw)) {
        if (RAW_PALETTE.test(bare)) {
          report(chunk, at, `\`${bare}\` 是 Tailwind 原生调色板,不是主题 token —— 它在深色下能看,切到浅色就失效或过淡。用 canvas / surface-1…4 / hairline / ink / accent`);
        } else if (!literalOK && ARBITRARY_LITERAL_COLOUR.test(chunk)) {
          // else if:一个 token 只报一次。具名色阶和任意值互斥,这里主要是把
          // 「两条分支都命中」这种将来才可能出现的形状挡在外面 —— 同一处报两条
          // 红,会让人以为要改两个地方。
          report(chunk, at, `\`${chunk}\` 把颜色写死在任意值里。方括号绕开了具名色阶,但拿到的还是一个不随主题走的死颜色 —— 浅色模式下它不会变。写成 token:\`bg-[oklch(var(--color-accent))]\`、\`text-[oklch(var(--color-ink))]\`,带不透明度就 \`oklch(var(--color-x)/0.2)\`;真需要真值的地方(xyflow markerEnd / recharts prop / 强调色选择器数据)已在 eslint.config.mjs 的 HEX_ALLOW 里列明`);
        }
      }
    }),

    /**
     * 样式不许从 `style.cssText` 那条门溜出设计系统。
     *
     * 上面四条守卫扫的是**类名** —— `classTokens` 从 className 位置和字符串
     * 字面量里取 token。而 `element.style.cssText = "border-radius:6px;…"`
     * 里装的是 CSS **属性**,不是类名,所以它们一条都看不见。
     *
     * `src/components/ui/Toast.tsx` 就整个从这条门出去了,五处:两个
     * `border-radius`(全站 borderRadius 表每一档都是 0)、一个裸 `0.25s` 加
     * 一条**第三种**缓动曲线(globals.css 只定义两条)、一份私有的 `font-family`
     * 拷贝(于是 `--font-sans` 变了它不会跟)。而 `ad558a2` 那一轮的自述正是
     * 「motion 是唯一一个每个决定都还是裸数字的轴」—— 它没数到这个文件。
     *
     * 报的是**属性**,不是整个赋值:一条 `display:flex` 没有任何问题,而
     * `border-radius` / `animation` / `transition` / `font-family` / `color` /
     * `background` 是设计系统管的那几样。逐个报,这样修的时候看得见是哪一处。
     *
     * `--` 开头的自定义属性不报:`el.style.setProperty("--toast-accent",
     * "var(--color-status-error)")` 传的是 token 名字而不是值,那正是这条规则
     * 想要的形状,不是它想禁的。
     */
    "no-styles-in-csstext": {
      meta: { type: "problem", schema: [], docs: { description: "Stage 11 设计系统守卫: cssText" } },
      create(context) {
        const file = rel(context.filename);
        if (CSSTEXT_ALLOW.some((p) => file.startsWith(p))) return {};
        const check = (node, raw) => {
          if (typeof raw !== "string") return;
          for (const m of raw.matchAll(GOVERNED_CSS_PROPERTY)) {
            context.report({
              ...locOf(context, node, m[0], m.index),
              message: `\`${m[1]}\` 写在 \`style.cssText\` 里,绕开了设计系统的四条类名守卫 —— 它们扫的是类名,看不见 CSS 属性。把这个组件的样式搬进 \`app/globals.css\` 的 token 层(\`.toast\` 那一段是照着做的),元素上只留 className;真要按元素变的值,用 \`style.setProperty("--x", "var(--color-…)")\` 传 token 名字而不是值`,
            });
          }
        };
        return {
          AssignmentExpression(node) {
            // `x.style.cssText = "…"`,含模板串。
            const left = node.left;
            if (left?.type !== "MemberExpression") return;
            if (left.property?.name !== "cssText") return;
            const right = node.right;
            if (right?.type === "Literal") check(right, right.value);
            else if (right?.type === "TemplateLiteral") {
              for (const q of right.quasis) check(q, q.value.cooked ?? "");
            }
          },
        };
      },
    },

    "no-hex-colour": {
      meta: { type: "problem", schema: [], docs: { description: "Stage 11 设计系统守卫: hex" } },
      create(context) {
        const file = rel(context.filename);
        if (HEX_ALLOW.some((p) => file.startsWith(p))) return {};
        const check = (node, raw) => {
          if (typeof raw !== "string") return;
          for (const m of raw.matchAll(HEX)) {
            context.report({
              ...locOf(context, node, m[0], m.index),
              message: `\`${m[0]}\` 是写死的十六进制颜色。主题切换看不见它。用 oklch(var(--color-…)) 或对应的 Tailwind token;真需要真值的地方(xyflow markerEnd / recharts prop / 强调色选择器数据)已在 eslint.config.mjs 的 HEX_ALLOW 里列明`,
            });
          }
        };
        return {
          Literal(node) {
            if (typeof node.value === "string") check(node, node.value);
          },
          TemplateElement(node) {
            check(node, node.value.cooked);
          },
        };
      },
    },
  },
};


const SHARED_GLOBALS = {
  console: "readonly",
  window: "readonly",
  document: "readonly",
  navigator: "readonly",
  fetch: "readonly",
  FormData: "readonly",
  URLSearchParams: "readonly",
  localStorage: "readonly",
  sessionStorage: "readonly",
  HTMLElement: "readonly",
  SVGElement: "readonly",
  Element: "readonly",
  Node: "readonly",
  React: "readonly",
};

const eslintConfig = [
  {
    // `src/__tests__/**` 不再被忽略。
    //
    // 忽略它 + 全局 `no-unused-vars: "off"` 两层叠在一起,把「测试文件 import 了
    // 一个东西却从不调用」藏得严严实实。实例:`inkOnSurfaceContract.test.ts`
    // import 了 `readFileSync` 与 `GLOBALS_CSS` 两个都不用;
    // `usePermissions.test.ts` import 了 `createElement` 与 `TenantProvider`
    // —— 而**真的 provider 从来没被执行过**(`useTenant` 被 mock 了),
    // 那两个 import 正是「这条测试渲染了真实上下文」的观感来源。
    //
    // 一个从不被调用的 import,在测试里比在产品代码里更值得报红:它通常意味着
    // 那条测试**打算**做的事和它实际做的事不是一回事。
    // `src/generated/`:由 `scripts/` 里的生成器写出的模块(落地页主视觉的 SVG 原文,带十六进制色),
    // 不是手写代码;它和源文件是否一致由 underworldMap.test.ts 核对。
    ignores: [".next/**", "node_modules/**", "coverage/**", "scripts/**", "src/generated/**"],
  },
  {
    files: ["**/*.ts", "**/*.tsx"],
    // 测试文件由下面**单独一块**处理:那里只开 `no-unused-vars`。
    // 设计系统那几条(字号档、间距节奏、死圆角)是给产品代码的 —— 让它们去管
    // 一个断言里的 `text-sm` 字符串,只会让人把整块重新关掉。
    ignores: ["src/__tests__/**"],
    languageOptions: {
      parser: eslintParser,
      parserOptions: {
        ecmaFeatures: { jsx: true },
        ecmaVersion: "latest",
        sourceType: "module",
      },
      globals: SHARED_GLOBALS,
    },
    plugins: { "react-hooks": reactHooks, "@typescript-eslint": tsPlugin },
    rules: {
      "react-hooks/rules-of-hooks": "error",
      // `error`,不是 `warn`,也不是缺席。
      //
      // 这条规则此前**根本没登记** —— 插件装了,只开了 `rules-of-hooks`。
      // 它抓的不是风格问题:`src/contexts/WebSocketContext.tsx` 的三个
      // `useCallback` 把 `currentUserId` 关进了闭包却没写进依赖数组,于是
      // 关注/取关通知**整个会话一次都不会触发**。规则一开就同时报出那三处。
      //
      // `error` 而不是 `warn`。这条当初写下的**理由**已经不成立,而**结论**
      // 仍然成立 —— 两句都留着,因为它们是两件事。
      //
      // 原来的理由:「`npm run lint` 就是 `eslint .`,警告不改变退出码,CI 因此
      // 看不见它们。只有 `scripts/install-hooks.sh` 的 `--max-warnings 0` 会拦 ——
      // 也就是说 `warn` 会造成一种别扭的状态:本地提交被挡,CI 却是绿的。」
      //
      // 那个不对称 2026-09-05 关掉了:`package.json` 的 `lint` 现在是
      // `eslint . --max-warnings 0`,而 pre-push 与 CI 走的都是这个脚本,所以
      // 三处已经同一档。
      //
      // `error` 仍然是对的,理由换成一句更简单的:一个 hook 的依赖数组错了不是
      // 风格问题,是那个 effect 会拿着旧值跑。全仓当前违规数为 0。
      "react-hooks/exhaustive-deps": "error",
      // 这一块是**产品代码**(含 e2e/)。核心的 `no-unused-vars` 仍是 `off`:它不认
      // TS 的类型位置,只会误报;由 `@typescript-eslint/no-unused-vars` 接手。
      //
      // 后者此前也是 `off`,于是 2026-10-23 的审计在产品代码里数出约 70 个从不
      // 使用的 import / 局部变量(IconPicker 一个文件就 40 个 lucide 图标),
      // 当天清到 0 后打开为 `error`,不让它们再长回来。`_` 前缀是有意不用的标记。
      // `caughtErrors: "none"`:`catch (e)` 不读 e 不算死代码,与 tsc 的
      // `--noUnusedLocals` 同一个口径。
      //
      // (测试文件那一档在下面的测试文件块里。)
      "no-unused-vars": "off",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrors: "none" },
      ],
      "react/react-in-jsx-scope": "off",
      // 产品代码里 `any` 是 error:它关掉的正是 tsc 在这里唯一能做的检查。
      // 测试文件(下面那一块)不受这条约束。
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-non-null-assertion": "off",
    },
  },
  // E2E 规格与夹具是测试代码,落在上面那块的 `**/*.ts` 里;`any` 那条只管产品代码。
  // (唯一一处是 e2e/fixtures.ts 的 `RecordedCall.body`:任意请求体,规格按字段读。)
  {
    files: ["e2e/**/*.ts"],
    rules: { "@typescript-eslint/no-explicit-any": "off" },
  },

  // ── 测试文件:只查「import 了却从不用」 ────────────────────────────────
  //
  // `src/__tests__/**` 曾经在全局 `ignores` 里,再加上主块的
  // `no-unused-vars: "off"` —— 两层遮蔽叠在一起。实例:
  // `inkOnSurfaceContract.test.ts` import 了 `readFileSync` 与 `GLOBALS_CSS`
  // 两个都不用;`usePermissions.test.ts` import 了 `createElement` 与
  // `TenantProvider`,而**真的 provider 从来没被执行过**(`useTenant` 被 mock
  // 了)—— 那两个 import 正是「这条测试渲染了真实上下文」这个错觉的来源。
  //
  // 一个从不被调用的 import,在测试里比在产品代码里更值得看见:它通常意味着
  // 那条测试**打算**做的事和它实际做的事不是一回事。
  //
  // `warn` 而不是 `error`,而**这两档现在在门禁上等价**:2026-09-05 起
  // `package.json` 的 `lint` 是 `eslint . --max-warnings 0`,所以一条 warning
  // 和一条 error 一样会让 pre-push 和 CI 退出 1。
  //
  // 这条留作 `warn` 只剩一个理由:输出里那个词仍然分得出「本来就该报红的
  // 东西」和「当初为了不做一次跨 98 个文件的改写而缓下来的债」。缓期已经结束
  // —— 违规数降到了 0,而收紧脚本正是把它钉在 0 上的那一步。
  //
  // 原注释里的「而 `npm run lint` 仍按退出码判定通过」已删:那句话曾经是真的,
  // 现在不是。
  {
    files: ["src/__tests__/**/*.ts", "src/__tests__/**/*.tsx"],
    languageOptions: {
      parser: eslintParser,
      parserOptions: {
        ecmaFeatures: { jsx: true },
        ecmaVersion: "latest",
        sourceType: "module",
      },
      globals: { ...SHARED_GLOBALS, jest: "readonly", describe: "readonly", it: "readonly", expect: "readonly", beforeEach: "readonly", afterEach: "readonly", beforeAll: "readonly", afterAll: "readonly" },
    },
    // 注册 `@typescript-eslint` 插件。
    //
    // 测试文件里有既存的 `eslint-disable-next-line
    // @typescript-eslint/no-require-imports` 注释,而这份手写 flat config 从来
    // 没注册过那个插件 —— 于是 ESLint 报「Definition for rule not found」。
    // 那些注释此前一条也没生效过,只是没人看见,因为整个目录被忽略着。
    plugins: { "@typescript-eslint": tsPlugin },
    rules: {
      "@typescript-eslint/no-require-imports": "off",
      "@typescript-eslint/no-var-requires": "off",
      "no-unused-vars": [
        "warn",
        {
          args: "after-used",
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
        },
      ],
    },
  },

  // ── 无障碍 ──────────────────────────────────────────────────────────────
  // eslint-plugin-jsx-a11y 一直躺在 node_modules 里(eslint-config-next 的传递
  // 依赖),但这份手写 flat config 从来没有引用过那份 config,所以它一条规则
  // 也没跑过。实证:工作流卡片键盘打不开的那个 bug,`npx eslint
  // app/workflow/page.tsx` 在**修复前**就已经是退出码 0 —— lint 从头到尾
  // 证明不了它。
  //
  // 整套 recommended(34 条)+ label-has-associated-control 实测只报 10 处 /
  // 6 个文件,所以全部按 `error` 接上,而不是挑两条。
  {
    files: ["**/*.tsx"],
    // 同上:a11y 规则读的是 JSX 结构,而测试里的 JSX 常常是**故意畸形的**
    // (缺 label 的输入框、没有 alt 的图片)—— 那正是被测的对象。
    ignores: ["src/__tests__/**"],
    plugins: { "jsx-a11y": jsxA11y },
    rules: {
      ...jsxA11y.configs.recommended.rules,
      // recommended 里 label-has-for 是 off(已废弃),它的替代品默认不开。
      "jsx-a11y/label-has-associated-control": "error",
    },
  },
  {
    // 为什么这里是两个 object 而不是一个 —— flat config 的一个 object 会把它
    // `rules` 里的每条规则施加到 `files` 里的每个文件。曾经是 6 个文件 ×
    // 3 条规则写在一起,于是 `src/components/ui/Modal.tsx`(全站共享的对话框
    // 组件)也被关掉了那两条 onClick 规则,而它只需要 no-autofocus。后果不是
    // 多一条红,是少一条:下一个在 Modal 里加 `<div onClick>` 遮罩的人不会被
    // 抓到,而 Modal 恰好是最可能长出遮罩的地方。这是 CLAUDE.md 记的那个子
    // 形态 —— 检查会跑也会报红,但主体清单选错了。清单按理由分,不按方便分。
    // 实证(用 ESLint API 把一个 `<div onClick>` 挂到各文件路径下,不改文件):
    //   合并时 Modal / UserModal / SoulEditModal / profile → 四个全 SILENT
    //   拆开后 同样四个 → 全 RED;AppLayout / SettingsDrawer 仍按理由 SILENT
    //   再合回去 → 又全部 SILENT。双向都跑过。
    // no-autofocus 单独一份清单:这 6 处 autoFocus 全部是对话框/内联编辑打开时
    // 把焦点送进第一个输入框,即 WAI-ARIA APG 对 dialog 的规定动作,不是页面
    // 加载时抢焦点。清单是 `grep -n autoFocus` 的实际命中,只有四个文件:
    //   app/profile/page.tsx:136,187,238   src/components/souls/SoulCreateModal.tsx:203
    //   src/components/souls/SoulEditModal.tsx:143
    //   src/components/users/UserModal.tsx:168
    // AppLayout.tsx 与 SettingsDrawer.tsx **不在**这里 —— 它们一个 autoFocus
    // 也没有,只需要上面那个块的两条遮罩豁免。把它们顺手带进来会重犯刚修掉的
    // 那个错:清单按方便凑,而不是按每个文件实际需要什么。
    files: [
      "app/profile/page.tsx",
      "src/components/souls/SoulCreateModal.tsx",
      "src/components/souls/SoulEditModal.tsx",
      "src/components/users/UserModal.tsx",
    ],
    rules: {
      "jsx-a11y/no-autofocus": "off",
    },
  },

  // ── 设计系统守卫 ────────────────────────────────────────────────────────
  {
    // `components/**` 是第三个源根,此前**整个不在这五条规则的视野里**。
    //
    // 实证:往 `components/ui/skeleton.tsx` 注入 `text-sm p-5 rounded-lg bg-red-500`,
    // eslint 退出码 1(别的规则报的),而 design-system 规则报了 **0 条**。那个目录装着
    // `data-table.tsx`(13 个页面的表格基准)、`data-grid/*`、`page-section.tsx` ——
    // 全站最共享的几块,一条设计系统规则都没看过。基线 JSON 里也因此没有任何
    // `components/` 开头的键,所以「44 个文件 / 287 处」那个统计从一开始就漏了它们。
    //
    // 这是第六次同一个形状:检查在跑、会报红、主体清单却选错了。前五次分别是
    // jsx-a11y 那个 6 文件 × 3 规则的合并豁免、Badge 的 `{space:1}` 额度、
    // `domainDisplayContract` 把注释读成调用、`civilizationCopyCoverage` 看不见散文
    // 形态的文案、以及 `readingQuantityContract` 自留的过期正则副本。
    //
    // 第七次。`lib/**` 与 `hooks/**` 同样在名单外:`lib/` 下 34 个 `.ts`,其中
    // `lib/chart-colors.ts` 有 46 处在用的颜色字面量(写这条时是 `hsl()`,
    // OKLCH 迁移之后是 `oklch()` —— 同样的颜色、同样的处数)。实证:往
    // `lib/utils.ts` 加 `export const NEW_ACCENT = "#ef4444";` 和一个裸调色板
    // class,`npm run lint` exit 0;同一段 hex 放进 `src/components/ui/Badge.tsx`
    // 就红。规则一直是好的,它只是没被指着那两个目录。
    files: [
      "app/**/*.{ts,tsx}",
      "src/**/*.{ts,tsx}",
      "components/**/*.{ts,tsx}",
      "lib/**/*.{ts,tsx}",
      "hooks/**/*.{ts,tsx}",
      // 第八次:`demo/**`(Vercel 上的纯前端演示)此前也在名单外,`rounded-full`、`gap-10` 这类照样漏网
      // (v4 审计 2026-11-07)。DemoSoulScreens 的余额块正在另一项任务里改版,它那两处 px-5 / py-5 记在
      // 基线里,改版时一并还掉。
      "demo/**/*.{ts,tsx}",
    ],
    // 测试文件除外。这几条规则读的是**类名字符串**,而测试里的 `text-xs` /
    // `py-0.5` / `rounded` 通常正是**被断言为不该出现的东西** —— 让规则去管
    // 断言的内容,只会让人把整块重新关掉,而那正是 `src/__tests__/**` 当初被
    // 塞进全局 `ignores` 的原因。
    ignores: ["src/__tests__/**"],
    plugins: { "design-system": designSystem },
    rules: {
      "design-system/type-scale": "error",
      "design-system/spacing-rhythm": "error",
      "design-system/dead-radius": "error",
      "design-system/no-page-shadow": "error",
      "design-system/no-raw-palette": "error",
      "design-system/no-hex-colour": "error",
      "design-system/no-styles-in-csstext": "error",
    },
  },

  {
    // 登录交付单是一张 A4 纸(第二十批画稿,794×1123 px = 210×297 mm),按纸面的字号与边距排,
    // 不是屏幕界面:七档字号与间距节奏管的是屏幕。其余设计守卫(颜色、圆角、阴影)照旧管它。
    // DeliverySlipArt.tsx 是同一张纸的装饰(外框 / 匾额带 SVG),只有 path 坐标与线宽,同理豁免。
    files: ["src/components/soul-accounts/DeliverySlip.tsx", "src/components/soul-accounts/DeliverySlipArt.tsx"],
    rules: {
      "design-system/type-scale": "off",
      "design-system/spacing-rhythm": "off",
    },
  },
  {
    files: ["**/*.js", "**/*.mjs"],
    languageOptions: {
      globals: {
        console: "readonly",
        window: "readonly",
        document: "readonly",
        navigator: "readonly",
        fetch: "readonly",
        FormData: "readonly",
        URLSearchParams: "readonly",
        localStorage: "readonly",
        sessionStorage: "readonly",
      },
    },
    rules: {
      "no-unused-vars": "off",
    },
  },
];

export default eslintConfig;
