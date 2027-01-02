import type { Metadata, Viewport } from "next";
import { cookies, headers } from "next/headers";
import dynamic from "next/dynamic";
// CJK:外壳字(导航、落地页、案卷台、门名)一个子集文件,在关键 CSS 里并 preload;
// 其余汉字的 202 条 fontsource 分片由 FontShards 在首帧之后挂上(不再阻塞首帧,fe-perf P3)。
// 见 app/fonts.ts 顶部与 scripts/gen-font-subsets.mjs。fontShellSubset.test.ts 守着这里不再同步 import 分片。
import "./fonts-shell.css";
import "./globals.css";
import "./print.css";
import "./print-slip-ink.css";
import "./verdict-doc.css";
import { fontVariables } from "./fonts";
import { plaqueFontVariables } from "@/src/components/plaque/fonts";
import { FontShards } from "./FontShards";
import { ToastProvider } from "@/src/contexts/ToastContext";
import { I18nProvider } from "@/src/contexts/I18nContext";
import { BCP47_FOR_LOCALE, isLocale, LOCALE_COOKIE } from "@soulledger/core/config/locale";
import { ThemeProvider } from "@/src/contexts/ThemeContext";
import { TenantProvider } from "@/src/contexts/TenantContext";
import { WebSocketProvider } from "@/src/contexts/WebSocketContext";
import { QueryProvider } from "@/src/components/providers/QueryProvider";
import { PlatformProvider } from "@/src/components/providers/PlatformProvider";
import { Suspense } from "react";
import { MarkMotion } from "@/src/components/layout/MarkMotion";
import { RouteProgress } from "@/src/components/layout/RouteProgress";
import { AppLayoutWrapper } from "@/src/components/layout/AppLayoutWrapper";

/** 没有这个,真机上整个应用按约 980px 的默认布局视口渲染,再整体缩小塞进屏幕
 * —— 字号全部缩水、点击目标低于可用下限,而在桌面浏览器里一切正常,所以它一直
 * 没被发现。
 *
 * 实测(2026-08-28,Playwright `devices["Pixel 5"]`,设备宽 393):加这段之前
 * `window.innerWidth` 报 **738**;Pixel 5 的 393 与它对不上,差的就是这一段。
 * mobile-chrome 上那三条长期失败的 E2E 也源于此 —— 布局视口与设备视口不一致时,
 * 点击坐标映射会和实际绘制位置错开。
 *
 * `initialScale: 1` 与 `width: "device-width"` 必须成对:只给宽度,iOS Safari 在
 * 横竖屏切换后仍会自己缩放。刻意**不**设 `maximumScale` 或 `userScalable: false`
 * —— 禁用缩放是无障碍倒退,而这份配置本来就是为修无障碍缺陷而加的。 */
const DemoTour = process.env.NEXT_PUBLIC_DEMO_MODE === "1" ? dynamic(() => import("@/demo/DemoTour")) : null;
const DemoBanner = process.env.NEXT_PUBLIC_DEMO_MODE === "1" ? dynamic(() => import("@/demo/DemoBanner")) : null;

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  // 让页面画到屏幕边缘,`env(safe-area-inset-bottom)` 才非零(WebKit);门栏用 `--safe-b` 垫开 Home 指示条(globals.css)。
  viewportFit: "cover",
  // 浏览器 UI(地址栏、状态栏)取画布色,两主题各一条(设计参照 2026-11-15 §9)。meta 里读不到 CSS 变量,所以写真值:
  // = --color-canvas 的深 / 浅两档(ledgerPaletteContract 对账)。按系统偏好选;站内手动切主题不改它(meta 只认 media query)。
  themeColor: [
    { media: "(prefers-color-scheme: dark)", color: "rgb(17, 17, 19)" },
    { media: "(prefers-color-scheme: light)", color: "rgb(248, 248, 246)" },
  ],
};

/** One neutral English title and description, for the tab and for link previews alike (user decision 2026-11-14):
 *  the page itself still follows the visitor's language (proxy.ts). */
const TITLE = "SoulLedger – Multi-tenant case management and approval workflow demo";
const DESCRIPTION =
  "Multi-tenant case management with configurable approval workflows, role-based access and real-time events. Django + Next.js + Expo.";

export const metadata: Metadata =
  process.env.NEXT_PUBLIC_DEMO_MODE === "1"
    ? {
        // The demo's link is the one that gets passed around, so it is the one that needs a preview.
        metadataBase: new URL("https://soulledger.tardisyuan.ltd"),
        title: TITLE,
        description: DESCRIPTION,
        openGraph: {
          type: "website",
          siteName: "SoulLedger",
          url: "/",
          title: TITLE,
          description: DESCRIPTION,
          images: [{ url: "/og-image.png", width: 1200, height: 630, alt: TITLE }],
        },
        twitter: { card: "summary_large_image", title: TITLE, description: DESCRIPTION, images: ["/og-image.png"] },
      }
    : { title: "SoulLedger", description: DESCRIPTION };

/** 首帧就把主题类写到 `<html>` 上,在 React 接管之前。
 *
 * `ThemeProvider` 在 mount 后会同步 classList,所以偏好 light 的用户**最终**看到
 * 的是对的 —— 但在那之前会先闪一帧深色。这段脚本是标准的 anti-FOUC 做法:它是
 * blocking 的,在 HTML 解析阶段就跑完,所以没有任何一帧是错的。
 *
 * 之所以不能靠服务端渲染解决:主题存在 localStorage 里,服务端读不到。语言存在
 * cookie 里,所以语言可以在服务端定(见下),主题不行。
 *
 * try/catch 不是装饰:localStorage 在隐私模式、或站点数据被禁用时会直接抛异常,
 * 而这段脚本一旦抛出就会中断解析。没存过选择就跟随系统(规范 v2);读不到系统偏好
 * 时是 dark,与 ThemeProvider 的退路一致。 */
const THEME_BOOTSTRAP = `(function(){var r=document.documentElement,t=null;try{t=localStorage.getItem("soulledger_theme");}catch(e){}var d=t==="dark"||(t!=="light"&&!(window.matchMedia&&window.matchMedia("(prefers-color-scheme: light)").matches));r.classList.toggle("dark",d);r.classList.toggle("light",!d);})();`;

export default async function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  // `<html lang>` 必须在服务端定下来。此前它是硬编码的 `zh-Hans`,而 locale 只活在
  // 客户端 state 里,两者从未同步 —— 用户切到 en 之后 lang **永久**停在 zh-Hans,
  // 读屏软件会用中文发音去念英文,`:lang()` 选择器和浏览器翻译提示也全错,而且不会
  // 自愈。这与主题不同:主题错的是首帧,语言错的是全程。
  //
  // 代价:读 cookie 让整棵树退出静态渲染。这里本来就不是静态的 —— proxy.ts
  // 每个请求都在读写同一个 cookie,且全站页面都要认证。
  const cookieLocale = (await cookies()).get(LOCALE_COOKIE)?.value;
  const locale = isLocale(cookieLocale) ? cookieLocale : undefined;
  // CSP nonce minted per request by proxy.ts. The CSP has no 'unsafe-inline'
  // in script-src, so THEME_BOOTSTRAP runs only because it carries this.
  // Next stamps its own scripts from the same request header by itself.
  const nonce = (await headers()).get("x-nonce") ?? undefined;

  return (
    // suppressHydrationWarning 只作用于这一个元素的属性,是 anti-FOUC 脚本的必要配套:
    // THEME_BOOTSTRAP 在 React 注水之前就往 className 里加了 dark 或 light,于是客户端
    // 首次读到的 className 必然与服务端渲染的那份不同 —— React 会报 hydration mismatch。
    // 服务端读不到 localStorage,所以这个差异无法消除,只能声明它是预期的。
    // 实测过:不加这一行,首页在 dev overlay 里稳定报一条 "1 Issue"。
    <html
      lang={locale ? BCP47_FOR_LOCALE[locale] : BCP47_FOR_LOCALE["zh-Hans"]}
      className={`${fontVariables} ${plaqueFontVariables}`}
      suppressHydrationWarning
    >
      <head>
        <script nonce={nonce} dangerouslySetInnerHTML={{ __html: THEME_BOOTSTRAP }} />
        {/* 只在中文界面预取:英文界面一个汉字都不画,unicode-range 本来就不会下载它,预取会白下约 300 KB。 */}
        {(locale ?? "zh-Hans") === "zh-Hans" && (
          <link rel="preload" href="/fonts/shell-sans.woff2" as="font" type="font/woff2" crossOrigin="anonymous" />
        )}
      </head>
      <body className="antialiased min-h-screen">
        <FontShards />
        <PlatformProvider />
        <QueryProvider>
          <I18nProvider initialLocale={locale}>
            {DemoBanner && <DemoBanner />}
            <ThemeProvider>
              <TenantProvider>
                {/* ONE realtime provider. `SocialEventBusProvider` used to sit
                    inside this one, holding a second `SocialWSClient` to the
                    same `/ws/notifications/` endpoint and routing every push
                    through the same event registry — two toasts and two
                    refetches per event. It had no consumer; it is deleted, and
                    `oneRealtimeSocketPerSession.test.ts` pins the count. */}
                <WebSocketProvider>
                  <ToastProvider>
                    {/* useSearchParams needs a Suspense boundary or the whole
                        tree opts out of static rendering. */}
                    <Suspense fallback={null}>
                      <RouteProgress />
                      <MarkMotion />
                    </Suspense>
                    {DemoTour && <DemoTour />}
                    <AppLayoutWrapper>
                      {children}
                    </AppLayoutWrapper>
                  </ToastProvider>
                </WebSocketProvider>
              </TenantProvider>
            </ThemeProvider>
          </I18nProvider>
        </QueryProvider>
      </body>
    </html>
  );
}
