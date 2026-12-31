/**
 * 帮助 (Design 第二十八批 S5), through the real navigator: the three groups and Design's first-version answers,
 * 「没找到答案？ / 写给本殿」 at the bottom, and the sign-in page's 「登录遇到问题」, which shows only 登录与账号 and
 * works signed out.
 */
import { REFRESH_TOKEN_KEY } from "@soulledger/core/platform";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react-native";
import * as SecureStore from "expo-secure-store";

import { RootNavigator } from "../navigation";
import { installMobilePlatform, sessionStore } from "@soulledger/mobile-ui/src/platform";
import { SessionProvider } from "../session";
import { renderSoul } from "./harness";
import { PROFILE, life, resetLoginMemory, stubApi } from "./stubApi";

const secure = (SecureStore as unknown as { __store: Map<string, string> }).__store;
const SETTINGS = { rebirth: true, judgment: true, residence: true, chat: true, locale: "zh-Hans" };

/** The answers as Design wrote them (Batch28Content.dc.html, 「常见问题 · 第一版答案」), punctuation included. */
const ANSWERS = {
  login: "先检查编号有没有输错。密码连续输错 5 次会锁 15 分钟，等一会儿再试。还是不行，点「忘记密码」。",
  // review 2026-11-01: the same story as the 「没有联系邮箱？」 page (it said 「写信给殿司」 while this said 「到窗口」).
  forgot: "在登录页点「忘记密码」，验证码会发到你的联系邮箱。还没有联系邮箱的，登录后到「设置 › 联系邮箱」添加；已经登录不上的，请到本殿窗口办理，带上交付单。",
  phone: "用另一部手机登录，到「账号安全 › 登录设备与记录」让丢的那部退出，再改密码。开了两步验证的，用恢复码登录。恢复码也没有了，请到本殿窗口办理。",
  slip: "你到殿时领的那张纸，上面有你的编号和第一次登录用的密码。第一次登录后，这个密码就不能再用了。交付单请收好，到窗口办事时要用。",
  // One name for writing to the hall, the letters' own: 「写信给殿司」 (review 2026-11-01).
  contact: "在这页底部点「写信给殿司」，回复会出现在书信里。急事请到本殿窗口。",
};
const QUESTIONS = { login: "登录不了", forgot: "忘记密码", phone: "手机丢了", slip: "交付单是什么", contact: "怎么联系本殿" };

function renderApp() {
  return renderSoul(
    <SessionProvider>
      <RootNavigator />
    </SessionProvider>
  );
}

beforeEach(async () => {
  installMobilePlatform();
  resetLoginMemory();
  secure.clear();
  sessionStore.remove("soulledger_access");
  await AsyncStorage.clear();
});

describe("from the sign-in page, signed out", () => {
  async function openFromLogin() {
    stubApi({});
    renderApp();
    await act(async () => {});
    fireEvent.press(await screen.findByTestId("login-trouble"));
    await screen.findByTestId("help");
  }

  it("has 「登录遇到问题」 at the bottom of the page, under the form and above the languages", async () => {
    stubApi({});
    renderApp();
    await act(async () => {});
    const link = await screen.findByTestId("login-trouble");
    expect(within(link).getByText("登录遇到问题")).toBeTruthy();
    const tree = JSON.stringify(screen.toJSON());
    expect(tree.indexOf('"testID":"login-submit"')).toBeLessThan(tree.indexOf('"testID":"login-trouble"'));
  });

  it("opens the help page with ONLY 登录与账号: its three questions, and neither the other groups nor a way to write", async () => {
    await openFromLogin();
    expect(within(screen.getByTestId("help-group-login")).getByText("登录与账号")).toBeTruthy();
    for (const id of ["login", "forgot", "phone"] as const) expect(screen.getByTestId(`help-q-${id}`)).toHaveTextContent(QUESTIONS[id]);
    // the absences: nothing from the other groups, and no write button (a letter needs a signed-in soul)
    expect(screen.queryByTestId("help-group-visit")).toBeNull();
    expect(screen.queryByTestId("help-group-contact")).toBeNull();
    expect(screen.queryByTestId("help-q-slip")).toBeNull();
    expect(screen.queryByTestId("help-q-contact")).toBeNull();
    expect(screen.queryByTestId("help-write")).toBeNull();
    expect(screen.queryByText("没找到答案？")).toBeNull();
  });

  it("lists every hall's counter: someone who cannot sign in can still see where to go", async () => {
    const visit = { address: "幽都正门", hours: "", phone: "" };
    stubApi({
      "GET /soul-auth/halls/": { status: 200, data: [
        { ...PROFILE.tenant, civilization: "CHINESE", visit },
        { ...PROFILE.tenant, code: "EG_DUAT", hall_names: { "zh-Hans": "两真之殿" }, civilization: "EGYPTIAN", visit: { address: "", hours: "", phone: "" } },
      ] },
    });
    renderApp();
    await act(async () => {});
    fireEvent.press(await screen.findByTestId("login-trouble"));
    const cn = await screen.findByTestId("help-hall-CN_DIYU");
    expect(within(cn).getByText("第五殿")).toBeTruthy();
    expect(within(cn).getByText("地址 · 幽都正门")).toBeTruthy();
    expect(within(screen.getByTestId("help-hall-EG_DUAT")).getByTestId("help-hall-EG_DUAT-unset")).toBeTruthy();
  });

  it("each question opens its answer, Design's words, and closes again", async () => {
    await openFromLogin();
    for (const id of ["login", "forgot", "phone"] as const) {
      expect(screen.queryByTestId(`help-a-${id}`)).toBeNull();
      fireEvent.press(screen.getByTestId(`help-q-${id}`));
      expect(screen.getByTestId(`help-a-${id}`)).toHaveTextContent(ANSWERS[id]);
    }
    fireEvent.press(screen.getByTestId("help-q-forgot"));
    expect(screen.queryByTestId("help-a-forgot")).toBeNull();
    expect(screen.getByTestId("help-a-login")).toBeTruthy();
  });
});

describe("from settings, signed in", () => {
  async function openFromSettings() {
    secure.set(REFRESH_TOKEN_KEY, "R");
    stubApi({
      "/me/": { status: 200, data: PROFILE },
      "/me/life/": { status: 200, data: life(1) },
      "GET /me/notification-settings/": { status: 200, data: SETTINGS },
      "GET /me/mfa/": { status: 200, data: { enabled: false } },
      "GET /me/sessions/": { status: 200, data: [] },
    });
    renderApp();
    await screen.findByTestId("profile-card");
    fireEvent.press(screen.getByTestId("header-account"));
    await screen.findByTestId("settings");
    await screen.findByTestId("push-toggles");
    await waitFor(() => expect(screen.getByTestId("open-mfa-state")).toBeTruthy());
    fireEvent.press(screen.getByTestId("open-help"));
    await screen.findByTestId("help");
  }

  it("shows all three groups with Design's five questions and answers", async () => {
    await openFromSettings();
    expect(within(screen.getByTestId("help-group-login")).getByText("登录与账号")).toBeTruthy();
    expect(within(screen.getByTestId("help-group-visit")).getByText("到殿须知")).toBeTruthy();
    expect(within(screen.getByTestId("help-group-contact")).getByText("联系")).toBeTruthy();
    for (const id of Object.keys(QUESTIONS) as (keyof typeof QUESTIONS)[]) {
      expect(screen.getByTestId(`help-q-${id}`)).toHaveTextContent(QUESTIONS[id]);
      fireEvent.press(screen.getByTestId(`help-q-${id}`));
      expect(screen.getByTestId(`help-a-${id}`)).toHaveTextContent(ANSWERS[id]);
    }
  });

  it("名词解释: the three appeals told apart, and the words the pages use", async () => {
    await openFromSettings();
    expect(within(screen.getByTestId("help-group-terms")).getByText("名词解释")).toBeTruthy();
    fireEvent.press(screen.getByTestId("help-q-appeals"));
    const a = screen.getByTestId("help-a-appeals");
    for (const name of ["审判申诉", "转生申诉", "冤情申诉"]) expect(a).toHaveTextContent(new RegExp(name));
    for (const id of ["merit", "disposition", "sentence", "cooldown", "residing", "hall"]) expect(screen.getByTestId(`help-q-${id}`)).toBeTruthy();
  });

  it("the sign-in page's version has no 名词解释 either", async () => {
    stubApi({});
    renderApp();
    await act(async () => {});
    fireEvent.press(await screen.findByTestId("login-trouble"));
    await screen.findByTestId("help");
    expect(screen.queryByTestId("help-group-terms")).toBeNull();
  });

  it("ends with 「没找到答案？」 and a bordered 「写信给殿司」 that opens the form", async () => {
    await openFromSettings();
    const block = screen.getByTestId("help-write-block");
    expect(within(block).getByText("没找到答案？")).toBeTruthy();
    const button = within(block).getByTestId("help-write");
    expect(within(button).getByText("写信给殿司")).toBeTruthy();
    expect(screen.queryByText("写给本殿")).toBeNull();
    fireEvent.press(button);
    await screen.findByTestId("feedback");
    expect(screen.getByTestId("feedback-send")).toBeTruthy();
  });
});

describe("第四十批 S-d: no letters here", () => {
  it("says which hall to go to (the hall the soul is in now), with no write button", async () => {
    secure.set(REFRESH_TOKEN_KEY, "R");
    const hall_names = { "zh-Hans": "酆都第十殿", en: "The Tenth Court", egy: "Yanluo Wesekhet" };
    stubApi({
      "/me/": { status: 200, data: { ...PROFILE, tenant: { ...PROFILE.tenant, hall_names } } },
      "/me/life/": { status: 200, data: life(1) },
      "/me/chat/session/": { status: 503, data: { code: "chat_not_configured" } },
      "GET /me/notification-settings/": { status: 200, data: SETTINGS },
      "GET /me/mfa/": { status: 200, data: { enabled: false } },
      "GET /me/sessions/": { status: 200, data: [] },
    });
    renderApp();
    await screen.findByTestId("profile-card");
    fireEvent.press(screen.getByTestId("header-account"));
    await screen.findByTestId("settings");
    fireEvent.press(await screen.findByTestId("open-help"));
    const block = await screen.findByTestId("help-in-person-block");
    expect(within(block).getByText("还是没解决")).toBeTruthy();
    expect(within(block).getByText("请到酆都第十殿,带上交付单")).toBeTruthy();
    expect(within(block).getByText("本殿还没开通书信，问题要到殿里当面办。")).toBeTruthy();
    expect(screen.queryByTestId("help-write")).toBeNull();
  });
});

describe("第四十一批 H-a: the hall's visit lines", () => {
  const open = async (tenant: Record<string, unknown>) => {
    secure.set(REFRESH_TOKEN_KEY, "R");
    stubApi({
      "/me/": { status: 200, data: { ...PROFILE, tenant: { ...PROFILE.tenant, ...tenant } } },
      "/me/life/": { status: 200, data: life(1) },
      "/me/chat/session/": { status: 503, data: { code: "chat_not_configured" } },
      "GET /me/notification-settings/": { status: 200, data: SETTINGS },
      "GET /me/mfa/": { status: 200, data: { enabled: false } },
      "GET /me/sessions/": { status: 200, data: [] },
    });
    renderApp();
    await screen.findByTestId("profile-card");
    fireEvent.press(screen.getByTestId("header-account"));
    await screen.findByTestId("settings");
    fireEvent.press(await screen.findByTestId("open-help"));
    return screen.findByTestId("help-in-person-block");
  };

  it("shows the filled lines under the title and skips the empty ones", async () => {
    const block = await open({ visit: { address: "第十殿正门", hours: "", phone: "010-1234" } });
    expect(within(block).getByText("地址 · 第十殿正门")).toBeTruthy();
    expect(within(block).getByText("电话 · 010-1234")).toBeTruthy();
    expect(within(block).queryByTestId("help-visit-hours")).toBeNull();
  });

  it("draws no lines when the hall filled none", async () => {
    const block = await open({ visit: { address: "", hours: "  ", phone: "" } });
    expect(within(block).queryByTestId("help-visit-address")).toBeNull();
    expect(within(block).queryByTestId("help-visit-hours")).toBeNull();
    expect(within(block).queryByTestId("help-visit-phone")).toBeNull();
    // 说一句没登记,不留一块空白。
    expect(within(block).getByTestId("help-visit-unset")).toHaveTextContent("这个殿还没有登记地址和办理时间。");
  });
});

