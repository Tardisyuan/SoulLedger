/**
 * @jest-environment node
 *
 * 一页一个名字(2026-12-28):门内标签与面包屑读菜单的名字(`src/lib/menuI18n.ts`),页面 `<h1>` 读它自己的标题键。此前「租户管理 / 殿司管理」
 * 「功德管理 / 功过总账」「仪表盘 / 灵魂账本统计」各叫各的。这里逐页核对两边在三种语言里是同一个词,并拿演示站录下的菜单核对库里的中文名。
 */
import { menuGlossParts, menuTranslationKey } from "@/src/lib/menuI18n";
import { PAGES } from "@/src/lib/doors";
import boot from "@/demo/data/admin.zh/boot.json";
import en from "@soulledger/core/messages/en.json";
import egy from "@soulledger/core/messages/egy.json";
import zh from "@soulledger/core/messages/zh-Hans.json";

const read = (bundle: object, key: string): unknown =>
  key.split(".").reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], bundle);

/** 页面标题的键,与菜单的键不是同一个的那些(同一个键的页没有可核对的)。 */
const TITLE_KEYS: Record<string, string> = {
  "/soul-inbox": "soul_inbox.title",
  "/dashboard": "dashboard.title",
  "/judgment/appeals": "appeals.queue_title",
  "/cross-judgments": "crossJudgments.title",
  "/city-god-cases": "cityGodCases.title",
  "/rebirth-applications": "soul_accounts.rebirth.title",
  "/souls": "souls.title",
  "/ledger": "ledger.journal.title",
  "/disposition": "disposition.title",
  "/sentence-plans": "sentence_plan.list_title",
  "/sentence-requests": "sentence_plan.inbox_title",
  "/workflow": "workflow.title",
  "/halls": "halls.overview.title",
  "/tenants": "tenants.title",
  "/realms": "realms.title",
  "/actors": "actors.title",
  "/city-gods": "cityGods.title",
  "/organizations": "organization.title",
  "/dispatch": "dispatch.title",
  "/users": "users.title",
  "/soul-credentials": "soul_accounts.credentials.title",
  "/menus": "menus.title",
  "/audit": "audit.title",
  "/recycle-bin": "recycle_bin.title",
  "/death-sync": "death_sync.title",
  "/scheduler": "scheduler.title",
  "/admin/assistant": "assist_admin.title",
  "/moderation": "social_moderation.title",
  "/social": "social.title",
  "/social/follows": "social.follows",
};

const node = (path: string) => ({ path, name: "", menu_type: "MENU" }) as Parameters<typeof menuTranslationKey>[0];

it.each(Object.entries(TITLE_KEYS))("%s:标题与菜单同名", (path, titleKey) => {
  expect(PAGES.some((p) => p.path === path)).toBe(true);
  const menuKey = menuTranslationKey(node(path));
  expect(menuKey).not.toBeNull();
  for (const bundle of [zh, en, egy]) {
    expect(typeof read(bundle, titleKey)).toBe("string");
    expect(read(bundle, titleKey)).toBe(read(bundle, menuKey!));
  }
});

it("库里的中文名(演示站录下的菜单)也是同一个词", () => {
  const menus: { path: string; name: string }[] = [];
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") {
      const o = v as Record<string, unknown>;
      if (typeof o.path === "string" && typeof o.name === "string" && "menu_type" in o) menus.push({ path: o.path, name: o.name });
      Object.values(o).forEach(walk);
    }
  };
  walk(boot);
  const t = (key: string) => String(read(zh, key) ?? key);
  // 地府读「受刑…」,别的文明读「去处…」:名字按文明变的两页不在库里核对。
  const byCiv = new Set(["/sentence-plans", "/sentence-requests"]);
  const seen = menus.filter((m) => m.path in TITLE_KEYS && !byCiv.has(m.path));
  expect(seen.length).toBeGreaterThan(20);
  for (const m of seen) expect([m.path, menuGlossParts({ ...node(m.path), name: m.name }, "zh-Hans", t).primary]).toEqual([m.path, t(TITLE_KEYS[m.path])]);
});
