import type { ReactNode } from "react";
import Link from "next/link";

const BACK_LINK =
  "-my-3 inline-flex min-h-(--control-h-sm) items-center gap-1 text-sm text-[oklch(var(--color-ink-muted))] underline-offset-2 transition-colors hover:text-[oklch(var(--color-ink))] hover:underline";

/**
 * `PageShell` 的 `backLink` 槽里唯一的写法:← + 去处,墨色二档,点击区 44(负边距收回多出的高度,不撑高页头)。箭头在这里画,文案里不带。
 * 有固定去处给 `href`;退一步(`router.back()`)给 `onClick`,那是控件不是链接。
 */
export function BackLink({ children, ...to }: { children: ReactNode } & ({ href: string } | { onClick: () => void })) {
  const body = (
    <>
      <span aria-hidden="true">←</span>
      {children}
    </>
  );
  return "href" in to ? (
    <Link href={to.href} className={BACK_LINK}>{body}</Link>
  ) : (
    <button type="button" onClick={to.onClick} className={BACK_LINK}>{body}</button>
  );
}
