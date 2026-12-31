import type { SidebarMenu } from "@/src/hooks/useSidebarMenus";
import { isDirectory } from "@/src/hooks/useSidebarMenus";
import type { Locale } from "@/src/contexts/I18nContext";
import { civKey } from "@soulledger/core/domain/sentenceNodeStates";

/**
 * 菜单名（Menu.name）是数据库自由文本，英文在 `Menu.name_en`（2026-11-05 起）；空的、以及 egy，走下面这张
 * 语言包键表。非 zh-Hans 语言下，导航按译名显示 —— egy 在面包屑和页面 H1 上另补中文原名的对照。
 * `name` 本身不改，所以这里和 `hideTheWheel` 按 `name` 找分组始终找得到。
 *
 * 叶子菜单按 path 建 key（path 比 name 稳 —— name 在 Stage 7 的菜单编辑器里
 * 随时可能被改，path 基本对应固定路由）。目录分组没有 path，只能按 name 建
 * key：如果哪天有人在编辑器里重命名了分组，这里的对照会静默失效、退化成
 * "只显示中文"（也就是现状），不会报错，可以接受。
 */
const LEAF_KEYS: Record<string, string> = {
  "/dashboard": "breadcrumb.menu.dashboard",
  // backend/apps/menus/migrations/0036_add_annual_report_menu.py:冥界年报(概览下,v4 第八批 S14)
  "/dashboard/annual": "annual.title",
  "/admin/stats": "breadcrumb.menu.admin_stats",
  "/souls": "breadcrumb.menu.souls",
  // backend/apps/menus/migrations/0023_b37_add_soul_events_menu.py(Design 给的键是 nav.soul_events)
  "/events": "nav.soul_events",
  "/judgment": "breadcrumb.menu.judgment",
  "/corpus": "breadcrumb.menu.corpus",
  "/cross-judgments": "breadcrumb.menu.cross_judgments",
  // backend/apps/menus/migrations/0026_add_appeals_and_city_god_menus.py:申诉复核、城隍初审、城隍(系统设置)
  "/judgment/appeals": "breadcrumb.menu.judgment_appeals",
  "/city-god-cases": "breadcrumb.menu.city_god_cases",
  "/city-gods": "breadcrumb.menu.city_gods",
  // backend/apps/menus/migrations/0028_add_tudi_gods_and_capture_due_menus.py:土地公(系统设置)、待发勾魂牒(灵魂业务)
  // (egy: captureDue.title 见 egyPendingKeys.json)
  "/death-sync/tudi-gods": "earthGods.title",
  "/judgment/capture-due": "captureDue.title",
  // `/ledger`, not `/karma`. Migration 0011 moved the menu's path when the
  // backend app was renamed, and this key was not followed — so the ledger
  // breadcrumb has been falling back to its Chinese name alone in en and egy
  // ever since, which is the exact rename failure this file's own docstring
  // predicts. The gloss is "Merit Ledger" rather than the old "Karma
  // Management": 0011 argues at length that 功過格 is a net-value ledger, not
  // Buddhist karma, and the old wording was the word it was moving away from.
  "/ledger": "breadcrumb.menu.ledger",
  // backend/apps/menus/migrations/0025_rebirth_group_and_register.py:「轮回」一组下改名「处置」
  "/disposition": "rebirths.nav_disposition",
  "/rebirths": "rebirths.title",
  "/workflow": "breadcrumb.menu.workflow",
  "/dispatch": "breadcrumb.menu.dispatch",
  "/death-sync": "breadcrumb.menu.death_sync",
  "/realms": "breadcrumb.menu.realms",
  "/actors": "breadcrumb.menu.actors",
  "/social": "breadcrumb.menu.social",
  "/social/follows": "breadcrumb.menu.social_follows",
  "/users": "breadcrumb.menu.users",
  "/permissions": "breadcrumb.menu.permissions",
  "/menus": "breadcrumb.menu.menus",
  "/audit": "breadcrumb.menu.audit",
  // backend/apps/menus/migrations/0030_add_online_sessions_menu.py:在线会话(系统设置)
  "/audit/sessions": "audit.tabs.sessions",
  "/tenants": "breadcrumb.menu.tenants",
  "/organizations": "breadcrumb.menu.organizations",
  // backend/apps/menus/migrations/0015_add_scheduler_menu.py
  "/scheduler": "breadcrumb.menu.scheduler",
  // backend/apps/menus/migrations/0016_add_soul_account_menus.py
  "/soul-credentials": "breadcrumb.menu.soul_credentials",
  "/rebirth-applications": "breadcrumb.menu.rebirth_applications",
  // backend/apps/menus/migrations/0018_add_soul_inbox_menu.py
  "/soul-inbox": "breadcrumb.menu.soul_inbox",
  // backend/apps/menus/migrations/0019_add_sentence_requests_menu.py
  "/sentence-requests": "breadcrumb.menu.sentence_requests",
  // backend/apps/menus/migrations/0024_add_sentence_plans_menu.py (egy: see egyPendingKeys.json)
  "/sentence-plans": "breadcrumb.menu.sentence_plans",
  // backend/apps/menus/migrations/0020_add_assistant_admin_menu.py
  "/admin/assistant": "breadcrumb.menu.assistant_admin",
  // backend/apps/menus/migrations/0017_add_moderation_menu.py — missed when it landed, so the
  // sidebar showed 朋友圈审核 in en and egy too (2026-10-03).
  "/moderation": "breadcrumb.menu.moderation",
  // backend/apps/menus/migrations/0022_add_recycle_bin_menu.py (egy: see egyPendingKeys.json)
  "/recycle-bin": "breadcrumb.menu.recycle_bin",
  // backend/apps/menus/migrations/0027_add_global_group_and_halls_overview.py (egy: see egyPendingKeys.json)
  "/halls": "breadcrumb.menu.halls",
};

const DIRECTORY_KEYS: Record<string, string> = {
  "概览": "breadcrumb.menu.group_overview",
  "灵魂业务": "breadcrumb.menu.group_soul_ops",
  "流程协作": "breadcrumb.menu.group_workflow",
  "组织与领域": "breadcrumb.menu.group_org_realm",
  "社交": "breadcrumb.menu.group_social",
  "轮回": "breadcrumb.menu.group_rebirth",
  "系统设置": "breadcrumb.menu.group_settings",
  "全局": "breadcrumb.menu.group_global",
};

type GlossableNode = Pick<SidebarMenu, "path" | "name" | "menu_type" | "name_en">;

/** 给定一个菜单树节点，找它对应的译名 key；新增/改名后未登记则返回 null。 */
export function menuTranslationKey(node: GlossableNode): string | null {
  if (!isDirectory(node) && node.path) {
    return LEAF_KEYS[node.path] ?? null;
  }
  return DIRECTORY_KEYS[node.name] ?? null;
}

export type MenuGlossParts = { primary: string; gloss?: string };

/**
 * 叫法按文明分的菜单(Design v4 第十二批 1.2):底键是中性的「去处请求 / 去处计划」,地府在 `_by_civ.cn` 里保留
 * 「受刑…」。库里的 `Menu.name` 是迁移写的「受刑请求 / 受刑计划」,所以这两项**连 zh-Hans 也读语言包**,
 * 不然别的文明的官员在中文界面上照样看见「受刑」。
 */
const CIV_WORDED_PATHS = new Set(["/sentence-requests", "/sentence-plans"]);

/**
 * 面包屑 / 页面 H1 共用的对照渲染逻辑：
 * - zh-Hans 下界面语言和源数据语言相同，不需要对照，原样显示中文名。
 * - 其它语言下，找到译名就"译名在前、中文原名在后（小字）"；找不到译名
 *   （key 未登记，或 t() 缺翻译原样吐回 key）就退化成只显示中文。
 */
export function menuGlossParts(
  node: GlossableNode,
  locale: Locale,
  t: (key: string) => string,
  /** 此刻所在的殿的文明(`useHallCivilization`),只给 `CIV_WORDED_PATHS` 用。 */
  civilization?: string | null
): MenuGlossParts {
  if (node.path && CIV_WORDED_PATHS.has(node.path) && !isDirectory(node)) {
    const key = civKey(t, LEAF_KEYS[node.path], civilization);
    return locale === "egy" ? { primary: t(key), gloss: node.name } : { primary: t(key) };
  }
  if (locale === "zh-Hans") return { primary: node.name };
  // The row's own English first: a menu an administrator added has no key below.
  if (locale === "en" && node.name_en) return { primary: node.name_en };
  const key = menuTranslationKey(node);
  // No word for it: English for a Kemet reader, never the Chinese (5-小10).
  if (!key) return { primary: node.name_en || node.name };
  const translated = t(key);
  if (translated === key) return { primary: node.name_en || node.name };
  // English reads as English. Kemet keeps the original beside it: its words are not ones a reader can place.
  return locale === "en" ? { primary: translated } : { primary: translated, gloss: node.name };
}

/**
 * 一条 path 在这种语言里叫什么。菜单树里没有它(看的人没有这一项,5-小9)时读语言包,语言包也没有才写 path 本身。
 */
export function menuNameOfPath(
  nodes: SidebarMenu[],
  path: string,
  locale: Locale,
  t: (key: string) => string,
  civilization?: string | null
): string {
  const node = findMenuByPath(nodes, path);
  if (node) return menuGlossParts(node, locale, t, civilization).primary;
  const key = LEAF_KEYS[path];
  const name = key ? t(key) : "";
  return name && name !== key ? name : path;
}

/** 按 path 精确查找菜单树节点（用于页面 H1 旁边的中文原名对照）。 */
export function findMenuByPath(nodes: SidebarMenu[], path: string): SidebarMenu | null {
  for (const node of nodes) {
    if (node.path === path) return node;
    const kids = node.children;
    if (kids?.length) {
      const found = findMenuByPath(kids, path);
      if (found) return found;
    }
  }
  return null;
}
