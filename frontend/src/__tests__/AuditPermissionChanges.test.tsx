/**
 * /audit/permissions — the permission-change timeline (第三十七批 W-9a), through
 * the real route file with the real zh-Hans bundle.
 *
 * What is pinned: entries grouped by local day; each entry shows at most three
 * change rows and 「另 N 项」 for the rest; a create lists field names only (no
 * "before"); 「显示更多」 walks the limit 50 → 200 → 500 and the 500th row turns
 * the button into `cap_reached`; the two empty sentences split on the date
 * preset; a failure offers a retry. No ×N folding: two identical updates are
 * two entries.
 */
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import PermissionChangesPage from "@/app/audit/permissions/page";
import { tZh } from "./support/zhBundle";
import { renderWithProviders } from "./support/render";

jest.mock("@soulledger/core/api", () => ({
  auditApi: { timeline: jest.fn(), actions: jest.fn() },
  permApi: { roles: { list: jest.fn(async () => ({ data: [{ id: 9, name: "WF_CLERK", display_name: "书吏" }] })) } },
  organizationsApi: { all: jest.fn(async () => [{ id: 3, code: "ROOT_CN_DIYU", name: "阎罗王殿", name_en: "The Fifth Court" }]) },
}));
const { auditApi } = jest.requireMock("@soulledger/core/api") as {
  auditApi: { timeline: jest.Mock; actions: jest.Mock };
};

let mockUser: { id: number; username: string; role: string; permissions: string[] } | null = null;
let mockReady = true;
jest.mock("@/src/contexts/TenantContext", () => ({
  useTenant: () => ({ user: mockUser, tenantCode: "CN_DIYU", permissionsReady: mockReady }),
}));

jest.mock("@/src/contexts/I18nContext", () =>
  require("./support/mocks").i18nMock({
    actual: true,
    zh: "stable",
    formatDateTime: (v: string) => `dt(${v})`,
    // Day heads ask for year/month/day; the entry's own time asks for hour/minute only.
    formatDate: (v: string, o?: Intl.DateTimeFormatOptions) =>
      o?.year ? `day(${new Date(v).getDate()})` : `time(${new Date(v).getHours()})`,
    locale: "zh-Hans",
    hydrated: true,
  }),
);
jest.mock("@/src/components/layout/MenuGloss", () => ({ MenuGloss: () => null }));
jest.mock("next/navigation", () => ({
  usePathname: () => "/audit/permissions",
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn() }),
}));

/** Local wall-clock time, so the day grouping (local calendar day) is what the test says. */
const at = (day: number, hour: number) => new Date(2026, 9, day, hour, 0).toISOString();

let nextId = 1;
function log(over: Record<string, unknown> = {}) {
  return {
    id: nextId++,
    action: "UPDATE",
    resource: "rolepermission",
    resource_id: "41",
    changes: { permissions: { old: ["souls.read"], new: ["souls.read", "souls.write"] } },
    ip_address: null,
    description: "",
    timestamp: at(17, 14),
    username: "cui",
    tenant_code: "CN_DIYU",
    user_display: "崔判官",
    trace_id: "",
    ...over,
  };
}
const many = (n: number) => Array.from({ length: n }, () => log());

function renderRoute() {
  return renderWithProviders(<PermissionChangesPage />, { i18n: false });
}

const lastParams = () => auditApi.timeline.mock.calls[auditApi.timeline.mock.calls.length - 1][0];

beforeEach(() => {
  jest.clearAllMocks();
  nextId = 1;
  mockReady = true;
  mockUser = { id: 1, username: "mod", role: "MODERATOR", permissions: ["audit.read"] };
  auditApi.actions.mockResolvedValue({ data: ["CREATE", "UPDATE", "DELETE"].map((value) => ({ value, label: "模型中文" })) });
});

it("without audit.read: refused, and no request", () => {
  mockUser = { id: 2, username: "judge", role: "JUDGE", permissions: [] };
  renderRoute();
  expect(screen.getByTestId("permission-denied")).toBeInTheDocument();
  expect(auditApi.timeline).not.toHaveBeenCalled();
  expect(screen.queryByTestId("permissions-pending")).not.toBeInTheDocument();
});

it("while permissions are still on their way, a skeleton — not the refusal, and no request", () => {
  // Same rule as the other three audit pages: "no code yet" is not "no right".
  mockUser = { id: 2, username: "judge", role: "JUDGE", permissions: [] };
  mockReady = false;
  const { rerender } = renderRoute();
  expect(screen.getByTestId("permissions-pending")).toBeInTheDocument();
  expect(screen.queryByTestId("permission-denied")).not.toBeInTheDocument();
  expect(auditApi.timeline).not.toHaveBeenCalled();

  // The codes arrive without audit.read: now it is a refusal.
  mockReady = true;
  rerender(
    <QueryClientProvider client={new QueryClient()}>
      <PermissionChangesPage />
    </QueryClientProvider>
  );
  expect(screen.getByTestId("permission-denied")).toBeInTheDocument();
  expect(screen.queryByTestId("permissions-pending")).not.toBeInTheDocument();
});

it("groups by local day, keeps every step (no ×N), and links each entry to its detail", async () => {
  auditApi.timeline.mockResolvedValue({
    data: [log({ timestamp: at(17, 14) }), log({ timestamp: at(17, 9) }), log({ timestamp: at(15, 17), action: "DELETE" })],
  });
  renderRoute();
  await screen.findAllByTestId("timeline-entry");
  expect(lastParams()).toEqual({ limit: 50 });
  expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual(["day(17)", "day(15)"]);
  // Two identical updates on the 17th stay two entries.
  expect(screen.getAllByTestId("timeline-entry")).toHaveLength(3);
  const links = screen.getAllByRole("link", { name: tZh("audit.timeline.details") });
  expect(links.map((a) => a.getAttribute("href"))).toEqual(["/audit/1", "/audit/2", "/audit/3"]);
  expect(screen.getAllByText(tZh("audit.resources.rolepermission"), { selector: "span" })).toHaveLength(3);
});

it("shows at most three change rows, then 「另 N 项」; update dots are filled", async () => {
  const changes = { a: ["1", "2"], b: ["1", "2"], c: ["1", "2"], d: ["1", "2"], e: ["1", "2"] };
  auditApi.timeline.mockResolvedValue({ data: [log({ changes })] });
  renderRoute();
  const entry = await screen.findByTestId("timeline-entry");
  expect(within(entry).getAllByTestId("timeline-change")).toHaveLength(3);
  expect(within(entry).queryByText("d")).toBeNull();
  expect(within(entry).getByText(tZh("audit.timeline.more_fields", { n: "2" }), { exact: false })).toBeInTheDocument();
  expect(entry.querySelector("[data-dot]")).toHaveAttribute("data-dot", "filled");
});

it("names the officer, and shows their role change in role names, not codes (5-U7)", async () => {
  auditApi.timeline.mockResolvedValue({
    data: [
      log({
        resource: "user", resource_id: "88", resource_label: "lu_pan",
        changes: { role: ["VIEWER", "JUDGE"], extra_roles: [[], ["GUARDIAN"]] },
      }),
      log({ resource: "rolepermission", resource_id: "41", resource_label: "JUDGE" }),
      log({ resource: "role", resource_id: "9", resource_label: "" }),
    ],
  });
  renderRoute();
  const [officer, grant, gone] = await screen.findAllByTestId("timeline-entry");
  expect(within(officer).getByTestId("timeline-subject")).toHaveTextContent("lu_pan");
  expect(officer).not.toHaveTextContent("#88");
  const [role, extra] = within(officer).getAllByTestId("timeline-change");
  expect(role).toHaveTextContent(`${tZh("users.role")}${tZh("users.roles.VIEWER")} → ${tZh("users.roles.JUDGE")}`);
  expect(extra).toHaveTextContent(`${tZh("audit.timeline.no_extra_roles")} → ${tZh("users.roles.GUARDIAN")}`);
  expect(within(grant).getByTestId("timeline-subject")).toHaveTextContent(tZh("users.roles.JUDGE"));
  // The row is gone and has no name: the id is all there is.
  expect(within(gone).queryByTestId("timeline-subject")).toBeNull();
  expect(gone).toHaveTextContent("#9");
});

it("a custom role by its display name, and a hall move in words, not column names", async () => {
  auditApi.timeline.mockResolvedValue({
    data: [
      log({ resource: "user", resource_id: "88", resource_label: "lu_pan", changes: { role: ["VIEWER", "WF_CLERK"] } }),
      log({ resource: "user", resource_id: "89", resource_label: "cui", changes: { tenant: ["CN_W5", "GR_W5"], civilization: ["CHINESE", "GREEK"], reason: "人手" } }),
    ],
  });
  renderRoute();
  const [officer, moved] = await screen.findAllByTestId("timeline-entry");
  await waitFor(() => expect(officer).toHaveTextContent(`${tZh("users.roles.VIEWER")} → 书吏`));
  expect(officer).not.toHaveTextContent("WF_CLERK");
  const rows = within(moved).getAllByTestId("timeline-change").map((r) => r.textContent);
  expect(rows).toEqual([
    `${tZh("users.tenant")}CN_W5 → GR_W5`,
    `${tZh("audit.timeline.civilization")}${tZh("tenant.civilizations.CHINESE")} → ${tZh("tenant.civilizations.GREEK")}`,
    `${tZh("users.migrate_civ.reason")}人手`,
  ]);
});

it("a unit by its name, never the code it is recorded with; its present name for a reader of the units", async () => {
  const change = { data: [log({ resource: "user", resource_id: "88", resource_label: "lu_pan", changes: { organization: ["OLD - 旧司", "ROOT_CN_DIYU - 第五殿"] } })] };
  auditApi.timeline.mockResolvedValue(change);
  const { unmount } = renderRoute(); // audit.read only: the recorded name
  expect(await screen.findByTestId("timeline-change")).toHaveTextContent("旧司 → 第五殿");
  expect(screen.getByTestId("timeline-change")).not.toHaveTextContent("ROOT_CN_DIYU");
  unmount();

  mockUser = { id: 1, username: "mod", role: "MODERATOR", permissions: ["audit.read", "org.read"] };
  renderRoute();
  await waitFor(() => expect(screen.getByTestId("timeline-change")).toHaveTextContent("旧司 → 阎罗王殿"));
});

it("a create has no before: field names only, hollow dot", async () => {
  auditApi.timeline.mockResolvedValue({
    data: [log({ action: "CREATE", resource: "menubutton", changes: { name: [null, "导出处置"], code: [null, "export"] } })],
  });
  renderRoute();
  const entry = await screen.findByTestId("timeline-entry");
  expect(within(entry).getByTestId("timeline-fields")).toHaveTextContent("name · code");
  expect(within(entry).queryAllByTestId("timeline-change")).toHaveLength(0);
  expect(within(entry).queryByText("导出处置")).toBeNull();
  expect(entry.querySelector("[data-dot]")).toHaveAttribute("data-dot", "hollow");
  // Fewer than three fields: no 「另 N 项」.
  expect(within(entry).queryByText(/另 \d+ 项/)).toBeNull();
});

// Renders up to 500 rows: 0.5 s alone, but over 5 s inside the full jest run on a loaded machine (2026-10-23, the
// pre-push run timed out at load ~19). The longer timeout is for that load, not for a slow page.
it("「显示更多」 raises the limit 50 → 200 → 500; at 500 rows it says cap_reached instead", async () => {
  auditApi.timeline.mockImplementation(async ({ limit }: { limit: number }) => ({ data: many(limit) }));
  renderRoute();
  fireEvent.click(await screen.findByRole("button", { name: tZh("audit.timeline.show_more") }));
  await waitFor(() => expect(lastParams()).toEqual({ limit: 200 }));
  await waitFor(() => expect(screen.getAllByTestId("timeline-entry")).toHaveLength(200));
  fireEvent.click(screen.getByRole("button", { name: tZh("audit.timeline.show_more") }));
  await waitFor(() => expect(lastParams()).toEqual({ limit: 500 }));
  expect(await screen.findByText(tZh("audit.timeline.cap_reached"))).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: tZh("audit.timeline.show_more") })).toBeNull();
}, 20_000);

it("fewer rows than the limit: no 「显示更多」 and no cap note", async () => {
  auditApi.timeline.mockResolvedValue({ data: many(12) });
  renderRoute();
  await screen.findAllByTestId("timeline-entry");
  expect(screen.queryByRole("button", { name: tZh("audit.timeline.show_more") })).toBeNull();
  expect(screen.queryByText(tZh("audit.timeline.cap_reached"))).toBeNull();
});

it("filters: the permission resources and officers' role changes; the pick goes to the server as the exact resource", async () => {
  auditApi.timeline.mockResolvedValue({ data: [log({ resource: "role", resource_id: "3" })] });
  renderRoute();
  await screen.findAllByTestId("timeline-entry");
  const select = screen.getByRole("combobox", { name: tZh("audit.filter_resource") }) as HTMLSelectElement;
  expect(Array.from(select.options).map((o) => o.value)).toEqual([
    "", "role", "rolepermission", "menu", "menubutton", "fieldpermission", "permission", "user",
  ]);
  fireEvent.change(select, { target: { value: "role" } });
  await waitFor(() => expect(lastParams()).toEqual({ limit: 50, resource: "role" }));
});

it("draws exactly what the server returned: no client-side re-filter, so 「显示更多」 counts the rows shown", async () => {
  // The backend matches `resource` exactly (2026-10-17). Whatever it returns is drawn — even a row whose
  // resource is not the one picked — so the page cannot hide rows that 「显示更多」 / cap_reached counted.
  auditApi.timeline.mockImplementation(async ({ resource }: { resource?: string }) => ({
    data: resource
      ? [...many(49), log({ resource: "rolepermission", resource_id: "41" })]
      : [log({ resource: "role", resource_id: "3" })],
  }));
  renderRoute();
  await screen.findAllByTestId("timeline-entry");
  fireEvent.change(screen.getByRole("combobox", { name: tZh("audit.filter_resource") }), { target: { value: "role" } });
  await waitFor(() => expect(screen.getAllByTestId("timeline-entry")).toHaveLength(50));
  expect(screen.getAllByText("#41").length).toBeGreaterThan(0);
  expect(screen.getByRole("button", { name: tZh("audit.timeline.show_more") })).toBeInTheDocument();
});

it("empty: 「还没有」 when the date is 全部, 「这段时间没有」 with a preset (which sends start_date)", async () => {
  auditApi.timeline.mockResolvedValue({ data: [] });
  renderRoute();
  expect(await screen.findByText(tZh("audit.timeline.empty_all"))).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: tZh("audit.date_7d") }));
  expect(await screen.findByText(tZh("audit.timeline.empty"))).toBeInTheDocument();
  expect(lastParams()).toEqual({ limit: 50, start_date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) });
  expect(screen.queryByText(tZh("audit.timeline.empty_all"))).toBeNull();
});

it("failure: the timeline's own sentence and a retry", async () => {
  auditApi.timeline.mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ data: [log()] });
  renderRoute();
  expect(await screen.findByText(tZh("audit.timeline.failed"))).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: tZh("error.retry") }));
  expect(await screen.findByTestId("timeline-entry")).toBeInTheDocument();
});
