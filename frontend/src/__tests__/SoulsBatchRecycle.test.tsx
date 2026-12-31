/**
 * app/souls/page.tsx — the batch bar (规范 v1 §3.1「有接口」, POST
 * /souls/batch-recycle/ via `useBatchRecycleSouls`).
 *
 * Pinned: the checkbox column is a real, keyboard-reachable control that sits
 * outside the row link; the bar says 「已选 N」 and offers 移入回收站 (behind a
 * confirm in the recycle-bin wording) and 取消选择; the selection empties on a
 * page or filter change and on Esc; a refused batch names the refused souls BY
 * NAME, keeps the selection (nothing was deleted), and leaves the dialog open;
 * without `soul.delete` the bar has no 移入回收站 (the column stays: 导出 needs only
 * `soul.export`, its own code since 2026-10-29). 移交… carries exactly one soul into the dispatch form and, with
 * several ticked, says so and goes nowhere; it is absent without `dispatch.manage`.
 * 导出 sends the ticked ids and hands the body to `saveBlob`.
 *
 * The refusal is a real AxiosError run through the real
 * `soulBatchRecycleErrorOf`, so the page is tested against the shape the API
 * module actually recognises, not against a stub that agrees with the page.
 */
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { AxiosError, AxiosHeaders } from "axios";
import SoulsPage from "@/app/souls/page";
import { BATCH_BAR, ROW_HOVER, ROW_SELECTED } from "@/components/ui/data-table";
import { renderWithProviders } from "./support/render";

const soul = (id: string, name: string) => ({
  id,
  name,
  civilization: "CHINESE",
  current_state: "JUDGING",
  karmic_balance: 0,
  birth_date: null,
  death_date: null,
  date_problems: [],
  has_date_warning: false,
  has_record_error: false,
});
const PAGE_1 = [soul("a1", "沈青梧"), soul("b2", "周慕云")];
const PAGE_2 = [soul("c3", "王素心")];

jest.mock("@soulledger/core/hooks/useSouls", () => ({
  useSoulImportPreview: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false, reset: jest.fn() }),
  useSoulImportCommit: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false, reset: jest.fn() }),
  useSouls: (params: { page?: number }) => ({
    data: { results: params.page === 2 ? PAGE_2 : PAGE_1, count: 21 },
    isLoading: false,
    isError: false,
    isPlaceholderData: false,
    refetch: jest.fn(),
  }),
  useSoul: () => ({ isLoading: false, isError: false }),
  useCreateSoul: () => ({ mutateAsync: jest.fn() }),
  useBatchRecycleSouls: () => ({ mutate: mockMutate, isPending: false }),
}));
const mockMutate = jest.fn();

const mockExport = jest.fn();
jest.mock("@soulledger/core/api", () => ({
  ...jest.requireActual("@soulledger/core/api"),
  PAGE_SIZE: 20,
  soulsApi: {
    list: jest.fn().mockResolvedValue({ data: { count: 0, results: [] } }),
    export: (...args: unknown[]) => mockExport(...args),
  },
}));
const mockPush = jest.fn();
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: mockPush }), useSearchParams: () => new URLSearchParams() }));
const mockSave = jest.fn();
jest.mock("@/src/lib/saveBlob", () => ({ saveBlob: (...args: unknown[]) => mockSave(...args) }));

let mockUser: Record<string, unknown> = { role: "OPERATOR", permissions: ["soul.read", "soul.export", "soul.delete"] };
jest.mock("@/src/contexts/TenantContext", () => ({ useTenant: () => ({ user: mockUser }) }));

jest.mock("@/src/contexts/I18nContext", () => require("./support/mocks").i18nMock({ params: "colon", locale: "zh-Hans", hydrated: true }));

function renderPage() {
  return renderWithProviders(<SoulsPage />, { i18n: false });
}

const box = (name: string) => screen.getByRole("checkbox", { name: `souls.batch.select_row:${name}` });
const bar = () => screen.queryByRole("region", { name: "souls.batch.region" });

function refusal(code: string, ids: string[]) {
  const config = { headers: new AxiosHeaders() };
  return new AxiosError("refused", "ERR_BAD_REQUEST", config, null, {
    status: code === "not_found" ? 404 : 409,
    statusText: "",
    headers: {},
    config,
    data: { code, detail: "x", ids },
  });
}

beforeEach(() => {
  mockMutate.mockReset();
  mockPush.mockReset();
  mockExport.mockReset();
  mockSave.mockReset();
  mockUser = { role: "OPERATOR", permissions: ["soul.read", "soul.export", "soul.delete", "dispatch.manage"] };
});

it("the checkbox is its own control, outside the row link, and shows 已选 N", () => {
  renderPage();
  expect(bar()).toBeNull();
  const b = box("沈青梧");
  // Not inside the link whose ::after covers the row, so it never navigates.
  expect(b.closest("a")).toBeNull();
  const row = b.closest("tr") as HTMLElement;
  expect(within(row).getByRole("link", { name: "沈青梧" })).toBeInTheDocument();
  // An ordinary tab stop; lifted above the overlay.
  expect(b.tabIndex).toBe(0);
  expect(b.closest("label")?.className).toContain("z-[1]");

  fireEvent.click(b);
  expect(within(bar() as HTMLElement).getByText("souls.batch.selected:1")).toBeInTheDocument();
  fireEvent.click(box("周慕云"));
  expect(within(bar() as HTMLElement).getByText("souls.batch.selected:2")).toBeInTheDocument();
});

it("v3 (2026-10-01): the ticked row is ink-7% + ink inset and loses hover; the bar is inverted and every button on it is inverse", () => {
  renderPage();
  fireEvent.click(box("沈青梧"));
  const picked = (box("沈青梧").closest("tr") as HTMLElement).className.split(/\s+/);
  const other = (box("周慕云").closest("tr") as HTMLElement).className.split(/\s+/);
  expect(picked).toEqual(expect.arrayContaining(ROW_SELECTED.split(" ")));
  expect(picked).not.toContain(ROW_HOVER);
  expect(other).toContain(ROW_HOVER);
  expect(other.some((c) => ROW_SELECTED.split(" ").includes(c))).toBe(false);

  const region = bar() as HTMLElement;
  expect(region.className.split(/\s+/)).toEqual(expect.arrayContaining(BATCH_BAR.split(" ")));
  expect(region.className).not.toContain("--color-canvas");
  const buttons = within(region).getAllByRole("button");
  expect(buttons.length).toBe(4);
  for (const b of buttons) expect(b.className).toContain("focus-visible:outline-[oklch(var(--color-surface-1))]!");
});

it("移入回收站 confirms in the recycle-bin wording, then sends the selected ids", () => {
  renderPage();
  fireEvent.click(box("沈青梧"));
  fireEvent.click(box("周慕云"));
  fireEvent.click(within(bar() as HTMLElement).getByRole("button", { name: "souls.detail.confirm_delete_action" }));
  expect(mockMutate).not.toHaveBeenCalled();
  const dialog = screen.getByRole("dialog");
  expect(within(dialog).getByText("souls.batch.confirm_title:2")).toBeInTheDocument();
  expect(within(dialog).getByText("souls.detail.delete_confirm_message")).toBeInTheDocument();
  fireEvent.click(within(dialog).getByRole("button", { name: "souls.detail.confirm_delete_action" }));
  // 理由必填(2026-12-31):空着点了不发,在框下说。
  expect(mockMutate).not.toHaveBeenCalled();
  expect(within(dialog).getByText("judgment.claim.reason_required")).toBeInTheDocument();
  fireEvent.change(within(dialog).getByLabelText(/records\.archive\.reason_required/), { target: { value: " 录重了 " } });
  fireEvent.click(within(dialog).getByRole("button", { name: "souls.detail.confirm_delete_action" }));
  expect(mockMutate).toHaveBeenLastCalledWith({ ids: ["a1", "b2"], reason: "录重了" }, expect.anything());
});

it("a refused batch names the refused soul by name, deletes nothing and keeps the selection", () => {
  mockMutate.mockImplementation((_vars, opts) => opts.onError(refusal("not_deletable", ["b2"])));
  renderPage();
  fireEvent.click(box("沈青梧"));
  fireEvent.click(box("周慕云"));
  fireEvent.click(within(bar() as HTMLElement).getByRole("button", { name: "souls.detail.confirm_delete_action" }));
  const dialog = screen.getByRole("dialog");
  fireEvent.change(within(dialog).getByLabelText(/records\.archive\.reason_required/), { target: { value: "录重了" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "souls.detail.confirm_delete_action" }));

  const alert = within(dialog).getByRole("alert");
  expect(within(alert).getByText("souls.batch.refused_title:1")).toBeInTheDocument();
  expect(within(alert).getByText("souls.batch.refused_reason.not_deletable")).toBeInTheDocument();
  const list = within(alert).getByRole("list", { name: "souls.batch.refused_list" });
  // Presence AND absence: the refused soul by name, the accepted one not listed, no raw id.
  expect(within(list).getByText("周慕云")).toBeInTheDocument();
  expect(within(list).queryByText("沈青梧")).toBeNull();
  expect(within(list).queryByText("b2")).toBeNull();
  // Nothing was recycled, so the selection is exactly what it was.
  expect(within(bar() as HTMLElement).getByText("souls.batch.selected:2")).toBeInTheDocument();
});

it("a page change empties the selection", () => {
  renderPage();
  fireEvent.click(box("沈青梧"));
  expect(bar()).not.toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /common\.next/ }));
  expect(screen.getByText("王素心")).toBeInTheDocument();
  expect(bar()).toBeNull();
  // Back on page 1 the old tick does not come back either.
  fireEvent.click(screen.getByRole("button", { name: /common\.prev/ }));
  expect(box("沈青梧")).not.toBeChecked();
});

it("a filter change empties the selection", () => {
  renderPage();
  fireEvent.click(box("沈青梧"));
  expect(bar()).not.toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "souls.date_problem_filter" }));
  expect(bar()).toBeNull();
});

it("取消选择 and Esc both clear it", () => {
  renderPage();
  fireEvent.click(box("沈青梧"));
  fireEvent.click(within(bar() as HTMLElement).getByRole("button", { name: /souls\.batch\.clear/ }));
  expect(bar()).toBeNull();
  fireEvent.click(box("周慕云"));
  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(bar()).toBeNull();
});

it("without soul.delete or dispatch.manage the bar offers only 导出 and 取消选择", () => {
  mockUser = { role: "OPERATOR", permissions: ["soul.read", "soul.export"] };
  renderPage();
  fireEvent.click(box("沈青梧"));
  const b = within(bar() as HTMLElement);
  expect(b.getByRole("button", { name: "souls.batch.export" })).toBeInTheDocument();
  expect(b.queryByRole("button", { name: "souls.detail.confirm_delete_action" })).toBeNull();
  expect(b.queryByRole("button", { name: "souls.batch.transfer" })).toBeNull();
});

it("without soul.export the bar has no 导出 (reading the list is not enough since 2026-10-29)", () => {
  mockUser = { role: "OPERATOR", permissions: ["soul.read", "soul.delete"] };
  renderPage();
  fireEvent.click(box("沈青梧"));
  const b = within(bar() as HTMLElement);
  expect(b.queryByRole("button", { name: "souls.batch.export" })).toBeNull();
  expect(b.getByRole("button", { name: "souls.detail.confirm_delete_action" })).toBeInTheDocument();
});

it("移交… with one soul opens the dispatch form carrying it", () => {
  renderPage();
  fireEvent.click(box("周慕云"));
  fireEvent.click(within(bar() as HTMLElement).getByRole("button", { name: "souls.batch.transfer" }));
  expect(mockPush).toHaveBeenCalledWith("/dispatch/propose?soul=b2");
});

it("移交… with several souls says one at a time and goes nowhere", () => {
  renderPage();
  fireEvent.click(box("沈青梧"));
  fireEvent.click(box("周慕云"));
  fireEvent.click(within(bar() as HTMLElement).getByRole("button", { name: "souls.batch.transfer" }));
  expect(mockPush).not.toHaveBeenCalled();
  expect(within(bar() as HTMLElement).getByRole("status")).toHaveTextContent("souls.batch.transfer_one_only:2");
  // Narrowing the selection takes the note away with it.
  fireEvent.click(box("沈青梧"));
  expect(within(bar() as HTMLElement).queryByRole("status")).toBeNull();
});

it("导出 sends exactly the ticked ids and saves the file", async () => {
  mockExport.mockResolvedValue({ data: "csv-body" });
  renderPage();
  fireEvent.click(box("沈青梧"));
  fireEvent.click(box("周慕云"));
  fireEvent.click(within(bar() as HTMLElement).getByRole("button", { name: "souls.batch.export" }));
  expect(mockExport).toHaveBeenCalledWith(["a1", "b2"]);
  await waitFor(() => expect(mockSave).toHaveBeenCalledWith("csv-body", "souls_export.csv"));
});
