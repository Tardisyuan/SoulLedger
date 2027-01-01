/**
 * /death-sync/webhooks — admin webhook management, through the real route file
 * with the real zh-Hans bundle.
 *
 * Asserted beyond a green render: the non-ADMIN half issues no webhook or
 * deliveries request and sees no tab; the checklist is fed by
 * `event-types/` (not a list in the client) and the create body carries only
 * what was ticked; the signing secret appears exactly once — in the dialog the
 * 201 opens — and is gone from the document when it closes; disable goes
 * through the confirm dialog and PATCHes `is_active: false` for that row only;
 * and the deliveries table renders status / attempt / error and narrows to
 * one webhook on request.
 */
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import WebhooksRoute from "@/app/death-sync/webhooks/page";
import DeathSyncPage from "@/app/death-sync/page";
import { tZh } from "./support/zhBundle";
import { renderWithProviders } from "./support/render";
import { mockShowToast, page } from "./support/mocks";

jest.mock("@soulledger/core/api", () => ({
  PAGE_SIZE: 20,
  deathSyncApi: {
    registrations: jest.fn(),
    summary: jest.fn(),
    apiKeys: jest.fn(),
    webhooks: jest.fn(),
    webhookEventTypes: jest.fn(),
    createWebhook: jest.fn(),
    updateWebhook: jest.fn(),
    disableWebhook: jest.fn(),
    webhookDeliveries: jest.fn(),
    testWebhook: jest.fn(),
    redeliverWebhook: jest.fn(),
    redeliverAll: jest.fn(),
    deleteWebhook: jest.fn(),
  },
}));
const { deathSyncApi } = jest.requireMock("@soulledger/core/api") as { deathSyncApi: Record<string, jest.Mock> };

let mockUser: { id: number; username: string; role: string; permissions: string[]; tenant?: object | null } | null = null;
jest.mock("@/src/contexts/TenantContext", () => ({ useTenant: () => ({ user: mockUser }) }));
jest.mock("@/src/contexts/I18nContext", () => require("./support/mocks").i18nMock({ actual: true, zh: "stable", formatDateTime: (v: string) => `dt(${v})`, locale: "zh-Hans", hydrated: true }));
jest.mock("@/src/contexts/ToastContext", () => require("./support/mocks").toastMock());
jest.mock("@/src/components/layout/MenuGloss", () => ({ MenuGloss: () => null }));
let mockPath = "/death-sync/webhooks";
jest.mock("next/navigation", () => ({
  usePathname: () => mockPath,
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

const SECRET = "whsec_one_time_SECRET_7c2e";
const EVENT_TYPES = ["SOUL_CREATED", "DEATH_SYNC_PROCESSED", "SCHEDULER_RUN_FAILED"];
/** Each event's readable name, from the same table the panel reads (`EVENT_LABELS`). */
const READABLE: Record<string, string> = {
  SOUL_CREATED: tZh("souls.events.SOUL_CREATED"),
  DEATH_SYNC_PROCESSED: tZh("souls.events.DEATH_SYNC_PROCESSED"),
  SCHEDULER_RUN_FAILED: tZh("events.realtime.SCHEDULER_RUN_FAILED"),
};
/** The checkbox whose label carries this wire name (the code stays recoverable on the label). */
function boxFor(form: HTMLElement, wire: string): HTMLInputElement {
  const box = within(form)
    .getAllByRole("checkbox")
    .find((c) => (c as HTMLInputElement).labels?.[0]?.querySelector(".font-mono")?.textContent === wire);
  if (!box) throw new Error(`no checkbox for ${wire}`);
  return box as HTMLInputElement;
}

function hook(over: Record<string, unknown> = {}) {
  return {
    id: "w1",
    api_key: "k1",
    api_key_name: "市立医院",
    url: "https://hooks.example.org/a",
    is_active: true,
    events: ["DEATH_SYNC_PROCESSED"],
    max_retries: 5,
    timeout_seconds: 10,
    create_time: "2026-10-08T01:00:00Z",
    update_time: "2026-10-08T01:00:00Z",
    ...over,
  };
}
function delivery(over: Record<string, unknown> = {}) {
  return {
    id: "d1",
    webhook: "w1",
    webhook_url: "https://hooks.example.org/a",
    domain: "death_sync",
    event_type: "DEATH_SYNC_PROCESSED",
    status: "FAILED",
    attempt: 3,
    response_status: 502,
    error: "RuntimeError: HTTP 502",
    delivered_at: null,
    create_time: "2026-10-08T02:00:00Z",
    update_time: "2026-10-08T02:00:00Z",
    redelivered_at: null,
    webhook_active: true,
    ...over,
  };
}

function renderRoute(ui: ReactNode = <WebhooksRoute />) {
  return renderWithProviders(ui, { i18n: false });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockPath = "/death-sync/webhooks";
  mockUser = { id: 1, username: "yama", role: "ADMIN", permissions: [], tenant: { code: "CN_DIYU" } };
  deathSyncApi.webhooks.mockResolvedValue(page([hook(), hook({ id: "w2", url: "https://hooks.example.org/old", is_active: false, events: [] })]));
  deathSyncApi.webhookEventTypes.mockResolvedValue({ data: EVENT_TYPES });
  deathSyncApi.apiKeys.mockResolvedValue(
    page([
      { id: "k1", name: "市立医院", key_prefix: "sk_abcd1", is_active: true },
      { id: "k0", name: "旧钥", key_prefix: "sk_old00", is_active: false },
    ])
  );
  deathSyncApi.webhookDeliveries.mockResolvedValue(page([delivery(), delivery({ id: "d2", webhook: "w2", webhook_url: "https://hooks.example.org/old", status: "SUCCESS", attempt: 1, response_status: 200, error: "" })]));
  deathSyncApi.registrations.mockResolvedValue(page([]));
  deathSyncApi.summary.mockResolvedValue({ data: { anomaly_status: "FAILED", anomaly_count: 0 } });
});

describe("access", () => {
  it("non-ADMIN: denied, no request, and no webhooks tab on /death-sync", async () => {
    mockUser = { id: 2, username: "judge", role: "JUDGE", permissions: ["audit.read"] };
    const denied = renderRoute();
    expect(screen.getByText(tZh("permission.denied_title"))).toBeInTheDocument();
    expect(deathSyncApi.webhooks).not.toHaveBeenCalled();
    expect(deathSyncApi.webhookDeliveries).not.toHaveBeenCalled();
    expect(screen.queryByRole("link", { name: tZh("death_sync.tabs.webhooks") })).toBeNull();
    denied.unmount();

    mockPath = "/death-sync";
    renderRoute(<DeathSyncPage />);
    // 页级门(rbac-web L-1):登记读接口是 IsAdmin,非管理员整页 403,一个请求都不发,也没有页签。
    expect(screen.getByText(tZh("permission.denied_title"))).toBeInTheDocument();
    expect(deathSyncApi.registrations).not.toHaveBeenCalled();
    expect(screen.queryByRole("link", { name: tZh("death_sync.tabs.webhooks") })).toBeNull();
  });

  it("ADMIN: three tabs, the rows, disable only on an active webhook", async () => {
    renderRoute();
    expect(screen.getByRole("link", { name: tZh("death_sync.tabs.webhooks") })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("link", { name: tZh("death_sync.tabs.api_keys") })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: tZh("death_sync.tabs.registrations") })).toBeInTheDocument();
    await screen.findByText("https://hooks.example.org/a");
    const rows = screen.getAllByRole("row");
    const active = rows.find((r) => within(r).queryByText("https://hooks.example.org/a"))!;
    const disabled = rows.find((r) => within(r).queryByText("https://hooks.example.org/old"))!;
    expect(within(active).getByText(tZh("death_sync.webhooks.status.ACTIVE"))).toBeInTheDocument();
    // review-2026-11-01 Web 6:事件写可读名称,机器代码只在 title 里。
    expect(within(active).getByTestId("webhook-events")).toHaveTextContent(tZh("souls.events.DEATH_SYNC_PROCESSED"));
    expect(within(active).getByTestId("webhook-events")).not.toHaveTextContent("DEATH_SYNC_PROCESSED");
    expect(within(active).getByTitle("DEATH_SYNC_PROCESSED")).toBeInTheDocument();
    expect(within(active).getByText("市立医院")).toBeInTheDocument();
    expect(within(active).getByRole("button", { name: tZh("death_sync.webhooks.disable") })).toBeInTheDocument();
    expect(within(disabled).getByText(tZh("death_sync.webhooks.status.DISABLED"))).toBeInTheDocument();
    expect(within(disabled).getByText(tZh("death_sync.webhooks.all_events"))).toBeInTheDocument();
    expect(within(disabled).queryByRole("button", { name: tZh("death_sync.webhooks.disable") })).toBeNull();
    expect(within(disabled).getByRole("button", { name: tZh("death_sync.webhooks.enable") })).toBeInTheDocument();
    expect(deathSyncApi.webhooks).toHaveBeenCalledWith({ page: "1" });
  });
});

it("an administrator without a hall has no key to hang a webhook on, so no 新建 button", async () => {
  mockUser = { ...mockUser!, tenant: null };
  renderRoute();
  await screen.findByText("https://hooks.example.org/a");
  expect(screen.queryByRole("button", { name: tZh("death_sync.webhooks.create") })).toBeNull();
});

describe("create: the checklist comes from the server and the secret is shown once", () => {
  it("POSTs url, key and the ticked events; shows _signing_secret in the dialog the 201 opens, and nowhere after", async () => {
    deathSyncApi.createWebhook.mockResolvedValue({ data: hook({ id: "w3", url: "https://hooks.example.org/new", _signing_secret: SECRET }) });
    renderRoute();
    await screen.findByText("https://hooks.example.org/a");
    fireEvent.click(screen.getByRole("button", { name: tZh("death_sync.webhooks.create") }));
    const form = await screen.findByRole("dialog");
    // The checklist is the server's enum: each box is named by its readable name (review-2026-11-01 Web 6),
    // and the wire name — what the receiver sees in X-SoulLedger-Event — is still on the box's label.
    await within(form).findByRole("checkbox", { name: new RegExp(`^${READABLE.SOUL_CREATED}`) });
    expect(deathSyncApi.webhookEventTypes).toHaveBeenCalled();
    // Exactly the server's list — a copy of the enum in the client would show more.
    expect(within(form).getAllByRole("checkbox").map((c) => (c as HTMLInputElement).labels?.[0]?.querySelector(".font-mono")?.textContent)).toEqual(EVENT_TYPES);
    for (const ev of EVENT_TYPES) expect(boxFor(form, ev).labels?.[0]).toHaveTextContent(READABLE[ev]);
    // Only active keys are offered.
    const select = within(form).getByLabelText(tZh("death_sync.webhooks.api_key")) as HTMLSelectElement;
    expect([...select.options].map((o) => o.value)).toEqual(["k1"]);

    fireEvent.change(within(form).getByLabelText(new RegExp(tZh("death_sync.webhooks.url"))), { target: { value: " https://hooks.example.org/new " } });
    fireEvent.click(boxFor(form, "SOUL_CREATED"));
    fireEvent.click(boxFor(form, "SCHEDULER_RUN_FAILED"));
    fireEvent.click(boxFor(form, "SOUL_CREATED")); // untick again
    fireEvent.click(within(form).getByRole("button", { name: tZh("common.create") }));

    await waitFor(() =>
      expect(deathSyncApi.createWebhook).toHaveBeenCalledWith({
        url: "https://hooks.example.org/new",
        api_key: "k1",
        events: ["SCHEDULER_RUN_FAILED"],
      })
    );
    const shown = await screen.findByTestId("revealed-webhook-secret");
    expect(shown).toHaveTextContent(SECRET);
    expect(screen.getByRole("alert")).toHaveTextContent(tZh("death_sync.webhooks.shown_warning"));

    fireEvent.click(screen.getByRole("button", { name: tZh("death_sync.api_keys.close") }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.body.textContent).not.toContain(SECRET);
    expect(deathSyncApi.webhooks.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("a dispatch is named as one, not 状态变更; a saved event that is never delivered is shown, marked, and kept", async () => {
    deathSyncApi.webhookEventTypes.mockResolvedValue({ data: ["STATE_CHANGED", "DEATH_SYNC_PROCESSED"] });
    deathSyncApi.webhooks.mockResolvedValue(page([hook({ events: ["SOUL_CREATED"] })]));
    deathSyncApi.updateWebhook.mockResolvedValue({ data: hook() });
    renderRoute();
    await screen.findByText("https://hooks.example.org/a");
    fireEvent.click(screen.getByRole("button", { name: tZh("common.edit") }));
    const form = await screen.findByRole("dialog");
    await waitFor(() => expect(within(form).getAllByRole("checkbox")).toHaveLength(3));
    expect(boxFor(form, "STATE_CHANGED").labels?.[0]).toHaveTextContent(tZh("death_sync.webhooks.dispatch_event"));
    expect(within(form).queryByText(tZh("souls.events.STATE_CHANGED"))).toBeNull();
    expect(boxFor(form, "SOUL_CREATED")).toBeChecked();
    expect(boxFor(form, "SOUL_CREATED").labels?.[0]).toHaveTextContent(tZh("death_sync.webhooks.never_sent"));
    expect(within(form).getAllByText(tZh("death_sync.webhooks.never_sent"))).toHaveLength(1);
    fireEvent.click(boxFor(form, "STATE_CHANGED"));
    fireEvent.click(within(form).getByRole("button", { name: tZh("common.save") }));
    await waitFor(() =>
      expect(deathSyncApi.updateWebhook).toHaveBeenCalledWith("w1", expect.objectContaining({ events: ["SOUL_CREATED", "STATE_CHANGED"] }))
    );
  });

  it("a non-https URL or an empty checklist cannot be submitted, and a refused create stays in the form with no secret", async () => {
    deathSyncApi.createWebhook.mockRejectedValue(new Error("HTTP 400"));
    renderRoute();
    await screen.findByText("https://hooks.example.org/a");
    fireEvent.click(screen.getByRole("button", { name: tZh("death_sync.webhooks.create") }));
    const form = await screen.findByRole("dialog");
    await within(form).findByLabelText(tZh("death_sync.webhooks.api_key"));
    const urlField = within(form).getByLabelText(new RegExp(tZh("death_sync.webhooks.url")));
    fireEvent.change(urlField, { target: { value: "ftp://hooks.example.org/x" } });
    // 按钮不再灰着(审计 2026-11-26 B6):点了不提交,地址格下说差什么。
    fireEvent.click(within(form).getByRole("button", { name: tZh("common.create") }));
    expect(await within(form).findByText(tZh("death_sync.webhooks.url_invalid"))).toBeInTheDocument();
    expect(deathSyncApi.createWebhook).not.toHaveBeenCalled();
    fireEvent.change(urlField, { target: { value: "" } });
    expect(within(form).getByText(tZh("common.field_required"))).toBeInTheDocument();
    expect(within(form).queryByText(tZh("death_sync.webhooks.url_invalid"))).toBeNull();
    // 只许 https,至少勾一项(6-D9)。
    fireEvent.change(urlField, { target: { value: "http://hooks.example.org/x" } });
    expect(await within(form).findByText(tZh("death_sync.webhooks.url_invalid"))).toBeInTheDocument();
    fireEvent.change(urlField, { target: { value: "https://hooks.example.org/x" } });
    fireEvent.click(within(form).getByRole("button", { name: tZh("common.create") }));
    expect(within(form).getByText(tZh("death_sync.webhooks.events_required"))).toBeInTheDocument();
    expect(deathSyncApi.createWebhook).not.toHaveBeenCalled();
    fireEvent.click(boxFor(form, "SOUL_CREATED"));
    expect(within(form).queryByText(tZh("death_sync.webhooks.events_required"))).toBeNull();
    expect(within(form).queryByText(tZh("common.field_required"))).toBeNull();
    fireEvent.click(within(form).getByRole("button", { name: tZh("common.create") }));
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith(tZh("death_sync.webhooks.save_failed"), "error"));
    // The server's refusal of the address itself (it resolves to a private one) says so.
    deathSyncApi.createWebhook.mockRejectedValue({
      response: { status: 400, data: { errors: [{ field: "url", code: "invalid", detail: "URL resolves to a private/loopback IP: 10.0.0.1" }] } },
    });
    fireEvent.click(within(form).getByRole("button", { name: tZh("common.create") }));
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith(tZh("death_sync.webhooks.url_refused"), "error"));
    expect(screen.queryByTestId("revealed-webhook-secret")).toBeNull();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });
});

describe("edit and disable", () => {
  it("edit PATCHes url and events for that row, without an api_key", async () => {
    deathSyncApi.updateWebhook.mockResolvedValue({ data: hook({ url: "https://hooks.example.org/b" }) });
    renderRoute();
    await screen.findByText("https://hooks.example.org/a");
    const row = screen.getAllByRole("row").find((r) => within(r).queryByText("https://hooks.example.org/a"))!;
    fireEvent.click(within(row).getByRole("button", { name: tZh("common.edit") }));
    const form = await screen.findByRole("dialog");
    expect(within(form).queryByLabelText(tZh("death_sync.webhooks.api_key"))).toBeNull();
    expect(deathSyncApi.apiKeys).not.toHaveBeenCalled();
    await within(form).findByRole("checkbox", { name: new RegExp(`^${READABLE.DEATH_SYNC_PROCESSED}`) });
    expect(boxFor(form, "DEATH_SYNC_PROCESSED")).toBeChecked();
    fireEvent.change(within(form).getByLabelText(new RegExp(tZh("death_sync.webhooks.url"))), { target: { value: "https://hooks.example.org/b" } });
    fireEvent.click(boxFor(form, "SOUL_CREATED"));
    fireEvent.click(within(form).getByRole("button", { name: tZh("common.save") }));
    await waitFor(() =>
      expect(deathSyncApi.updateWebhook).toHaveBeenCalledWith("w1", {
        url: "https://hooks.example.org/b",
        events: ["DEATH_SYNC_PROCESSED", "SOUL_CREATED"],
      })
    );
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith(tZh("death_sync.webhooks.saved_ok"), "success"));
    expect(screen.queryByTestId("revealed-webhook-secret")).toBeNull();
  });

  it("disable confirms first, then PATCHes is_active=false for that webhook only", async () => {
    deathSyncApi.disableWebhook.mockResolvedValue({ data: hook({ is_active: false }) });
    renderRoute();
    await screen.findByText("https://hooks.example.org/a");
    fireEvent.click(screen.getByRole("button", { name: tZh("death_sync.webhooks.disable") }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent(tZh("death_sync.webhooks.disable_title", { url: "https://hooks.example.org/a" }));
    expect(deathSyncApi.disableWebhook).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: tZh("death_sync.webhooks.disable") }));
    await waitFor(() => expect(deathSyncApi.disableWebhook).toHaveBeenCalledWith("w1"));
    expect(deathSyncApi.disableWebhook).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith(tZh("death_sync.webhooks.disabled_ok"), "success"));
  });

  it("enable on a disabled row PATCHes is_active=true without a dialog", async () => {
    deathSyncApi.updateWebhook.mockResolvedValue({ data: hook({ id: "w2", is_active: true }) });
    renderRoute();
    await screen.findByText("https://hooks.example.org/old");
    fireEvent.click(screen.getByRole("button", { name: tZh("death_sync.webhooks.enable") }));
    await waitFor(() => expect(deathSyncApi.updateWebhook).toHaveBeenCalledWith("w2", { is_active: true }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });
});

describe("what 2027-01-01 decided", () => {
  it("an http address saved earlier is marked, and can still be saved unchanged with no events", async () => {
    deathSyncApi.webhooks.mockResolvedValue(page([hook({ url: "http://old.example.org/a", events: [] })]));
    deathSyncApi.updateWebhook.mockResolvedValue({ data: hook() });
    renderRoute();
    expect(await screen.findByText(tZh("death_sync.webhooks.plain_http"))).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: tZh("common.edit") }));
    const form = await screen.findByRole("dialog");
    fireEvent.click(within(form).getByRole("button", { name: tZh("common.save") }));
    await waitFor(() => expect(deathSyncApi.updateWebhook).toHaveBeenCalledWith("w1", { url: "http://old.example.org/a", events: [] }));
  });

  it("an https address carries no mark", async () => {
    renderRoute();
    await screen.findByText("https://hooks.example.org/a");
    expect(screen.queryByText(tZh("death_sync.webhooks.plain_http"))).toBeNull();
  });

  it("delete confirms first", async () => {
    deathSyncApi.deleteWebhook.mockResolvedValue({});
    renderRoute();
    await screen.findByText("https://hooks.example.org/a");
    fireEvent.click(screen.getAllByRole("button", { name: tZh("common.delete") })[0]);
    const dialog = await screen.findByRole("alertdialog");
    expect(deathSyncApi.deleteWebhook).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: tZh("common.delete") }));
    await waitFor(() => expect(deathSyncApi.deleteWebhook).toHaveBeenCalledWith("w1"));
  });

  it("offers no redelivery to a webhook that is off or deleted: the server refuses it", async () => {
    deathSyncApi.webhookDeliveries.mockResolvedValue(page([delivery({ status: "ABANDONED", webhook_active: false })]));
    renderRoute();
    await screen.findByText("RuntimeError: HTTP 502");
    expect(screen.queryByRole("button", { name: tZh("death_sync.webhooks.redeliver") })).toBeNull();
  });

  it("redelivers all, says how many, and offers no second redelivery of one row", async () => {
    deathSyncApi.redeliverAll.mockResolvedValue({ data: { queued: 12, remaining: 0 } });
    deathSyncApi.webhookDeliveries.mockResolvedValue(page([delivery({ status: "ABANDONED", redelivered_at: "2026-10-08T03:00:00Z" })]));
    renderRoute();
    await screen.findByText("RuntimeError: HTTP 502");
    expect(screen.queryByRole("button", { name: tZh("death_sync.webhooks.redeliver") })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: tZh("death_sync.webhooks.redeliver_all") }));
    await waitFor(() => expect(deathSyncApi.redeliverAll).toHaveBeenCalledWith({}));
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith(tZh("death_sync.webhooks.redeliver_all_ok", { count: "12" }), "success"));
  });

  it("a coded failure is worded; the server's text stays in the title", async () => {
    deathSyncApi.webhookDeliveries.mockResolvedValue(page([delivery({ error: "timeout: ReadTimeout: read timed out" })]));
    renderRoute();
    const cell = await screen.findByText(tZh("death_sync.webhooks.delivery.reason.timeout"));
    expect(cell).toHaveAttribute("title", "timeout: ReadTimeout: read timed out");
  });
});

describe("deliveries", () => {
  it("renders status, attempts, response and error; narrows to one webhook and back", async () => {
    renderRoute();
    await screen.findByText("RuntimeError: HTTP 502");
    expect(deathSyncApi.webhookDeliveries).toHaveBeenCalledWith({ page: "1" });
    const rows = screen.getAllByRole("row");
    const failed = rows.find((r) => within(r).queryByText("RuntimeError: HTTP 502"))!;
    expect(within(failed).getByText(tZh("death_sync.webhooks.delivery.status.FAILED"))).toBeInTheDocument();
    expect(within(failed).getByText("3")).toBeInTheDocument();
    expect(within(failed).getByText("502")).toBeInTheDocument();
    expect(within(failed).getByText("dt(2026-10-08T02:00:00Z)")).toBeInTheDocument();
    const ok = rows.find((r) => within(r).queryByText("https://hooks.example.org/old") && within(r).queryByText("200"))!;
    expect(within(ok).getByText(tZh("death_sync.webhooks.delivery.status.SUCCESS"))).toBeInTheDocument();

    // Narrow to w1.
    deathSyncApi.webhookDeliveries.mockResolvedValue(page([delivery()]));
    const hookRow = screen.getAllByRole("row").find((r) => within(r).queryByText("市立医院"))!;
    fireEvent.click(within(hookRow).getByRole("button", { name: tZh("death_sync.webhooks.deliveries") }));
    await waitFor(() => expect(deathSyncApi.webhookDeliveries).toHaveBeenCalledWith({ page: "1", webhook: "w1" }));
    await screen.findByText(tZh("death_sync.webhooks.deliveries_for", { url: "https://hooks.example.org/a" }));
    await waitFor(() => expect(screen.queryByText("200")).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: tZh("death_sync.webhooks.all_deliveries") }));
    await screen.findByText(tZh("death_sync.webhooks.deliveries"), { selector: "h2, h3" });
    expect(deathSyncApi.webhookDeliveries).toHaveBeenLastCalledWith({ page: "1" });
  });
});

describe("test event and redeliver (审计 2026-10-17 第 14 条)", () => {
  it("发测试事件 is on active rows only, POSTs for that webhook, and narrows the log to it", async () => {
    deathSyncApi.testWebhook.mockResolvedValue({ data: delivery({ id: "d9", event_type: "WEBHOOK_TEST", status: "PENDING" }) });
    renderRoute();
    await screen.findByText("https://hooks.example.org/a"); // 名字在投递记录里也出现,用地址找这一行
    const rowOf = (text: string) => screen.getAllByRole("row").find((r) => within(r).queryByText(text))!;
    const label = tZh("death_sync.webhooks.send_test");
    // 停用的那一行没有这个按钮。
    expect(within(rowOf("https://hooks.example.org/old")).queryByRole("button", { name: label })).toBeNull();
    deathSyncApi.webhookDeliveries.mockResolvedValue(
      page([delivery({ id: "d9", event_type: "WEBHOOK_TEST", status: "PENDING", attempt: 0, response_status: null, error: "" })])
    );
    fireEvent.click(within(rowOf("https://hooks.example.org/a")).getByRole("button", { name: label }));
    await waitFor(() => expect(deathSyncApi.testWebhook).toHaveBeenCalledWith("w1"));
    expect(mockShowToast).toHaveBeenCalledWith(tZh("death_sync.webhooks.test_sent"), "success");
    await waitFor(() => expect(deathSyncApi.webhookDeliveries).toHaveBeenCalledWith({ page: "1", webhook: "w1" }));
    // 测试事件不是 EventType:按它自己的词显示,不露出 WEBHOOK_TEST。
    expect(await screen.findByText(tZh("death_sync.webhooks.test_event"))).toBeInTheDocument();
  });

  it("重投 shows on failed rows only; a still-retrying row is refused with its own message", async () => {
    deathSyncApi.redeliverWebhook.mockRejectedValueOnce({ response: { status: 409, data: { code: "not_finished" } } });
    renderRoute();
    await screen.findByText("RuntimeError: HTTP 502");
    const label = tZh("death_sync.webhooks.redeliver");
    expect(screen.getAllByRole("button", { name: label })).toHaveLength(1); // 成功的那一行没有
    fireEvent.click(screen.getByRole("button", { name: label }));
    await waitFor(() => expect(deathSyncApi.redeliverWebhook).toHaveBeenCalledWith("d1"));
    await waitFor(() =>
      expect(mockShowToast).toHaveBeenCalledWith(tZh("death_sync.webhooks.redeliver_not_finished"), "error")
    );

    deathSyncApi.redeliverWebhook.mockResolvedValueOnce({ data: delivery({ id: "d10", status: "PENDING" }) });
    const calls = deathSyncApi.webhookDeliveries.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: label }));
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith(tZh("death_sync.webhooks.redelivered"), "success"));
    await waitFor(() => expect(deathSyncApi.webhookDeliveries.mock.calls.length).toBeGreaterThan(calls));
  });
});
