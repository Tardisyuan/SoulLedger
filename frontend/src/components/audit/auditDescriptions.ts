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
  // 官员账号(`apps/authentication`):邀请、密码、登录设备、指纹、两步验证、批量启停。
  [/^管理员邀请官员 (.+)\(重发\)$/, "officer_reinvited", "email"],
  [/^管理员邀请官员 (.+)$/, "officer_invited", "email"],
  [/^管理员重置官员密码:旧密码作废、所有设备已退出,发出 24 小时一次性设置链接$/, "officer_password_reset_by_admin"],
  [/^官员通过邀请链接设置了密码$/, "officer_invite_accepted"],
  [/^官员通过管理员发的设置链接设置了密码$/, "officer_setup_link_used"],
  [/^官员申请邮箱重置密码,重置信已发出$/, "officer_reset_requested"],
  [/^官员通过邮箱链接重置密码$/, "officer_reset_done"],
  [/^官员修改密码,其他设备已退出$/, "officer_password_changed"],
  [/^官员邮箱已验证$/, "officer_email_verified"],
  [/^忘记密码求助:(.+),已通知 (\d+) 位能管理用户的官员$/, "officer_password_help", "name", "n"],
  [/^官员退出登录设备:(.*)$/, "officer_device_signed_out", "device"],
  [/^官员退出其他全部登录设备\((\d+) 台\)$/, "officer_other_devices_signed_out", "n"],
  [/^管理员强退会话:(\S+) · (.*)$/, "officer_session_ended", "name", "device"],
  [/^管理员强退 (\S+) 的全部会话\((\d+) 台\)$/, "officer_sessions_ended", "name", "n"],
  [/^开启指纹登录\(这部手机\)$/, "device_login_on"],
  [/^关闭指纹登录\(这部手机\)$/, "device_login_off"],
  [/^指纹登录失效:密码已修改或被重置$/, "device_login_ended_password"],
  [/^指纹登录失效:(?:登录设备被退出|这台设备被退出)$/, "device_login_ended_signed_out"],
  [/^指纹登录失效:账号曾被停用$/, "device_login_ended_deactivated"],
  [/^两步验证已开启$/, "mfa_on"],
  [/^两步验证已关闭$/, "mfa_off"],
  [/^恢复码已重新生成,旧码作废$/, "mfa_codes_renewed"],
  [/^管理员重置两步验证:([^]*)$/, "mfa_reset_by_admin", "reason"],
  [/^两步验证连续 (\d+) 次不通过,锁定 (\d+) 分钟$/, "mfa_locked", "n", "minutes"],
  [/^两步验证不通过\(.+\)$/, "mfa_failed"],
  [/^用恢复码通过两步验证$/, "mfa_recovery_used"],
  [/^推送设备被另一个账号登记\((\S+) → (\S+)\)$/, "push_device_taken", "from", "to"],
  [/^Batch BATCH_UPDATE on (\d+) user$/, "officer_batch", "n"],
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
