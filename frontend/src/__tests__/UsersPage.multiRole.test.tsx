/**
 * app/users/page.tsx — one officer, several roles (2026-10-09), and the batch
 * activate / deactivate that had a backend and no client.
 *
 * Pinned:
 * - each row shows the primary role and every additional role as its own chip; the
 *   additional ones are marked (`data-extra-role`) and a row without any has none;
 *   a custom role is labelled by the role table's display_name;
 * - 「设置角色」 opens a dialog with the primary role and a checkbox list of the OTHER
 *   roles — never ADMIN, never SOUL, never the primary itself — pre-ticked from the
 *   user, and saves `{role, extra_roles}` through `usersApi.assignRoles`;
 * - an ADMIN primary disables the additional list and saves `extra_roles: []`
 *   (the server refuses ADMIN combined with anything);
 * - ticking rows raises the batch bar; 启用所选 / 停用所选 send exactly the ticked ids
 *   and the selection empties on success; a filter change empties it too;
 * - ABSENCE: without `user.manage` there is no checkbox column, no 设置角色 button and
 *   no bar — the page offers a non-admin nothing to click.
 */
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import UsersPage from "@/app/users/page";
import { usersApi, permApi } from "@soulledger/core/api";
import { renderWithProviders } from "./support/render";

jest.mock("@soulledger/core/api", () => ({
  usersApi: {
    list: jest.fn(),
    delete: jest.fn(),
    activate: jest.fn(),
    deactivate: jest.fn(),
    assignRoles: jest.fn(),
    batchActivate: jest.fn(),
    batchDeactivate: jest.fn(),
  },
  permApi: { roles: { list: jest.fn() } },
  handoverApi: { officers: jest.fn().mockResolvedValue({ data: [] }), preview: jest.fn(), commit: jest.fn() },
  officerRefusalOf: () => null,
  handoverProblemsOf: () => null,
  PAGE_SIZE: 20,
  openWorkOf: (e: { response?: { status?: number; data?: { code?: string; open_work?: object } } }) =>
    e?.response?.status === 409 && e.response.data?.code === "officer_has_open_work" ? e.response.data.open_work : null,
}));

const mockToast = jest.fn();
jest.mock("@/src/components/ui/Toast", () => ({
  showToast: (...args: unknown[]) => mockToast(...args),
}));

jest.mock("@/src/contexts/I18nContext", () => ({
  useI18n: () => ({
    // Echoes the key, except for the built-in role enum: DomainEnum treats an
    // echoed key as "no translation" (data-enum-state="unrecognized"), so the
    // double has to translate those or the chips could never read as known.
    t: (key: string, params?: Record<string, string>) =>
      key.startsWith("users.roles.") ? `label.${key.slice("users.roles.".length)}` : params ? `${key}:${Object.values(params).join(",")}` : key,
    locale: "zh-Hans",
    hydrated: true,
  }),
}));

let mockUser: Record<string, unknown> = { id: 1, username: "yama", role: "ADMIN", tenant: null, permissions: ["user.manage"] };
jest.mock("@/src/contexts/TenantContext", () => ({ useTenant: () => ({ user: mockUser }) }));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/src/components/layout/MenuGloss", () => ({ MenuGloss: () => null }));

const mockUsers = usersApi.list as jest.Mock;
const mockRoles = permApi.roles.list as jest.Mock;
const mockAssign = usersApi.assignRoles as jest.Mock;
const mockBatchActivate = usersApi.batchActivate as jest.Mock;
const mockBatchDeactivate = usersApi.batchDeactivate as jest.Mock;

const role = (over: Record<string, unknown>) => ({
  id: 0,
  name: "",
  display_name: "",
  description: "",
  user_count: 1,
  is_builtin: true,
  version: 1,
  ...over,
});
const user = (over: Record<string, unknown>) => ({
  id: 0,
  username: "",
  email: "x@example.com",
  role: "VIEWER",
  extra_roles: [],
  tenant: null,
  is_active: true,
  ...over,
});

function renderPage() {
  return renderWithProviders(<UsersPage />, { i18n: false });
}
const rowOf = (username: string) => {
  const tr = screen.getByText(username).closest("tr");
  if (!tr) throw new Error(`no row for ${username}`);
  return tr as HTMLElement;
};


/** The row's actions live behind 「⋯」 since review-2026-11-01 Web 6; this opens it and returns its items. */
function menuOf(row: HTMLElement): HTMLElement[] {
  fireEvent.click(within(row).getByRole("button", { name: /^users\.row_menu/ }));
  const items = screen.queryAllByRole("menuitem");
  // Close again (the trigger toggles) so the next row's menu is the only one open.
  fireEvent.click(within(row).getByRole("button", { name: /^users\.row_menu/ }));
  return items;
}
const labelsOf = (items: HTMLElement[]) => items.map((i) => i.textContent);

beforeEach(() => {
  jest.clearAllMocks();
  mockUser = { id: 1, username: "yama", role: "ADMIN", tenant: null, permissions: ["user.manage"] };
  mockRoles.mockResolvedValue({
    data: [
      role({ id: 1, name: "ADMIN" }),
      role({ id: 2, name: "JUDGE" }),
      role({ id: 3, name: "VIEWER" }),
      role({ id: 4, name: "SOUL" }),
      role({ id: 5, name: "CLERK", display_name: "书记", is_builtin: false }),
    ],
  });
  mockUsers.mockResolvedValue({
    data: {
      count: 3,
      next: null,
      previous: null,
      results: [
        user({ id: 1, username: "yama", role: "ADMIN" }),
        user({ id: 2, username: "multi1", role: "VIEWER", extra_roles: ["JUDGE", "CLERK"] }),
        user({ id: 3, username: "single1", role: "VIEWER" }),
      ],
    },
  });
  mockAssign.mockResolvedValue({ data: user({ id: 2 }) });
  mockBatchActivate.mockResolvedValue({ data: { updated: 2 } });
  mockBatchDeactivate.mockResolvedValue({ data: { updated: 2, held: [] } });
});

describe("role chips", () => {
  it("shows the primary role and each additional role as its own chip, and marks the additional ones", async () => {
    const { container } = renderPage();
    await screen.findByText("multi1");
    const row = rowOf("multi1");
    const extras = row.querySelectorAll("[data-extra-role]");
    expect([...extras].map((e) => e.getAttribute("data-extra-role"))).toEqual(["JUDGE", "CLERK"]);
    // A custom role reads as the role table's display name, a built-in through the bundles.
    expect(within(row).getByText("书记")).toBeInTheDocument();
    expect(row.querySelector('[data-enum-state="known"][title="VIEWER"]')).not.toBeNull();
    expect(row.querySelector('[data-enum-state="known"][title="JUDGE"]')).not.toBeNull();
    expect(container.querySelectorAll('[data-enum-state="unrecognized"]')).toHaveLength(0);
  });

  it("a civilization administrator's row says which civilization", async () => {
    mockUsers.mockResolvedValue({ data: { count: 1, results: [user({ id: 9, username: "cn_admin", role: "ADMIN", civilization: "CHINESE" })] } });
    renderPage();
    await screen.findByText("cn_admin");
    expect(within(rowOf("cn_admin")).getByText("tenant.civilizations.CHINESE")).toBeInTheDocument();
  });

  it("a user without additional roles has no additional chip", async () => {
    renderPage();
    await screen.findByText("single1");
    expect(rowOf("single1").querySelectorAll("[data-extra-role]")).toHaveLength(0);
  });
});

// review-2026-11-01 Web 6:每行九颗按钮 → 「编辑」+「⋯」;其余都在菜单里。
describe("row actions", () => {
  it("draws two controls per row — edit and the menu — and the rest inside the menu", async () => {
    renderPage();
    await screen.findByText("multi1");
    const row = rowOf("multi1");
    const lastCell = row.querySelector("td:last-child") as HTMLElement;
    expect(within(lastCell).getAllByRole("button").map((b) => b.getAttribute("aria-label") ?? b.textContent)).toEqual([
      "common.edit",
      expect.stringMatching(/^users\.row_menu/),
    ]);
    expect(within(row).queryByRole("button", { name: "common.delete" })).toBeNull();
    expect(labelsOf(menuOf(row))).toEqual(expect.arrayContaining(["users.reset_password.action", "users.edit_roles", "users.deactivate", "common.delete"]));
  });
});

describe("deactivating one officer", () => {
  it("asks first; nothing is sent until it is confirmed", async () => {
    (usersApi.deactivate as jest.Mock).mockResolvedValue({ data: {} });
    renderPage();
    await screen.findByText("multi1");
    fireEvent.click(within(rowOf("multi1")).getByRole("button", { name: /^users\.row_menu/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "users.deactivate" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("users.deactivate_title:multi1")).toBeInTheDocument();
    expect(usersApi.deactivate).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "users.deactivate" }));
    await waitFor(() => expect(usersApi.deactivate).toHaveBeenCalledWith("2", undefined, undefined));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });
});

describe("the roles dialog", () => {
  const openFor = async (username: string) => {
    renderPage();
    await screen.findByText(username);
    fireEvent.click(within(rowOf(username)).getByRole("button", { name: /^users\.row_menu/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "users.edit_roles" }));
    return await screen.findByRole("dialog");
  };

  it("offers every other role except ADMIN and SOUL, pre-ticks the user's, and saves role + extra_roles", async () => {
    const dialog = await openFor("multi1");
    await within(dialog).findByRole("checkbox", { name: "书记" });
    const names = within(dialog).getAllByRole("checkbox").map((c) => c.closest("label")?.textContent);
    // ADMIN (never additional), SOUL (not a post) and the primary VIEWER itself are absent.
    expect(names).toEqual(["label.JUDGE", "书记"]);
    expect(within(dialog).getByRole("checkbox", { name: "label.JUDGE" })).toBeChecked();
    expect(within(dialog).getByRole("checkbox", { name: "书记" })).toBeChecked();

    fireEvent.click(within(dialog).getByRole("checkbox", { name: "label.JUDGE" })); // untick one
    fireEvent.click(within(dialog).getByRole("button", { name: "common.save" }));

    await waitFor(() => expect(mockAssign).toHaveBeenCalledTimes(1));
    expect(mockAssign).toHaveBeenCalledWith("2", { role: "VIEWER", extra_roles: ["CLERK"] });
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith("users.roles_dialog.saved", "success"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("changing the primary role removes it from the additional list it was in", async () => {
    const dialog = await openFor("multi1");
    await within(dialog).findByRole("checkbox", { name: "书记" });
    fireEvent.change(within(dialog).getByLabelText("users.roles_dialog.primary"), { target: { value: "JUDGE" } });
    // JUDGE is now the primary: its box is gone, VIEWER's has appeared (unticked).
    expect(within(dialog).queryByRole("checkbox", { name: "label.JUDGE" })).toBeNull();
    expect(within(dialog).getByRole("checkbox", { name: "label.VIEWER" })).not.toBeChecked();
    fireEvent.click(within(dialog).getByRole("button", { name: "common.save" }));
    await waitFor(() => expect(mockAssign).toHaveBeenCalled());
    expect(mockAssign).toHaveBeenCalledWith("2", { role: "JUDGE", extra_roles: ["CLERK"] });
  });

  it("an ADMIN primary disables the additional list and saves an empty one", async () => {
    const dialog = await openFor("yama");
    await within(dialog).findByText("users.roles_dialog.admin_locked");
    for (const box of within(dialog).getAllByRole("checkbox")) expect(box).toBeDisabled();
    fireEvent.click(within(dialog).getByRole("button", { name: "common.save" }));
    await waitFor(() => expect(mockAssign).toHaveBeenCalled());
    expect(mockAssign).toHaveBeenCalledWith("1", { role: "ADMIN", extra_roles: [] });
  });

  it("open work the new role can't handle: asks for a hand-over instead of failing (33)", async () => {
    mockAssign.mockRejectedValue({ response: { status: 409, data: { code: "officer_has_open_work", open_work: { "2": { judgments: 1 } } } } });
    const dialog = await openFor("multi1");
    await within(dialog).findByRole("checkbox", { name: "书记" });
    fireEvent.click(within(dialog).getByRole("button", { name: "common.save" }));
    expect(await screen.findByTestId("handover-role-prompt")).toBeInTheDocument();
  });

  it("a refused save says so and keeps the dialog open", async () => {
    mockAssign.mockRejectedValue(new Error("403"));
    const dialog = await openFor("single1");
    await within(dialog).findByRole("checkbox", { name: "书记" });
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "书记" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "common.save" }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith("users.roles_dialog.error", "error"));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });
});

describe("status of an account that is not in use yet", () => {
  it("an expired invite says so and can be sent again from the row; an admin-reset password is not an invite", async () => {
    mockUsers.mockResolvedValue({
      data: {
        count: 2, next: null, previous: null,
        results: [
          user({ id: 5, username: "late1", role: "JUDGE", invite_pending: true, invite_expired: true }),
          user({ id: 6, username: "veteran1", role: "JUDGE", invite_pending: false, password_reset_pending: true }),
        ],
      },
    });
    renderPage();
    await screen.findByText("late1");
    expect(within(rowOf("late1")).getByTestId("invite-expired")).toBeInTheDocument();
    expect(within(rowOf("late1")).getByRole("button", { name: "officerInvite.resend" })).toBeInTheDocument();
    expect(within(rowOf("veteran1")).getByTestId("password-reset-pending")).toBeInTheDocument();
    expect(within(rowOf("veteran1")).queryByTestId("invite-pending")).toBeNull();
  });
});

describe("batch activate / deactivate", () => {
  const tick = async () => {
    renderPage();
    await screen.findByText("multi1");
    fireEvent.click(screen.getByLabelText("users.batch.select_row:multi1"));
    fireEvent.click(screen.getByLabelText("users.batch.select_row:single1"));
  };

  /** 停用所选 → the confirmation → confirm. */
  const deactivateSelected = async () => {
    fireEvent.click(screen.getByRole("button", { name: "users.batch.deactivate" }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "users.batch.deactivate" }));
  };

  it("raises a bar that counts the ticked rows, and 启用所选 sends exactly those ids", async () => {
    await tick();
    const bar = screen.getByRole("region", { name: "users.batch.region" });
    expect(within(bar).getByText("users.batch.selected:2")).toBeInTheDocument();
    fireEvent.click(within(bar).getByRole("button", { name: "users.batch.activate" }));
    await waitFor(() => expect(mockBatchActivate).toHaveBeenCalledWith(["2", "3"]));
    expect(mockBatchDeactivate).not.toHaveBeenCalled();
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith("users.batch.done:2", "success"));
    // Selection empties on success: the bar is gone.
    await waitFor(() => expect(screen.queryByRole("region", { name: "users.batch.region" })).toBeNull());
  });

  it("停用所选 asks first, with the count; cancelling sends nothing and keeps the selection", async () => {
    await tick();
    fireEvent.click(screen.getByRole("button", { name: "users.batch.deactivate" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("users.batch.deactivate_title:2")).toBeInTheDocument();
    expect(mockBatchDeactivate).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "common.cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(mockBatchDeactivate).not.toHaveBeenCalled();
    expect(screen.getByRole("region", { name: "users.batch.region" })).toBeInTheDocument();
  });

  it("停用所选 goes to the deactivate endpoint", async () => {
    await tick();
    await deactivateSelected();
    await waitFor(() => expect(mockBatchDeactivate).toHaveBeenCalledWith(["2", "3"]));
    expect(mockBatchActivate).not.toHaveBeenCalled();
  });

  it("whoever was left alone is listed with the reason (5-小14)", async () => {
    mockBatchDeactivate.mockResolvedValue({
      data: { updated: 1, held: [], skipped: [{ id: "1", username: "yama", reason: "admin_account" }, { id: "77", username: "", reason: "not_found" }] },
    });
    await tick();
    await deactivateSelected();
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith("users.batch.done_partial:1,2", "info"));
    expect(within(screen.getByRole("list", { name: "users.batch.skipped_region" })).getAllByRole("listitem").map((r) => r.textContent)).toEqual([
      "users.batch.skipped_row:yama,users.batch.skipped_reason.admin_account",
      "users.batch.skipped_row:#77,users.batch.skipped_reason.not_found",
    ]);
  });

  it("a failed batch toasts, and keeps the selection", async () => {
    mockBatchDeactivate.mockRejectedValue(new Error("500"));
    await tick();
    await deactivateSelected();
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith("users.batch.failed", "error"));
    expect(screen.getByRole("region", { name: "users.batch.region" })).toBeInTheDocument();
  });

  it("officers still holding work: partial toast, and one row each with a handover entry", async () => {
    const work = (judgments: number) => ({ judgments, appeals: 0, appeals_returned_to_pool: 0, city_gods: ["城隍甲"], letters: 1 });
    mockBatchDeactivate.mockResolvedValue({ data: { updated: 1, held: [
      { id: "7", username: "lu", open_work: work(1) }, { id: "8", username: "bao", open_work: work(3) }] } });
    await tick();
    await deactivateSelected();
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith("users.batch.open_work_partial:1,2", "info"));
    expect(mockToast).not.toHaveBeenCalledWith(expect.stringContaining("users.batch.done"), expect.anything());
    expect(mockToast).not.toHaveBeenCalledWith("users.batch.failed", "error");
    const rows = within(screen.getByRole("list", { name: "users.batch.held_region" })).getAllByRole("listitem");
    expect(rows.map((r) => r.textContent)).toEqual([expect.stringContaining("users.batch.held_row:lu,3"),
                                                    expect.stringContaining("users.batch.held_row:bao,5")]);
  });

  it("nobody deactivated: the open_work toast, not the partial one", async () => {
    mockBatchDeactivate.mockResolvedValue({ data: { updated: 0, held: [
      { id: "7", username: "lu", open_work: { judgments: 1, appeals: 0, appeals_returned_to_pool: 0, city_gods: [], letters: 0 } }] } });
    await tick();
    await deactivateSelected();
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith("users.batch.open_work:1", "info"));
    expect(mockToast).not.toHaveBeenCalledWith(expect.stringContaining("open_work_partial"), expect.anything());
  });

  it("changing the filter empties the selection", async () => {
    await tick();
    expect(screen.getByRole("region", { name: "users.batch.region" })).toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText("users.search_placeholder"), { target: { value: "multi" } });
    await waitFor(() => expect(screen.queryByRole("region", { name: "users.batch.region" })).toBeNull());
  });
});

describe("a user without user.manage", () => {
  // 页级门(rbac-web L-1):users/ 按码 `user.manage`(后端 UserViewSet 同一个码),没有它就连列表都拿不到 ——
  // 整页 403,不再画一个空表加一片「加载失败」。
  it("gets the denied page: no list, no checkboxes, no 设置角色, no bar", async () => {
    mockUser = { id: 9, username: "judge9", role: "JUDGE", tenant: null, permissions: ["soul.read"] };
    renderPage();
    expect(await screen.findByTestId("permission-denied")).toBeInTheDocument();
    expect(screen.queryByText("multi1")).toBeNull();
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "users.edit_roles" })).toBeNull();
    expect(screen.queryByRole("region", { name: "users.batch.region" })).toBeNull();
  });
});
