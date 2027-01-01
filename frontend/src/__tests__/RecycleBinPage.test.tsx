/**
 * app/recycle-bin/page.tsx after 第三类 D 组答复:
 * - 行尾只留「恢复」(规则 15 的例外);
 * - 彻底删除收进 ⋯ 菜单,而那个菜单只对今天就持有 `recycle_bin.hard_delete`
 *   的人出现 —— 这是后端强制的同一个码名;
 * - 删除于 / 删除人 各占一列,数据来自 API 已有字段。
 */
import { formatListDate } from "@soulledger/core/domain/dates";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import RecycleBinPage from "@/app/recycle-bin/page";
import { recycleBinApi, type RecycleBinEntry } from "@soulledger/core/api";
import { renderWithProviders } from "./support/render";
import { mockShowToast } from "./support/mocks";

jest.mock("@soulledger/core/api", () => ({
  recycleBinApi: { list: jest.fn(), restore: jest.fn(), hardDelete: jest.fn() },
}));

let mockUser: { role: string; permissions: string[] } = { role: "JUDGE", permissions: [] };
jest.mock("@/src/contexts/TenantContext", () => require("./support/mocks").tenantMock({ user: () => mockUser }));

jest.mock("@/src/contexts/I18nContext", () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string>) =>
      key === "souls.civilizations.CHINESE" ? "中国地府"
        : params ? `${key}(${Object.values(params).join(",")})` : key,
    formatDateTime: (v: string) => `fmt:${v}`,
    locale: "en",
    hydrated: true,
  }),
}));

jest.mock("@/src/contexts/ToastContext", () => require("./support/mocks").toastMock());

const row = (over: Partial<RecycleBinEntry> = {}): RecycleBinEntry => ({
  entity_type: "MENU",
  kind: "reference",
  id: 7,
  label: "旧菜单",
  location: { kind: "parent", value: "系统设置" },
  deleted_at: "2026-09-01T10:00:00Z",
  deleted_by: "yama",
  delete_reason: "",
  cascade_id: "c-7",
  dependent_count: 0,
  retention_days: 30,
  hard_delete_eligible: true,
  ...over,
});

function renderPage() {
  return renderWithProviders(<RecycleBinPage />, { i18n: false });
}

const READ_RESTORE = ["recycle_bin.read", "recycle_bin.restore"];

beforeEach(() => {
  jest.clearAllMocks();
  (recycleBinApi.list as jest.Mock).mockResolvedValue({ data: { results: [row()], count: 1 } });
});

describe("RecycleBinPage hard-delete gate", () => {
  it("gives a caller without recycle_bin.hard_delete no ⋯ menu and no hard-delete control at all", async () => {
    mockUser = { role: "JUDGE", permissions: READ_RESTORE };
    renderPage();

    await screen.findByText("旧菜单");
    expect(screen.getByRole("button", { name: "recycle_bin.restore" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "souls.detail.more_actions" })).not.toBeInTheDocument();
    expect(screen.queryByText("recycle_bin.hard_delete")).not.toBeInTheDocument();
  });

  it("puts hard delete behind ⋯ for a holder, not on the row", async () => {
    mockUser = { role: "JUDGE", permissions: [...READ_RESTORE, "recycle_bin.hard_delete"] };
    renderPage();

    await screen.findByText("旧菜单");
    // Not on the row until the menu opens.
    expect(screen.queryByText("recycle_bin.hard_delete")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "souls.detail.more_actions" }));
    const menu = screen.getByRole("menu");
    fireEvent.click(within(menu).getByRole("menuitem", { name: "recycle_bin.hard_delete" }));

    expect(await screen.findByText("recycle_bin.hard_delete_confirm_title")).toBeInTheDocument();
  });

  it("keeps the danger button disabled until the entry's name is typed exactly (规范 v2 A1)", async () => {
    mockUser = { role: "JUDGE", permissions: [...READ_RESTORE, "recycle_bin.hard_delete"] };
    (recycleBinApi.hardDelete as jest.Mock).mockResolvedValue({ data: {} });
    renderPage();

    await screen.findByText("旧菜单");
    fireEvent.click(screen.getByRole("button", { name: "souls.detail.more_actions" }));
    fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "recycle_bin.hard_delete" }));

    const action = await screen.findByTestId("name-confirm-action");
    const input = screen.getByLabelText("common.type_name_to_confirm(旧菜单)");
    expect(action).toBeDisabled();
    expect(action).toHaveTextContent("✕");

    fireEvent.change(input, { target: { value: "旧菜" } });
    expect(action).toBeDisabled();
    fireEvent.click(action);
    expect(recycleBinApi.hardDelete).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: "旧菜单" } });
    expect(action).toBeEnabled();
    fireEvent.click(action);
    await waitFor(() => expect(recycleBinApi.hardDelete).toHaveBeenCalledWith("MENU", 7));
  });

  it("disables the item and says why while the row is inside its retention window", async () => {
    mockUser = { role: "JUDGE", permissions: [...READ_RESTORE, "recycle_bin.hard_delete"] };
    (recycleBinApi.list as jest.Mock).mockResolvedValue({
      data: { results: [row({ hard_delete_eligible: false, retention_days: 30 })], count: 1 },
    });
    renderPage();

    await screen.findByText("旧菜单");
    fireEvent.click(screen.getByRole("button", { name: "souls.detail.more_actions" }));
    const item = within(screen.getByRole("menu")).getByRole("menuitem");
    expect(item).toBeDisabled();
    expect(item).toHaveTextContent("recycle_bin.hard_delete_not_yet_eligible(30)");
  });

  it("offers no ⋯ on a domain row even to a holder — only reference rows can be hard-deleted", async () => {
    mockUser = { role: "JUDGE", permissions: [...READ_RESTORE, "recycle_bin.hard_delete"] };
    (recycleBinApi.list as jest.Mock).mockResolvedValue({
      data: { results: [row({ kind: "domain", entity_type: "SOUL" })], count: 1 },
    });
    renderPage();

    await screen.findByText("旧菜单");
    expect(screen.queryByRole("button", { name: "souls.detail.more_actions" })).not.toBeInTheDocument();
  });
});

describe("RecycleBinPage columns", () => {
  it("writes 删除时间 through the app's formatter, not the browser's toLocaleString", async () => {
    // It was `new Date(…).toLocaleString()`: on an en-US browser the zh page read
    // 「8/11/2026, 7:30:00 PM」 beside every other date on the site in the locale's form.
    mockUser = { role: "JUDGE", permissions: READ_RESTORE };
    renderPage();

    await screen.findByText("旧菜单");
    const [, first] = screen.getAllByRole("row");
    expect(within(first).getByText(formatListDate("2026-09-01T10:00:00Z", "en")!)).toBeInTheDocument();
    expect(first).not.toHaveTextContent(new Date("2026-09-01T10:00:00Z").toLocaleString());
  });

  it("shows 删除人 in its own column, and a missing deleter as a missing value", async () => {
    mockUser = { role: "JUDGE", permissions: READ_RESTORE };
    (recycleBinApi.list as jest.Mock).mockResolvedValue({
      data: { results: [row(), row({ id: 8, label: "无主", deleted_by: null, cascade_id: "c-8" })], count: 2 },
    });
    renderPage();

    await screen.findByText("旧菜单");
    expect(screen.getByRole("columnheader", { name: "recycle_bin.col_deleted_by" })).toBeInTheDocument();
    const [, first, second] = screen.getAllByRole("row");
    expect(within(first).getByText("yama")).toBeInTheDocument();
    expect(second.querySelector("[data-missing]")).not.toBeNull();
    expect(second).not.toHaveTextContent("null");
  });

  it("shows 原位置: a civilization localised, a parent by name, a top-level row as missing", async () => {
    mockUser = { role: "JUDGE", permissions: READ_RESTORE };
    (recycleBinApi.list as jest.Mock).mockResolvedValue({
      data: {
        results: [
          row(),
          row({ id: "s-1", entity_type: "soul", kind: "domain", label: "白鹤龄", cascade_id: "c-s",
                location: { kind: "civilization", value: "CHINESE" } }),
          row({ id: 9, label: "顶层", cascade_id: "c-9", location: null }),
        ],
        count: 3,
      },
    });
    renderPage();

    await screen.findByText("旧菜单");
    expect(screen.getByRole("columnheader", { name: "recycle_bin.col_location" })).toBeInTheDocument();
    const [parent, civ, top] = screen.getAllByTestId("bin-location");
    expect(parent).toHaveTextContent("系统设置");
    // Through the civilization namespace, not the raw code on its own.
    expect(civ.querySelector('[title="CHINESE"]')).not.toBeNull();
    expect(civ).toHaveTextContent("中国地府");
    expect(top.querySelector("[data-missing]")).not.toBeNull();
    expect(top).not.toHaveTextContent("null");
  });

  it.each(["email_taken", "role_invalid"])("an officer who can't come back: says why (%s)", async (code) => {
    mockUser = { role: "ADMIN", permissions: READ_RESTORE };
    (recycleBinApi.list as jest.Mock).mockResolvedValue({ data: { count: 1, results: [row({ entity_type: "user", label: "lu_pan" })] } });
    (recycleBinApi.restore as jest.Mock).mockRejectedValue({ response: { status: 400, data: { detail: "x", code } } });
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "recycle_bin.restore" }));
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith(`recycle_bin.restore_refused.${code}`, "error"));
    expect(mockShowToast).not.toHaveBeenCalledWith("recycle_bin.restore_error", "error");
  });

  it("a restored officer is still deactivated, and the toast says so", async () => {
    mockUser = { role: "ADMIN", permissions: READ_RESTORE };
    (recycleBinApi.list as jest.Mock).mockResolvedValue({ data: { count: 1, results: [row({ entity_type: "user", label: "lu_pan" })] } });
    (recycleBinApi.restore as jest.Mock).mockResolvedValue({ data: {} });
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "recycle_bin.restore" }));
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith("recycle_bin.restore_success_user", "success"));
  });

  it("names the missing roles when a template's restore is refused (template_role_missing)", async () => {
    mockUser = { role: "JUDGE", permissions: READ_RESTORE };
    (recycleBinApi.restore as jest.Mock).mockRejectedValue({
      response: { status: 400, data: { detail: "x", code: "template_role_missing", missing_roles: ["AUDITOR", "SCRIBE"] } },
    });
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "recycle_bin.restore" }));
    await waitFor(() =>
      expect(mockShowToast).toHaveBeenCalledWith("recycle_bin.restore_missing_roles(AUDITOR、SCRIBE)", "error")
    );
    expect(mockShowToast).not.toHaveBeenCalledWith("recycle_bin.restore_error", "error");
  });

  it("asks before restoring a soul whose twin was registered since, and only then sends allow_duplicate (2-小8)", async () => {
    mockUser = { role: "JUDGE", permissions: READ_RESTORE };
    (recycleBinApi.restore as jest.Mock)
      .mockRejectedValueOnce({ response: { status: 400, data: { detail: "x", code: "duplicate_soul", existing: [] } } })
      .mockResolvedValueOnce({ data: { restored: 1 } });
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "recycle_bin.restore" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("recycle_bin.duplicate_message(旧菜单)")).toBeInTheDocument();
    expect(recycleBinApi.restore).toHaveBeenCalledTimes(1);
    expect(recycleBinApi.restore).toHaveBeenLastCalledWith("c-7", undefined);
    expect(mockShowToast).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "recycle_bin.duplicate_confirm" }));
    await waitFor(() => expect(recycleBinApi.restore).toHaveBeenLastCalledWith("c-7", true));
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith("recycle_bin.restore_success", "success"));
  });

  it("says why a withdrawn case cannot come back", async () => {
    mockUser = { role: "JUDGE", permissions: READ_RESTORE };
    (recycleBinApi.restore as jest.Mock).mockRejectedValue({
      response: { status: 400, data: { detail: "x", code: "restore_case_over" } },
    });
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "recycle_bin.restore" }));
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith("recycle_bin.restore_refused.restore_case_over", "error"));
  });
});

// 审计 1017 #15:类型与搜索都在本地筛 —— 接口一次返回全部条目,不再多请求。
describe("RecycleBinPage filters", () => {
  beforeEach(() => {
    mockUser = { role: "ADMIN", permissions: READ_RESTORE };
    (recycleBinApi.list as jest.Mock).mockResolvedValue({
      data: {
        count: 3,
        results: [
          row(),
          row({ entity_type: "SOUL", kind: "domain", id: "s1", label: "张三", location: { kind: "civilization", value: "CHINESE" }, cascade_id: "c-s1", deleted_by: "cuijue" }),
          row({ entity_type: "ROLE", id: 9, label: "审计员", location: null, cascade_id: "c-9", delete_reason: "重复了" }),
        ],
      },
    });
  });
  const shown = () => screen.getAllByRole("row").slice(1).map((r) => within(r).queryAllByRole("cell")[1]?.textContent ?? "");

  it("offers only the types present, and narrows to one", async () => {
    renderPage();
    await screen.findByText("张三");
    const select = screen.getByRole("combobox", { name: "recycle_bin.col_type" });
    expect(within(select).getAllByRole("option").map((o) => (o as HTMLOptionElement).value)).toEqual(["", "MENU", "SOUL", "ROLE"]);
    fireEvent.change(select, { target: { value: "SOUL" } });
    expect(shown()).toEqual(["张三"]);
    expect(recycleBinApi.list).toHaveBeenCalledTimes(1);
  });

  it("searches label, reason, deleter and the localised location", async () => {
    renderPage();
    await screen.findByText("张三");
    const box = screen.getByTestId("bin-search");
    fireEvent.change(box, { target: { value: "重复" } });
    expect(shown()).toEqual(["审计员重复了"]);
    fireEvent.change(box, { target: { value: "CUIJUE" } });
    expect(shown()).toEqual(["张三"]);
    fireEvent.change(box, { target: { value: "地府" } });
    expect(shown()).toEqual(["张三"]);
    fireEvent.change(box, { target: { value: "没有这个" } });
    expect(await screen.findByText("recycle_bin.no_match")).toBeInTheDocument();
    expect(screen.queryByText("recycle_bin.empty")).not.toBeInTheDocument();
  });
});

// rbac-web L-6:门外的列表请求按码发 —— 不持 recycle_bin.read 的人进页不白发一条 403。
describe("RecycleBinPage list request", () => {
  it("is not sent without recycle_bin.read, and the page says it is refused", async () => {
    mockUser = { role: "JUDGE", permissions: [] };
    renderPage();
    expect((await screen.findAllByText("recycle_bin.title")).length).toBeGreaterThan(0);
    expect(recycleBinApi.list).not.toHaveBeenCalled();
  });

  it("is sent with recycle_bin.read", async () => {
    mockUser = { role: "JUDGE", permissions: ["recycle_bin.read"] };
    renderPage();
    await waitFor(() => expect(recycleBinApi.list).toHaveBeenCalled());
  });
});

describe("restoring refreshes the restored kind's own lists", () => {
  it.each([
    ["soul", ["souls", "judgments", "statutes"], ["users"]],
    ["user", ["users", "roles"], ["souls"]],
    ["menu", ["menus", "menus-sidebar"], ["souls", "users"]],
    ["city_god", ["city-gods"], ["souls"]],
  ])("%s", async (entity_type, stale, untouched) => {
    mockUser = { role: "JUDGE", permissions: READ_RESTORE };
    (recycleBinApi.list as jest.Mock).mockResolvedValue({ data: { results: [row({ entity_type })], count: 1 } });
    (recycleBinApi.restore as jest.Mock).mockResolvedValue({ data: { restored: 1 } });
    const { client } = renderPage();
    for (const key of [...stale, ...untouched]) client.setQueryData([key], []);
    fireEvent.click(await screen.findByRole("button", { name: "recycle_bin.restore" }));
    await waitFor(() => expect(mockShowToast).toHaveBeenCalled());
    expect(stale.map((key) => client.getQueryState([key])?.isInvalidated)).toEqual(stale.map(() => true));
    expect(untouched.map((key) => client.getQueryState([key])?.isInvalidated)).toEqual(untouched.map(() => false));
  });
});
