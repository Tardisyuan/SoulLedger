/**
 * The forced-upgrade screen appears only when the backend names a minimum above this build, and
 * never because the check failed. The screen sits above the session, so signed-out users see it too.
 */
import { act, fireEvent, screen } from "@testing-library/react-native";
import { Alert, Linking, Text } from "react-native";

import { persistentStore } from "@soulledger/mobile-ui/src/platform";
import { UPDATE_TOLD_KEY, VersionGate } from "@soulledger/mobile-ui/src/versionGate";
import { renderSoul } from "./harness";

// jest.setup pins the app version to 0.1.0.
const reply = (body: unknown, ok = true) =>
  (global.fetch = jest.fn(async () => ({ ok, json: async () => body })) as unknown as typeof fetch);
const realFetch = global.fetch;
afterEach(() => {
  global.fetch = realFetch;
});

async function mount() {
  const view = renderSoul(
    <VersionGate app="soul">
      <Text testID="app-body">the app</Text>
    </VersionGate>
  );
  await act(async () => {});
  return view;
}

const policy = (min: string, url = "https://store.test/app") => ({ min_supported: min, latest: min, store_url: url });

test("below the minimum: the update screen replaces the app and opens the store", async () => {
  reply(policy("0.2.0"));
  const open = jest.spyOn(Linking, "openURL").mockResolvedValue(true);
  await mount();
  expect(screen.getByTestId("update-required")).toBeTruthy();
  expect(screen.queryByTestId("app-body")).toBeNull();
  fireEvent.press(screen.getByTestId("update-open-store"));
  expect(open).toHaveBeenCalledWith("https://store.test/app");
});

test("the store link failing to open is said, with the link to copy", async () => {
  reply(policy("0.2.0"));
  jest.spyOn(Linking, "openURL").mockRejectedValue(new Error("no handler"));
  await mount();
  expect(screen.queryByTestId("update-open-failed")).toBeNull();
  await act(async () => {
    fireEvent.press(screen.getByTestId("update-open-store"));
  });
  expect(screen.getByTestId("update-open-failed").props.children).toContain("https://store.test/app");
});

test("the screen: mark, title, the soul's own body, one button, the running version; nothing to close", async () => {
  reply(policy("0.2.0"));
  await mount();
  expect(screen.getByTestId("update-mark", { includeHiddenElements: true })).toBeTruthy();
  expect(screen.getByText("需要更新")).toBeTruthy();
  expect(screen.getByText("这一版已经不能用了。更新后，你的书信和档案都还在。")).toBeTruthy();
  expect(screen.getByText("去更新")).toBeTruthy();
  expect(screen.getByTestId("update-version").props.children).toBe("版本 0.1.0");
  // Absence: the officer wording, a second button, a close control.
  expect(screen.queryByText(/低于本殿要求/)).toBeNull();
  expect(screen.getAllByRole("button")).toHaveLength(1);
  expect(screen.queryByText("取消")).toBeNull();
});

test("no store link from the backend: no button, the rest of the screen stays", async () => {
  reply(policy("0.2.0", ""));
  await mount();
  expect(screen.getByTestId("update-required")).toBeTruthy();
  expect(screen.queryByTestId("update-open-store")).toBeNull();
  expect(screen.getByTestId("update-version")).toBeTruthy();
});

test("a newer version that is not required is told once per version, and the app stays", async () => {
  persistentStore.remove(UPDATE_TOLD_KEY);
  const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  reply({ min_supported: "0.1.0", latest: "0.2.0", store_url: "https://store.test/app" });
  const first = await mount();
  expect(screen.getByTestId("app-body")).toBeTruthy();
  expect(alert).toHaveBeenCalledTimes(1);
  expect(alert.mock.calls[0][0]).toBe("有新版本");
  expect(alert.mock.calls[0][1]).toContain("0.2.0");
  first.unmount();
  await mount();
  expect(alert).toHaveBeenCalledTimes(1);

  reply({ min_supported: "0.1.0", latest: "0.3.0", store_url: "" });
  await mount();
  expect(alert).toHaveBeenCalledTimes(2);
  // No store link: only 「以后再说」.
  expect(alert.mock.calls[1][2]).toHaveLength(1);
  alert.mockRestore();
});

test.each([
  ["version is enough", () => reply(policy("0.1.0"))],
  ["above the current version only as latest, minimum empty", () => reply({ min_supported: "", latest: "9.9.9", store_url: "" })],
  ["not configured", () => reply({ min_supported: "", latest: "", store_url: "" })],
  ["minimum is not a version", () => reply(policy("soon"))],
  ["the endpoint answers 500", () => reply({}, false)],
  [
    "the network is down",
    () => {
      global.fetch = jest.fn(async () => {
        throw new Error("offline");
      }) as unknown as typeof fetch;
    },
  ],
])("%s: the app is shown, the update screen is not", async (_name, arrange) => {
  arrange();
  await mount();
  expect(screen.getByTestId("app-body")).toBeTruthy();
  expect(screen.queryByTestId("update-required")).toBeNull();
});
