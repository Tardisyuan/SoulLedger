import { roleLabel } from "@/src/lib/domainNames";

type T = (key: string, params?: Record<string, string>) => string;
type Changes = Record<string, unknown> | null | undefined;

/** 代看的两行摘要从 `changes` 按界面语言现拼(库里存的描述是 zh 固定句式)。其它动作返回 null。 */
export function impersonationSummary(action: string, changes: Changes, t: T): string | null {
  if (!changes) return null;
  const name = String(changes.target_name ?? "");
  const minutes = String(changes.minutes ?? 0);
  const pages = String(changes.pages ?? 0);
  // 进殿查看(第五十四批 O-2):changes 里是 `hall`(殿代号),没有被看的人与理由。
  if (typeof changes.hall === "string") {
    if (action === "IMPERSONATE_START") return t("halls.audit.view_start", { hall: changes.hall });
    if (action === "IMPERSONATE_END") return t("halls.audit.view_end", { hall: changes.hall, minutes, pages });
  }
  if (action === "IMPERSONATE_START") {
    return t("audit.descriptions.impersonate_start", { name, reason: String(changes.reason ?? "") });
  }
  if (action === "IMPERSONATE_END") return t("audit.descriptions.impersonate_end", { name, minutes, pages });
  return null;
}

/**
 * 后端存的描述是写死一种语言的固定句式(存库原样,向后兼容);认得的按界面语言重说,认不得的原样显示(5-小11)。
 * 后面几项依次是各捕获组对应的词条参数;`role` 与 `source` 换成角色名。
 */
const KNOWN: [pattern: RegExp, key: string, ...params: string[]][] = [
  [/^hall settings (.+)$/, "hall_settings", "code"],
  [/^hall seal glyphs (.+)$/, "hall_seal_glyphs", "code"],
  [/^hall assistant switch (.+)$/, "hall_assistant_switch", "code"],
  [/^hall activated (.+)$/, "hall_activated", "code"],
  [/^hall deactivated (.+)$/, "hall_deactivated", "code"],
  [/^hall moved (\S+) -> (\S+?): ([^]*)$/, "hall_moved", "from", "to", "reason"],
  [/^civilization moved (\S+) -> (\S+?): ([^]*)$/, "civilization_moved", "from", "to", "reason"],
  [/^officer handover (\S+) -> (\S+)$/, "officer_handover", "from", "to"],
  [/^Permission added to role (.+)$/, "grant_added", "role"],
  [/^Permission removed from role (.+)$/, "grant_removed", "role"],
  [/^Permission updated on role (.+)$/, "grant_updated", "role"],
  [/^Role (.+) permissions (?:replaced|updated)$/, "role_permissions", "role"],
  [/^Data scope of role (.+) changed$/, "role_scope", "role"],
  [/^Role (.+) created as a copy of (.+)$/, "role_copied", "role", "source"],
];

export function describeAudit(description: string, t: T): string {
  for (const [pattern, key, ...names] of KNOWN) {
    const found = pattern.exec(description);
    if (!found) continue;
    const params: Record<string, string> = Object.fromEntries(names.map((name, i) => [name, found[i + 1]]));
    if (params.role) params.role = roleLabel(t, params.role);
    if (params.source) params.source = roleLabel(t, params.source);
    return t(`audit.descriptions.${key}`, params);
  }
  return description;
}
