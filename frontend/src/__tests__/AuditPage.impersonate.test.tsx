/**
 * 审计页按名字显示「开始代看 / 结束代看」两种动作(W6),描述从 `changes` 按界面语言现拼,
 * 而不是原样露出库里存的 zh 固定句式或词条键。用真实的 zh-Hans 词包,断言操作员读到的字。
 */
import { screen, waitFor } from "@testing-library/react";
import AuditPage from "@/app/audit/page";
import { auditApi } from "@soulledger/core/api";
import en from "@soulledger/core/messages/en.json";
import { describeAudit } from "@/src/components/audit/auditDescriptions";
import { tZh, zh } from "./support/zhBundle";
import { renderWithProviders } from "./support/render";

jest.mock("@soulledger/core/api", () => ({
  auditApi: {
    list: jest.fn(),
    exportCsv: jest.fn(),
    actions: jest.fn().mockResolvedValue({ data: [] }),
    resources: jest.fn().mockResolvedValue({ data: [] }),
  },
  tenantsApi: { list: jest.fn().mockResolvedValue({ data: { results: [] } }) },
  PAGE_SIZE: 20,
  menusApi: {
    all: jest.fn().mockResolvedValue({ data: [] }),
    list: jest.fn().mockResolvedValue({ data: { results: [] } }),
  },
}));
jest.mock("@/src/contexts/TenantContext", () => ({
  useTenant: () => ({ isAdmin: true, tenantCode: null, user: { role: "ADMIN", permissions: ["audit.read"] } }),
}));
jest.mock("@/src/contexts/I18nContext", () => ({
  useI18n: () => ({
    // Enum lookups probe a member's key and expect the key back on a miss (that is how an unknown member reads
    // as 未识别); every other key must exist.
    t: (key: string, params?: Record<string, string>) => (key.startsWith("audit.actions.") || key.startsWith("audit.resources.") ? tZh(key, params) : zh(key, params)),
    formatDateTime: (v: string) => v,
    formatDate: (v: string) => v,
    locale: "zh-Hans",
    hydrated: true,
  }),
}));

const entry = (over: Record<string, unknown>) => ({
  id: 1, resource: "user", resource_id: "3", user: "cui", user_display: "崔判官",
  ip_address: "10.0.0.1", timestamp: "2026-10-12T14:20:00Z", ...over,
});

function renderPage() {
  return renderWithProviders(<AuditPage />, { i18n: false });
}

it("两种代看动作有名字,描述按 changes 现拼", async () => {
  (auditApi.list as jest.Mock).mockResolvedValue({
    data: {
      count: 2,
      results: [
        entry({
          id: 2, action: "IMPERSONATE_END", timestamp: "2026-10-12T14:34:00Z", description: "以 孟婆 的身份查看 · 14 分钟 · 看过 6 个页面",
          changes: { target_name: "孟婆", minutes: 14, pages: 6 },
        }),
        entry({
          id: 1, action: "IMPERSONATE_START", description: "以 孟婆 的身份查看 · 理由：她说看不到「移交」菜单",
          changes: { target_name: "孟婆", reason: "她说看不到「移交」菜单" },
        }),
      ],
    },
  });
  const { container } = renderPage();

  expect((await screen.findAllByText("开始代看")).length).toBeGreaterThan(0);
  expect(screen.getAllByText("结束代看").length).toBeGreaterThan(0);
  expect(await screen.findByText("以 孟婆 的身份查看 · 理由：她说看不到「移交」菜单")).toBeInTheDocument();
  expect(screen.getByText("以 孟婆 的身份查看 · 14 分钟 · 看过 6 个页面")).toBeInTheDocument();
  // 没有露出词条键,也没有落进「无法识别」。
  expect(container.textContent).not.toMatch(/audit\.(actions|descriptions)\./);
  expect(container.querySelectorAll('[data-enum-state="unrecognized"]')).toHaveLength(0);
});

it("筛选项来自后端：动作走 audit.actions 词条(不显示后端 label),认不得的动作显示「未识别」;资源有词条的翻译，没有的原样", async () => {
  (auditApi.list as jest.Mock).mockResolvedValue({ data: { count: 0, results: [] } });
  (auditApi.actions as jest.Mock).mockResolvedValue({
    data: [
      { value: "BATCH_DELETE", label: "后端中文" },
      { value: "SOME_FUTURE_ACTION", label: "后端中文" },
    ],
  });
  (auditApi.resources as jest.Mock).mockResolvedValue({ data: ["soul", "tenant", "rebirth_application"] });
  renderPage();

  const action = await screen.findByRole("combobox", { name: zh("audit.filter_action") });
  const byValue = (select: HTMLElement, value: string) => select.querySelector(`option[value="${value}"]`)?.textContent;
  await waitFor(() => expect(byValue(action, "BATCH_DELETE")).toBe("批量删除"));
  expect(byValue(action, "SOME_FUTURE_ACTION")).toBe(zh("common.value.unrecognized"));
  expect(action.textContent).not.toContain("后端中文");
  expect(action.textContent).not.toContain("SOME_FUTURE_ACTION");

  const resource = screen.getByRole("combobox", { name: zh("audit.filter_resource") });
  await waitFor(() => expect(byValue(resource, "soul")).toBe("灵魂"));
  expect(byValue(resource, "tenant")).toBe("殿设置");
  expect(byValue(resource, "rebirth_application")).toBe("rebirth_application");
});

/** What `apps/authentication` stores (always Chinese), and what it must read as in English. */
it.each([
  ["管理员邀请官员 a@b.test", "officer_invited", { email: "a@b.test" }],
  ["管理员邀请官员 a@b.test(重发)", "officer_reinvited", { email: "a@b.test" }],
  ["管理员重置官员密码:旧密码作废、所有设备已退出,发出 24 小时一次性设置链接", "officer_password_reset_by_admin", {}],
  ["官员通过邀请链接设置了密码", "officer_invite_accepted", {}],
  ["官员通过管理员发的设置链接设置了密码", "officer_setup_link_used", {}],
  ["官员申请邮箱重置密码,重置信已发出", "officer_reset_requested", {}],
  ["官员通过邮箱链接重置密码", "officer_reset_done", {}],
  ["官员修改密码,其他设备已退出", "officer_password_changed", {}],
  ["官员邮箱已验证", "officer_email_verified", {}],
  ["忘记密码求助:lu,已通知 3 位能管理用户的官员", "officer_password_help", { name: "lu", n: "3" }],
  ["官员退出登录设备:macOS · Safari", "officer_device_signed_out", { device: "macOS · Safari" }],
  ["官员退出其他全部登录设备(2 台)", "officer_other_devices_signed_out", { n: "2" }],
  ["管理员强退会话:lu · macOS · Safari", "officer_session_ended", { name: "lu", device: "macOS · Safari" }],
  ["管理员强退 lu 的全部会话(2 台)", "officer_sessions_ended", { name: "lu", n: "2" }],
  ["开启指纹登录(这部手机)", "device_login_on", {}],
  ["关闭指纹登录(这部手机)", "device_login_off", {}],
  ["指纹登录失效:密码已修改或被重置", "device_login_ended_password", {}],
  ["指纹登录失效:登录设备被退出", "device_login_ended_signed_out", {}],
  ["指纹登录失效:这台设备被退出", "device_login_ended_signed_out", {}],
  ["指纹登录失效:账号曾被停用", "device_login_ended_deactivated", {}],
  ["两步验证已开启", "mfa_on", {}],
  ["两步验证已关闭", "mfa_off", {}],
  ["恢复码已重新生成,旧码作废", "mfa_codes_renewed", {}],
  ["管理员重置两步验证:lost phone", "mfa_reset_by_admin", { reason: "lost phone" }],
  ["两步验证连续 5 次不通过,锁定 15 分钟", "mfa_locked", { n: "5", minutes: "15" }],
  ["两步验证不通过(expired,不计次)", "mfa_failed", {}],
  ["用恢复码通过两步验证", "mfa_recovery_used", {}],
  ["推送设备被另一个账号登记(lu → cui)", "push_device_taken", { from: "lu", to: "cui" }],
  ["Batch BATCH_UPDATE on 8 user", "officer_batch", { n: "8" }],
])("account rows are said in the interface language: %s", (stored, key, params) => {
  const sentences = en.audit.descriptions as Record<string, string>;
  const t = jest.fn((k: string) => sentences[k.replace("audit.descriptions.", "")] ?? k);
  const said = describeAudit(stored, t);
  expect(t).toHaveBeenCalledWith(`audit.descriptions.${key}`, params);
  expect(said).toBe(sentences[key]);
  expect(said).not.toMatch(/\p{Script=Han}/u);
});
