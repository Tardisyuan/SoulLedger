/** 「本殿已停用」横幅(用户 2026-12-31):只在 `tenant.is_active === false` 时出现;启用、没有殿、代看别人时都没有。 */
import { render, screen } from "@testing-library/react";

import { HallInactiveBanner } from "@/src/components/layout/HallInactiveBanner";
import { zh } from "./support/zhBundle";

let mockTenant: { is_active?: boolean } | null = null;
let mockViewing: object | null = null;
jest.mock("@/src/contexts/I18nContext", () => require("./support/mocks").i18nMock({ t: require("./support/zhBundle").tZh, locale: "zh-Hans" }));
jest.mock("@/src/contexts/TenantContext", () => ({ useTenant: () => ({ user: { id: 1, tenant: mockTenant } }) }));
jest.mock("@/src/components/impersonation/useImpersonation", () => ({ useImpersonation: () => mockViewing }));

const shown = (tenant: typeof mockTenant, viewing: typeof mockViewing = null) => {
  mockTenant = tenant;
  mockViewing = viewing;
  const { unmount } = render(<HallInactiveBanner />);
  const text = screen.queryByTestId("hall-inactive-banner")?.textContent ?? null;
  unmount();
  return text;
};

it("shows for a deactivated hall only", () => {
  expect(shown({ is_active: false })).toContain(zh("tenants.inactive_banner"));
  expect(shown({ is_active: true })).toBeNull();
  expect(shown({})).toBeNull();
  expect(shown(null)).toBeNull();
  expect(shown({ is_active: false }, { username: "x" })).toBeNull();
});
