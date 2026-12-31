/**
 * A dispatch is a residence, not a change of citizenship (2026-09-17).
 *
 * `app/dispatch/[id]/page.tsx` used to warn that executing "cannot be undone".
 * Now an EXECUTED record is an ongoing residence: the soul goes home by itself
 * when its disposition there is executed, and the home tenant can end it early
 * through `return-home/` with a written reason. The backend decides who may
 * (home tenant or ADMIN); the page offers the action behind `dispatch.return`.
 */
import { screen, fireEvent, waitFor } from "@testing-library/react";

// Same `React.use` shim as dispatchApproveConfirms.test.tsx — see the note there
// for what it can and cannot prove.
jest.mock("react", () => {
  const actual = jest.requireActual("react");
  return {
    ...actual,
    use: <T,>(value: Promise<T> | T): T => {
      if (value && typeof (value as { then?: unknown }).then === "function") {
        return { id: "d1" } as unknown as T;
      }
      return value as T;
    },
  };
});

import DispatchDetailPage from "@/app/dispatch/[id]/page";
import { dispatchApi } from "@soulledger/core/api";
import { renderWithProviders } from "./support/render";
import { mockShowToast } from "./support/mocks";

jest.mock("@soulledger/core/api", () => ({
  dispatchApi: {
    get: jest.fn(),
    approve: jest.fn(),
    reject: jest.fn(),
    execute: jest.fn(),
    returnHome: jest.fn().mockResolvedValue({ data: {} }),
  },
}));

jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));
// Which hall the viewer sits in (rbac-web M-1): the buttons follow the same side the backend checks.
let mockHall: string | null = "CN_DIYU";
let mockRole = "MODERATOR";
// The civilization a hall-less ADMIN administers (stage 1A); null for everyone else.
let mockCiv: string | null = null;
jest.mock("@/src/contexts/TenantContext", () => ({
  useTenant: () => ({
    user: { id: 1, username: "cn_mod", role: mockRole, civilization: mockCiv, tenant: mockHall ? { code: mockHall } : null, permissions: [...mockHeld] },
    isAdmin: mockRole === "ADMIN",
  }),
}));
// 进殿查看(只读):非空时 usePermissions 的 ownsHall 只认自己那一殿,写类控件被 ViewingLock 置灰。
let mockViewing: { hallView: boolean } | null = null;
jest.mock("@/src/components/impersonation/useImpersonation", () => ({
  ...jest.requireActual("@/src/components/impersonation/useImpersonation"),
  useImpersonation: () => mockViewing,
}));
jest.mock("@/src/contexts/I18nContext", () => require("./support/mocks").i18nMock({ formatDateTime: (v: string) => v ?? "", locale: "en", hydrated: true }));
jest.mock("@/src/contexts/ToastContext", () => require("./support/mocks").toastMock());

// Real `RequirePermission` and real `usePermissions`, fed a mutable permission list through the user
// (suiteShape.test.ts forbids stubbing the gate). ADMIN holds everything, as in the hook.
let mockHeld = new Set<string>();

const mockedGet = dispatchApi.get as jest.Mock;
const mockedReturn = dispatchApi.returnHome as jest.Mock;

function renderPage(status: string, extra: Record<string, unknown> = {}) {
  mockedGet.mockResolvedValue({
    data: { id: "d1", status, soul_name: "孟婆", reason: "先在彼处受罚", source_tenant_code: "CN_DIYU",
            target_tenant_code: "EG_DUAT", executed_at: "2026-09-17T00:00:00Z", returned_at: null, ...extra },
  });
  return renderWithProviders(<DispatchDetailPage params={Promise.resolve({ id: "d1" })} />, { i18n: false });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockHeld = new Set(["dispatch.return", "dispatch.execute"]);
  mockHall = "CN_DIYU";
  mockRole = "MODERATOR";
  mockCiv = null;
  mockViewing = null;
});

describe("ending a residence", () => {
  it("needs a reason, then posts it", async () => {
    renderPage("EXECUTED");
    fireEvent.click(await screen.findByRole("button", { name: "dispatch.return_home" }));
    expect(await screen.findByText("dispatch.return_home_warning")).toBeInTheDocument();
    const buttons = screen.getAllByRole("button", { name: "dispatch.return_home" });
    const confirm = buttons[buttons.length - 1];
    expect(confirm).toBeDisabled();

    fireEvent.change(screen.getByLabelText("dispatch.return_home_reason"), { target: { value: "  刑满,提前送回  " } });
    fireEvent.click(confirm);

    await waitFor(() => expect(mockedReturn).toHaveBeenCalledWith("d1", "刑满,提前送回", false));
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith("dispatch.return_home_success", "success"));
  });

  it("says why when an open judgment blocks the return", async () => {
    mockedReturn.mockRejectedValueOnce({ response: { status: 409, data: { code: "open_judgment", detail: "x" } } });
    renderPage("EXECUTED");
    fireEvent.click(await screen.findByRole("button", { name: "dispatch.return_home" }));
    fireEvent.change(screen.getByLabelText("dispatch.return_home_reason"), { target: { value: "送回" } });
    const buttons = screen.getAllByRole("button", { name: "dispatch.return_home" });
    fireEvent.click(buttons[buttons.length - 1]);
    await waitFor(() =>
      expect(mockShowToast).toHaveBeenCalledWith("dispatch.return_home_blocked_open_judgment", "error"));
    expect(mockShowToast).not.toHaveBeenCalledWith("dispatch.return_home_error", "error");
  });

  it("offers a forced recall once the judgment there is past its deadline, and only then sends force", async () => {
    mockedReturn.mockRejectedValueOnce({ response: { status: 409, data: { code: "open_judgment", can_force: true } } });
    renderPage("EXECUTED");
    fireEvent.click(await screen.findByRole("button", { name: "dispatch.return_home" }));
    expect(screen.queryByText("dispatch.return_home_can_force")).toBeNull();
    fireEvent.change(screen.getByLabelText("dispatch.return_home_reason"), { target: { value: "等不下去" } });
    const buttons = screen.getAllByRole("button", { name: "dispatch.return_home" });
    fireEvent.click(buttons[buttons.length - 1]);

    expect(await screen.findByText("dispatch.return_home_can_force")).toBeInTheDocument();
    expect(mockedReturn).toHaveBeenLastCalledWith("d1", "等不下去", false);
    expect(mockShowToast).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "dispatch.return_home_force" }));
    await waitFor(() => expect(mockedReturn).toHaveBeenLastCalledWith("d1", "等不下去", true));
  });

  it("keeps the generic message for any other failure", async () => {
    mockedReturn.mockRejectedValueOnce({ response: { status: 409, data: { detail: "not ongoing" } } });
    renderPage("EXECUTED");
    fireEvent.click(await screen.findByRole("button", { name: "dispatch.return_home" }));
    fireEvent.change(screen.getByLabelText("dispatch.return_home_reason"), { target: { value: "送回" } });
    const buttons = screen.getAllByRole("button", { name: "dispatch.return_home" });
    fireEvent.click(buttons[buttons.length - 1]);
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith("dispatch.return_home_error", "error"));
  });

  it("is not offered without dispatch.return", async () => {
    mockHeld = new Set(["dispatch.execute"]);
    renderPage("EXECUTED");
    await screen.findByText("孟婆");
    expect(screen.queryByRole("button", { name: "dispatch.return_home" })).toBeNull();
  });

  it.each(["APPROVED", "RETURNED", "PROPOSED"])("is not offered on a %s record", async (status) => {
    renderPage(status, status === "RETURNED" ? { returned_at: "2026-09-18T00:00:00Z" } : {});
    await screen.findByText("孟婆");
    expect(screen.queryByRole("button", { name: "dispatch.return_home" })).toBeNull();
  });

  it("shows when the soul returned", async () => {
    renderPage("RETURNED", { returned_at: "2026-09-18T00:00:00Z" });
    expect(await screen.findByText("dispatch.returned_at")).toBeInTheDocument();
    expect(screen.getByText("2026-09-18T00:00:00Z")).toBeInTheDocument();
  });
});

describe("executing a dispatch", () => {
  it("warns about a residence, not an irreversible transfer", async () => {
    mockHall = "EG_DUAT";
    renderPage("APPROVED", { executed_at: null });
    fireEvent.click(await screen.findByRole("button", { name: "dispatch.execute" }));
    expect(await screen.findByText("dispatch.execute_warning")).toBeInTheDocument();
  });
});

// 批准 / 驳回 / 执行只给目标殿,送回只给原属殿(= 发起殿);SYSTEM_ADMIN 两边都有,文明 ADMIN 有本文明那一边,
// 绑殿 ADMIN 与殿内其他角色一样。
describe("which hall sees which button", () => {
  const ALL = ["dispatch.approve", "dispatch.reject", "dispatch.execute", "dispatch.return", "dispatch.manage"];
  const name = (n: string) => screen.queryByRole("button", { name: n });

  it.each([
    ["the target hall", "EG_DUAT", "MODERATOR", true, null],
    ["the sending hall", "CN_DIYU", "MODERATOR", false, null],
    ["a hall-bound ADMIN of the sending hall", "CN_DIYU", "ADMIN", false, null],
    ["a third hall's ADMIN", "GR_HADES", "ADMIN", false, null],
    ["SYSTEM_ADMIN", null, "SYSTEM_ADMIN", true, null],
    ["the target civilization's ADMIN", null, "ADMIN", true, "EGYPTIAN"],
    ["the sending civilization's ADMIN", null, "ADMIN", false, "CHINESE"],
    ["a third civilization's ADMIN", null, "ADMIN", false, "GREEK"],
  ])("PROPOSED, %s: approve / reject %s", async (_who, hall, role, shown, civ) => {
    mockHeld = new Set(ALL);
    mockHall = hall;
    mockRole = role;
    mockCiv = civ;
    renderPage("PROPOSED", { executed_at: null });
    await screen.findByText("孟婆");
    expect(!!name("dispatch.approve")).toBe(shown);
    expect(!!name("dispatch.reject")).toBe(shown);
  });

  it.each([
    ["EG_DUAT", "MODERATOR", true],
    ["CN_DIYU", "MODERATOR", false],
    ["CN_DIYU", "ADMIN", false],
    [null, "SYSTEM_ADMIN", true],
  ])("APPROVED in %s as %s: execute shown = %s", async (hall, role, shown) => {
    mockHeld = new Set(ALL);
    mockHall = hall;
    mockRole = role;
    renderPage("APPROVED", { executed_at: null });
    await screen.findByText("孟婆");
    expect(!!name("dispatch.execute")).toBe(shown);
  });

  it.each([
    ["CN_DIYU", "MODERATOR", true],
    ["EG_DUAT", "MODERATOR", false],
    ["EG_DUAT", "ADMIN", false],
    [null, "SYSTEM_ADMIN", true],
  ])("EXECUTED in %s as %s: return home shown = %s", async (hall, role, shown) => {
    mockHeld = new Set(ALL);
    mockHall = hall;
    mockRole = role;
    renderPage("EXECUTED");
    await screen.findByText("孟婆");
    expect(!!name("dispatch.return_home")).toBe(shown);
  });

  // 代看 / 进殿查看时系统管理员不再是「任一殿」(usePermissions.ownsHall 只认自己那一殿):既不是目标殿也不是原属殿,
  // 按钮连置灰的都不画。按文本找而不是按 role —— 置灰的控件在 inert 里,role 查询可能看不见它,那样漏画与置灰分不出来。
  it.each([
    ["PROPOSED", ["dispatch.approve", "dispatch.reject"]],
    ["APPROVED", ["dispatch.execute"]],
    ["EXECUTED", ["dispatch.return_home"]],
  ])("SYSTEM_ADMIN, viewing a hall: %s offers none of %j", async (status, buttons) => {
    mockHeld = new Set(ALL);
    mockHall = null;
    mockRole = "SYSTEM_ADMIN";
    mockViewing = { hallView: true };
    renderPage(status, status === "EXECUTED" ? {} : { executed_at: null });
    await screen.findByText("孟婆");
    for (const b of buttons) expect(screen.queryByText(b)).toBeNull();
  });

  it("the same SYSTEM_ADMIN, not viewing, is offered them (the control for the case above)", async () => {
    mockHeld = new Set(ALL);
    mockHall = null;
    mockRole = "SYSTEM_ADMIN";
    renderPage("PROPOSED", { executed_at: null });
    await screen.findByText("孟婆");
    expect(screen.queryByText("dispatch.approve")).not.toBeNull();
  });
});

it("the receiving hall reads the proposer as the sending hall's name, written as the other hall names are", async () => {
  mockHall = "EG_DUAT";
  renderPage("EXECUTED", { dispatched_by_name: null });
  const proposer = (await screen.findByText("dispatch.proposed_by")).nextElementSibling!;
  expect(proposer.textContent).toBe(screen.getByText("dispatch.source_tenant").nextElementSibling!.textContent);
  expect(proposer.querySelector(".font-mono")).toBeNull();
});
