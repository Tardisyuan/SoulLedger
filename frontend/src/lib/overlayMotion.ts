/**
 * Enter and exit for an overlay its parent mounts already open and unmounts to close
 * (`{x && <SomeDialog onClose={() => setX(null)} />}`, about fifty call sites).
 *
 * Base UI plays `data-starting-style` / `data-ending-style` only when `open` changes while the dialog stays mounted.
 * Mounted open, it starts settled; unmounted, it is simply gone. So those overlays popped in and out (2027-01-02:
 * opacity 1 on the first frame, no frame of an exit).
 *
 * Passed as the `ref` of a Backdrop or Popup. It sets the same two attributes, so the classes that already describe
 * the motion, and the reduced-motion rules, apply as they are:
 *  - attached without `data-starting-style`: set it, let the browser record that style, take it off;
 *  - detached without having closed: an inert copy plays the exit and removes itself. A copy, because React owns the
 *    real node and is taking it away; nothing in it can be pressed or focused, or read by a screen reader.
 */
export function overlayMotion(el: HTMLElement | null): void | (() => void) {
  // jsdom has no animations: overlays there come and go at once, as before.
  if (!el || typeof el.getAnimations !== "function") return;
  const opener = document.activeElement;
  if (!el.hasAttribute("data-starting-style")) {
    // No transition on the way TO the start: the node may already have been drawn at rest (autofocus measures it).
    el.style.transition = "none";
    el.setAttribute("data-starting-style", "");
    // In a frame, not here: the portal that holds it may not be in the document yet, and a detached node has no style.
    requestAnimationFrame(() => {
      void getComputedStyle(el).opacity;
      el.style.transition = "";
      el.removeAttribute("data-starting-style");
    });
  }
  return () => {
    if (el.hasAttribute("data-closed") || el.hasAttribute("data-ending-style")) return;
    const copy = inertCopy(el);
    // A Popup is centred by its Viewport; one that is itself `fixed` (drawer, backdrop) needs no parent.
    const frame = getComputedStyle(el).position === "fixed" ? null : (el.parentElement?.cloneNode(false) as HTMLElement | undefined);
    const root = frame ?? copy;
    frame?.append(copy);
    root.inert = true;
    root.setAttribute("aria-hidden", "true");
    root.style.pointerEvents = "none";
    const scrolled = [el, ...el.querySelectorAll<HTMLElement>("*")].map((n) => n.scrollTop);
    queueMicrotask(() => {
      if (el.isConnected) return; // StrictMode's extra detach, or a ref that only moved
      // Unmounted with its dialog, Base UI does not hand focus back either: the keyboard would restart at the page top.
      if (document.activeElement === document.body && opener instanceof HTMLElement) opener.focus({ preventScroll: true });
      document.body.append(root);
      [copy, ...copy.querySelectorAll<HTMLElement>("*")].forEach((n, i) => {
        if (scrolled[i]) n.scrollTop = scrolled[i];
      });
      void getComputedStyle(copy).opacity;
      copy.setAttribute("data-ending-style", "");
      void Promise.allSettled(copy.getAnimations().map((a) => a.finished)).then(() => root.remove());
    });
  };
}

function inertCopy(el: HTMLElement): HTMLElement {
  const copy = el.cloneNode(true) as HTMLElement;
  // `cloneNode` carries what was typed into an input or textarea, but not what was picked in a select.
  const picked = el.querySelectorAll("select");
  copy.querySelectorAll("select").forEach((s, i) => void (s.selectedIndex = picked[i].selectedIndex));
  for (const n of [copy, ...copy.querySelectorAll("*")]) {
    // Labels, radio groups and tests find the live overlay by these, never its copy.
    for (const a of ["id", "name", "role", "data-testid"]) n.removeAttribute(a);
  }
  return copy;
}
