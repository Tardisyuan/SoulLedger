/**
 * The server's `permission.refreshed` push re-reads this user's permissions (2026-10-29 decision 10).
 *
 * The backend now sends that frame on its own after a demotion or a grant change of the user's role
 * (`apps/events/realtime.py::push_permission_refresh`). Its gate moves server-side; the pages gate on the
 * permissions in `TenantContext`, so the provider must hand the frame to `refreshFromServer`. Asserted
 * both ways: the push calls it, an ordinary notification does not.
 */
import { act } from "@testing-library/react";
import { WebSocketProvider } from "@/src/contexts/WebSocketContext";

import { FakeWebSocket, installWsHarness, lastSocket } from "./support/wsHarness";
import { renderWithProviders } from "./support/render";

const mockRefresh = jest.fn();
let mockUser: Record<string, unknown> = { id: 1, username: "yama" };

jest.mock("@/src/contexts/TenantContext", () => ({
  useTenant: () => ({ user: mockUser, refreshFromServer: mockRefresh }),
}));

// One stable function, as the real provider gives: a new one per render would itself reconnect the socket.
const mockToast = jest.fn();
jest.mock("@/src/contexts/ToastContext", () => ({
  useToast: () => ({ showToast: mockToast }),
}));

installWsHarness();

function mount() {
  const view = renderWithProviders(
    <WebSocketProvider>
      <span />
    </WebSocketProvider>,
    { retryOff: false, i18n: false },
  );
  act(() => lastSocket().open());
  return view;
}

beforeEach(() => mockRefresh.mockClear());

it("a pushed permission.refreshed re-reads the permissions", () => {
  mount();
  act(() => lastSocket().receive({ type: "permission.refreshed", permissions: ["soul.read"] }));
  expect(mockRefresh).toHaveBeenCalledTimes(1);
});

it("other frames do not", () => {
  mount();
  act(() => lastSocket().receive({ type: "pong" }));
  act(() => lastSocket().receive({ type: "notification", notification: { id: 1 } }));
  expect(mockRefresh).not.toHaveBeenCalled();
});

it("a pushed permission.refreshed also re-asks the sidebar and the button configuration", () => {
  const { client } = mount();
  const keys = [["menus-sidebar", "JUDGE"], ["menu-buttons", "config"], ["souls"]];
  for (const key of keys) client.setQueryData(key, []);
  act(() => lastSocket().receive({ type: "permission.refreshed", permissions: [] }));
  expect(keys.map((key) => client.getQueryState(key)?.isInvalidated)).toEqual([true, true, false]);
});

it("keeps the socket when the user object is new but the person, hall and role are not", () => {
  const hall = { code: "CN_DIYU" };
  mockUser = { id: 1, role: "JUDGE", tenant: hall, permissions: [] };
  const view = mount();
  const first = FakeWebSocket.instances.length;

  mockUser = { id: 1, role: "JUDGE", tenant: { ...hall }, permissions: ["soul.read"] };
  view.rerender(<WebSocketProvider><i /></WebSocketProvider>);
  expect(FakeWebSocket.instances).toHaveLength(first);

  // The server joins the hall's group when the socket opens: another hall needs another socket.
  mockUser = { ...mockUser, tenant: { code: "EG_DUAT" } };
  view.rerender(<WebSocketProvider><b /></WebSocketProvider>);
  expect(FakeWebSocket.instances).toHaveLength(first + 1);
});
