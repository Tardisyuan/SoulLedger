/**
 * 菜单页(rbac-snowy 2026-10-29):
 * - 整棵树一次取回,按**根**分页 —— 子项永远紧跟在父项下面,不会因为落在后端的下一页而脱离父项;
 * - 编辑框的角色勾选来自角色表(殿主与自建角色都在),不是写死的四个。
 */
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import MenusPage from "@/app/menus/page";
import { menusApi, permApi } from "@soulledger/core/api";
import { renderWithProviders } from "./support/render";

jest.mock("@soulledger/core/api", () => ({
  menusApi: { listAll: jest.fn(), create: jest.fn(), update: jest.fn(), delete: jest.fn() },
  permApi: { list: jest.fn(), roles: { list: jest.fn() } },
  PAGE_SIZE: 20,
}));
jest.mock("@/src/contexts/I18nContext", () => require("./support/mocks").i18nMock({ locale: "zh-Hans", hydrated: true }));
jest.mock("@/src/contexts/ToastContext", () => ({ useToast: () => ({ showToast: jest.fn() }) }));
jest.mock("@/src/contexts/TenantContext", () => ({
  useTenant: () => ({ user: { id: 1, username: "a", role: "SYSTEM_ADMIN", tenant: null, permissions: [] } }),
}));
jest.mock("@/src/components/layout/MenuGloss", () => ({ MenuGloss: () => null }));

const menu = (id: number, name: string, parent: number | null, roles: string[] = []) => ({
  id, name, path: `/${name}`, icon: "Home", order: id, component: null, roles, is_active: true, parent,
});

function renderPage() {
  return renderWithProviders(<MenusPage />, { i18n: false });
}

beforeEach(() => {
  jest.clearAllMocks();
  (permApi.list as jest.Mock).mockResolvedValue({ data: [] });
  (permApi.roles.list as jest.Mock).mockResolvedValue({
    data: [
      { id: 1, name: "ADMIN", display_name: "管理员", is_builtin: true },
      { id: 2, name: "MODERATOR", display_name: "殿主", is_builtin: true },
      { id: 3, name: "SCRIBE", display_name: "书记官", is_builtin: false },
    ],
  });
});

const rowNames = () =>
  screen.getAllByRole("row").map((r) => r.textContent ?? "").filter((t) => t.includes("/root") || t.includes("/child"));

it("a child listed after twenty-one roots still sits under its parent; paging is by root", async () => {
  const roots = Array.from({ length: 21 }, (_, i) => menu(i + 1, `root${i + 1}`, null));
  (menusApi.listAll as jest.Mock).mockResolvedValue([...roots, menu(100, "child_of_1", 1)]);
  renderPage();
  await screen.findByText("child_of_1");
  const names = rowNames();
  expect(names[0]).toContain("/root1");
  expect(names[0]).not.toContain("child_of_1");
  expect(names[1]).toContain("child_of_1");
  expect(names.some((n) => n.includes("root21"))).toBe(false);
  expect(menusApi.listAll).toHaveBeenCalledWith({});
  fireEvent.click(screen.getByRole("button", { name: /common\.next/ }));
  await screen.findByText("root21");
  expect(screen.queryByText("child_of_1")).toBeNull();
});

it("the editor's role chips are the role table, 殿主 and custom roles included", async () => {
  (menusApi.listAll as jest.Mock).mockResolvedValue([menu(1, "home", null, ["GONE_ROLE"])]);
  renderPage();
  await screen.findByText("home");
  fireEvent.click(screen.getByRole("button", { name: "menus.edit" }));
  const group = await screen.findByRole("group", { name: "menus.roles" });
  await waitFor(() => expect(within(group).getByRole("button", { name: "users.roles.MODERATOR" })).toBeInTheDocument());
  expect(within(group).getByRole("button", { name: "书记官" })).toHaveAttribute("aria-pressed", "false");
  // A name the menu carries but the table no longer has stays, so it can be unticked.
  expect(within(group).getByRole("button", { name: "GONE_ROLE" })).toHaveAttribute("aria-pressed", "true");
  expect(within(group).queryByRole("button", { name: "users.roles.GUARDIAN" })).toBeNull();
});

it("on a phone only the roots are drawn until one is opened", async () => {
  const original = window.matchMedia;
  window.matchMedia = ((query: string) => ({ matches: query.includes("max-width"), addEventListener: jest.fn(), removeEventListener: jest.fn() })) as never;
  try {
    (menusApi.listAll as jest.Mock).mockResolvedValue([menu(1, "root1", null), menu(2, "root2", null), menu(100, "child_of_1", 1)]);
    renderPage();
    await screen.findByText("root1");
    expect(screen.queryByText("child_of_1")).toBeNull();
    // root2 has no children, so there is exactly one fold.
    fireEvent.click(screen.getByRole("button", { name: /audit\.repeat_expand/ }));
    expect(screen.getByText("child_of_1")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /audit\.repeat_collapse/ }));
    expect(screen.queryByText("child_of_1")).toBeNull();
  } finally {
    window.matchMedia = original;
  }
});

it("a refused parent or path is said under its own field, and the editor stays open (5-小4, 小5)", async () => {
  (menusApi.listAll as jest.Mock).mockResolvedValue([menu(1, "home", null)]);
  (menusApi.update as jest.Mock).mockRejectedValue({
    response: { status: 400, data: { code: "invalid", errors: [{ field: "parent", code: "menu_loop", detail: "x" }, { field: "path", code: "path_taken", detail: "y" }] } },
  });
  renderPage();
  await screen.findByText("home");
  fireEvent.click(screen.getByRole("button", { name: "menus.edit" }));
  const dialog = await screen.findByRole("dialog");
  fireEvent.submit(dialog.querySelector("form")!);
  expect(await within(dialog).findByText(/menus\.error\.menu_loop/)).toBeInTheDocument();
  expect(within(dialog).getByText(/menus\.error\.path_taken/)).toBeInTheDocument();
  expect(screen.getByRole("dialog")).toBeInTheDocument();
});
