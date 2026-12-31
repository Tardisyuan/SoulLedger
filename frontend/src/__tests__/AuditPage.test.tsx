/**
 * Tests for app/audit/page.tsx.
 *
 * The audit log is admin-only, and the guard here is the interesting part:
 * it must not merely hide the table, it must stop the request — a page that
 * renders "access denied" while still fetching the log has leaked it. That
 * is asserted directly (`auditApi.list` not called).
 *
 * The rest covers the filter plumbing: which filters become query params,
 * search included (server-side and debounced since 2026-10-30), and the page reset
 * that has to happen whenever a filter changes — otherwise the operator
 * lands on page 4 of a one-page result and sees nothing.
 */
import { screen, waitFor, fireEvent, within } from "@testing-library/react";
import AuditPage from "@/app/audit/page";
import { auditApi, tenantsApi } from "@soulledger/core/api";
import { saveBlob } from "@/src/lib/saveBlob";
import { tZh } from "./support/zhBundle";
import { renderWithProviders } from "./support/render";

jest.mock("@soulledger/core/api", () => ({
  auditApi: { list: jest.fn(), exportCsv: jest.fn(), actions: jest.fn(), resources: jest.fn() },
  tenantsApi: { list: jest.fn() },
  PAGE_SIZE: 20,
  menusApi: {
    all: jest.fn().mockResolvedValue({ data: [] }),
    list: jest.fn().mockResolvedValue({ data: { results: [] } }),
  },
}));

jest.mock("@/src/lib/saveBlob", () => ({ saveBlob: jest.fn() }));

let mockIsAdmin = true;
let mockRole: string | null = null;
let mockPermissions: string[] = ["audit.read"];
let mockTenantCode: string | null = null;
/** `undefined` = the key is absent, as in every hand-built context elsewhere (reads as ready). */
let mockReady: boolean | undefined = undefined;

jest.mock("@/src/contexts/TenantContext", () => ({
  // `permissions` 现在有意义:页面外面包了
  // `<RequirePermission permissions="audit.read">`。ADMIN 走短路,JUDGE 这一半
  // 拿不到 `audit.read` —— 这正是这两条 access control 测试要的形状,只是判据从
  // 页面内部的 isAdmin 变成了那道门。
  useTenant: () => ({
    isAdmin: mockIsAdmin,
    tenantCode: mockTenantCode,
    user: { role: mockRole ?? (mockIsAdmin ? "ADMIN" : "JUDGE"), permissions: mockPermissions },
    permissionsReady: mockReady,
  }),
}));

jest.mock("@/src/contexts/I18nContext", () =>
  require("./support/mocks").i18nMock({
    params: "paren",
    formatDateTime: (v: string) => `dt(${v})`,
    // Day headers. Keyed on the local calendar day, so the stub echoes that.
    formatDate: (v: string) => {
      const d = new Date(v);
      return `day(${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()})`;
    },
    locale: "en",
    hydrated: true,
  }),
);

const mockedList = auditApi.list as jest.Mock;
const mockedTenants = tenantsApi.list as jest.Mock;

function entry(over: Record<string, unknown> = {}) {
  return {
    id: 1,
    action: "CREATE",
    resource: "Soul",
    resource_id: "9",
    description: "created a soul",
    user: "admin",
    user_display: "admin",
    ip_address: "10.0.0.1",
    timestamp: "2026-01-01T00:00:00Z",
    ...over,
  };
}

function renderPage() {
  return renderWithProviders(<AuditPage />, { i18n: false });
}

/** The params object of the most recent auditApi.list call. */
const lastParams = () => mockedList.mock.calls[mockedList.mock.calls.length - 1][0];

/**
 * The filter chips are 规范 v1 `FilterChipSelect`s: a native <select> inside
 * the chip, named by the chip's dimension. Picking a value is choosing the
 * option whose visible label is `optionLabel`.
 */
function pickChip(dimensionLabel: string, optionLabel: string) {
  const select = screen.getByRole("combobox", { name: dimensionLabel }) as HTMLSelectElement;
  const option = within(select).getByText(optionLabel) as HTMLOptionElement;
  fireEvent.change(select, { target: { value: option.value } });
}

/** Pick by option value, once the backend-fed options have arrived (the stub `t` gives labels no real word). */
async function pickOption(dimensionLabel: string, value: string) {
  const select = screen.getByRole("combobox", { name: dimensionLabel }) as HTMLSelectElement;
  await waitFor(() => expect(select.querySelector(`option[value="${value}"]`)).not.toBeNull());
  fireEvent.change(select, { target: { value } });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockIsAdmin = true;
  mockRole = null;
  mockPermissions = ["audit.read"];
  mockTenantCode = null;
  mockReady = undefined;
  mockedList.mockResolvedValue({ data: { count: 1, results: [entry()] } });
  // The filter options come from the backend now; `label` is the model's Chinese and must not be shown.
  (auditApi.actions as jest.Mock).mockResolvedValue({
    data: ["CREATE", "DELETE", "LOGIN", "BATCH_DELETE"].map((value) => ({ value, label: "模型中文" })),
  });
  (auditApi.resources as jest.Mock).mockResolvedValue({ data: ["soul", "tenant", "user"] });
  mockedTenants.mockResolvedValue({
    data: {
      results: [
        { id: 1, code: "CN_DIYU", display_name: "Chinese Afterlife" },
        { id: 2, code: "EG_DUAT", display_name: "Egyptian Afterlife" },
        { id: 3, code: "CN_SEVENTH", display_name: "第七殿" },
      ],
    },
  });
});

// ── Admin gate ───────────────────────────────────────────────────────

describe("AuditPage access control", () => {
  /* 这一组的判据从「是不是 ADMIN」改成了「有没有 audit.read」。
     后端把 `audit.read` 授予 ADMIN **与 MODERATOR**,而这页问的是
     `role === "ADMIN"` —— 实拍:MODERATOR 看到「访问被拒绝 / 仅管理员可查看审计
     日志」,并且一个请求都没发。**一个持有该权限的人被界面挡在外面。**
     (最先描述这一页的那条审计发现说它「完全没有权限门」;它有,只是问错了问题。
     两条都在同一份账本里 —— M47 与 M65。) */

  it("refuses a caller without audit.read and issues no request for the log", async () => {
    // role 也要一起改。`hasPermission` 第一行对 ADMIN 短路返回 true,只清空
    // permissions 的话这条测试测的是短路,不是权限。
    mockIsAdmin = false;
    mockRole = "VIEWER";
    mockPermissions = [];

    renderPage();

    expect(await screen.findByTestId("permission-denied")).toBeInTheDocument();
    expect(mockedList).not.toHaveBeenCalled();
  });

  it("while permissions are still on their way after a reload, shows a skeleton — not the refusal, and no request", async () => {
    // 2026-10-30 D3: the cached envelope restores the user with no codes; "no code yet" is not "no right".
    mockIsAdmin = false;
    mockRole = "MODERATOR";
    mockPermissions = [];
    mockReady = false;

    const { rerender } = renderPage();

    expect(screen.getByTestId("permissions-pending")).toBeInTheDocument();
    expect(screen.queryByTestId("permission-denied")).not.toBeInTheDocument();
    expect(mockedList).not.toHaveBeenCalled();

    // The codes arrive without audit.read: now it is a refusal.
    mockReady = true;
    rerender(<AuditPage />);
    expect(await screen.findByTestId("permission-denied")).toBeInTheDocument();
    expect(screen.queryByTestId("permissions-pending")).not.toBeInTheDocument();
  });

  it("an ADMIN is not held back while permissions load — the role is already known", async () => {
    mockReady = false;
    renderPage();
    await screen.findByText("created a soul");
    expect(screen.queryByTestId("permissions-pending")).not.toBeInTheDocument();
  });

  it("renders no filter bar or table without audit.read", async () => {
    mockIsAdmin = false;
    mockRole = "VIEWER";
    mockPermissions = [];

    renderPage();

    await screen.findByTestId("permission-denied");
    expect(screen.queryByPlaceholderText("audit.search_placeholder")).not.toBeInTheDocument();
    expect(screen.queryByText("created a soul")).not.toBeInTheDocument();
  });

  it("lets a MODERATOR in — it holds audit.read", async () => {
    /* 正对照,也是这条缺陷的另一半。没有它,把判据从 isAdmin 换成
       hasPermission 之后,一个「谁都拒绝」的实现同样满足上面两条。 */
    mockIsAdmin = false;
    mockRole = "MODERATOR";
    mockPermissions = ["audit.read"];

    renderPage();

    await screen.findByPlaceholderText("audit.search_placeholder");
    expect(screen.queryByTestId("permission-denied")).not.toBeInTheDocument();
    expect(mockedList).toHaveBeenCalled();
  });

  it("fetches the log for an admin", async () => {
    renderPage();

    await waitFor(() => expect(mockedList).toHaveBeenCalled());
    expect(await screen.findByText("created a soul")).toBeInTheDocument();
  });
});

describe("changes.action in the detail", () => {
  it("shows the lexicon name of a mapped action, never the bare name", async () => {
    mockedList.mockResolvedValue({
      data: { count: 1, results: [entry({ id: 5, action: "EXECUTE", changes: { action: "credentials.print_slip" } })] },
    });
    renderPage();
    expect(await screen.findByText("soul_accounts.credentials.print_slip")).toBeInTheDocument();
    expect(screen.queryByText("credentials.print_slip")).not.toBeInTheDocument();
  });

  it("leaves an unmapped action unshown", async () => {
    mockedList.mockResolvedValue({
      data: { count: 1, results: [entry({ id: 6, changes: { action: "something.else" } })] },
    });
    renderPage();
    await screen.findByText("created a soul");
    expect(screen.queryByText("something.else")).not.toBeInTheDocument();
    expect(screen.queryByText("soul_accounts.credentials.print_slip")).not.toBeInTheDocument();
  });

  it("the key resolves to a real word in every shipped bundle", () => {
    for (const f of ["zh-Hans", "en", "egy"]) {
      const bundle = require(`@soulledger/core/messages/${f}.json`);
      expect(bundle.soul_accounts.credentials.print_slip).toEqual(expect.any(String));
    }
  });
});

// ── Request parameters ───────────────────────────────────────────────

describe("AuditPage request parameters", () => {
  it("sends page and page_size, and nothing else, when unfiltered", async () => {
    renderPage();

    await waitFor(() => expect(mockedList).toHaveBeenCalled());
    expect(lastParams()).toEqual({ page: "1", page_size: "20" });
  });

  it("adds an action filter to the query", async () => {
    renderPage();
    await waitFor(() => expect(mockedList).toHaveBeenCalled());

    await pickOption("audit.filter_action", "DELETE");

    await waitFor(() => expect(lastParams().action).toBe("DELETE"));
  });

  it("adds a resource filter to the query", async () => {
    renderPage();
    await waitFor(() => expect(mockedList).toHaveBeenCalled());

    await pickOption("audit.filter_resource", "user");

    await waitFor(() => expect(lastParams().resource).toBe("user"));
  });

  it("offers 「殿设置」 as a resource (resource=tenant), alongside the per-hall dropdown", async () => {
    renderPage();
    await waitFor(() => expect(mockedList).toHaveBeenCalled());
    const resource = screen.getByRole("combobox", { name: "audit.filter_resource" });
    expect(await within(resource).findByText("audit.resource_tenant")).toBeInTheDocument();

    await pickOption("audit.filter_resource", "tenant");

    await waitFor(() => expect(lastParams().resource).toBe("tenant"));
    expect(lastParams().tenant).toBeUndefined();
  });

  it("the resource option and the hall dropdown read differently: 殿设置 vs 按殿", () => {
    expect(tZh("audit.resource_tenant")).toBe("殿设置");
    expect(tZh("audit.filter_hall")).toBe("按殿");
    expect(tZh("audit.resource_tenant")).not.toBe(tZh("audit.filter_hall"));
  });

  it("the hall dropdown and the 殿设置 resource compose: one hall's rows of hall-settings edits", async () => {
    renderPage();
    await waitFor(() => expect(mockedList).toHaveBeenCalled());
    await pickOption("audit.filter_resource", "tenant");
    await waitFor(() => expect(lastParams().resource).toBe("tenant"));
    await screen.findByRole("combobox", { name: "audit.filter_hall" });
    pickChip("audit.filter_hall", "organization.civilizations.EGYPTIAN");
    await waitFor(() => expect(lastParams()).toMatchObject({ resource: "tenant", tenant: "EG_DUAT" }));
  });

  it("a hall-less admin picks one hall and the list is asked for that hall only", async () => {
    renderPage();
    await waitFor(() => expect(mockedList).toHaveBeenCalled());
    expect(lastParams().tenant).toBeUndefined();

    const select = await screen.findByRole("combobox", { name: "audit.filter_hall" });
    // Options are the halls the admin can see, plus "all". 分殿 1A:无殿 ADMIN 只管本文明,
    // 「不限」读「本文明各殿」,不是「全部殿」。
    expect(within(select).getByText("audit.civilization_halls")).toBeInTheDocument();
    expect(within(select).queryByText("audit.all_halls")).toBeNull();
    // Two halls of one civilization read apart.
    expect(within(select).getByText("第七殿")).toBeInTheDocument();
    expect(within(select).getAllByText("organization.civilizations.CHINESE")).toHaveLength(1);
    pickChip("audit.filter_hall", "organization.civilizations.EGYPTIAN");

    await waitFor(() => expect(lastParams().tenant).toBe("EG_DUAT"));
  });

  it("the system administrator's 「不限」 reads 「全部殿」, not 「本文明各殿」", async () => {
    mockRole = "SYSTEM_ADMIN";
    renderPage();
    const select = await screen.findByRole("combobox", { name: "audit.filter_hall" });
    expect(within(select).getByText("audit.all_halls")).toBeInTheDocument();
    expect(within(select).queryByText("audit.civilization_halls")).toBeNull();
  });

  it("the hall filter is cleared by 'clear filters'", async () => {
    renderPage();
    await waitFor(() => expect(mockedList).toHaveBeenCalled());
    await screen.findByRole("combobox", { name: "audit.filter_hall" });
    pickChip("audit.filter_hall", "organization.civilizations.CHINESE");
    await waitFor(() => expect(lastParams().tenant).toBe("CN_DIYU"));

    fireEvent.click(screen.getByRole("button", { name: "audit.clear_filters" }));
    await waitFor(() => expect(lastParams().tenant).toBeUndefined());
  });

  it("a hall-bound user gets no hall dropdown and the halls are never fetched", async () => {
    mockIsAdmin = false;
    mockRole = "MODERATOR";
    renderPage();
    await waitFor(() => expect(mockedList).toHaveBeenCalled());
    expect(screen.queryByRole("combobox", { name: "audit.filter_hall" })).not.toBeInTheDocument();
    expect(mockedTenants).not.toHaveBeenCalled();
    expect(lastParams().tenant).toBeUndefined();
  });

  it("a hall-bound ADMIN gets no hall dropdown either: only a global admin (no hall) reads across halls", async () => {
    mockTenantCode = "CN_DIYU";
    renderPage();
    await waitFor(() => expect(mockedList).toHaveBeenCalled());
    expect(screen.queryByRole("combobox", { name: "audit.filter_hall" })).not.toBeInTheDocument();
    expect(mockedTenants).not.toHaveBeenCalled();
    expect(lastParams().tenant).toBeUndefined();
  });

  it("turns the 7d preset into a start_date and leaves end_date unset", async () => {
    renderPage();
    await waitFor(() => expect(mockedList).toHaveBeenCalled());

    pickChip("audit.timestamp", "audit.date_7d");

    await waitFor(() => expect(lastParams().start_date).toMatch(/^\d{4}-\d{2}-\d{2}$/));
    expect(lastParams().end_date).toBeUndefined();
  });

  it("produces an earlier start_date for 30d than for 7d", async () => {
    renderPage();
    await waitFor(() => expect(mockedList).toHaveBeenCalled());

    pickChip("audit.timestamp", "audit.date_7d");
    await waitFor(() => expect(lastParams().start_date).toBeDefined());
    const sevenDay = lastParams().start_date;

    pickChip("audit.timestamp", "audit.date_30d");
    await waitFor(() => expect(lastParams().start_date).not.toBe(sevenDay));

    expect(lastParams().start_date < sevenDay).toBe(true);
  });

  it("sends the search to the server once typing pauses — the settled term, never the partial ones", async () => {
    // 2026-10-30 A2: the box used to filter only the 20 rows on screen.
    renderPage();
    await screen.findByText("created a soul");
    const box = screen.getByPlaceholderText("audit.search_placeholder");

    fireEvent.change(box, { target: { value: "d" } });
    fireEvent.change(box, { target: { value: "de" } });
    fireEvent.change(box, { target: { value: " deleted " } });

    await waitFor(() => expect(lastParams()).toEqual({ page: "1", page_size: "20", search: "deleted" }));
    const searched = mockedList.mock.calls.map((c) => c[0].search).filter(Boolean);
    expect(searched).toEqual(["deleted"]);
  });

  // review-2026-11-01 Web 6:按操作人筛 —— `username=`,精确,不混进 search。
  it("filters by operator: sends username, offers the page's names, and clear-all drops it", async () => {
    mockedList.mockResolvedValue({ data: { count: 2, results: [entry({ username: "cui" }), entry({ id: 2, username: "yama" })] } });
    renderPage();
    await screen.findAllByText("created a soul");
    const box = screen.getByTestId("audit-operator");
    const offered = Array.from(document.querySelectorAll("#audit-operators option")).map((o) => (o as HTMLOptionElement).value);
    expect(offered.sort()).toEqual(["cui", "yama"]);
    fireEvent.change(box, { target: { value: " cui " } });
    await waitFor(() => expect(lastParams()).toEqual({ page: "1", page_size: "20", username: "cui" }));
    expect(lastParams().search).toBeUndefined();
    fireEvent.click(screen.getByRole("button", { name: "audit.clear_filters" }));
    await waitFor(() => expect(lastParams()).toEqual({ page: "1", page_size: "20" }));
  });

  it("shows what the server matched, not a client-side filter of the page it had", async () => {
    renderPage();
    await screen.findByText("created a soul");
    // The server's answer for the term holds a row whose text does not contain it (matched on the username).
    mockedList.mockResolvedValue({ data: { count: 1, results: [entry({ id: 7, description: "row from page three" })] } });

    fireEvent.change(screen.getByPlaceholderText("audit.search_placeholder"), { target: { value: "alice" } });

    expect(await screen.findByText("row from page three")).toBeInTheDocument();
    expect(screen.queryByText("created a soul")).not.toBeInTheDocument();
  });

  it("keeps the previous page on screen while the next one loads (no skeleton flash)", async () => {
    mockedList.mockResolvedValue({ data: { count: 40, results: [entry()] } });
    renderPage();
    await screen.findByText("created a soul");
    let release: (_v: unknown) => void = () => {};
    mockedList.mockReturnValue(new Promise((r) => { release = r; }));

    fireEvent.change(screen.getByPlaceholderText("audit.search_placeholder"), { target: { value: "x" } });
    await waitFor(() => expect(lastParams().search).toBe("x"));

    // The new request is in flight; the old rows are still there.
    expect(screen.getByText("created a soul")).toBeInTheDocument();
    release({ data: { count: 1, results: [entry({ id: 9, description: "the x row" })] } });
    expect(await screen.findByText("the x row")).toBeInTheDocument();
  });
});

// ── Filter reset ─────────────────────────────────────────────────────

describe("AuditPage filter clearing", () => {
  it("offers no clear-all control until something is filtered", async () => {
    renderPage();

    await waitFor(() => expect(mockedList).toHaveBeenCalled());
    expect(screen.queryByText("audit.clear_filters")).not.toBeInTheDocument();
  });

  it("clears every filter and returns to page one", async () => {
    renderPage();
    await waitFor(() => expect(mockedList).toHaveBeenCalled());

    await pickOption("audit.filter_action", "DELETE");
    fireEvent.change(screen.getByPlaceholderText("audit.search_placeholder"), { target: { value: "zz" } });
    await waitFor(() => expect(screen.getByText("audit.clear_filters")).toBeInTheDocument());

    fireEvent.click(screen.getByText("audit.clear_filters"));

    await waitFor(() => expect(lastParams()).toEqual({ page: "1", page_size: "20" }));
    expect(screen.getByPlaceholderText("audit.search_placeholder")).toHaveValue("");
  });
});

// ── Table states ─────────────────────────────────────────────────────

describe("AuditPage table states", () => {
  it("renders the grouped row with its formatted timestamp and ip", async () => {
    renderPage();

    expect(await screen.findByText("created a soul")).toBeInTheDocument();
    expect(screen.getByText("dt(2026-01-01T00:00:00Z)")).toBeInTheDocument();
    expect(screen.getByText("10.0.0.1")).toBeInTheDocument();
  });

  it("renders the known hall descriptions through i18n with the hall code, and any other raw", async () => {
    mockedList.mockResolvedValue({
      data: {
        count: 4,
        results: [
          entry({ id: 1, resource: "tenant", description: "hall settings CN_DIYU", timestamp: "2026-01-01T00:00:00Z" }),
          entry({ id: 2, resource: "tenant", description: "hall seal glyphs EU_HEAVEN_HELL", timestamp: "2026-01-02T00:00:00Z" }),
          entry({ id: 3, resource: "assistant_config", description: "hall assistant switch CN_DIYU", timestamp: "2026-01-03T00:00:00Z" }),
          entry({ id: 4, description: "hall settings", timestamp: "2026-01-04T00:00:00Z" }),
        ],
      },
    });

    renderPage();

    expect(await screen.findByText("audit.descriptions.hall_settings(CN_DIYU)")).toBeInTheDocument();
    expect(screen.getByText("audit.descriptions.hall_seal_glyphs(EU_HEAVEN_HELL)")).toBeInTheDocument();
    expect(screen.getByText("audit.descriptions.hall_assistant_switch(CN_DIYU)")).toBeInTheDocument();
    // 没有殿代码的、或不认识的句式:原样。
    expect(screen.getByText("hall settings")).toBeInTheDocument();
    expect(screen.queryByText("hall settings CN_DIYU")).not.toBeInTheDocument();
  });

  it("shows the empty message when the log has no entries", async () => {
    mockedList.mockResolvedValue({ data: { count: 0, results: [] } });

    renderPage();

    expect(await screen.findByText("audit.no_logs")).toBeInTheDocument();
  });

  it("offers a retry when the request fails, and re-issues it", async () => {
    mockedList.mockRejectedValue(new Error("500"));
    renderPage();

    await waitFor(() => expect(mockedList).toHaveBeenCalled());
    const retry = await screen.findByText(/retry|重试/i);
    const callsBefore = mockedList.mock.calls.length;

    fireEvent.click(retry);

    await waitFor(() => expect(mockedList.mock.calls.length).toBeGreaterThan(callsBefore));
  });

  it("sends an ordering param when a sortable column header is activated", async () => {
    // FT-12 (2026-09-13): `toBeDefined()` passed for any string, including
    // one that named the wrong column or the wrong direction. `nextSort` in
    // `data-table.tsx` starts an unsorted column at `direction: 'asc'`, which
    // `audit/page.tsx` serializes with no leading `-`, so a first click on
    // the timestamp header must produce exactly "timestamp".
    renderPage();
    await screen.findByText("created a soul");

    fireEvent.click(screen.getByText("audit.timestamp"));

    await waitFor(() => expect(lastParams().ordering).toBe("timestamp"));
  });
});

// ── 合并同类 · 按日分组头 ────────────────────────────────────────────

describe("AuditPage repeats and day headers", () => {
  const at = (day: number, h: number, m: number) => new Date(2026, 0, day, h, m).toISOString();
  const burst = [
    entry({ id: 1, username: "yama", description: "restored A", timestamp: at(3, 10, 2) }),
    entry({ id: 2, username: "yama", description: "restored B", timestamp: at(3, 10, 1) }),
    entry({ id: 3, username: "yama", description: "restored C", timestamp: at(3, 10, 0) }),
    entry({ id: 4, username: "yama", action: "DELETE", description: "deleted D", timestamp: at(2, 9, 0) }),
  ];

  it("shows a run as its first member with ×N, and expands and collapses it", async () => {
    mockedList.mockResolvedValue({ data: { count: 4, results: burst } });
    renderPage();

    const toggle = await screen.findByTestId("audit-repeat-toggle");
    expect(toggle).toHaveTextContent("×3 · audit.repeat_expand");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("restored A")).toBeInTheDocument();
    // Absence: the folded members are not merely styled away.
    expect(screen.queryByText("restored B")).not.toBeInTheDocument();
    expect(screen.queryByText("restored C")).not.toBeInTheDocument();
    // Only one toggle: the DELETE row is a different kind and has none.
    expect(screen.getAllByTestId("audit-repeat-toggle")).toHaveLength(1);

    fireEvent.click(toggle);
    expect(screen.getByText("restored B")).toBeInTheDocument();
    expect(screen.getByText("restored C")).toBeInTheDocument();
    expect(toggle).toHaveTextContent("×3 · audit.repeat_collapse");
    expect(toggle).toHaveAttribute("aria-expanded", "true");

    fireEvent.click(toggle);
    expect(screen.queryByText("restored B")).not.toBeInTheDocument();
  });

  it("puts a header above each day, counting that day's events including folded ones", async () => {
    mockedList.mockResolvedValue({ data: { count: 4, results: burst } });
    const { container } = renderPage();

    await screen.findByText("restored A");
    const heads = Array.from(container.querySelectorAll("[data-group-head]")).map((h) => h.textContent);
    expect(heads).toEqual(["day(2026-1-3) · 3", "day(2026-1-2) · 1"]);
  });
});

describe("AuditPage export", () => {
  const exportCsv = auditApi.exportCsv as jest.Mock;

  it("exports the filters in force, the server-side search included, without page", async () => {
    exportCsv.mockResolvedValue({ data: "csv" });
    renderPage();
    await screen.findByText("created a soul");
    await pickOption("audit.filter_action", "DELETE");
    fireEvent.change(screen.getByPlaceholderText("audit.search_placeholder"), { target: { value: "soul" } });
    await waitFor(() => expect(lastParams().search).toBe("soul"));
    fireEvent.click(screen.getByRole("button", { name: "common.export_csv" }));

    await waitFor(() => expect(saveBlob).toHaveBeenCalledWith("csv", "audit_logs.csv"));
    expect(exportCsv).toHaveBeenCalledWith({ action: "DELETE", search: "soul" });
  });

  it("says so when the export fails, and saves nothing", async () => {
    exportCsv.mockRejectedValue(new Error("400"));
    renderPage();
    await screen.findByText("created a soul");
    fireEvent.click(screen.getByRole("button", { name: "common.export_csv" }));

    await waitFor(() => expect(exportCsv).toHaveBeenCalled());
    expect(saveBlob).not.toHaveBeenCalled();
  });

  it("offers no export to a caller without audit.read", async () => {
    mockIsAdmin = false;
    mockRole = "VIEWER";
    mockPermissions = [];
    renderPage();
    await screen.findByTestId("permission-denied");
    expect(screen.queryByRole("button", { name: "common.export_csv" })).not.toBeInTheDocument();
  });

  it("offers no export to a reader without audit.export (its own code since 2026-10-29), and one to a holder", async () => {
    mockIsAdmin = false;
    mockRole = "MODERATOR";
    mockPermissions = ["audit.read"];
    const { unmount } = renderPage();
    await screen.findByText("created a soul");
    expect(screen.queryByRole("button", { name: "common.export_csv" })).not.toBeInTheDocument();
    unmount();
    mockPermissions = ["audit.read", "audit.export"];
    renderPage();
    await screen.findByText("created a soul");
    expect(screen.getByRole("button", { name: "common.export_csv" })).toBeInTheDocument();
  });
});

// ── 记住的筛选与列菜单(2026-10-15) ─────────────────────────────────

describe("AuditPage remembered filters", () => {
  const KEY = "soulledger.audit.filters";

  it("a stored action and date range come back on mount and reach the query", async () => {
    localStorage.setItem(KEY, JSON.stringify({ action: "LOGIN", datePreset: "7d" }));
    renderPage();
    await waitFor(() => expect(lastParams().action).toBe("LOGIN"));
    expect(lastParams().start_date).toBeDefined();
    expect((screen.getByRole("combobox", { name: "audit.filter_action" }) as HTMLSelectElement).value).toBe("LOGIN");
    // 没存的维度保持默认。
    expect(lastParams().resource).toBeUndefined();
  });

  it("choosing a filter stores it; clearing filters removes the stored value", async () => {
    renderPage();
    await screen.findByText("created a soul");
    expect(localStorage.getItem(KEY)).toBeNull();
    await pickOption("audit.filter_action", "DELETE");
    await waitFor(() => expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual({ action: "DELETE" }));
    fireEvent.click(screen.getByRole("button", { name: "audit.clear_filters" }));
    await waitFor(() => expect(localStorage.getItem(KEY)).toBeNull());
  });

  it("search text is never stored", async () => {
    renderPage();
    await screen.findByText("created a soul");
    fireEvent.change(screen.getByPlaceholderText("audit.search_placeholder"), { target: { value: "alice" } });
    await pickOption("audit.filter_resource", "soul");
    await waitFor(() => expect(localStorage.getItem(KEY)).not.toBeNull());
    expect(localStorage.getItem(KEY)).not.toContain("alice");
    expect(Object.keys(JSON.parse(localStorage.getItem(KEY)!))).toEqual(["resource"]);
  });

  it("the hall filter is not stored (it is invisible unless the hall list loads)", async () => {
    renderPage();
    await screen.findByText("created a soul");
    await screen.findByRole("combobox", { name: "audit.filter_hall" });
    pickChip("audit.filter_hall", "organization.civilizations.CHINESE");
    await waitFor(() => expect(mockedList).toHaveBeenCalledTimes(2));
    expect(localStorage.getItem(KEY)).toBeNull();
  });
});

describe("AuditPage column menu", () => {
  const COLS = "soulledger.audit.columns";
  const headers = () => screen.queryAllByRole("columnheader").map((h) => h.textContent);

  it("sits in the filter bar; the affected and ip columns are pinned and cannot be hidden", async () => {
    renderPage();
    await screen.findByText("created a soul");
    fireEvent.click(screen.getByRole("button", { name: /^list\.columns\.button/ }));
    for (const name of ["audit.affected", "audit.ip_address"]) {
      const item = screen.getByRole("menuitemcheckbox", { name: new RegExp(name) });
      expect(item).toBeDisabled();
      fireEvent.click(item);
    }
    expect(headers().join("|")).toContain("audit.affected");
    expect(headers().join("|")).toContain("audit.ip_address");
    expect(screen.getByRole("menuitemcheckbox", { name: "audit.user" })).not.toBeDisabled();
  });

  it("hiding a column drops its header, persists, and survives a remount", async () => {
    const { unmount } = renderPage();
    await screen.findByText("created a soul");
    expect(headers().join("|")).toContain("audit.user");
    fireEvent.click(screen.getByRole("button", { name: /^list\.columns\.button/ }));
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "audit.user" }));
    expect(headers().join("|")).not.toContain("audit.user");
    expect(JSON.parse(localStorage.getItem(COLS)!)).toEqual({ hidden: "user" });
    unmount();

    renderPage();
    await screen.findByText("created a soul");
    expect(headers().join("|")).not.toContain("audit.user");
    expect(headers().join("|")).toContain("audit.action");
  });

  it("the export request does not look at hidden columns", async () => {
    (auditApi.exportCsv as jest.Mock).mockResolvedValue({ data: new Blob(["x"]) });
    localStorage.setItem(COLS, JSON.stringify({ hidden: "user,action" }));
    renderPage();
    await screen.findByText("created a soul");
    fireEvent.click(screen.getByRole("button", { name: "common.export_csv" }));
    await waitFor(() => expect(auditApi.exportCsv).toHaveBeenCalledTimes(1));
    expect(auditApi.exportCsv).toHaveBeenCalledWith({});
  });
});
