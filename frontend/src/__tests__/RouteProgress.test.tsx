/**
 * 路由进度条(审计 2026-11-26 B1):等 150 ms 才亮,新页面在那之前到了就不亮;不离开当前页的导航
 * (同址、只换 hash)不点亮 —— 只有「路径或查询变了」那一处会把它收掉,点亮了就一直挂着;
 * 只换查询的 replace(筛选、案卷台 J / K)也不点亮。
 */
import { render } from "@testing-library/react";
import NProgress from "nprogress";
import { NAVIGATION_START } from "@/src/lib/navigationStart";
import { RouteProgress, ROUTE_PROGRESS_DELAY_MS } from "@/src/components/layout/RouteProgress";

let pathname = "/souls";
let search = "";
jest.mock("next/navigation", () => ({
  usePathname: () => pathname,
  useSearchParams: () => new URLSearchParams(search),
}));

/** What `instrumentation-client.ts` sends when Next starts a navigation; the address has not changed yet. */
const navigate = (href: string, type = "push") => window.dispatchEvent(new CustomEvent(NAVIGATION_START, { detail: { href, type } }));
/** The new page is on screen. */
const land = (path: string) => { window.history.replaceState(null, "", path); pathname = path; };

let start: jest.SpyInstance;
let done: jest.SpyInstance;

beforeEach(() => {
  jest.useFakeTimers();
  window.history.replaceState(null, "", "/souls");
  pathname = "/souls";
  search = "";
  start = jest.spyOn(NProgress, "start").mockImplementation(() => NProgress);
  done = jest.spyOn(NProgress, "done").mockImplementation(() => NProgress);
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

it("waits out the delay before showing, and never shows if the route lands first", () => {
  const view = render(<RouteProgress />);
  navigate("/souls/42");
  jest.advanceTimersByTime(ROUTE_PROGRESS_DELAY_MS - 1);
  expect(start).not.toHaveBeenCalled();

  // The route is on screen within the delay: the bar never lit.
  land("/souls/42");
  view.rerender(<RouteProgress />);
  jest.advanceTimersByTime(ROUTE_PROGRESS_DELAY_MS * 4);
  expect(start).not.toHaveBeenCalled();
});

it("shows for a navigation slower than the delay, and the new route ends it", () => {
  const view = render(<RouteProgress />);
  done.mockClear();
  navigate("/souls/42");
  jest.advanceTimersByTime(ROUTE_PROGRESS_DELAY_MS);
  expect(start).toHaveBeenCalledTimes(1);

  land("/souls/42");
  view.rerender(<RouteProgress />);
  expect(done).toHaveBeenCalled();
});

it.each([
  ["same-address push", "/souls", "push"],
  ["hash-only push", "/souls#notifications", "push"],
  ["query-only replace (a filter, J / K)", "/souls?case=7", "replace"],
  ["back over an in-page anchor", "/souls#notifications", "traverse"],
])("does not light for a %s", (_name, href, type) => {
  render(<RouteProgress />);
  navigate(href, type);
  jest.advanceTimersByTime(ROUTE_PROGRESS_DELAY_MS * 4);
  expect(start).not.toHaveBeenCalled();
});

it("turning back to the page on screen while another is on its way puts the bar out", () => {
  render(<RouteProgress />);
  navigate("/desk");
  jest.advanceTimersByTime(ROUTE_PROGRESS_DELAY_MS);
  expect(start).toHaveBeenCalledTimes(1);
  done.mockClear();
  navigate("/souls");
  expect(done).toHaveBeenCalled();
});

it("Next's navigation-start hook is what sends it", async () => {
  const { onRouterTransitionStart } = await import("../../instrumentation-client");
  render(<RouteProgress />);
  onRouterTransitionStart("/desk", "push");
  jest.advanceTimersByTime(ROUTE_PROGRESS_DELAY_MS);
  expect(start).toHaveBeenCalledTimes(1);
});
