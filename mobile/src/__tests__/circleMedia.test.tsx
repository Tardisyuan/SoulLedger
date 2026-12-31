/**
 * 朋友圈帖子图片:动态流里的方格与全屏查看,写帖子时的上传格。
 *
 * 上传走 core 的真客户端(`soulSocialApi.uploadMedia` → `soulHttp`),只换掉网络;
 * 图库(expo-image-picker)换成一个按测试脚本返回的替身 —— 它是系统界面,不是本 App 的代码。
 * 压缩(expo-image-manipulator)是原生模块,也换成替身:它按 uri 报一个解码后的尺寸,记下缩放与保存参数。
 * 每个「能」都配一个「不能」:发出按钮可用的断言旁边,总有一条它在传图 / 失败时不可用。
 */
import { NavigationContainer } from "@react-navigation/native";
import { act, fireEvent, screen, waitFor } from "@testing-library/react-native";
import type { ReactNode } from "react";
import { Image } from "expo-image";
import { AccessibilityInfo, Dimensions, StyleSheet } from "react-native";

import { ToastProvider } from "@soulledger/mobile-ui/src/feedback";
import { installMobilePlatform } from "@soulledger/mobile-ui/src/platform";
import { CircleScreen, ComposePostScreen } from "../screens/circle";
import { gridColumns } from "../screens/circleMedia";
import { themeFor, type ColorScheme } from "@soulledger/mobile-ui/src/theme";
import { ThemeContext } from "@soulledger/mobile-ui/src/ui";
import { renderSoul } from "./harness";
import { heldReply, stubApi } from "./stubApi";

const mockPopTo = jest.fn();
jest.mock("@react-navigation/native", () => ({
  ...jest.requireActual("@react-navigation/native"),
  useNavigation: () => ({ navigate: jest.fn(), popTo: mockPopTo, goBack: jest.fn(), setOptions: jest.fn(), addListener: () => () => {}, dispatch: jest.fn() }),
  useRoute: () => ({ params: undefined }),
  useFocusEffect: () => {},
}));

const mockLaunch = jest.fn();
jest.mock("expo-image-picker", () => ({
  launchImageLibraryAsync: (...args: unknown[]) => mockLaunch(...args),
  UIImagePickerPreferredAssetRepresentationMode: { Compatible: "compatible" },
}));

/** uri → 解码后的 [宽, 高];没写的按 4032×3024(手机横拍原图)。`"broken"` 解不开。 */
const mockDims: Record<string, [number, number] | "broken"> = {};
const mockManip: { resize: unknown[]; save: unknown[] } = { resize: [], save: [] };
jest.mock("expo-image-manipulator", () => {
  const ref = (uri: string, w: number, h: number) => ({
    uri,
    width: w,
    height: h,
    saveAsync: async (opts: unknown) => {
      mockManip.save.push(opts);
      return { uri: `file:///cache/${uri.split("/").pop()}-${w}x${h}.jpg`, width: w, height: h };
    },
  });
  type MockRef = ReturnType<typeof ref>;
  const manipulate = (source: string | MockRef) => {
    const from = typeof source === "string" ? source : source.uri;
    let size: [number, number] | "broken" =
      typeof source === "string" ? (mockDims[from] ?? [4032, 3024]) : [source.width, source.height];
    const ctx = {
      resize: ({ width, height }: { width?: number; height?: number }) => {
        mockManip.resize.push({ width, height });
        if (size !== "broken") {
          const [w, h] = size;
          size = width ? [width, Math.round((h * width) / w)] : [Math.round((w * (height ?? h)) / h), height ?? h];
        }
        return ctx;
      },
      renderAsync: async () => {
        if (size === "broken") throw new Error("cannot decode");
        return ref(from, size[0], size[1]);
      },
    };
    return ctx;
  };
  return { ImageManipulator: { manipulate }, SaveFormat: { JPEG: "jpeg", PNG: "png", WEBP: "webp" } };
});

function wrap(children: ReactNode, scheme?: ColorScheme) {
  const inner = scheme ? <ThemeContext.Provider value={themeFor("CHINESE", scheme)}>{children}</ThemeContext.Provider> : children;
  return renderSoul(
    <ToastProvider>
      <NavigationContainer>{inner}</NavigationContainer>
    </ToastProvider>
  );
}

const ZERO = { LIKE: 0, LOVE: 0, RESPECT: 0, SYMPATHY: 0, ETERNAL_LIGHT: 0 };
const media = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ id: `m${i + 1}`, url: `/api/v1/social-media/m${i + 1}/?t=sig${i + 1}`, width: 1080, height: 1080 }));

function post(over: Record<string, unknown> = {}) {
  return {
    id: "p1",
    author: { user_id: 7, display_name: "沈蘅", avatar: null, is_active: true },
    content: "门里的桂花开了。",
    visibility: "PUBLIC",
    moderation_status: "PUBLISHED",
    comment_count: 0,
    reaction_count: 0,
    reaction_counts: ZERO,
    my_reaction: null,
    media: [],
    is_mine: false,
    create_time: "2026-09-17T08:12:00Z",
    ...over,
  };
}
const page = (results: unknown[]) => ({ status: 200, data: { count: results.length, next: null, previous: null, results } });
const STATUS = { status: 200, data: { user_id: 1, can_write: true, muted_until: null, reports_remaining: 5 } };
const uploaded = (id: string) => ({ status: 201, data: { id, url: `/api/v1/social-media/${id}/?t=x`, width: 64, height: 48, byte_size: 900, content_type: "image/png" } });
/** As expo-image-picker 57 answers: a readable image has `type: "image"` (MediaHandler.handleImage). */
const picked = (n: number) => ({ canceled: false, assets: Array.from({ length: n }, (_, i) => ({ type: "image", uri: `file:///p${i + 1}.jpg`, fileName: `p${i + 1}.jpg`, mimeType: "image/jpeg" })) });
/** An item Android's MediaProvider could not open: returned, but with no type and no file data (MediaHandler.readExtras). */
const stale = (i: number) => ({ type: null, uri: `content://media/picker/0/stale${i}` });

beforeEach(() => {
  installMobilePlatform();
  mockPopTo.mockReset();
  mockLaunch.mockReset();
  for (const k of Object.keys(mockDims)) delete mockDims[k];
  mockManip.resize = [];
  mockManip.save = [];
});

describe("gridColumns", () => {
  it("1 is one large tile; 2–4 are two columns; 5–9 are three", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8, 9].map(gridColumns)).toEqual([1, 2, 2, 2, 3, 3, 3, 3, 3]);
  });
});

describe("feed and viewer", () => {
  /** The props the viewer handed expo-image (the testID lands on its native child, whose props are already converted). */
  const viewerImage = (i: number) => screen.UNSAFE_getAllByType(Image).find((n) => n.props.testID === `media-viewer-image-${i}`)!.props;
  const tileWidth = (id: string) => StyleSheet.flatten(screen.getByTestId(id).props.style).width as number;

  it("draws one square tile per image, in the server's order, from the API host", async () => {
    stubApi({ "/me/social/feed/": page([post({ id: "a", media: media(3) }), post({ id: "b", media: [] })]) });
    wrap(<CircleScreen />);
    await screen.findByTestId("post-a");
    expect(screen.getAllByTestId(/^media-a-tile-\d$/)).toHaveLength(3);
    // 文字帖没有方格 —— 不是一个空的方格。
    expect(screen.queryByTestId("media-b")).toBeNull();
    const style = StyleSheet.flatten(screen.getByTestId("media-a-tile-0").props.style);
    expect(style.width).toBe(style.height);
    expect(style.borderRadius).toBe(0);
    const image = screen.getByTestId("media-a-tile-1").findByType(Image);
    expect(image.props.source.uri).toMatch(/^http:\/\/(localhost|10\.0\.2\.2):8000\/api\/v1\/social-media\/m2\/\?t=sig2$/);
  });

  // expo-image 在 jest 里渲染它自己的真组件(不是替身),所以这里读到的就是交给原生视图的 props。
  it("caches each image by its id, not by the signed address that changes on every refresh", async () => {
    stubApi({ "/me/social/feed/": page([post({ id: "a", media: media(2) })]) });
    wrap(<CircleScreen />);
    await screen.findByTestId("post-a");
    const image = screen.getByTestId("media-a-tile-1").findByType(Image);
    expect(image.props.source.cacheKey).toBe("post-media:m2");
    expect(image.props.cachePolicy).toBe("memory-disk");
    expect(image.props.contentFit).toBe("cover");
    // Absence: the address is not the key (it carries the signature's timestamp).
    expect(image.props.source.cacheKey).not.toContain("?t=");
    // The viewer asks for the same key, so the picture the grid already has opens at once.
    fireEvent.press(screen.getByTestId("media-a-tile-1"));
    await screen.findByTestId("media-viewer-image-1");
    const big = viewerImage(1);
    expect([big.source.cacheKey, big.cachePolicy, big.contentFit]).toEqual(["post-media:m2", "memory-disk", "contain"]);
  });

  it.each([
    [false, 160],
    [true, 0],
  ])("reduce motion %s: images fade in over %i ms", async (reduced, ms) => {
    jest.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(reduced);
    stubApi({ "/me/social/feed/": page([post({ id: "a", media: media(1) })]) });
    wrap(<CircleScreen />);
    await screen.findByTestId("post-a");
    await act(async () => {});
    expect(screen.getByTestId("media-a-tile-0").findByType(Image).props.transition).toBe(ms);
    fireEvent.press(screen.getByTestId("media-a-tile-0"));
    await act(async () => {});
    await screen.findByTestId("media-viewer-image-0");
    expect(viewerImage(0).transition).toBe(ms);
  });

  it("a published post's grid reads its own image count, not the composer's 'out of 9'", async () => {
    stubApi({ "/me/social/feed/": page([post({ id: "a", media: media(1) }), post({ id: "c", media: media(3) })]) });
    wrap(<CircleScreen />);
    await screen.findByTestId("post-a");
    expect(screen.getByTestId("media-a").props.accessibilityLabel).toBe("共 1 张图片");
    expect(screen.getByTestId("media-c").props.accessibilityLabel).toBe("共 3 张图片");
    expect(screen.queryByLabelText(/\/ 9/)).toBeNull();
  });

  it("one image is large; two columns for 2–4; three for 5–9", async () => {
    stubApi({ "/me/social/feed/": page([post({ id: "one", media: media(1) }), post({ id: "four", media: media(4) }), post({ id: "nine", media: media(9) })]) });
    wrap(<CircleScreen />);
    await screen.findByTestId("post-nine");
    const one = tileWidth("media-one-tile-0");
    const four = tileWidth("media-four-tile-0");
    const nine = tileWidth("media-nine-tile-0");
    expect(one).toBeGreaterThan(four);
    expect(four).toBeGreaterThan(nine);
    expect(screen.getAllByTestId(/^media-nine-tile-\d$/)).toHaveLength(9);
  });

  it("a tile opens the full-screen viewer at that image; close puts it away", async () => {
    stubApi({ "/me/social/feed/": page([post({ id: "a", media: media(3) })]) });
    wrap(<CircleScreen />);
    await screen.findByTestId("post-a");
    expect(screen.queryByTestId("media-viewer")).toBeNull();
    fireEvent.press(screen.getByTestId("media-a-tile-1"));
    expect(await screen.findByTestId("media-viewer")).toBeTruthy();
    expect(screen.getByTestId("media-viewer-counter").props.children).toBe("图片 2 / 3");
    // PhotoPager mounts the page in front first, not the whole post (its neighbours come with the list's layout).
    expect(screen.getAllByTestId(/^media-viewer-image-\d$/).map((n) => n.props.testID)).toEqual(["media-viewer-image-1"]);
    expect(screen.getByTestId("media-viewer-pages").props.contentOffset).toEqual({ x: Dimensions.get("window").width, y: 0 });
    const { width: w, height: h } = Dimensions.get("window");
    act(() => {
      fireEvent(screen.getByTestId("media-viewer-pages"), "layout", { nativeEvent: { layout: { x: 0, y: 0, width: w, height: h } } });
      fireEvent(screen.getByTestId("media-viewer-pages"), "contentSizeChange", 3 * w, h);
      fireEvent(screen.getByTestId("media-viewer-pages"), "scroll", {
        nativeEvent: { contentOffset: { x: w, y: 0 }, contentSize: { width: 3 * w, height: h }, layoutMeasurement: { width: w, height: h }, zoomScale: 1 },
        timeStamp: 1,
      });
    });
    // Laid out on the second page: the pages either side are mounted too (windowSize 3).
    await waitFor(() => expect(screen.getAllByTestId(/^media-viewer-image-\d$/).map((n) => n.props.testID).sort()).toEqual(["media-viewer-image-0", "media-viewer-image-1", "media-viewer-image-2"]));
    // 翻到第三张:计数跟着页走。
    fireEvent(screen.getByTestId("media-viewer-pages"), "momentumScrollEnd", { nativeEvent: { contentOffset: { x: 2 * Dimensions.get("window").width, y: 0 } } });
    expect(screen.getByTestId("media-viewer-counter").props.children).toBe("图片 3 / 3");
    // An offset past the last page still counts the last one (this viewer once said 「图片 4 / 3」).
    fireEvent(screen.getByTestId("media-viewer-pages"), "momentumScrollEnd", { nativeEvent: { contentOffset: { x: 3 * Dimensions.get("window").width, y: 0 } } });
    expect(screen.getByTestId("media-viewer-counter").props.children).toBe("图片 3 / 3");
    fireEvent.press(screen.getByTestId("media-viewer-close"));
    await waitFor(() => expect(screen.queryByTestId("media-viewer")).toBeNull());
    // 再打开别的一张,从那一张开始,不是上次停下的地方。
    fireEvent.press(screen.getByTestId("media-a-tile-0"));
    expect((await screen.findByTestId("media-viewer-counter")).props.children).toBe("图片 1 / 3");
  });

  it("an image that will not load (expired link, hidden post) says so instead of a blank square", async () => {
    stubApi({ "/me/social/feed/": page([post({ id: "a", media: media(2) })]) });
    wrap(<CircleScreen />);
    await screen.findByTestId("post-a");
    const image = screen.getByTestId("media-a-tile-0").findByType(Image);
    act(() => image.props.onError({ nativeEvent: { error: "404" } }));
    expect(screen.getByTestId("media-a-tile-0-broken").props.children).toBe("图片加载失败");
    expect(screen.queryByTestId("media-a-tile-1-broken")).toBeNull();
  });

  it.each(["light", "dark"] as const)("%s: tiles take the theme's hairline and ground", async (scheme) => {
    stubApi({ "/me/social/feed/": page([post({ id: "a", media: media(2) })]) });
    wrap(<CircleScreen />, scheme);
    await screen.findByTestId("post-a");
    const t = themeFor("CHINESE", scheme);
    const style = StyleSheet.flatten(screen.getByTestId("media-a-tile-0").props.style);
    expect([style.borderColor, style.backgroundColor, style.borderRadius]).toEqual([t.hair, t.s2, 0]);
  });
});

describe("composer", () => {
  const submit = () => screen.getByTestId("post-submit");
  const disabled = () => submit().props.accessibilityState.disabled;

  async function openWith(routes: Parameters<typeof stubApi>[0]) {
    const calls = stubApi({ "/me/social/status/": STATUS, ...routes });
    wrap(<ComposePostScreen />);
    await waitFor(() => expect(calls.some((c) => c.url === "/me/social/status/")).toBe(true));
    await act(async () => {});
    return calls;
  }
  async function pick(n: number) {
    mockLaunch.mockResolvedValueOnce(picked(n));
    await act(async () => {
      fireEvent.press(screen.getByTestId("media-add"));
    });
  }

  it("uploads each picked image with its progress; the post waits until all are done, then carries them in order", async () => {
    const first = heldReply();
    const second = heldReply();
    const calls = await openWith({
      "POST /me/social/media/": [first.reply, second.reply],
      "POST /me/social/feed/": { status: 201, data: post({ id: "new", is_mine: true }) },
    });
    fireEvent.changeText(screen.getByTestId("post-body"), "桂花");
    await pick(2);
    expect(mockLaunch).toHaveBeenCalledWith(expect.objectContaining({ selectionLimit: 9, allowsMultipleSelection: true, mediaTypes: ["images"] }));
    expect(screen.getByTestId("upload-0-progress").props.children).toBe("上传中 30%");
    expect(screen.getByTestId("upload-1-progress").props.children).toBe("上传中 30%");
    // A file just picked from the library: memory only — the disk cache would copy the album again.
    const local = screen.getByTestId("upload-0").findByType(Image).props;
    expect([local.source.uri, local.cachePolicy, local.contentFit]).toEqual(["file:///p1.jpg", "memory", "cover"]);
    expect(disabled()).toBe(true);
    expect(screen.getByTestId("post-submit-reason").props.children).toBe("图片传完后才能发出");

    await act(async () => first.answer(uploaded("u1")));
    expect(screen.queryByTestId("upload-0-progress")).toBeNull();
    expect(disabled()).toBe(true); // 还有一张在传
    await act(async () => second.answer(uploaded("u2")));
    expect(disabled()).toBe(false);
    expect(screen.queryByTestId("post-submit-reason")).toBeNull();
    expect(screen.getByTestId("media-count").props.children).toBe("图片 2 / 9");

    fireEvent.press(submit());
    await waitFor(() => expect(mockPopTo).toHaveBeenCalled());
    expect(calls.find((c) => c.url === "/me/social/feed/")?.body).toEqual({ content: "桂花", visibility: "TENANT", media: ["u1", "u2"], txn_id: expect.any(String) });
    // 发出去的图属于帖子了:不删。
    expect(calls.filter((c) => c.method === "DELETE")).toEqual([]);
  });

  it.each([
    ["masked", "已发布。部分内容已被替换。"],
    ["hidden", "这条内容没有通过筛查，先隐藏了。殿司会再看一遍，看过后告诉你结果。"],
  ])("the word list's outcome %s is told to the author after posting", async (screening, text) => {
    await openWith({ "POST /me/social/feed/": { status: 201, data: post({ id: "new", is_mine: true, screening }) } });
    fireEvent.changeText(screen.getByTestId("post-body"), "一句");
    fireEvent.press(submit());
    await waitFor(() => expect(screen.getByTestId("toast").props.children).toBe(text));
  });

  it("pending_review is told by the feed banner, not twice; clean says nothing", async () => {
    for (const screening of ["pending_review", "clean"]) {
      await openWith({ "POST /me/social/feed/": { status: 201, data: post({ id: "new", is_mine: true, screening }) } });
      fireEvent.changeText(screen.getByTestId("post-body"), "一句");
      fireEvent.press(submit());
      await waitFor(() => expect(mockPopTo).toHaveBeenCalled());
      expect(screen.queryByTestId("toast")).toBeNull();
      screen.unmount();
      mockPopTo.mockClear();
    }
  });

  it("a failed upload blocks the post until it is retried or removed", async () => {
    const announce = jest.spyOn(AccessibilityInfo, "announceForAccessibility");
    const calls = await openWith({
      "POST /me/social/media/": [{ status: 400, data: { detail: "too big", code: "too_large" } }, uploaded("u2"), uploaded("u3")],
    });
    fireEvent.changeText(screen.getByTestId("post-body"), "两张");
    await pick(1);
    await waitFor(() => expect(screen.getByTestId("upload-0-failed")).toBeTruthy());
    expect(screen.getByTestId("upload-0-failed").props.accessibilityRole).toBe("alert");
    expect(screen.getByTestId("upload-0-failed").props.accessibilityLiveRegion).toBe("polite");
    expect(announce.mock.calls.filter(([s]) => s === "上传失败")).toHaveLength(1);
    expect(disabled()).toBe(true);
    expect(screen.getByTestId("post-submit-reason").props.children).toBe("有图片没传上去：重试或移除");
    expect(await screen.findByText("每张不超过 5 MB")).toBeTruthy(); // 原因:大小

    // 两个键并排:放大的点按区加起来不超过间距,否则后画的「移除」盖住「重试」的右边。
    const retry = screen.getByTestId("upload-0-retry");
    const gap = StyleSheet.flatten(screen.getByTestId("upload-0-actions").props.style).gap;
    expect(retry.props.hitSlop.right + screen.getByTestId("upload-0-remove").props.hitSlop.left).toBeLessThanOrEqual(gap);
    await act(async () => fireEvent.press(retry));
    await waitFor(() => expect(screen.queryByTestId("upload-0-failed")).toBeNull());
    expect(disabled()).toBe(false);
    expect(calls.filter((c) => c.url === "/me/social/media/")).toHaveLength(2);
  });

  it("removing a failed image needs no request; removing an uploaded one deletes it on the server", async () => {
    const calls = await openWith({
      "POST /me/social/media/": [{ status: 400, data: { detail: "x", code: "not_an_image" } }, uploaded("u2")],
      "DELETE /me/social/media/u2/": { status: 204 },
    });
    await pick(2);
    await waitFor(() => expect(screen.getByTestId("upload-0-failed")).toBeTruthy());
    await waitFor(() => expect(screen.queryByTestId("upload-1-progress")).toBeNull());
    await act(async () => fireEvent.press(screen.getByTestId("upload-0-remove")));
    expect(calls.filter((c) => c.method === "DELETE")).toEqual([]);
    expect(screen.getAllByTestId(/^upload-\d$/)).toHaveLength(1);
    await act(async () => fireEvent.press(screen.getByTestId("upload-0-remove")));
    expect(calls.filter((c) => c.method === "DELETE").map((c) => c.url)).toEqual(["/me/social/media/u2/"]);
    expect(screen.queryByTestId("upload-0")).toBeNull();
  });

  it("images alone make a post; with neither text nor images the button stays off", async () => {
    const calls = await openWith({
      "POST /me/social/media/": uploaded("u1"),
      "POST /me/social/feed/": { status: 201, data: post({ id: "new", is_mine: true, content: "" }) },
    });
    expect(disabled()).toBe(true);
    await pick(1);
    await waitFor(() => expect(disabled()).toBe(false));
    fireEvent.press(submit());
    await waitFor(() => expect(mockPopTo).toHaveBeenCalled());
    expect(calls.find((c) => c.url === "/me/social/feed/")?.body).toEqual({ content: "", visibility: "TENANT", media: ["u1"], txn_id: expect.any(String) });
  });

  it("offers only the room left: nine picked, no add tile; the picker is asked for the remainder", async () => {
    await openWith({ "POST /me/social/media/": [uploaded("u1"), uploaded("u2"), uploaded("u3"), uploaded("u4"), uploaded("u5"), uploaded("u6"), uploaded("u7"), uploaded("u8"), uploaded("u9")] });
    await pick(7);
    expect(mockLaunch).toHaveBeenLastCalledWith(expect.objectContaining({ selectionLimit: 9 }));
    await pick(2);
    expect(mockLaunch).toHaveBeenLastCalledWith(expect.objectContaining({ selectionLimit: 2 }));
    await waitFor(() => expect(screen.getAllByTestId(/^upload-\d$/)).toHaveLength(9));
    expect(screen.queryByTestId("media-add")).toBeNull();
  });

  it("no photo access: says so, adds nothing", async () => {
    await openWith({});
    // The code expo-modules-core infers from UserRejectedPermissionsException.
    mockLaunch.mockRejectedValueOnce(Object.assign(new Error("User rejected permissions"), { code: "ERR_USER_REJECTED_PERMISSIONS" }));
    await act(async () => fireEvent.press(screen.getByTestId("media-add")));
    expect(await screen.findByText("需要相册权限才能选图")).toBeTruthy();
    expect(screen.queryByTestId("upload-0")).toBeNull();
  });

  describe("picked images the device cannot open (stale media: 'Picker file open failed')", () => {
    const press = () => act(async () => fireEvent.press(screen.getByTestId("media-add")));

    it("all of them: a notice, nothing added, nothing uploaded", async () => {
      const calls = await openWith({});
      mockLaunch.mockResolvedValueOnce({ canceled: false, assets: [stale(1), stale(2)] });
      await press();
      expect(screen.getByTestId("toast").props.children).toBe("选的图片打不开，没有添加");
      expect(screen.queryByTestId("upload-0")).toBeNull();
      expect(calls.filter((c) => c.url === "/me/social/media/")).toEqual([]);
      expect(screen.getByTestId("media-count").props.children).toBe("图片 0 / 9");
    });

    it("the picker returns nothing, or throws while reading them: the same notice, not the permission one", async () => {
      await openWith({});
      mockLaunch.mockResolvedValueOnce({ canceled: false, assets: [] });
      await press();
      expect(screen.getByTestId("toast").props.children).toBe("选的图片打不开，没有添加");
      mockLaunch.mockRejectedValueOnce(Object.assign(new Error("Failed to read a file"), { code: "ERR_FAILED_TO_READ_FILE" }));
      await press();
      expect(screen.getByTestId("toast").props.children).toBe("选的图片打不开，没有添加");
      expect(screen.queryByText("需要相册权限才能选图")).toBeNull();
      expect(screen.queryByTestId("upload-0")).toBeNull();
    });

    it("some of them: the good ones are added and upload; the notice counts the ones skipped", async () => {
      const calls = await openWith({ "POST /me/social/media/": [uploaded("u1"), uploaded("u2")] });
      const good = picked(2).assets;
      mockLaunch.mockResolvedValueOnce({ canceled: false, assets: [good[0], stale(1), good[1], stale(2), stale(3)] });
      await press();
      expect(screen.getByTestId("toast").props.children).toBe("有 3 张图片打不开，已跳过");
      await waitFor(() => expect(screen.queryByTestId("upload-1-progress")).toBeNull());
      expect(screen.getAllByTestId(/^upload-\d$/)).toHaveLength(2);
      expect(screen.getByTestId("upload-1").findByType(Image).props.source.uri).toBe("file:///p2.jpg");
      expect(calls.filter((c) => c.url === "/me/social/media/")).toHaveLength(2);
    });

    it("closing the picker says nothing and adds nothing", async () => {
      await openWith({});
      mockLaunch.mockResolvedValueOnce({ canceled: true, assets: null });
      await press();
      expect(screen.queryByTestId("toast")).toBeNull();
      expect(screen.queryByTestId("upload-0")).toBeNull();
    });
  });

  /**
   * What each upload appended as its `file` part. The app runs React Native's FormData, which sends
   * `{uri, name, type}` as a file; jest's FormData would stringify it, so the append itself is recorded.
   */
  let appended: unknown[] = [];
  beforeEach(() => {
    appended = [];
    const original = FormData.prototype.append;
    jest.spyOn(FormData.prototype, "append").mockImplementation(function (this: FormData, key: string, value: unknown) {
      if (key === "file") appended.push(value);
      return (original as (_k: string, _v: unknown) => void).call(this, key, value);
    });
  });
  afterEach(() => jest.restoreAllMocks());

  it("compresses before uploading: the long edge goes to 2048, re-encoded as JPEG 0.85", async () => {
    mockDims["file:///p1.jpg"] = [3024, 4032]; // portrait: the long edge is the height
    mockDims["file:///p2.jpg"] = [4032, 3024];
    const calls = await openWith({ "POST /me/social/media/": [uploaded("u1"), uploaded("u2")] });
    await pick(2);
    await waitFor(() => expect(calls.filter((c) => c.url === "/me/social/media/")).toHaveLength(2));
    expect(mockManip.resize).toEqual([{ width: undefined, height: 2048 }, { width: 2048, height: undefined }]);
    expect(mockManip.save).toEqual([{ format: "jpeg", compress: 0.85 }, { format: "jpeg", compress: 0.85 }]);
    const parts = appended;
    expect(parts).toEqual([
      { uri: "file:///cache/p1.jpg-1536x2048.jpg", name: "p1.jpg", type: "image/jpeg" },
      { uri: "file:///cache/p2.jpg-2048x1536.jpg", name: "p2.jpg", type: "image/jpeg" },
    ]);
    // Absence: the original file never goes up.
    expect(JSON.stringify(parts)).not.toContain('"file:///p1.jpg"');
  });

  it("a picture already within 2048 is not scaled, only re-encoded; a PNG comes out as JPEG", async () => {
    mockDims["file:///p1.jpg"] = [2048, 1000];
    const calls = await openWith({ "POST /me/social/media/": uploaded("u1") });
    mockLaunch.mockResolvedValueOnce({ canceled: false, assets: [{ type: "image", uri: "file:///p1.jpg", fileName: "shot.png", mimeType: "image/png" }] });
    await act(async () => fireEvent.press(screen.getByTestId("media-add")));
    await waitFor(() => expect(calls.some((c) => c.url === "/me/social/media/")).toBe(true));
    expect(mockManip.resize).toEqual([]);
    expect(appended).toEqual([{
      uri: "file:///cache/p1.jpg-2048x1000.jpg",
      name: "shot.jpg",
      type: "image/jpeg",
    }]);
  });

  it("an image the manipulator cannot decode goes up as picked; the server still decides", async () => {
    mockDims["file:///p1.jpg"] = "broken";
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    await openWith({ "POST /me/social/media/": uploaded("u1") });
    await pick(1);
    await waitFor(() => expect(disabled()).toBe(false));
    expect(appended).toEqual([{
      uri: "file:///p1.jpg",
      name: "p1.jpg",
      type: "image/jpeg",
    }]);
    // …and the failure is not swallowed silently: a dev build says why.
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("compressForUpload"), expect.objectContaining({ message: "cannot decode" }));
  });

  it("leaving without posting deletes what was uploaded", async () => {
    const calls = await openWith({
      "POST /me/social/media/": uploaded("u1"),
      "DELETE /me/social/media/u1/": { status: 204 },
    });
    await pick(1);
    await waitFor(() => expect(disabled()).toBe(false));
    await act(async () => screen.unmount());
    await waitFor(() => expect(calls.filter((c) => c.method === "DELETE").map((c) => c.url)).toEqual(["/me/social/media/u1/"]));
  });
});
