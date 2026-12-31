import { describe, expect, it } from "vitest";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh-Hans.json";
import { deviceName, loginFailureLabel } from "../signInLabels";

const translate = (bundle: object) => (key: string, params?: Record<string, string>) => {
  const text = key.split(".").reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], bundle);
  if (typeof text !== "string") return key;
  return text.replace(/\{\{(\w+)\}\}/g, (_, name: string) => params?.[name] ?? "");
};

describe("loginFailureLabel", () => {
  it("says a known code, and the English sentence older rows hold, in the reader's words", () => {
    const t = translate(zh);
    expect(loginFailureLabel(t, "bad_credentials")).toBe("用户名或密码不对");
    expect(loginFailureLabel(t, "No active account found with the given credentials")).toBe("用户名或密码不对");
    expect(loginFailureLabel(t, "mfa_wrong")).toBe("两步验证码不对");
    expect(loginFailureLabel(t, "device_login_revoked:password_changed")).toBe("面容或指纹登录已失效");
    expect(loginFailureLabel(translate(en), "account_disabled")).toBe("Account deactivated");
  });

  it("keeps an unknown one as a note, and says nothing for a success", () => {
    expect(loginFailureLabel(translate(zh), "OperationalError")).toBe("其他原因（OperationalError）");
    expect(loginFailureLabel(translate(zh), "")).toBe("");
  });
});

describe("deviceName", () => {
  it("translates the two Chinese phrases the server writes and leaves the rest alone", () => {
    const t = translate(en);
    expect(deviceName(t, "未知设备")).toBe("Unknown device");
    expect(deviceName(t, "官员 App · iPhone")).toBe("Officer app · iPhone");
    expect(deviceName(t, "macOS · Safari")).toBe("macOS · Safari");
  });
});
