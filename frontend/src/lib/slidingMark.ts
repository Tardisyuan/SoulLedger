/**
 * The mark of the current tab / segment / door slides from the old one to the new one, and what it switches follows in
 * from the same side (2027-01-02: every strip in the app moved its underline in one frame).
 *
 * The mark is the `::after` of the selected element: a strip gives each item the class `tab-mark` and draws the selected state
 * there. Nothing is measured at rest and no call site keeps state; a change of selection is read off the ARIA
 * attribute the strip already has to set.
 */
import { MOTION_DURATIONS, MOTION_EASINGS, prefersReducedMotion } from "@/lib/motion";

const STATES = ["aria-current", "aria-selected", "aria-pressed", "aria-checked"] as const;
const isOn = (el: Element) => STATES.some((a) => el.hasAttribute(a) && el.getAttribute(a) !== "false");
const wasOn = (r: MutationRecord) => r.oldValue !== null && r.oldValue !== "false";
const stripOf = (el: Element) => el.closest("[data-marks]") ?? el.parentElement;
const itemsOf = (strip: Element) => Array.from(strip.querySelectorAll<HTMLElement>(".tab-mark"));
const timing = (tier: "fast" | "base", ease: keyof typeof MOTION_EASINGS) => ({
  duration: MOTION_DURATIONS[tier] * 1000,
  easing: `cubic-bezier(${MOTION_EASINGS[ease].join(", ")})`,
});
const canMove = () => typeof Element.prototype.animate === "function" && !prefersReducedMotion();

/** Slides the mark of `to` out of where `from` is. Returns which way it went: 1 right / down, -1 left / up, 0 not at all. */
export function slideMark(from: HTMLElement, to: HTMLElement): -1 | 0 | 1 {
  const a = from.getBoundingClientRect();
  const b = to.getBoundingClientRect();
  if (!a.width || !b.width || !canMove()) return 0;
  const dx = a.left - b.left;
  const dy = a.top - b.top;
  to.animate(
    [
      { transform: `translate(${dx}px, ${dy}px) scale(${a.width / b.width}, ${a.height / b.height})`, transformOrigin: "0 0" },
      { transform: "none", transformOrigin: "0 0" },
    ],
    { ...timing("base", "standard"), pseudoElement: "::after" },
  );
  return dx + dy > 0 ? -1 : 1;
}

/** What an in-page strip switches: the page body when the strip is the page's own, else, for `data-marks="panel"`, the block after it. */
function panelOf(strip: Element): Element | null {
  const own = strip.closest("[data-page-shell-tabs]");
  if (own) return own.parentElement?.querySelector("[data-page-shell-body]") ?? null;
  return strip.getAttribute("data-marks") === "panel" ? strip.nextElementSibling : null;
}

export function enterFrom(panel: Element | null, side: -1 | 0 | 1) {
  if (!panel || !side || !canMove()) return;
  panel.animate([{ opacity: 0, transform: `translateX(${side * 16}px)` }, { opacity: 1, transform: "none" }], timing("base", "enter"));
}

/** Strips that stay mounted: the ARIA state moves from one item to another. Rows that are replaced fade in. */
export function watchMarks(root: HTMLElement): () => void {
  const seen = new MutationObserver((records) => {
    const bodies = new Map<HTMLElement, number>();
    const changed = new Map<HTMLElement, boolean>();
    for (const r of records) {
      const el = r.target as HTMLElement;
      if (r.type === "childList") {
        if (/^(TBODY|UL|OL)$/.test(el.nodeName) && el.closest("main")) bodies.set(el, (bodies.get(el) ?? 0) + r.addedNodes.length);
      } else if (el.classList.contains("tab-mark") && !changed.has(el)) changed.set(el, wasOn(r));
    }
    for (const [to, before] of changed) {
      if (before || !isOn(to)) continue;
      const strip = stripOf(to);
      const from = [...changed].find(([el, was]) => was && el !== to && !isOn(el) && stripOf(el) === strip)?.[0];
      if (!strip || !from) continue;
      const side = slideMark(from, to);
      // A link's page brings its own entrance (`app/template.tsx`).
      if (to.nodeName !== "A") enterFrom(panelOf(strip), side);
    }
    // Another page, order or filter of the same table or list. One or two rows coming in have their own notice (`row-enter`).
    for (const [body, added] of bodies) {
      if (added < 3 || added * 2 < body.childElementCount || !canMove()) continue;
      body.animate([{ opacity: 0 }, { opacity: 1 }], timing("fast", "enter"));
    }
  });
  seen.observe(root, { subtree: true, childList: true, attributes: true, attributeOldValue: true, attributeFilter: [...STATES] });
  return () => seen.disconnect();
}

const pathOf = (a: Element) => new URL((a as HTMLAnchorElement).href, location.href).pathname;

/**
 * As a navigation starts: the new page comes in from the side its tab is on. `held` is a strip that the next page draws
 * too (审计's tabs): the head stays still, and only what is under it moves. Anything else rises 8px as before.
 */
export function aimEntrance(href: string) {
  const target = new URL(href, location.href).pathname;
  let aim = "";
  for (const link of document.querySelectorAll<HTMLElement>("a.tab-mark")) {
    if (pathOf(link) !== target || isOn(link)) continue;
    const strip = stripOf(link);
    const items = strip ? itemsOf(strip) : [];
    const at = items.findIndex(isOn);
    if (!strip || at < 0) continue;
    if (strip.closest("[data-page-shell-tabs]")) aim = "held";
    else if (!strip.hasAttribute("data-marks-down")) aim = items.indexOf(link) > at ? "next" : "prev";
    if (aim) break;
  }
  if (aim) document.documentElement.dataset.enter = aim;
  else delete document.documentElement.dataset.enter;
}

/**
 * After a move along the door's tabs, once the new page is drawn: its head band is the same band, so it stays, and the
 * title and what is under the head come in from the side. (Fading the whole page blacked the band out for a frame.)
 * A page without a shell takes the whole-page entrance in `app/template.tsx`, from the same side.
 */
export function pageArrived() {
  const aim = document.documentElement.dataset.enter;
  const shell = document.querySelector("[data-page-enter-clip] [data-page-shell]");
  if (!shell || (aim !== "next" && aim !== "prev")) return;
  const side = aim === "next" ? 1 : -1;
  enterFrom(shell.querySelector("h1"), side);
  for (const part of shell.querySelectorAll(":scope > :is([data-page-shell-tabs], [data-page-shell-filters], [data-page-shell-body], [data-page-shell-pagination])")) enterFrom(part, side);
}

/** Strips a page brings with it are new nodes after the navigation: the old item is the link to the page just left. */
export function markArrived(previous: string) {
  for (const to of document.querySelectorAll<HTMLElement>("[data-page-shell-tabs] a.tab-mark")) {
    if (!isOn(to)) continue;
    const strip = stripOf(to);
    const from = strip && itemsOf(strip).find((el) => el !== to && el.nodeName === "A" && pathOf(el) === previous);
    if (from) enterFrom(panelOf(strip), slideMark(from, to));
  }
}
