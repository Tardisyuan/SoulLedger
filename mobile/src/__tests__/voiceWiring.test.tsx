/**
 * Where the spoken number comes from and goes (src/voiceCache.ts): the rebirth tab publishes the
 * days of cooldown each time it fetches them, and every way out of a session clears the cache.
 * The native writer itself is voiceCache.test.ts; here it is a double.
 */
import { REFRESH_TOKEN_KEY } from "@soulledger/core/platform";
import { NavigationContainer } from "@react-navigation/native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import * as SecureStore from "expo-secure-store";
import { Pressable, Text } from "react-native";

import { I18nProvider } from "@soulledger/mobile-ui/src/i18n";
import { keptFor, openKept } from "../kept";
import { soulLinks } from "../links";
import { RootNavigator, navigationRef } from "../navigation";
import { installMobilePlatform } from "@soulledger/mobile-ui/src/platform";
import { ApplicationsScreen } from "../screens/applications";
import { SessionProvider, useSession } from "../session";
import { renderSoul } from "./harness";
import { PROFILE, life, stubApi, resetLoginMemory } from "./stubApi";

const mockPublish = jest.fn();
const mockClear = jest.fn();
jest.mock("@soulledger/mobile-ui/src/voiceCache", () => ({
  ...jest.requireActual("@soulledger/mobile-ui/src/voiceCache"),
  publishVoiceNumber: (...a: unknown[]) => mockPublish(...a),
  clearVoiceNumbers: (...a: unknown[]) => mockClear(...a),
}));

const secure = (SecureStore as unknown as { __store: Map<string, string> }).__store;

beforeEach(async () => {
  jest.clearAllMocks();
  installMobilePlatform();
  resetLoginMemory();
  secure.clear();
  await AsyncStorage.clear();
});

describe("the cooldown number", () => {
  it("is published, in whole days rounded up, when the rebirth tab has fetched it", async () => {
    secure.set(REFRESH_TOKEN_KEY, "R");
    const until = new Date(Date.now() + 3.5 * 86_400_000).toISOString();
    stubApi({
      "/me/": { status: 200, data: PROFILE },
      "/me/life/": { status: 200, data: life(1) },
      "/me/rebirth-applications/": { status: 200, data: { can_apply: false, reason: "cooldown", cooldown_until: until, results: [] } },
      "GET /me/notification-settings/": { status: 200, data: { rebirth: true, judgment: true, residence: true, chat: true, locale: "zh-Hans" } },
      "/me/assist/conversations/": { status: 200, data: [] },
    });
    renderSoul(
      <SessionProvider>
        <RootNavigator />
      </SessionProvider>
    );
    await screen.findByTestId("profile-card");
    await act(async () => soulLinks.push("soulledger://cooldown"));
    await waitFor(() => expect(navigationRef.getCurrentRoute()?.name).toBe("Applications"));
    await waitFor(() => expect(mockPublish).toHaveBeenCalledWith("cooldown", 4));
  });

  it("is not published from a kept copy: an old number must not be read out as of now", async () => {
    openKept("A");
    keptFor("applications").write({ can_apply: false, reason: "cooldown", cooldown_until: new Date(Date.now() + 3.5 * 86_400_000).toISOString(), results: [] });
    stubApi({ "/me/rebirth-applications/": "offline" });
    renderSoul(
      <NavigationContainer>
        <ApplicationsScreen />
      </NavigationContainer>
    );
    expect(await screen.findByTestId("stale-line")).toBeTruthy();
    expect(mockPublish).not.toHaveBeenCalled();
  });
});

describe("signing out", () => {
  function Probe() {
    const { signOut } = useSession();
    return (
      <Pressable testID="out" onPress={signOut}>
        <Text>out</Text>
      </Pressable>
    );
  }

  it("clears the spoken numbers", () => {
    render(
      <I18nProvider>
        <SessionProvider>
          <Probe />
        </SessionProvider>
      </I18nProvider>
    );
    expect(mockClear).not.toHaveBeenCalled();
    fireEvent.press(screen.getByTestId("out"));
    expect(mockClear).toHaveBeenCalledTimes(1);
  });
});
