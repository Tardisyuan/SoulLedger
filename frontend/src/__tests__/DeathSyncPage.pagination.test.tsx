/**
 * /death-sync can be paged. Same defect and same fix as
 * `DispositionPage.pagination.test.tsx` (FL-09); read that header. Also the
 * status filter: it lives in `?status=`, so the dashboard's 「死亡同步异常」 cell
 * can link straight to it.
 */
import { screen, fireEvent, waitFor, within } from "@testing-library/react";
import DeathSyncPage from "@/app/death-sync/page";
import { deathSyncApi } from "@soulledger/core/api";
import { renderWithProviders } from "./support/render";

jest.mock("@soulledger/core/api", () => ({
  deathSyncApi: { registrations: jest.fn(), summary: jest.fn(), retry: jest.fn(), exportCsv: jest.fn() },
  // The page derives `totalPages` from this; a mock without it is NaN pages.
  PAGE_SIZE: 20,
}));

jest.mock("@/src/contexts/I18nContext", () => require("./support/mocks").i18nMock({ params: "colon", formatDateTime: (v: string) => v, locale: "zh-Hans", hydrated: true }));

const mockTenant = {
  user: { id: 1, username: "yama", role: "ADMIN", tenant: null, permissions: [] },
};
jest.mock("@/src/contexts/TenantContext", () => require("./support/mocks").tenantMock({ ctx: () => mockTenant }));

jest.mock("@/src/lib/saveBlob", () => ({ saveBlob: jest.fn() }));

jest.mock("@/src/components/layout/MenuGloss", () => ({
  MenuGloss: () => null,
}));

const mockReplace = jest.fn();
let mockSearch = new URLSearchParams();
jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: mockReplace }),
  usePathname: () => "/death-sync",
  useSearchParams: () => mockSearch,
}));

const mockGet = deathSyncApi.registrations as jest.Mock;
const mockSummary = deathSyncApi.summary as jest.Mock;

function row(i: number) {
  return {
    id: `r-${i}`,
    source_system: `Registry ${i}`,
    source_reference_id: `REF-${i}`,
    idempotency_key: `k-${i}`,
    status: "PROCESSED",
    request_timestamp: "2026-09-12T00:00:00Z",
    processing_duration_ms: null,
    error_message: "",
  };
}

function renderPage() {
  return renderWithProviders(<DeathSyncPage />, { i18n: false });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockSearch = new URLSearchParams();
  mockSummary.mockResolvedValue({ data: { anomaly_status: "FAILED", anomaly_count: 0 } });
  mockGet.mockImplementation(async (params?: Record<string, string>) => {
    const page = Number(params?.page ?? "1");
    return {
      data: {
        count: 45,
        next: page < 3 ? `http://x/api/v1/death-sync/registrations/?page=${page + 1}` : null,
        previous: null,
        results: [row(page * 100 + 1), row(page * 100 + 2)],
      },
    };
  });
});

describe("death registration list pagination", () => {
  it("asks the server for page 1 explicitly and shows 3 pages of 45", async () => {
    renderPage();

    await screen.findByText("Registry 101");
    expect(mockGet).toHaveBeenCalledWith({ page: "1" });
    expect(screen.getByText("pagination.info:1,3,45")).toBeInTheDocument();
  });

  it("requests page 2 when the operator moves forward, and shows its rows", async () => {
    renderPage();
    await screen.findByText("Registry 101");

    fireEvent.click(screen.getByRole("button", { name: "common.next →" }));

    await waitFor(() =>
      expect(mockGet).toHaveBeenCalledWith({ page: "2" })
    );
    expect(await screen.findByText("Registry 201")).toBeInTheDocument();
    expect(screen.queryByText("Registry 101")).toBeNull();
  });
});

describe("death registration status filter", () => {
  it("sends ?status= from the URL to the server and shows it on the chip", async () => {
    mockSearch = new URLSearchParams("status=FAILED");
    renderPage();
    await screen.findByText("Registry 101");
    expect(mockGet).toHaveBeenCalledWith({ page: "1", status: "FAILED" });
    expect((screen.getByLabelText("death_sync.status_label") as HTMLSelectElement).value).toBe("FAILED");
  });

  it("writes a picked status into the URL, and clearing it drops the parameter", async () => {
    mockSearch = new URLSearchParams("status=FAILED");
    renderPage();
    await screen.findByText("Registry 101");
    fireEvent.change(screen.getByLabelText("death_sync.status_label"), { target: { value: "PENDING" } });
    expect(mockReplace).toHaveBeenLastCalledWith("/death-sync?status=PENDING");
    fireEvent.click(screen.getByRole("button", { name: "filter.clear_one:death_sync.status_label" }));
    expect(mockReplace).toHaveBeenLastCalledWith("/death-sync");
  });

  it("a status that matches nothing gives a way out: 清除筛选 drops the parameter (C15 空状态给一条出路)", async () => {
    mockSearch = new URLSearchParams("status=FAILED");
    mockGet.mockResolvedValue({ data: { count: 0, next: null, previous: null, results: [] } });
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "filter.clear_all" }));
    expect(mockReplace).toHaveBeenLastCalledWith("/death-sync");
  });

  it("an unfiltered empty list offers no clear-filters button", async () => {
    mockGet.mockResolvedValue({ data: { count: 0, next: null, previous: null, results: [] } });
    renderPage();
    await screen.findByText("death_sync.no_registrations");
    expect(screen.queryByRole("button", { name: "filter.clear_all" })).toBeNull();
  });

  it("shows the server's anomaly count as a shortcut to that status, and nothing at zero", async () => {
    mockSummary.mockResolvedValue({ data: { anomaly_status: "FAILED", anomaly_count: 4 } });
    renderPage();
    const shortcut = await screen.findByTestId("death-sync-anomalies");
    expect(shortcut).toHaveTextContent("death_sync.anomaly_count:4");
    fireEvent.click(shortcut);
    expect(mockReplace).toHaveBeenLastCalledWith("/death-sync?status=FAILED");
  });

  it("has no anomaly shortcut when nothing failed", async () => {
    renderPage();
    await screen.findByText("Registry 101");
    await waitFor(() => expect(mockSummary).toHaveBeenCalled());
    expect(screen.queryByTestId("death-sync-anomalies")).not.toBeInTheDocument();
  });
});

/*
 * W-12 (user decision 2026-10-16): retry only for INTERNAL_ERROR, under the
 * row's max_retries. Every other failure keeps no button but stays on screen:
 * the reason as a translated enum (raw code in `title`). The server's English text shows only where it says more
 * than the reason (VALIDATION_ERROR, INTERNAL_ERROR), marked as the original.
 */
describe("death registration retry", () => {
  const failed = (id: string, error_code: string, extra: Record<string, unknown> = {}) => ({
    ...row(0),
    id,
    source_system: `Registry ${id}`,
    status: "FAILED",
    error_code,
    error_message: `detail ${id}`,
    retry_count: 0,
    max_retries: 3,
    ...extra,
  });

  function withRows(rows: unknown[]) {
    mockGet.mockResolvedValue({ data: { count: rows.length, next: null, previous: null, results: rows } });
  }

  const rowOf = (name: string) => screen.getByText(name).closest("tr") as HTMLElement;

  it("offers retry on INTERNAL_ERROR only, and shows the other failures' reason, not the server's English", async () => {
    withRows([
      failed("a", "INTERNAL_ERROR"),
      failed("b", "SOUL_NOT_FOUND"),
      failed("c", "SOUL_NOT_ALIVE"),
      failed("d", "INVALID_TRANSITION"),
      failed("e", "INTERNAL_ERROR", { retry_count: 3 }),
    ]);
    renderPage();
    await screen.findByText("Registry a");

    expect(within(rowOf("Registry a")).getByRole("button", { name: "death_sync.retry.action" })).toBeInTheDocument();
    for (const [id, code] of [["b", "SOUL_NOT_FOUND"], ["c", "SOUL_NOT_ALIVE"], ["d", "INVALID_TRANSITION"]]) {
      const r = rowOf(`Registry ${id}`);
      expect(within(r).queryByRole("button", { name: "death_sync.retry.action" })).toBeNull();
      expect(within(r).getByTitle(code)).toBeInTheDocument();
      expect(r).not.toHaveTextContent(`detail ${id}`);
    }
    expect(rowOf("Registry a")).toHaveTextContent("death_sync.detail.original:detail a");
    // At the limit: no button, and the count says why.
    const spent = rowOf("Registry e");
    expect(within(spent).queryByRole("button", { name: "death_sync.retry.action" })).toBeNull();
    expect(within(spent).getByText("death_sync.retry.count:3,3")).toBeInTheDocument();
  });

  it("a validation failure names the fields; a 土地公 row shows no internal key as its reference", async () => {
    withRows([
      failed("a", "VALIDATION_ERROR", { error_message: "death_date: Date has wrong format." }),
      { ...row(1), source_system: "TUDI", source_reference_id: "", idempotency_key: "tudi_53d_abc", error_code: "", retry_count: 0, max_retries: 3 },
    ]);
    renderPage();
    await screen.findByText("Registry a");
    expect(rowOf("Registry a")).toHaveTextContent("death_sync.detail.fields:death_sync.detail.field.death_date");
    const tudi = rowOf("earthGods.title");
    expect(tudi).not.toHaveTextContent("tudi_53d");
    expect(tudi).not.toHaveTextContent("death_sync.reference");
  });

  it("no retry button on a row that did not fail", async () => {
    withRows([{ ...row(1), error_code: "", retry_count: 0, max_retries: 3 }]);
    renderPage();
    await screen.findByText("Registry 1");
    expect(screen.queryByRole("button", { name: "death_sync.retry.action" })).toBeNull();
  });

  it("confirms, then posts the retry for that row and refetches", async () => {
    withRows([failed("a", "INTERNAL_ERROR")]);
    (deathSyncApi.retry as jest.Mock).mockResolvedValue({ data: failed("a", "", { status: "PROCESSED" }) });
    renderPage();
    await screen.findByText("Registry a");
    const calls = mockGet.mock.calls.length;

    fireEvent.click(within(rowOf("Registry a")).getByRole("button", { name: "death_sync.retry.action" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(deathSyncApi.retry).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "death_sync.retry.action" }));

    await waitFor(() => expect(deathSyncApi.retry).toHaveBeenCalledWith("a"));
    expect(deathSyncApi.retry).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(mockGet.mock.calls.length).toBeGreaterThan(calls));
  });
});

// review-2026-11-01 Web 5:失败行写下一步,能处理的地方给链接;成功行没有这一行。
describe("a failed row says what to do next", () => {
  const failed = (id: string, error_code: string, extra: Record<string, unknown> = {}) => ({
    ...row(0), id, source_system: `Registry ${id}`, status: "FAILED", error_code,
    error_message: "", retry_count: 0, max_retries: 3, soul: null, ...extra,
  });
  const rowOf = (name: string) => screen.getByText(name).closest("tr") as HTMLElement;

  it("links to where the fix is made, per reason", async () => {
    mockGet.mockResolvedValue({ data: { count: 4, next: null, previous: null, results: [
      failed("a", "SOUL_NOT_FOUND"),
      failed("b", "SOUL_NOT_ALIVE", { soul: "s-9" }),
      failed("c", "NO_CITY_GOD"),
      { ...row(1), error_code: "", retry_count: 0, max_retries: 3 },
    ] } });
    renderPage();
    await screen.findByText("Registry a");
    expect(within(rowOf("Registry a")).getByRole("link", { name: "death_sync.next.link_roster" })).toHaveAttribute("href", "/souls");
    expect(within(rowOf("Registry b")).getByRole("link", { name: "death_sync.next.link_soul" })).toHaveAttribute("href", "/souls/s-9");
    expect(within(rowOf("Registry c")).getByRole("link", { name: "death_sync.next.link_city_gods" })).toHaveAttribute("href", "/city-gods");
    expect(within(rowOf("Registry 1")).queryByTestId("death-sync-next")).toBeNull();
  });

  it("every reason the server writes has a next step in zh-Hans and en, and the page has no English fallback", () => {
    const zh = require("@soulledger/core/messages/zh-Hans.json");
    const en = require("@soulledger/core/messages/en.json");
    for (const code of ["SOUL_NOT_FOUND", "SOUL_NOT_ALIVE", "SOUL_AMBIGUOUS", "INVALID_TRANSITION", "INTERNAL_ERROR", "VALIDATION_ERROR", "NO_CITY_GOD", "HALL_INACTIVE", "retry_exhausted", "unknown"]) {
      expect(typeof zh.death_sync.next[code]).toBe("string");
      expect(typeof en.death_sync.next[code]).toBe("string");
    }
    expect(typeof zh.death_sync.error.HALL_INACTIVE).toBe("string");
    expect(typeof zh.death_sync.error.SOUL_AMBIGUOUS).toBe("string");
  });

  it("a spent retry says so instead of 'press retry'", async () => {
    const real = jest.requireMock("@/src/contexts/I18nContext").useI18n;
    jest.requireMock("@/src/contexts/I18nContext").useI18n = () => ({
      t: (key: string) => (key.startsWith("death_sync.next.") ? `T:${key}` : key),
      formatDateTime: (v: string) => v,
    });
    mockGet.mockResolvedValue({ data: { count: 1, next: null, previous: null, results: [failed("e", "INTERNAL_ERROR", { retry_count: 3 })] } });
    renderPage();
    const next = await screen.findByTestId("death-sync-next");
    expect(next).toHaveTextContent("T:death_sync.next.retry_exhausted");
    expect(next).not.toHaveTextContent("T:death_sync.next.INTERNAL_ERROR");
    jest.requireMock("@/src/contexts/I18nContext").useI18n = real;
  });
});

describe("search, received dates and export (审计 2026-10-17 第 12 条)", () => {
  it("sends the server's filter names, back on page 1, and the export carries the same filters", async () => {
    mockSearch = new URLSearchParams("status=FAILED");
    (deathSyncApi.exportCsv as jest.Mock).mockResolvedValue({ data: new Blob(["a"]) });
    renderPage();
    await screen.findByText("Registry 101");
    fireEvent.change(screen.getByTestId("death-sync-search"), { target: { value: "REF-1" } });
    fireEvent.change(screen.getByTestId("death-sync-from"), { target: { value: "2026-09-01" } });
    fireEvent.change(screen.getByTestId("death-sync-to"), { target: { value: "2026-09-30" } });
    const filters = { status: "FAILED", search: "REF-1", received_after: "2026-09-01", received_before: "2026-09-30" };
    await waitFor(() => expect(mockGet).toHaveBeenLastCalledWith({ page: "1", ...filters }));

    fireEvent.click(screen.getByRole("button", { name: "common.export_scope:45" }));
    await waitFor(() => expect(deathSyncApi.exportCsv).toHaveBeenCalledWith(filters));
  });
});
