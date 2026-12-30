/**
 * A draft in the dispatch list (设计稿「发起移交」 存草稿). The server sends a
 * DRAFT row only to its author (`hide_others_drafts`, backend/apps/dispatch/
 * views.py); here the row has to say 草稿 and reopen in the form, pre-filled,
 * rather than on the detail page — which has no action for a draft.
 */
import { fireEvent, screen, within } from "@testing-library/react";
import DispatchPage from "@/app/dispatch/page";
import { dispatchApi } from "@soulledger/core/api";
import { renderWithProviders, createTestQueryClient } from "./support/render";

jest.mock("@soulledger/core/api", () => ({
  dispatchApi: { list: jest.fn() },
  PAGE_SIZE: 20,
}));

jest.mock("@/src/contexts/I18nContext", () =>
  require("./support/mocks").i18nMock({
    // The two state labels this test reads; any other key echoes, which
    // `DomainEnum` treats as a missing translation.
    map: {
      "dispatch.states.DRAFT": "草稿",
      "dispatch.states.PROPOSED": "待审批",
    },
    formatDateTime: (v: string) => v,
    locale: "zh-Hans",
    hydrated: true,
  }),
);

jest.mock("@/src/contexts/TenantContext", () => ({
  useTenant: () => ({ user: { id: 1, tenant: { code: "CN_DIYU" } } }),
}));

jest.mock("@/src/components/layout/MenuGloss", () => ({ MenuGloss: () => null }));

jest.mock("@/src/hooks/usePermissions", () => {
  const has = (p: string) => p === "dispatch.read" || p === "dispatch.execute";
  return {
    usePermissions: () => ({
      hasPermission: has,
      hasAnyPermission: (l: string[]) => l.some(has),
      hasAllPermissions: (l: string[]) => l.every(has),
      ownsHall: (code: string | null) => code === "CN_DIYU",
    }),
  };
});

/** The page's two tables read the same list, split by `settled`. */
const serveTables = (open: unknown[], settled: unknown[] = []) =>
  (dispatchApi.list as jest.Mock).mockImplementation(async (p: { settled: string }) => {
    const results = p.settled === "true" ? settled : open;
    return { data: { results, count: results.length } };
  });

const base = {
  source_tenant: 1, source_tenant_code: "CN_DIYU", target_tenant: 2, target_tenant_code: "EU_HEAVEN_HELL",
  target_realm: null, proposed_at: "2026-09-25T10:00:00Z", executed_at: null, returned_at: null, reason: "",
};

it("marks a draft 草稿 and links it back into the form; a proposal still opens its record", async () => {
  serveTables([
    { ...base, id: "d1", status: "DRAFT", soul: null, soul_name: null, target_tenant: null, target_tenant_code: null },
    { ...base, id: "p1", status: "PROPOSED", soul: "s1", soul_name: "沈青梧" },
  ]);
  const client = createTestQueryClient();
  renderWithProviders(<DispatchPage />, { client, i18n: false });

  const proposal = await screen.findByRole("link", { name: /沈青梧/ });
  expect(proposal).toHaveAttribute("href", "/dispatch/p1");

  const draftRow = screen.getAllByRole("row").find((r) => r.querySelector('a[href="/dispatch/propose?draft=d1"]'));
  expect(draftRow).toBeDefined();
  expect(within(draftRow!).getByText("草稿")).toBeInTheDocument();
  // And only the draft is so marked (the status filter's 草稿 <option> is not a row).
  expect(screen.getAllByText("草稿").filter((el) => el.tagName !== "OPTION")).toHaveLength(1);
  expect(screen.queryByRole("link", { name: /沈青梧/ })?.getAttribute("href")).not.toContain("draft=");
});

// P-11:缺 `soul_name` 键 = 字段权限藏了姓名 →「已隐藏」;null = 草稿还没选灵魂 → 只写「未记录」。
describe("a withheld soul name", () => {
  const WITHHELD = "common.value.unrecorded — souls.field_withheld";
  const SOUL_ID = "9f1c2d3e-0000-4000-8000-00000000abcd";
  const serve = (r: Record<string, unknown>) => {
    serveTables([r]);
    renderWithProviders(<DispatchPage />, { client: createTestQueryClient(), i18n: false });
  };

  it("shows 已隐藏 when the key is absent, never the soul's id or a blank link", async () => {
    const { soul_name: _withheld, ...ruled } = { ...base, id: "p2", status: "PROPOSED", soul: SOUL_ID, soul_name: "x" };
    serve(ruled);
    const marks = await screen.findAllByLabelText(WITHHELD);
    for (const m of marks) expect(m.closest("a")).toHaveAttribute("href", "/dispatch/p2");
    expect(screen.queryByText(SOUL_ID)).not.toBeInTheDocument();
  });

  it("a null name (a draft with no soul yet) is 未记录 without 已隐藏", async () => {
    serve({ ...base, id: "d2", status: "DRAFT", soul: null, soul_name: null });
    const links = await screen.findAllByRole("link", { name: "common.value.unrecorded" });
    expect(links.map((a) => a.getAttribute("href"))).toContain("/dispatch/propose?draft=d2");
    expect(screen.queryByLabelText(WITHHELD)).not.toBeInTheDocument();
  });
});

describe("dispatch column menu", () => {
  const COLS = "soulledger.dispatch.columns";
  const headers = () => screen.queryAllByRole("columnheader").map((h) => h.textContent);
  const renderPage = async () => {
    serveTables(
      [{ ...base, id: "p9", status: "PROPOSED", soul: "s9", soul_name: "陆晚晴" }],
      [{ ...base, id: "h9", status: "EXECUTED", soul: "s8", soul_name: "沈青梧" }],
    );
    const client = createTestQueryClient();
    const view = renderWithProviders(<DispatchPage />, { client, i18n: false });
    await screen.findByRole("link", { name: /陆晚晴/ });
    return view;
  };
  const open = () => fireEvent.click(screen.getByRole("button", { name: /^list\.columns\.button/ }));

  it("the soul and cancel columns are pinned", async () => {
    localStorage.clear();
    await renderPage();
    open();
    for (const name of ["dispatch.soul", "dispatch.cancel_dispatch"]) {
      const item = screen.getByRole("menuitemcheckbox", { name });
      expect(item).toBeDisabled();
      expect(item).toHaveAttribute("aria-disabled", "true");
    }
    expect(screen.getByRole("menuitemcheckbox", { name: "dispatch.status" })).not.toBeDisabled();
  });

  it("hiding a column drops it from both tables, persists, and survives a remount", async () => {
    localStorage.clear();
    const { unmount } = await renderPage();
    expect(headers().filter((h) => h === "dispatch.status")).toHaveLength(2);
    open();
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "dispatch.status" }));
    expect(headers()).not.toContain("dispatch.status");
    expect(JSON.parse(localStorage.getItem(COLS)!)).toEqual({ hidden: "status" });
    unmount();
    await renderPage();
    expect(headers()).not.toContain("dispatch.status");
    expect(headers()).toContain("dispatch.soul");
  });
});

it("asks for two halves that cannot overlap, and the cancel column belongs to the pending one", async () => {
  serveTables(
    [{ ...base, id: "p1", status: "PROPOSED", soul: "s1", soul_name: "陆晚晴" }],
    [{ ...base, id: "h1", status: "EXECUTED", soul: "s2", soul_name: "沈青梧" }],
  );
  renderWithProviders(<DispatchPage />, { client: createTestQueryClient(), i18n: false });
  await screen.findByRole("link", { name: /沈青梧/ });
  expect(new Set((dispatchApi.list as jest.Mock).mock.calls.map(([p]) => p.settled))).toEqual(new Set(["false", "true"]));
  const [pending, history] = screen.getAllByRole("table");
  expect(within(pending).getByRole("columnheader", { name: "dispatch.cancel_dispatch" })).toBeInTheDocument();
  expect(within(history).queryByRole("columnheader", { name: "dispatch.cancel_dispatch" })).toBeNull();
});

// 2026-12-30: an approved, unexecuted move is still pending, and the target hall is the one to act.
it("marks an approved move 轮到你 for the target hall that executes it, not for the hall that sent it", async () => {
  serveTables([
    { ...base, id: "in", status: "APPROVED", soul: "s1", soul_name: "陆晚晴", target_tenant_code: "CN_DIYU", source_tenant_code: "EU_HEAVEN_HELL" },
    { ...base, id: "out", status: "APPROVED", soul: "s2", soul_name: "沈青梧" },
    { ...base, id: "ask", status: "PROPOSED", soul: "s3", soul_name: "周慕云", target_tenant_code: "CN_DIYU", source_tenant_code: "EU_HEAVEN_HELL" },
  ]);
  renderWithProviders(<DispatchPage />, { client: createTestQueryClient(), i18n: false });
  const row = async (name: RegExp) => (await screen.findByRole("link", { name })).closest("tr")!;
  expect(within(await row(/陆晚晴/)).getByText("sentence_plan.awaiting_you")).toBeInTheDocument();
  expect(within(await row(/沈青梧/)).queryByText("sentence_plan.awaiting_you")).toBeNull();
  // This reader may execute but not approve.
  expect(within(await row(/周慕云/)).queryByText("sentence_plan.awaiting_you")).toBeNull();
});
