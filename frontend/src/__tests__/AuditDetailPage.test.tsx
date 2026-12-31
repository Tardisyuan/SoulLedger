/**
 * app/audit/[id]/page.tsx: the audit detail the backend always had (`AuditLogDetailSerializer`) and
 * the web never called. Shows who/when/what, the before → after table, and the trace link.
 */
import { screen, waitFor } from "@testing-library/react";
import AuditDetailPage from "@/app/audit/[id]/page";
import { auditApi } from "@soulledger/core/api";
import { AxiosError } from "axios";
import { renderWithProviders } from "./support/render";

jest.mock("@soulledger/core/api", () => ({
  auditApi: { get: jest.fn() },
  menusApi: {
    all: jest.fn().mockResolvedValue({ data: [] }),
    list: jest.fn().mockResolvedValue({ data: { results: [] } }),
  },
}));
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "7" }),
  useRouter: () => ({ back: jest.fn() }),
}));

let mockPermissions: string[] = ["audit.read"];
jest.mock("@/src/contexts/TenantContext", () => ({
  useTenant: () => ({ isAdmin: false, tenantCode: null, user: { role: "MODERATOR", permissions: mockPermissions } }),
}));
jest.mock("@/src/contexts/I18nContext", () => require("./support/mocks").i18nMock({ formatDateTime: (v: string) => `dt(${v})`, formatDate: (v: string) => v, locale: "en", hydrated: true }));

const mockedGet = auditApi.get as jest.Mock;

function renderPage() {
  return renderWithProviders(<AuditDetailPage />, { i18n: false });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockPermissions = ["audit.read"];
  mockedGet.mockResolvedValue({
    data: {
      id: 7,
      action: "UPDATE",
      resource: "soul",
      resource_id: "9",
      description: "changed a soul",
      timestamp: "2026-01-01T00:00:00Z",
      username: "alice",
      user_display: "alice",
      tenant_code: "EG_DUAT",
      user_details: { id: 3, username: "alice", role: "MODERATOR", tenant: "CN_DIYU" },
      is_batch_operation: false,
      ip_address: "10.0.0.1",
      user_agent: "UA-STRING",
      trace_id: "abc 123",
      changes: { name: { old: "甲", new: "乙" }, batch_id: "xyz" },
    },
  });
});

it("shows the user with their own hall, the before → after table and the trace link", async () => {
  renderPage();
  await screen.findByText("changed a soul");
  expect(mockedGet).toHaveBeenCalledWith("7");
  expect(screen.getByText(/alice · CN_DIYU/)).toBeTruthy();
  expect(screen.getByText("甲")).toBeTruthy();
  expect(screen.getByText("乙")).toBeTruthy();
  expect(screen.getByText("xyz")).toBeTruthy();
  expect(screen.getByText("UA-STRING")).toBeTruthy();
  const link = screen.getByText("audit.detail.trace_filter").closest("a");
  expect(link?.getAttribute("href")).toBe("/audit?trace=abc%20123");
});

it("says a known fixed-language description in the reader's language, not as stored (5-小11)", async () => {
  mockedGet.mockResolvedValue({
    data: { id: 7, action: "UPDATE", resource: "user", resource_id: "9", description: "hall moved CN_W5 -> CN_DIYU: 人手不够", timestamp: "2026-01-01T00:00:00Z", changes: null },
  });
  renderPage();
  await screen.findByText(/audit\.descriptions\.hall_moved/);
  expect(screen.queryByText(/hall moved/)).toBeNull();
});

it("does not fetch without audit.read", async () => {
  mockPermissions = [];
  renderPage();
  await waitFor(() => expect(screen.getByTestId("permission-denied")).toBeTruthy());
  expect(mockedGet).not.toHaveBeenCalled();
});

function httpError(status: number) {
  return new AxiosError("request failed", String(status), undefined, undefined, { status } as never);
}

it("a 404 says the record is not there", async () => {
  mockedGet.mockRejectedValue(httpError(404));
  renderPage();
  await screen.findByText("audit.detail.not_found");
  expect(document.querySelector("[data-query-error]")).toBeNull();
});

it("any other failure is a retryable error, not 「没有这条记录」", async () => {
  mockedGet.mockRejectedValue(httpError(500));
  renderPage();
  await waitFor(() => expect(document.querySelector("[data-query-error]")).not.toBeNull());
  expect(screen.queryByText("audit.detail.not_found")).toBeNull();
});
