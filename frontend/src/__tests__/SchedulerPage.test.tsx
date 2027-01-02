/**
 * app/scheduler/page.tsx — permissions, grouping, the three failure shapes a
 * write can have, and what the page does with values it does not know.
 *
 * `RequirePermission` and `usePermissions` run for real against a stubbed
 * `useTenant`, the way `permissionGatesActuallyWithhold.test.tsx` does it: a
 * stubbed gate cannot tell "the gate works" from "there is no gate". Every
 * withheld control is asserted absent AND present under the permission that
 * should reveal it.
 *
 * Copy is the real zh-Hans bundle (`tZh`), so a key the page asks for that the
 * bundle lacks renders as the raw key and the text assertions miss.
 */
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { QueryClient } from "@tanstack/react-query";
import SchedulerPage from "@/app/scheduler/page";
import { tZh, zh } from "./support/zhBundle";
import { renderWithProviders, createTestQueryClient } from "./support/render";
import { mockShowToast, http } from "./support/mocks";

jest.mock("@soulledger/core/api", () => ({
  PAGE_SIZE: 20,
  schedulerApi: { jobs: jest.fn(), runs: jest.fn(), updateJob: jest.fn(), runJob: jest.fn(), rebuild: jest.fn(), systemStatus: jest.fn() },
}));
const { schedulerApi } = jest.requireMock("@soulledger/core/api") as {
  schedulerApi: Record<"jobs" | "runs" | "updateJob" | "runJob" | "rebuild" | "systemStatus", jest.Mock>;
};

let mockUser: { id: number; username: string; role: string; permissions: string[]; tenant?: { code: string } | null; civilization?: string } | null = null;
jest.mock("@/src/contexts/TenantContext", () => ({ useTenant: () => ({ user: mockUser }) }));

const mockI18n = {
  t: tZh,
  formatDateTime: (v: string | Date) => `dt(${v instanceof Date ? v.toISOString() : v})`,
  locale: "zh-Hans",
  hydrated: true,
};
jest.mock("@/src/contexts/I18nContext", () => require("./support/mocks").i18nMock({ actual: true, useI18n: () => mockI18n }));

jest.mock("@/src/contexts/ToastContext", () => require("./support/mocks").toastMock());
const mockListeners = new Set<(_event: Record<string, unknown>) => void>();
jest.mock("@/src/contexts/WebSocketContext", () => ({
  useWebSocket: () => ({
    isConnected: true,
    subscribe: (listener: (_event: Record<string, unknown>) => void) => {
      mockListeners.add(listener);
      return () => {
        mockListeners.delete(listener);
      };
    },
  }),
}));
jest.mock("@/src/components/layout/MenuGloss", () => ({ MenuGloss: () => null }));

let mockQuery = "";
jest.mock("next/navigation", () => ({ ...jest.requireActual("next/navigation"), useSearchParams: () => new URLSearchParams(mockQuery) }));

type Job = Record<string, unknown>;
function job(over: Job = {}): Job {
  return {
    id: 1,
    job_key: "ledger.recalculate_tenant",
    periodic_task_name: "ledger.recalculate_tenant@CN_DIYU",
    task_name: "ledger.recalculate_tenant",
    scope: "TENANT",
    tenant: 1,
    tenant_code: "CN_DIYU",
    description_key: "scheduler.jobs.ledger_recalculate_tenant",
    enabled: true,
    minute: "0",
    hour: "0",
    day_of_month: "*",
    month_of_year: "*",
    day_of_week: "*",
    timezone: "UTC",
    max_runtime_seconds: 3600,
    critical: false,
    next_run_at: "2026-09-18T00:00:00Z",
    last_run: { id: 5, status: "SUCCESS", trigger: "SCHEDULE", queued_at: "2026-09-17T00:00:00Z", started_at: "2026-09-17T00:00:01Z", finished_at: "2026-09-17T00:00:03Z", duration_ms: 2100 },
    overdue: false,
    expected_at: null,
    consecutive_failures: 0,
    last_alerted_at: null,
    ...over,
  };
}

const GLOBAL_JOB = job({
  id: 9,
  job_key: "events.retry_pending_webhooks",
  periodic_task_name: "events.retry_pending_webhooks",
  task_name: "events.retry_pending_webhooks",
  scope: "GLOBAL",
  tenant: null,
  tenant_code: null,
  description_key: "scheduler.jobs.events_retry_pending_webhooks",
  minute: "*/5",
  hour: "*",
});

function renderPage() {
  return renderWithProviders(<SchedulerPage />, { i18n: false });
}

// SYSTEM_ADMIN:无殿、看全部殿(分殿 1A 起无殿 ADMIN 是文明管理员,不再是全局)。
const asAdmin = () => (mockUser = { id: 1, username: "admin", role: "SYSTEM_ADMIN", permissions: [], tenant: null });
const asRole = (...permissions: string[]) => (mockUser = { id: 2, username: "op", role: "GUARDIAN", permissions });

beforeEach(() => {
  jest.clearAllMocks();
  mockQuery = "";
  schedulerApi.jobs.mockResolvedValue({ data: [job(), GLOBAL_JOB, job({ id: 2, tenant: 2, tenant_code: "EG_DUAT", periodic_task_name: "ledger.recalculate_tenant@EG_DUAT" })] });
  schedulerApi.runs.mockResolvedValue({ data: { count: 0, next: null, previous: null, results: [] } });
});

describe("access", () => {
  it("refuses the page without scheduler.read and asks the API nothing", async () => {
    asRole("soul.read");
    renderPage();
    expect(screen.getByText(tZh("permission.denied_title"))).toBeInTheDocument();
    expect(schedulerApi.jobs).not.toHaveBeenCalled();
  });

  it("read-only: rows and history, but no switch, no run, no edit, no rebuild", async () => {
    asRole("scheduler.read");
    renderPage();
    await screen.findAllByText(tZh("scheduler.jobs.ledger_recalculate_tenant"));
    expect(screen.queryAllByRole("switch")).toHaveLength(0);
    expect(screen.queryByRole("button", { name: tZh("scheduler.actions.run_now") })).toBeNull();
    expect(screen.queryByRole("button", { name: tZh("scheduler.actions.edit") })).toBeNull();
    expect(screen.queryByRole("button", { name: tZh("scheduler.rebuild") })).toBeNull();
    expect(screen.getAllByRole("button", { name: tZh("scheduler.actions.runs") }).length).toBeGreaterThan(0);
    // The reason the controls are missing is on the page, not only in the code.
    expect(screen.getByText(new RegExp(tZh("scheduler.manage_hint").replace(/\./g, "\\.")))).toBeInTheDocument();
  });

  it("scheduler.manage without ADMIN: every row control, still no rebuild", async () => {
    asRole("scheduler.read", "scheduler.manage");
    renderPage();
    await screen.findAllByText(tZh("scheduler.jobs.ledger_recalculate_tenant"));
    expect(screen.getAllByRole("switch")).toHaveLength(3);
    expect(screen.getAllByRole("button", { name: tZh("scheduler.actions.run_now") })).toHaveLength(3);
    expect(screen.getAllByRole("button", { name: tZh("scheduler.actions.edit") })).toHaveLength(3);
    expect(screen.queryByRole("button", { name: tZh("scheduler.rebuild") })).toBeNull();
  });

  it("a hall-bound ADMIN gets no rebuild — the backend refuses anyone not tenant-exempt (P-07)", async () => {
    mockUser = { id: 1, username: "hall_admin", role: "ADMIN", permissions: [], tenant: { code: "CN_DIYU" } };
    renderPage();
    await screen.findAllByText(tZh("scheduler.jobs.ledger_recalculate_tenant"));
    // still manages the rows (scheduler.manage is not global-only) …
    expect(screen.getAllByRole("button", { name: tZh("scheduler.actions.run_now") }).length).toBeGreaterThan(0);
    // … but the rebuild button that answered 403 is gone.
    expect(screen.queryByRole("button", { name: tZh("scheduler.rebuild") })).toBeNull();
  });

  it("a civilization ADMIN gets no rebuild either: it re-syncs every hall (SYSTEM_ONLY, stage 1A)", async () => {
    mockUser = { id: 1, username: "civ_admin", role: "ADMIN", civilization: "CHINESE", permissions: [], tenant: null };
    renderPage();
    await screen.findAllByText(tZh("scheduler.jobs.ledger_recalculate_tenant"));
    expect(screen.getAllByRole("button", { name: tZh("scheduler.actions.run_now") }).length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: tZh("scheduler.rebuild") })).toBeNull();
  });

  it("SYSTEM_ADMIN gets rebuild, behind a confirmation", async () => {
    asAdmin();
    schedulerApi.rebuild.mockResolvedValue({ data: { created: 2, updated: 1, removed: 0, legacy_removed: 3 } });
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: tZh("scheduler.rebuild") }));
    expect(schedulerApi.rebuild).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: tZh("scheduler.rebuild") }));
    await waitFor(() => expect(schedulerApi.rebuild).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(mockShowToast).toHaveBeenCalledWith(
        tZh("scheduler.rebuild_done", { created: "2", updated: "1", removed: "0", legacy_removed: "3" }),
        "success"
      )
    );
  });
});

describe("grouping and filters", () => {
  it("puts the global group first, then one group per tenant", async () => {
    asAdmin();
    const { container } = renderPage();
    await screen.findAllByText(tZh("scheduler.jobs.ledger_recalculate_tenant"));
    const groups = [...container.querySelectorAll("section[data-group]")].map((s) => s.getAttribute("data-group"));
    expect(groups).toEqual(["global", "tenant:CN_DIYU", "tenant:EG_DUAT"]);
  });

  it("collapses a group without dropping the others", async () => {
    asAdmin();
    const { container } = renderPage();
    await screen.findAllByText(tZh("scheduler.jobs.ledger_recalculate_tenant"));
    const header = within(container.querySelector('section[data-group="global"]') as HTMLElement).getByRole("button", {
      expanded: true,
    });
    fireEvent.click(header);
    expect(header).toHaveAttribute("aria-expanded", "false");
    // 收起的契约(Design 第三批回复):先 inert、动画结束再 hidden。
    const body = document.getElementById(header.getAttribute("aria-controls")!)!;
    const row = container.querySelector('[data-job-id="9"]');
    expect(row?.closest("[inert]")).toBe(body);
    expect(body).not.toHaveAttribute("hidden");
    fireEvent.animationEnd(body);
    expect(body).toHaveAttribute("hidden");
    expect(row).not.toBeVisible();
    const other = container.querySelector('[data-job-id="1"]');
    expect(other).toBeVisible();
    expect(other?.closest("[inert]")).toBeNull();
  });

  it.each([
    ["disabled", { enabled: false }],
    ["overdue", { overdue: true, expected_at: "2026-09-17T00:00:00Z" }],
    ["failing", { consecutive_failures: 2 }],
  ] as const)("the %s filter keeps only matching rows", async (filter, over) => {
    asAdmin();
    schedulerApi.jobs.mockResolvedValue({ data: [job(), job({ id: 7, ...over })] });
    const { container } = renderPage();
    await screen.findAllByText(tZh("scheduler.jobs.ledger_recalculate_tenant"));
    fireEvent.click(screen.getByRole("button", { name: tZh(`scheduler.filters.${filter}`) }));
    expect([...container.querySelectorAll("[data-job-id]")].map((li) => li.getAttribute("data-job-id"))).toEqual(["7"]);
  });

  it("on a phone only the first group starts open, and a group someone opened stays open under a filter", async () => {
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({ matches: query.includes("max-width"), addEventListener: jest.fn(), removeEventListener: jest.fn() })) as never;
    try {
      asAdmin();
      schedulerApi.jobs.mockResolvedValue({ data: [GLOBAL_JOB, job({ consecutive_failures: 2 })] });
      const { container } = renderPage();
      await screen.findAllByText(tZh("scheduler.jobs.events_retry_pending_webhooks"));
      const head = (key: string) => container.querySelector(`section[data-group="${key}"] h2 button`)!;
      expect(head("global")).toHaveAttribute("aria-expanded", "true");
      expect(head("tenant:CN_DIYU")).toHaveAttribute("aria-expanded", "false");
      fireEvent.click(head("tenant:CN_DIYU"));
      expect(head("tenant:CN_DIYU")).toHaveAttribute("aria-expanded", "true");
      // The filter leaves this group first in the list; its default flips, the person's choice does not.
      fireEvent.click(screen.getByRole("button", { name: tZh("scheduler.filters.failing") }));
      expect(head("global")).toBeNull();
      expect(head("tenant:CN_DIYU")).toHaveAttribute("aria-expanded", "true");
    } finally {
      window.matchMedia = original;
    }
  });

  it("says the filter hid everything, which is not the same as nothing registered", async () => {
    asAdmin();
    renderPage();
    await screen.findAllByText(tZh("scheduler.jobs.ledger_recalculate_tenant"));
    fireEvent.click(screen.getByRole("button", { name: tZh("scheduler.filters.failing") }));
    expect(screen.getByText(tZh("scheduler.empty.no_match"))).toBeInTheDocument();
    expect(screen.queryByText(tZh("scheduler.empty.no_jobs"))).toBeNull();
  });
});

describe("loading, error and empty are three different screens", () => {
  it("a failed request shows the error with a retry, not the empty state", async () => {
    asAdmin();
    schedulerApi.jobs.mockRejectedValue(http(500));
    renderPage();
    expect(await screen.findByRole("button", { name: tZh("error.retry") })).toBeInTheDocument();
    expect(screen.queryByText(tZh("scheduler.empty.no_jobs"))).toBeNull();
  });

  it("an empty registry says so", async () => {
    asAdmin();
    schedulerApi.jobs.mockResolvedValue({ data: [] });
    renderPage();
    expect(await screen.findByText(tZh("scheduler.empty.no_jobs"))).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("values this build does not know are shown, not swallowed", () => {
  it("an unknown run status and an unknown description key render as unrecognized, raw value in title", async () => {
    asAdmin();
    schedulerApi.jobs.mockResolvedValue({
      data: [
        job({
          description_key: "scheduler.jobs.brand_new_job",
          last_run: { id: 1, status: "EXPLODED", trigger: "SCHEDULE", queued_at: "2026-09-17T00:00:00Z", started_at: null, finished_at: null, duration_ms: null },
        }),
      ],
    });
    renderPage();
    const status = await screen.findByTitle("EXPLODED");
    expect(status).toHaveTextContent(tZh("common.value.unrecognized"));
    expect(status).toHaveAttribute("data-enum-state", "unrecognized");
    const name = screen.getByTitle("brand_new_job");
    expect(name).toHaveTextContent(tZh("common.value.unrecognized"));
    // Absence: the dotted key never reaches the text.
    expect(screen.queryByText("scheduler.jobs.brand_new_job")).toBeNull();
  });
});

describe("run now", () => {
  async function confirmRun() {
    asRole("scheduler.read", "scheduler.manage");
    renderPage();
    fireEvent.click((await screen.findAllByRole("button", { name: tZh("scheduler.actions.run_now") }))[0]);
    expect(schedulerApi.runJob).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: tZh("scheduler.actions.run_now") }));
    await waitFor(() => expect(schedulerApi.runJob).toHaveBeenCalledTimes(1));
  }

  it("confirms first, then queues and says so", async () => {
    schedulerApi.runJob.mockResolvedValue({ data: { id: 50, status: "PENDING" } });
    await confirmRun();
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith(tZh("scheduler.run.queued"), "success"));
  });

  it.each([
    [409, "scheduler.run.locked"],
    [503, "scheduler.run.enqueue_failed"],
    [500, "scheduler.run.failed"],
  ])("%i reads as %s", async (status, key) => {
    schedulerApi.runJob.mockRejectedValue(http(status, { detail: "x" }));
    await confirmRun();
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith(tZh(key), "error"));
    expect(mockShowToast).not.toHaveBeenCalledWith(tZh("scheduler.run.queued"), "success");
  });
});

describe("v3: statuses are glyph + text, controls are 44", () => {
  it("every status badge on a row carries a glyph, not colour alone", async () => {
    asRole("scheduler.read");
    schedulerApi.jobs.mockResolvedValue({
      data: [job({ enabled: false, overdue: true, expected_at: "2026-09-17T00:00:00Z", consecutive_failures: 2 })],
    });
    renderPage();
    const success = await screen.findByTitle("SUCCESS");
    // The badge is the span that wraps the translated member; its first child is the glyph.
    expect(success.parentElement!.textContent).toBe(`✓${tZh("scheduler.status.SUCCESS")}`);
    const badge = (text: string) => screen.queryByText((_, el) => el?.tagName === "SPAN" && el.textContent === text);
    for (const [glyph, label] of [
      ["○", tZh("scheduler.flags.disabled")],
      ["◐", tZh("scheduler.flags.overdue")],
      ["!", tZh("scheduler.flags.failures", { count: "2" })],
    ]) {
      expect(badge(`${glyph}${label}`)).not.toBeNull();
    }
  });

  it("the enable switch is a 44 × 44 target with the 32 × 18 track drawn inside it", async () => {
    asRole("scheduler.read", "scheduler.manage");
    renderPage();
    const [toggle] = await screen.findAllByRole("switch");
    expect(toggle.className).toContain("size-(--control-h-sm)");
    expect(toggle.className).not.toContain("h-[18px]");
    expect(toggle.querySelector("span")!.className).toContain("h-[18px] w-8");
  });
});

describe("enable switch", () => {
  it("PATCHes only `enabled`, with the inverse of the row", async () => {
    asRole("scheduler.read", "scheduler.manage");
    schedulerApi.jobs.mockResolvedValue({ data: [job({ enabled: true })] });
    schedulerApi.updateJob.mockResolvedValue({ data: job({ enabled: false }) });
    renderPage();
    fireEvent.click(await screen.findByRole("switch"));
    await waitFor(() => expect(schedulerApi.updateJob).toHaveBeenCalledWith(1, { enabled: false }));
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith(tZh("scheduler.toggle.disabled"), "success"));
  });
});

describe("a critical task (6-D3)", () => {
  const critical = { critical: true, enabled: true };

  it("cannot be switched off by a hall's ADMIN, who is told who can", async () => {
    asRole("scheduler.read", "scheduler.manage");
    schedulerApi.jobs.mockResolvedValue({ data: [job(critical)] });
    renderPage();
    expect(await screen.findByRole("switch")).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByText(tZh("scheduler.flags.critical"), { exact: false })).toBeInTheDocument();
    // A schedule can stop it as well (30 February), so that is not theirs either — also while it is off.
    expect(screen.getByRole("button", { name: tZh("scheduler.actions.edit") })).toBeDisabled();
    expect(screen.getByRole("button", { name: tZh("scheduler.actions.run_now") })).toBeEnabled();
  });

  it("can be switched back on by them, and off by SYSTEM_ADMIN", async () => {
    asRole("scheduler.read", "scheduler.manage");
    schedulerApi.jobs.mockResolvedValue({ data: [job({ critical: true, enabled: false })] });
    const { unmount } = renderPage();
    expect(await screen.findByRole("switch")).not.toHaveAttribute("aria-disabled");
    expect(screen.getByRole("button", { name: tZh("scheduler.actions.edit") })).toBeDisabled();
    unmount();
    asAdmin();
    schedulerApi.jobs.mockResolvedValue({ data: [job(critical)] });
    renderPage();
    expect(await screen.findByRole("switch")).not.toHaveAttribute("aria-disabled");
    expect(screen.getByRole("button", { name: tZh("scheduler.actions.edit") })).toBeEnabled();
    expect(screen.queryByText(tZh("scheduler.flags.critical"), { exact: false })).toBeNull();
  });
});

it("the switch is read out by the task's name, not its code", async () => {
  asAdmin();
  schedulerApi.jobs.mockResolvedValue({ data: [job()] });
  renderPage();
  const name = tZh("scheduler.actions.toggle", { job: tZh("scheduler.jobs.ledger_recalculate_tenant") });
  expect(await screen.findByRole("switch", { name })).toBeInTheDocument();
});

it("a fault notice opens the task it is about: `?job=` shows that task's runs", async () => {
  asAdmin();
  mockQuery = "job=9";
  renderPage();
  await waitFor(() => expect(schedulerApi.runs).toHaveBeenCalledWith(expect.objectContaining({ job: 9 })));
});

describe("schedule editor", () => {
  async function openEditor(over: Job = {}) {
    asRole("scheduler.read", "scheduler.manage");
    schedulerApi.jobs.mockResolvedValue({ data: [job({ minute: "30", hour: "3", ...over })] });
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: tZh("scheduler.actions.edit") }));
    return screen.findByRole("dialog");
  }
  const presetSelect = (dialog: HTMLElement) => within(dialog).getByLabelText(tZh("scheduler.editor.preset")) as HTMLSelectElement;

  it("reads a preset-shaped cron as that preset, and edited raw text as custom", async () => {
    const dialog = await openEditor();
    expect(presetSelect(dialog).value).toBe("daily");
    fireEvent.click(within(dialog).getByRole("button", { name: tZh("scheduler.editor.advanced") }));
    fireEvent.change(within(dialog).getByLabelText(tZh("scheduler.editor.cron_fields.day_of_week")), { target: { value: "1-5" } });
    expect(presetSelect(dialog).value).toBe("custom");
    fireEvent.change(within(dialog).getByLabelText(tZh("scheduler.editor.cron_fields.day_of_week")), { target: { value: "2" } });
    expect(presetSelect(dialog).value).toBe("weekly");
  });

  it("choosing a preset writes the raw fields", async () => {
    const dialog = await openEditor();
    fireEvent.change(presetSelect(dialog), { target: { value: "every_n_minutes" } });
    fireEvent.click(within(dialog).getByRole("button", { name: tZh("scheduler.editor.advanced") }));
    expect((within(dialog).getByLabelText(tZh("scheduler.editor.cron_fields.minute")) as HTMLInputElement).value).toBe("*/5");
    expect((within(dialog).getByLabelText(tZh("scheduler.editor.cron_fields.hour")) as HTMLInputElement).value).toBe("*");
  });

  it("previews the next three runs, and says so when the text cannot be parsed", async () => {
    const dialog = await openEditor();
    expect(within(dialog).getByTestId("cron-preview").querySelectorAll("li")).toHaveLength(3);
    fireEvent.click(within(dialog).getByRole("button", { name: tZh("scheduler.editor.advanced") }));
    fireEvent.change(within(dialog).getByLabelText(tZh("scheduler.editor.cron_fields.hour")), { target: { value: "25" } });
    const invalid = within(dialog).getByText(tZh("scheduler.editor.preview_invalid"), { exact: false });
    // 补足 C15:写错用冷玫红 ✕,不是警示色。
    expect(invalid).toHaveTextContent(/^✕/);
    expect(invalid.className).toMatch(/color-danger/);
    expect(invalid.className).not.toMatch(/status-warning/);
    expect(within(dialog).queryByTestId("cron-preview")).toBeNull();
  });

  it("sends only what changed", async () => {
    schedulerApi.updateJob.mockResolvedValue({ data: job({ minute: "45", hour: "3", timezone: "Asia/Shanghai" }) });
    const dialog = await openEditor();
    fireEvent.change(within(dialog).getByLabelText(tZh("scheduler.editor.minute")), { target: { value: "45" } });
    fireEvent.change(within(dialog).getByLabelText(tZh("scheduler.editor.timezone")), { target: { value: "Asia/Shanghai" } });
    fireEvent.click(within(dialog).getByRole("button", { name: tZh("common.save") }));
    await waitFor(() => expect(schedulerApi.updateJob).toHaveBeenCalledWith(1, { minute: "45", timezone: "Asia/Shanghai" }));
  });

  it("puts a 400 cron error beside the cron fields, opening them if they were closed", async () => {
    schedulerApi.updateJob.mockRejectedValue(http(400, { code: "invalid", errors: [{ field: "cron", code: "invalid", detail: "invalid crontab: Invalid end range: 60 > 59." }] }));
    const dialog = await openEditor();
    fireEvent.change(within(dialog).getByLabelText(tZh("scheduler.editor.minute")), { target: { value: "45" } });
    fireEvent.click(within(dialog).getByRole("button", { name: tZh("common.save") }));
    const alert = await within(dialog).findByText("invalid crontab: Invalid end range: 60 > 59.");
    expect(alert).toHaveAttribute("role", "alert");
    expect(within(dialog).getByLabelText(tZh("scheduler.editor.cron_fields.minute"))).toBeInTheDocument();
    expect(mockShowToast).not.toHaveBeenCalledWith(tZh("scheduler.editor.save_failed"), "error");
    // Still open: the operator has something to fix.
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("a schedule that never comes round is refused in the reader's words", async () => {
    schedulerApi.updateJob.mockRejectedValue(http(400, { code: "invalid", errors: [{ field: "cron", code: "cron_never_runs", detail: "does not run within a year" }] }));
    const dialog = await openEditor();
    fireEvent.change(within(dialog).getByLabelText(tZh("scheduler.editor.minute")), { target: { value: "45" } });
    fireEvent.click(within(dialog).getByRole("button", { name: tZh("common.save") }));
    expect(await within(dialog).findByText(tZh("scheduler.editor.never_runs"), { exact: false })).toHaveAttribute("role", "alert");
    expect(within(dialog).queryByText("does not run within a year", { exact: false })).toBeNull();
  });

  it("puts a 400 timezone error on the timezone field", async () => {
    schedulerApi.updateJob.mockRejectedValue(http(400, { code: "invalid", errors: [{ field: "timezone", code: "invalid", detail: "Unknown time zone" }] }));
    const dialog = await openEditor();
    fireEvent.change(within(dialog).getByLabelText(tZh("scheduler.editor.timezone")), { target: { value: "Europe/Rome" } });
    fireEvent.click(within(dialog).getByRole("button", { name: tZh("common.save") }));
    const select = within(dialog).getByLabelText(tZh("scheduler.editor.timezone"));
    await waitFor(() => expect(select).toHaveAttribute("aria-invalid", "true"));
    const describedBy = select.getAttribute("aria-describedby") ?? "";
    expect(document.getElementById(describedBy.split(" ").at(-1)!)).toHaveTextContent("Unknown time zone");
  });

  it("pins the five common zones first and filters the rest by search", async () => {
    const dialog = await openEditor();
    const select = within(dialog).getByLabelText(tZh("scheduler.editor.timezone")) as HTMLSelectElement;
    const common = select.querySelector(`optgroup[label="${tZh("scheduler.editor.timezone_common")}"]`)!;
    expect([...common.querySelectorAll("option")].map((o) => o.value)).toEqual([
      "UTC",
      "Asia/Shanghai",
      "Africa/Cairo",
      "Europe/Rome",
      "Europe/Athens",
    ]);
    expect(select.querySelector('option[value="Asia/Shanghai"]')).toHaveTextContent("Asia/Shanghai (UTC+08:00)");
    fireEvent.change(within(dialog).getByLabelText(tZh("scheduler.editor.timezone_search")), { target: { value: "tokyo" } });
    expect([...select.querySelectorAll("option")].map((o) => o.value)).toEqual(["UTC", "Asia/Tokyo"]);
  });
});

describe("run history drawer", () => {
  it("asks for this job's runs, filters by status from page 1, and hides a failure's error until asked", async () => {
    asAdmin();
    schedulerApi.jobs.mockResolvedValue({ data: [job()] });
    schedulerApi.runs.mockResolvedValue({
      data: {
        count: 1,
        next: null,
        previous: null,
        results: [
          {
            id: 77, job: 1, task_name: "ledger.recalculate_tenant", celery_task_id: "c-1", tenant: 1, trigger: "MANUAL",
            status: "FAILURE", queued_at: "2026-09-17T00:00:00Z", started_at: "2026-09-17T00:00:01Z",
            finished_at: "2026-09-17T00:00:02Z", duration_ms: 900, worker_hostname: "celery@w1",
            error: "Traceback (most recent call last):\nValueError: boom", result: "{'flagged': 3}", triggered_by: 1, triggered_by_username: "admin",
          },
        ],
      },
    });
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: tZh("scheduler.actions.runs") }));
    const drawer = await screen.findByRole("dialog");
    await waitFor(() => expect(schedulerApi.runs).toHaveBeenCalledWith({ job: 1, status: undefined, page: 1 }));
    await within(drawer).findByTitle("FAILURE");
    expect(within(drawer).getByText("{'flagged': 3}")).toBeInTheDocument();
    expect(within(drawer).queryByText(/ValueError: boom/)).toBeNull();
    fireEvent.click(within(drawer).getByRole("button", { name: tZh("scheduler.runs.show_error") }));
    expect(within(drawer).getByText(/ValueError: boom/)).toBeInTheDocument();

    fireEvent.change(within(drawer).getByLabelText(tZh("scheduler.runs.status_filter")), { target: { value: "FAILURE" } });
    await waitFor(() => expect(schedulerApi.runs).toHaveBeenCalledWith({ job: 1, status: "FAILURE", page: 1 }));

    act(() => {
      fireEvent.keyDown(drawer, { key: "Escape" });
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});

describe("run history tab", () => {
  const RUN = {
    id: 88, job: 9, task_name: "events.retry_pending_webhooks", celery_task_id: "c-88", tenant: null, trigger: "SCHEDULE",
    status: "LOST", queued_at: "2026-09-18T00:00:00Z", started_at: null, finished_at: null, duration_ms: null,
    worker_hostname: "", error: "", result: "", triggered_by: null, triggered_by_username: null,
  };

  async function openHistory(client?: QueryClient) {
    schedulerApi.runs.mockResolvedValue({ data: { count: 1, next: null, previous: null, results: [RUN] } });
    const qc = client ?? createTestQueryClient();
    renderWithProviders(<SchedulerPage />, { client: qc, i18n: false });
    await screen.findAllByText(tZh("scheduler.jobs.ledger_recalculate_tenant"));
    const tab = screen.getByRole("button", { name: tZh("scheduler.tabs.history") });
    expect(tab).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(tab);
    expect(tab).toHaveAttribute("aria-pressed", "true");
    return screen.findByTestId("run-history");
  }

  it("opens on FAILURE + LOST across every job, and names each run's job and tenant", async () => {
    asAdmin();
    const panel = await openHistory();
    await waitFor(() => expect(schedulerApi.runs).toHaveBeenLastCalledWith({ status: "FAILURE,LOST", page: 1 }));
    const call = schedulerApi.runs.mock.lastCall![0] as Record<string, unknown>;
    expect(call.job).toBeUndefined();
    const statuses = within(panel).getByRole("group", { name: tZh("scheduler.runs.status_filter") });
    // By accessible name, not textContent: a pressed filter chip also draws an
    // aria-hidden「×」, which is chrome, not part of the label.
    expect(within(statuses).getAllByRole("button", { pressed: true })).toEqual([
      within(statuses).getByRole("button", { name: tZh("scheduler.status.FAILURE") }),
      within(statuses).getByRole("button", { name: tZh("scheduler.status.LOST") }),
    ]);
    const row = await within(panel).findByTitle("LOST");
    const item = row.closest("li")!;
    expect(item).toHaveTextContent(tZh("scheduler.jobs.events_retry_pending_webhooks"));
    expect(item).toHaveTextContent(tZh("scheduler.groups.global"));
    // The job list is not on this tab.
    expect(screen.queryAllByRole("switch")).toHaveLength(0);
    expect(screen.queryByRole("group", { name: tZh("scheduler.filters.label") })).toBeNull();
  });

  it("clearing the filters asks for every status; each filter goes to the API from page 1", async () => {
    asAdmin();
    const panel = await openHistory();
    fireEvent.click(within(panel).getByRole("button", { name: tZh("scheduler.history.clear") }));
    await waitFor(() => expect(schedulerApi.runs).toHaveBeenLastCalledWith({ page: 1 }));
    expect((schedulerApi.runs.mock.lastCall![0] as Record<string, unknown>).status).toBeUndefined();
    expect(within(panel).queryByRole("button", { name: tZh("scheduler.history.clear") })).toBeNull();

    fireEvent.change(within(panel).getByLabelText(tZh("scheduler.history.job")), { target: { value: "ledger.recalculate_tenant" } });
    fireEvent.change(within(panel).getByLabelText(tZh("scheduler.history.tenant")), { target: { value: "2" } });
    fireEvent.change(within(panel).getByLabelText(tZh("scheduler.history.trigger")), { target: { value: "MANUAL" } });
    fireEvent.change(within(panel).getByLabelText(tZh("scheduler.history.queued_from")), { target: { value: "2026-09-01T08:00" } });
    fireEvent.change(within(panel).getByLabelText(tZh("scheduler.history.search")), { target: { value: "  boom " } });
    fireEvent.click(within(panel).getByRole("button", { name: tZh("scheduler.status.SKIPPED") }));
    await waitFor(() =>
      expect(schedulerApi.runs).toHaveBeenLastCalledWith({
        status: "SKIPPED",
        task_name: "ledger.recalculate_tenant",
        tenant: 2,
        trigger: "MANUAL",
        queued_after: new Date("2026-09-01T08:00").toISOString(),
        search: "boom",
        page: 1,
      })
    );
  });

  it("offers the tenant filter to ADMIN only, with the tenants of the visible jobs", async () => {
    asAdmin();
    const panel = await openHistory();
    const select = within(panel).getByLabelText(tZh("scheduler.history.tenant")) as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual([tZh("scheduler.history.all_tenants"), "两真之殿", "第五殿"]);
  });

  it("a tenant-scoped reader gets no tenant filter", async () => {
    asRole("scheduler.read");
    const panel = await openHistory();
    expect(within(panel).queryByLabelText(tZh("scheduler.history.tenant"))).toBeNull();
    expect(within(panel).getByLabelText(tZh("scheduler.history.job"))).toBeInTheDocument();
  });

  it("refetches when the scheduler keys are invalidated — what the realtime handler does", async () => {
    asAdmin();
    const client = createTestQueryClient();
    await openHistory(client);
    await waitFor(() => expect(schedulerApi.runs).toHaveBeenCalled());
    const before = schedulerApi.runs.mock.calls.length;
    const { schedulerKeys } = jest.requireActual("@soulledger/core/query_keys") as typeof import("@soulledger/core/query_keys");
    await act(() => client.invalidateQueries({ queryKey: schedulerKeys.all }));
    await waitFor(() => expect(schedulerApi.runs.mock.calls.length).toBeGreaterThan(before));
  });
});

describe("a realtime failure toasts once, and nothing else toasts", () => {
  const frame = (over: Record<string, unknown>) => ({
    domain: "scheduler",
    event: "SCHEDULER_RUN_UPDATED",
    job_id: 1,
    run_id: 50,
    task_name: "ledger.recalculate_tenant",
    ...over,
  });
  const push = (event: Record<string, unknown>) => act(() => mockListeners.forEach((listener) => listener(event)));

  async function openPage() {
    asAdmin();
    const view = renderPage();
    await screen.findAllByText(tZh("scheduler.jobs.ledger_recalculate_tenant"));
    mockShowToast.mockClear();
    return view;
  }

  it.each([
    ["FAILURE", "scheduler.realtime.run_failed"],
    ["LOST", "scheduler.realtime.run_lost"],
  ])("%s → one error toast naming the job", async (status, key) => {
    await openPage();
    push(frame({ status }));
    // `zh` throws on a key the bundle lacks, so this also pins the copy exists.
    const job = zh("scheduler.jobs.ledger_recalculate_tenant");
    expect(mockShowToast.mock.calls).toEqual([[zh(key, { job }), "error"]]);
  });

  it("names a run whose job is not on screen by its task name", async () => {
    await openPage();
    push(frame({ status: "FAILURE", job_id: 404, task_name: "some.unknown_task" }));
    expect(mockShowToast.mock.calls).toEqual([[zh("scheduler.realtime.run_failed", { job: "some.unknown_task" }), "error"]]);
  });

  it("toasts nothing for any other status, for the SCHEDULER_RUN_FAILED twin, or for other domains", async () => {
    await openPage();
    for (const status of ["PENDING", "RUNNING", "RETRY", "SKIPPED", "SUCCESS"]) push(frame({ status }));
    push(frame({ event: "SCHEDULER_RUN_FAILED", status: "FAILURE" }));
    push(frame({ domain: "dispatch", status: "FAILURE" }));
    expect(mockShowToast).not.toHaveBeenCalled();
  });

  it("stops listening when the page goes away", async () => {
    const { unmount } = await openPage();
    expect(mockListeners.size).toBeGreaterThan(0);
    unmount();
    expect(mockListeners.size).toBe(0);
  });
});

// ── 记住的筛选(2026-10-15) ─────────────────────────────────────────

describe("remembered job filter", () => {
  const KEY = "soulledger.scheduler.filters";
  const failing = job({ id: 7, consecutive_failures: 2 });
  const ids = (container: HTMLElement) => [...container.querySelectorAll("[data-job-id]")].map((li) => li.getAttribute("data-job-id"));

  it("a stored filter comes back on mount and narrows the list", async () => {
    asAdmin();
    localStorage.setItem(KEY, JSON.stringify({ filter: "failing" }));
    schedulerApi.jobs.mockResolvedValue({ data: [job(), failing] });
    const { container } = renderPage();
    await waitFor(() => expect(ids(container)).toEqual(["7"]));
    expect(screen.getByRole("button", { name: tZh("scheduler.filters.failing") })).toHaveAttribute("aria-pressed", "true");
  });

  it("with nothing stored every job shows and nothing is written; an unknown stored value is ignored", async () => {
    asAdmin();
    schedulerApi.jobs.mockResolvedValue({ data: [job(), failing] });
    const first = renderPage();
    await waitFor(() => expect(ids(first.container)).toHaveLength(2));
    expect(localStorage.getItem(KEY)).toBeNull();
    first.unmount();

    localStorage.setItem(KEY, JSON.stringify({ filter: "bogus" }));
    const second = renderPage();
    await waitFor(() => expect(ids(second.container)).toHaveLength(2));
  });

  it("choosing a filter stores it; 「全部」 (the empty-result escape) removes it", async () => {
    asAdmin();
    renderPage();
    await screen.findAllByText(tZh("scheduler.jobs.ledger_recalculate_tenant"));
    fireEvent.click(screen.getByRole("button", { name: tZh("scheduler.filters.failing") }));
    await waitFor(() => expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual({ filter: "failing" }));
    // 没有失败的任务:空结果里的「全部」按钮就是清除控件。
    fireEvent.click(within(screen.getByText(tZh("scheduler.empty.no_match")).parentElement!).getByRole("button", { name: tZh("scheduler.filters.all") }));
    await waitFor(() => expect(localStorage.getItem(KEY)).toBeNull());
  });
});

// ── 系统状态(2027-01-02) ──────────────────────────────────────────

describe("system status tab", () => {
  const STATUS = {
    redis: { used: 160 * 1024 * 1024, limit: 192 * 1024 * 1024, percent: 83 },
    queues: [{ name: "celery", waiting: 3 }, { name: "outbound", waiting: 4 }, { name: "batch", waiting: 612 }],
    requests: [
      { hour: "2027-01-02T09:00:00Z", total: 100, errors: 0, slow: 4 },
      { hour: "2027-01-02T10:00:00Z", total: 50, errors: 7, slow: 1 },
    ],
    outbound: [
      { service: "expo", calls: 40, failures: 31, over: true },
      { service: "smtp", calls: 12, failures: 1, over: false },
    ],
    webhooks_pending: 2,
    pushes_unsent: 0,
    overdue_jobs: 0,
    thresholds: { redis_percent: 75, queue_waiting: 500, error_percent: 5, slow_ms: 800 },
  };
  const name = () => tZh("scheduler.tabs.system");

  it("is the system administrator's: a hall's officer has no tab, and ?tab=system asks nothing", async () => {
    asRole("scheduler.read", "scheduler.manage");
    mockQuery = "tab=system";
    renderPage();
    await screen.findAllByText(tZh("scheduler.jobs.ledger_recalculate_tenant"));
    expect(screen.queryByRole("button", { name: name() })).toBeNull();
    expect(schedulerApi.systemStatus).not.toHaveBeenCalled();
  });

  it("opens from the notice's link and marks what is over its limit, and only that", async () => {
    asAdmin();
    mockQuery = "tab=system";
    schedulerApi.systemStatus.mockResolvedValue({ data: STATUS });
    const { container } = renderPage();
    await screen.findByTestId("system-status");
    const over = tZh("scheduler.system.over");
    expect(screen.getAllByText(over)).toHaveLength(3); // Redis, the batch queue and Expo
    expect(container.querySelector('[data-row="expo"]')).toHaveTextContent(over);
    expect(container.querySelector('[data-row="smtp"]')).toHaveTextContent(tZh("scheduler.system.outbound_counts", { calls: "12", failures: "1" }));
    expect(container.querySelector('[data-row="smtp"]')).not.toHaveTextContent(over);
    expect(container.querySelector('[data-row="batch"]')).toHaveTextContent(over);
    expect(container.querySelector('[data-row="celery"]')).not.toHaveTextContent(over);
    expect(container.querySelector('[data-row="outbound"]')).toHaveTextContent(tZh("scheduler.system.queue_outbound"));
    expect(screen.getByText(tZh("scheduler.system.redis_used", { used: "160", limit: "192" }))).toBeInTheDocument();
    expect(screen.getByText(tZh("scheduler.system.requests_sum", { total: "150", errors: "7", slow: "5", ms: "800" }))).toBeInTheDocument();
    expect(container.querySelectorAll("[data-hour]")).toHaveLength(2);
  });

  it("a source that did not answer says so instead of reading as zero", async () => {
    asAdmin();
    schedulerApi.systemStatus.mockResolvedValue({ data: { ...STATUS, redis: null, queues: null, requests: null, outbound: null } });
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: name() }));
    expect(await screen.findAllByText(tZh("scheduler.system.no_answer"))).toHaveLength(4);
  });
});
