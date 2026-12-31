type T = (key: string, params?: Record<string, string>) => string;

/** 登录日志 `failure_reason` 里认得的代码 → `audit.login_log.reason.*`。键是一句话,值是库里出现过的写法。 */
const REASONS: Record<string, readonly string[]> = {
  // 第二个是 5-小7 之前直接存进库的英文句子。
  bad_credentials: ["bad_credentials", "No active account found with the given credentials", "invalid_credentials", "status_401"],
  account_disabled: ["account_disabled"],
  mfa_wrong: ["mfa_wrong"],
  mfa_expired: ["mfa_expired"],
  mfa_locked: ["mfa_locked"],
  soul_recycled: ["soul_recycled"],
  device_login_invalid: ["device_login_invalid"],
  device_login_revoked: ["device_login_revoked"],
};

/** 登录失败的原因,按读者的语言。认不出的不把代码甩给人看:写「其他原因」,原文放在括号里供查。 */
export function loginFailureLabel(t: T, reason: string | null | undefined): string {
  if (!reason) return "";
  const code = reason.split(":")[0];
  const known = Object.keys(REASONS).find((key) => REASONS[key].includes(code));
  return known ? t(`audit.login_log.reason.${known}`) : t("audit.login_log.reason.other", { code: reason });
}

/** 登录设备的名字:服务端登录时按 UA 写定(`signin_sessions.py::label_for`),里面只有这两处是中文句子。 */
export function deviceName(t: T, label: string): string {
  if (label === "未知设备") return t("profile.devices.unknown");
  return label.startsWith("官员 App") ? label.replace("官员 App", t("profile.devices.officer_app")) : label;
}
