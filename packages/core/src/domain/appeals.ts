/**
 * 审判申诉(第五十二批)两端共用的纯规则。接口在 `api/judgment.ts`(官员)与 `api/soul.ts`(灵魂)。
 */

/** 每件审判最多申诉两次,被认领之后撤回也算一次,没人认领时撤回不计(backend `appeals.APPEAL_MAX_ROUNDS`)。 */
export const APPEAL_MAX_ROUNDS = 2;

/** 改判补偿:已执行的每一站一笔 COMPENSATION 功德(`AppealCompensationSerializer`;生成的类型把它写成 unknown[])。 */
export interface AppealCompensation {
  id: string;
  weight: number;
  /** 后端写的「申诉改判补偿:{案号} 第 N 站(租户),原判 X → Y」。 */
  description: string;
  /** 受刑计划里的第几站;原处置(不在计划里)为 null。 */
  order: number | null;
}

/**
 * 撤回确认里「还能申诉 {left} 次」:2 − 这件审判已经提过的轮数(含正在撤回的这一轮)。
 * 0 时用 `withdraw_body_last`(第五十二批,用户决定)。还没人认领的(`claimed` = false)这一轮不计(2027-01-01)。
 */
export function appealsLeftAfterWithdraw(roundsFiled: number, claimed = true): number {
  return Math.max(0, APPEAL_MAX_ROUNDS - roundsFiled + (claimed ? 0 : 1));
}

/**
 * 终审那一站的名字,给 `appeals.ladder_final`「终审 · {{name}}」用(第五十五批 55c):节点名本身多带
 * 「 · 终审」(`workflow/templates.py`:「酆都大帝 · 终审」「Christ · 终审」),原样套会成「终审 · 酆都大帝 · 终审」。
 * 只去掉末尾那一段;没有就原样。
 */
export function finalStationName(name: string): string {
  const suffix = " · 终审";
  return name.endsWith(suffix) ? name.slice(0, -suffix.length) : name;
}
