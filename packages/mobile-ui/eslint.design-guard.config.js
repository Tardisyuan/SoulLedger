// ─────────────────────────────────────────────────────────────────────────────
// 两个 App 与 packages/mobile-ui 的设计系统守卫 —— 网页 frontend/eslint.config.mjs「Stage 11」那一套的 RN 版。
//
// 网页的规则读的是**类名字符串**;RN 的样式是对象,所以这里读的是**样式属性**:
//   design-system/font-size      `fontSize: 13` —— 字号只从 TYPE(packages/mobile-ui/src/ui.tsx)来。
//                                TYPE 那张表本身与 theme 文件之外,任何 fontSize 数字字面量都报红,
//                                在刻度上的 14 也一样:写 14 而不是 `...TYPE.body`,字号就和行高、字重脱了钩。
//   design-system/no-hex-colour  字符串里的 `#rrggbb` —— 颜色从主题来,不是写死的。
//   design-system/spacing-scale  margin* / padding* / gap 的数字字面量不在 `space`(theme.ts)上,也不是 0。
//                                负外边距按绝对值算。
// 刻度不在这里复写:`space` 每次加载配置时从生成的 theme.generated.ts 里读(源头是 packages/core/tokens 的 `space`)。读不到 → 当场抛,ESLint 退出码 2(响的)。
//
// 为什么是 error、为什么低于基线也报红、为什么基线是 JSON:与网页同一套论证,见 frontend/eslint.config.mjs
// 开头与 LEGACY 基线那两段。每个包(mobile / mobile-officer / packages/mobile-ui)各有一份
// `eslint.design-guard-baseline.json`,键是相对该包根的路径;超额报超出的那几处,低于额度报「基线过期」。
// 没有条目的文件额度是 0。迁完一个文件,把数字改小或删掉整行;不要抬高。
// 守卫的守卫:mobile/src/__tests__/designGuardBaseline.test.ts。
// 只认字面量:`fontSize: big ? 18 : 14` 这种条件式里的数字看不见。ponytail: 要抓就在 value 上递归 ConditionalExpression。
// ─────────────────────────────────────────────────────────────────────────────
const fs = require("fs");
const path = require("path");

const BASELINE_FILE = "eslint.design-guard-baseline.json";
const THEME = path.join(__dirname, "src", "theme.generated.ts");

const spaceSrc = /export const space = \[([^\]]+)\]/.exec(fs.readFileSync(THEME, "utf8"));
if (!spaceSrc) throw new Error(`eslint.design-guard: no \`export const space = [...]\` in ${THEME}`);
const SPACE_OK = new Set([0, ...spaceSrc[1].split(",").map(Number)]);

const SPACING_KEY =
  /^(?:(?:margin|padding)(?:Top|Bottom|Left|Right|Horizontal|Vertical|Start|End|Block|BlockStart|BlockEnd|Inline|InlineStart|InlineEnd)?|gap|rowGap|columnGap)$/;
const HEX = /#[0-9a-fA-F]{3}(?:[0-9a-fA-F]{3})?(?:[0-9a-fA-F]{2})?\b/g;

// 相对**仓库根**的路径(三个包共用这一份名单)。主题文件定义颜色与字号,不受这两条管;品牌记号的颜色是
// 记号本身(OFFICER_BRAND 只给冷启动与登录页的记号,与 app.json 的闪屏同色)。加一项是一个决定,要写理由。
const REPO = path.join(__dirname, "..", "..");
const THEME_FILES = ["packages/mobile-ui/src/theme.ts", "packages/mobile-ui/src/theme.generated.ts"];
const HEX_ALLOW = [...THEME_FILES, "mobile-officer/src/brand.ts"];
const TYPE_FILE = "packages/mobile-ui/src/ui.tsx";

const keyName = (node) => (node.type === "Identifier" ? node.name : typeof node.value === "string" ? node.value : null);
/** `14` → 14,`-4` → -4;别的(变量、表达式)→ null。 */
function numberOf(node) {
  if (node.type === "Literal" && typeof node.value === "number") return node.value;
  if (node.type === "UnaryExpression" && node.operator === "-" && node.argument.type === "Literal" && typeof node.argument.value === "number")
    return -node.argument.value;
  return null;
}
const insideType = (context, node) =>
  context.sourceCode.getAncestors(node).some((a) => a.type === "VariableDeclarator" && a.id.type === "Identifier" && a.id.name === "TYPE");

function makeGuard(root, legacy, key, description, visitors) {
  return {
    meta: { type: "problem", schema: [], docs: { description } },
    create(context) {
      const file = path.relative(root, context.filename).split(path.sep).join("/");
      const repoFile = path.relative(REPO, context.filename).split(path.sep).join("/");
      const budget = legacy[file]?.[key] ?? 0;
      const hits = [];
      const handlers = visitors({ context, repoFile, hit: (node, message) => hits.push({ node, message }) });
      return {
        ...handlers,
        "Program:exit"(program) {
          if (hits.length > budget) {
            const tail = budget
              ? ` —— 本文件遗留额度 ${budget} 条,现在 ${hits.length} 条;标出的是超额的 ${hits.length - budget} 处(按出现顺序取末尾)。不要抬高 ${BASELINE_FILE} 里的数字。`
              : "";
            for (const h of hits.slice(budget)) context.report({ node: h.node, message: h.message + tail });
          } else if (hits.length < budget) {
            context.report({
              node: program,
              message: `LEGACY 基线过期:${BASELINE_FILE} 给本文件的 ${key} 留了 ${budget} 条额度,实际只剩 ${hits.length} 条。把数字改成 ${hits.length}${hits.length === 0 ? "(或删掉整行)" : ""}。`,
            });
          }
        },
      };
    },
  };
}

const fontSize = (root, legacy) => makeGuard(root, legacy, "font", "字号只从 TYPE 来", ({ context, repoFile, hit }) => {
  const check = (node, value) => {
    if (numberOf(value) === null) return;
    if (THEME_FILES.includes(repoFile) || (repoFile === TYPE_FILE && insideType(context, node))) return;
    hit(value, `写死的字号 ${numberOf(value)}:用 TYPE(packages/mobile-ui/src/ui.tsx)里的一档,\`...TYPE.body\` 或 <Txt variant>。`);
  };
  return {
    Property(node) {
      if (keyName(node.key) === "fontSize") check(node, node.value);
    },
    // react-native-svg 的 <Text fontSize={12}>。
    JSXAttribute(node) {
      if (node.name.name === "fontSize" && node.value?.type === "JSXExpressionContainer") check(node, node.value.expression);
    },
  };
});

const hexColour = (root, legacy) => makeGuard(root, legacy, "hex", "颜色从主题来", ({ repoFile, hit }) => {
  const scan = (node, raw) => {
    if (typeof raw !== "string" || HEX_ALLOW.includes(repoFile)) return;
    for (const m of raw.matchAll(HEX)) hit(node, `写死的十六进制颜色 ${m[0]}:用主题的色槽(useTheme())。`);
  };
  return {
    Literal: (node) => scan(node, node.value),
    TemplateElement: (node) => scan(node, node.value.cooked),
  };
});

const spacing = (root, legacy) => makeGuard(root, legacy, "space", "间距在 space 刻度上", ({ hit }) => ({
  Property(node) {
    const k = keyName(node.key);
    const n = numberOf(node.value);
    if (k && SPACING_KEY.test(k) && n !== null && !SPACE_OK.has(Math.abs(n)))
      hit(node.value, `${k}: ${n} 不在间距刻度 ${[...SPACE_OK].join(" / ")} 上(packages/core/tokens 的 space)。`);
  },
}));

/**
 * 给一个包的 eslint.config.js 用:`...designGuard(__dirname)`。路径与基线都相对 `root`(该包的根),
 * 不是 ESLint 的 cwd —— 从仓库根跑 `eslint mobile/src/x.tsx` 时 cwd 是另一个目录。
 * 基线读不出来 / 不是 JSON → 这里当场抛,退出码 2。
 */
module.exports = (root) => {
  const legacy = JSON.parse(fs.readFileSync(path.join(root, BASELINE_FILE), "utf8"));
  const rules = { "font-size": fontSize(root, legacy), "no-hex-colour": hexColour(root, legacy), "spacing-scale": spacing(root, legacy) };
  return [{
    files: ["**/*.ts", "**/*.tsx"],
    // 测试里的字面量常常正是被断言为不该出现的东西,和网页一样不管。
    ignores: ["**/__tests__/**", "**/*.test.ts", "**/*.test.tsx"],
    plugins: { "design-system": { rules } },
    rules: {
      "design-system/font-size": "error",
      "design-system/no-hex-colour": "error",
      "design-system/spacing-scale": "error",
      // RN 的 Modal 在应用锁之上:只用 LockableModal(或 FadeModal),锁着时它把锁屏也画在里面。
      "no-restricted-imports": ["error", { paths: [{ name: "react-native", importNames: ["Modal"], message: "用 LockableModal(packages/mobile-ui/src/lockLayer.tsx)或 FadeModal:系统 Modal 会盖住应用锁。" }] }],
      // 提交状态只从 `useSubmit` 来(packages/mobile-ui/src/useSubmit.ts):手写的 busy state 慢一次渲染,连点两下会发两次。
      // 别的名字只认 `(true)`:`setDeleting(post)` 是「要删哪一条」,不是提交状态。
      // ponytail: 只认这几个名字的 setter;换个名字就看不见。
      "no-restricted-syntax": ["error", {
        selector: ":matches(CallExpression[callee.name='setBusy'], CallExpression[callee.name=/^set(Saving|Submitting|Sending|Working|Deleting|Acting|Deciding|Opening|Starting|Sharing|Resending|Reading)$/][arguments.0.value=true])",
        message: "提交用 useSubmit 的 run(...)(packages/mobile-ui/src/useSubmit.ts),不要手写 busy:连点两下会发两次。",
      }],
    },
  }];
};
module.exports.BASELINE_FILE = BASELINE_FILE;
