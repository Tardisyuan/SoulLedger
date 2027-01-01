/**
 * 殿列表的停用 / 启用按钮(分殿 1A):后端是 `IsHallLessAdminPermission` + 按 `scope_to_tenant(field="pk")` 取殿 ——
 * SYSTEM_ADMIN 每一殿,文明 ADMIN 本文明各殿(别的文明 404),绑殿 ADMIN 403。按钮照这条规则画:
 * 有的地方要有,没有的地方要没有。新建的殿(不在四个种子殿里)按行上的 `civilization` 判。
 */
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { tenantsApi, usersApi, type Tenant } from "@soulledger/core/api";
import TenantsPage from "@/app/tenants/page";
import { useTenant } from "@/src/contexts/TenantContext";
import { OfficerInviteDialog } from "@/src/components/users/OfficerInviteDialog";
import { showToast } from "@/src/components/ui/Toast";
import { renderWithProviders } from "./support/render";
import { tZh } from "./support/zhBundle";

jest.mock("@/src/contexts/TenantContext", () => ({
  ...jest.requireActual("@/src/contexts/TenantContext"),
  useTenant: jest.fn(),
}));
jest.mock("@/src/components/impersonation/useImpersonation", () => ({
  ...jest.requireActual("@/src/components/impersonation/useImpersonation"),
  useImpersonation: jest.fn(() => null),
}));
jest.mock("@soulledger/core/api", () => ({
  ...jest.requireActual("@soulledger/core/api"),
  tenantsApi: {
    list: jest.fn(), get: jest.fn(), create: jest.fn(),
    setupGaps: jest.fn(async () => ({ data: [{ code: "CN_NEW_2", missing: ["city_god", "judge"] }] })),
  },
  usersApi: { invite: jest.fn() },
  permApi: { roles: { list: jest.fn(async () => ({ data: ["SYSTEM_ADMIN", "ADMIN", "GUARDIAN", "SOUL"].map((name) => ({ name, is_builtin: true })) })) } },
}));
jest.mock("@/src/components/ui/Toast", () => ({ ...jest.requireActual("@/src/components/ui/Toast"), showToast: jest.fn() }));
let mockSearch = "";
jest.mock("next/navigation", () => ({
  ...jest.requireActual("next/navigation"),
  useSearchParams: () => new URLSearchParams(mockSearch),
}));
jest.mock("@/src/components/layout/MenuGloss", () => ({ MenuGloss: () => null }));
jest.mock("@/src/components/plaque/Plaque", () => ({
  ...jest.requireActual("@/src/components/plaque/Plaque"),
  usePlaque: () => undefined,
}));

const hall = (code: string, civilization: string, id: number): Tenant =>
  ({ id, code, display_name: `name of ${code}`, is_active: true, civilization, seal_glyphs: [] }) as unknown as Tenant;
const HALLS = [
  hall("CN_DIYU", "CHINESE", 1),
  hall("CN_NEW_2", "CHINESE", 2), // a hall an administrator made: not one of the four seeded codes
  hall("EG_DUAT", "EGYPTIAN", 3),
  hall("ODD_HALL", "UNKNOWN", 4),
];

function asUser(role: string, tenant: { code: string } | null, civilization: string | null = null) {
  (useTenant as jest.Mock).mockReturnValue({
    user: { id: 1, username: "u", display_name: "U", email: "", role, permissions: [], tenant, civilization },
    tenantCode: tenant?.code ?? null, setUser: jest.fn(), logout: jest.fn(), permissionsReady: true,
  });
}

async function togglesShown() {
  (tenantsApi.list as jest.Mock).mockResolvedValue({ data: { count: HALLS.length, results: HALLS } });
  renderWithProviders(<TenantsPage />);
  await screen.findByText("EG_DUAT", { selector: "td" });
  return Object.fromEntries(
    HALLS.map((h) => {
      const row = screen.getByText(h.code, { selector: "td" }).closest("tr") as HTMLElement;
      return [h.code, within(row).queryByTestId("hall-deactivate-open") !== null];
    }),
  );
}

describe("殿列表:停用 / 启用给谁画", () => {
  it("SYSTEM_ADMIN:每一殿,认不出文明的也有", async () => {
    asUser("SYSTEM_ADMIN", null);
    expect(await togglesShown()).toEqual({ CN_DIYU: true, CN_NEW_2: true, EG_DUAT: true, ODD_HALL: true });
  });

  it("中国的文明 ADMIN:本文明两殿(含新建的),埃及与认不出的没有", async () => {
    asUser("ADMIN", null, "CHINESE");
    expect(await togglesShown()).toEqual({ CN_DIYU: true, CN_NEW_2: true, EG_DUAT: false, ODD_HALL: false });
  });

  it("没有文明的无殿 ADMIN:哪一殿都没有(后端什么都不给它)", async () => {
    asUser("ADMIN", null, null);
    expect(await togglesShown()).toEqual({ CN_DIYU: false, CN_NEW_2: false, EG_DUAT: false, ODD_HALL: false });
  });

  it("绑殿 ADMIN:连自己那一殿也没有(后端 403)", async () => {
    asUser("ADMIN", { code: "CN_DIYU" });
    expect(await togglesShown()).toEqual({ CN_DIYU: false, CN_NEW_2: false, EG_DUAT: false, ODD_HALL: false });
  });
});

describe("从全局搜索落到一座殿", () => {
  afterEach(() => { mockSearch = ""; });

  it("?hall= 只列那一殿,并给回到全部的链接;不带时列全部、没有这个链接", async () => {
    asUser("SYSTEM_ADMIN", null);
    mockSearch = "hall=EG_DUAT";
    (tenantsApi.get as jest.Mock).mockResolvedValue({ data: HALLS[2] });
    renderWithProviders(<TenantsPage />);
    await screen.findByText("EG_DUAT", { selector: "td" });
    expect(screen.queryByText("CN_DIYU", { selector: "td" })).toBeNull();
    expect(tenantsApi.get).toHaveBeenCalledWith("EG_DUAT");
    expect(screen.getByRole("link", { name: tZh("tenants.show_all") })).toHaveAttribute("href", "/tenants");
    cleanup();
    mockSearch = "";
    await togglesShown();
    expect(screen.queryByRole("link", { name: tZh("tenants.show_all") })).toBeNull();
  });
});

describe("邀请官员:停用的殿", () => {
  it("409 hall_inactive 说出原因,不是「用户创建失败」", async () => {
    asUser("ADMIN", { code: "CN_DIYU" });
    (tenantsApi.list as jest.Mock).mockResolvedValue({ data: { count: 1, results: [HALLS[0]] } });
    (usersApi.invite as jest.Mock).mockRejectedValue({ isAxiosError: true, response: { status: 409, data: { code: "hall_inactive" } } });
    renderWithProviders(<OfficerInviteDialog isOpen onClose={jest.fn()} />);
    await screen.findByRole("option", { name: tZh("users.roles.GUARDIAN") });
    fireEvent.change(screen.getByLabelText(new RegExp(tZh("users.email"))), { target: { value: "late@example.com" } });
    fireEvent.click(screen.getByRole("button", { name: tZh("officerInvite.send") }));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(tZh("users.refusal.hall_inactive"), "error"));
    expect(showToast).not.toHaveBeenCalledWith(tZh("users.create_error"), "error");
  });
});

describe("邀请官员的角色", () => {
  const roles = async (tenant: { code: string } | null, civilization: string | null) => {
    asUser("ADMIN", tenant, civilization);
    renderWithProviders(<OfficerInviteDialog isOpen onClose={jest.fn()} />);
    const guardian = await screen.findByRole("option", { name: tZh("users.roles.GUARDIAN") });
    const select = guardian.closest("select") as HTMLSelectElement;
    return { offered: Array.from(select.options).map((o) => o.value), chosen: select.value };
  };

  it("绑殿 ADMIN 没有「管理员」;文明 ADMIN 有,但平时不默认选它", async () => {
    expect(await roles({ code: "CN_DIYU" }, null)).toEqual({ offered: ["GUARDIAN"], chosen: "GUARDIAN" });
    cleanup();
    expect(await roles(null, "CHINESE")).toEqual({ offered: ["ADMIN", "GUARDIAN"], chosen: "GUARDIAN" });
  });
});

describe("殿还差什么", () => {
  it("写在缺东西的那一行,别的行没有", async () => {
    asUser("SYSTEM_ADMIN", null);
    await togglesShown();
    const note = await screen.findByTestId("hall-gaps");
    expect(note.closest("tr")).toHaveTextContent("CN_NEW_2");
    expect(note).toHaveTextContent(`${tZh("halls.gaps.city_god")}、${tZh("halls.gaps.judge")}`);
    expect(note).not.toHaveTextContent(tZh("halls.gaps.soul"));
  });
});

describe("建殿之后", () => {
  it("接着打开「邀请官员」,新殿已选好", async () => {
    asUser("SYSTEM_ADMIN", null);
    const made = hall("GR_NEW", "GREEK", 9);
    (tenantsApi.list as jest.Mock).mockResolvedValue({ data: { count: 5, results: [...HALLS, made] } });
    (tenantsApi.create as jest.Mock).mockResolvedValue({ data: made });
    renderWithProviders(<TenantsPage />);
    fireEvent.click(await screen.findByTestId("hall-create-open"));
    const form = document.getElementById("create-hall-form") as HTMLFormElement;
    const [code, name] = Array.from(form.querySelectorAll("input"));
    fireEvent.change(code, { target: { value: "GR_NEW" } });
    fireEvent.change(name, { target: { value: "新殿" } });
    fireEvent.change(form.querySelector("select") as HTMLSelectElement, { target: { value: "GREEK" } });
    expect(document.getElementById("officer-invite-form")).toBeNull();
    fireEvent.submit(form);
    await waitFor(() => expect(document.getElementById("officer-invite-form")).not.toBeNull());
    const invite = document.getElementById("officer-invite-form") as HTMLFormElement;
    await waitFor(() => expect((invite.querySelector("select") as HTMLSelectElement).value).toBe("GR_NEW"));
    expect(document.getElementById("create-hall-form")).toBeNull();
    // 新殿先要的是殿管理员;系统管理员与灵魂不在可选之列。
    const role = invite.querySelectorAll("select")[1];
    await waitFor(() => expect(Array.from(role.options).map((o) => o.value)).toEqual(["ADMIN", "GUARDIAN"]));
    expect(role.value).toBe("ADMIN");
  });
});
