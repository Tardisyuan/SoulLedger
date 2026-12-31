/**
 * /profile's role badge is neutral (v3: danger only for errors, warning only for reversible risk).
 * It used to be ADMIN = error red, JUDGE = warning amber, GUARDIAN = info — a role read as an alert.
 * The users list and the actors roster already draw roles neutral; this is the same decision.
 */
import { screen } from "@testing-library/react";
import ProfilePage from "@/app/profile/page";
import { renderWithProviders } from "./support/render";

jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock("@soulledger/core/api", () => ({
  authApi: {
    profile: jest.fn(),
    updateProfile: jest.fn(),
    changePassword: jest.fn(),
    recentLogins: jest.fn().mockResolvedValue({ data: [] }),
    preferences: jest.fn().mockResolvedValue({ data: { notifications: {} } }),
    updatePreferences: jest.fn(),
  },
  notificationsApi: { emailStatus: jest.fn().mockResolvedValue({ data: { last_failure: null } }) },
  sessionsApi: { list: jest.fn().mockResolvedValue({ data: [] }) },
  mfaApi: { status: jest.fn().mockResolvedValue({ data: { enabled: false, required: false, confirmed_at: null, last_used_at: null, last_used_method: "", recovery_codes_remaining: 0 } }) },
}));

jest.mock("@/src/contexts/I18nContext", () => require("./support/mocks").i18nMock({ formatDateTime: String, locale: "zh-Hans", hydrated: true }));

let mockRole = "ADMIN";
jest.mock("@/src/contexts/TenantContext", () => ({
  useTenant: () => ({ user: { username: "u", role: mockRole, tenant: { display_name: "中国地府" } }, setUser: jest.fn() }),
}));

jest.mock("@/src/components/ui/Toast", () => ({ showToast: jest.fn() }));

const { authApi } = require("@soulledger/core/api");

function renderPage() {
  return renderWithProviders(<ProfilePage />, { i18n: false });
}

it.each(["ADMIN", "JUDGE", "GUARDIAN", "VIEWER"])("%s: the role badge is neutral ink, no feedback colour", async (role) => {
  mockRole = role;
  (authApi.profile as jest.Mock).mockResolvedValue({ data: { username: "u", email: "", role } });
  renderPage();
  const badge = await screen.findByText(`users.roles.${role}`);
  expect(badge.className).toContain("text-[oklch(var(--color-ink-muted))]");
  expect(badge.className).not.toMatch(/--color-(danger|warning|success|accent)\b/);
});

it("lists the reader's own recent sign-ins, the failed ones with a reason in words (5-U6)", async () => {
  mockRole = "JUDGE";
  (authApi.profile as jest.Mock).mockResolvedValue({ data: { username: "u", email: "", role: "JUDGE" } });
  (authApi.recentLogins as jest.Mock).mockResolvedValueOnce({
    data: [
      { id: 2, status: "FAILED", failure_reason: "bad_credentials", ip_address: "10.0.0.9", user_agent: "UA", timestamp: "2026-12-31T02:00:00Z" },
      { id: 1, status: "SUCCESS", failure_reason: "", ip_address: "10.0.0.1", user_agent: "UA", timestamp: "2026-12-30T02:00:00Z" },
    ],
  });
  renderPage();
  expect(await screen.findByText("audit.login_log.reason.bad_credentials")).toBeInTheDocument();
  expect(screen.getByText("10.0.0.9")).toBeInTheDocument();
  expect(screen.getByText("10.0.0.1")).toBeInTheDocument();
  // Not the only system administrator, so no reminder.
  expect(screen.queryByTestId("sole-system-admin")).toBeNull();
});

it("reminds the only system administrator in service (5-U9)", async () => {
  mockRole = "SYSTEM_ADMIN";
  (authApi.profile as jest.Mock).mockResolvedValue({ data: { username: "u", email: "", role: "SYSTEM_ADMIN", sole_system_admin: true } });
  renderPage();
  expect(await screen.findByTestId("sole-system-admin")).toHaveTextContent("profile.sole_system_admin");
});
