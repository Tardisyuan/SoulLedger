const { defineConfig } = require("eslint/config");
const expoConfig = require("eslint-config-expo/flat");
// 设计系统守卫(字号 / 十六进制颜色 / 间距)与它的遗留基线:见那个文件的开头。
const designGuard = require("../packages/mobile-ui/eslint.design-guard.config");

module.exports = defineConfig([
  expoConfig,
  ...designGuard(__dirname),
  {
    ignores: ["node_modules/**", "ios/**", "android/**", ".expo/**", "dist/**"],
  },
  {
    files: ["*.config.js"],
    languageOptions: { globals: { __dirname: "readonly", require: "readonly", module: "writable" } },
  },
]);
