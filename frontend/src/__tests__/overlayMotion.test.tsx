/**
 * An overlay its parent mounts already open and unmounts to close still enters and exits (2027-01-02). jsdom has no
 * animations, so `getAnimations` is supplied here; the fade itself was measured in a browser.
 */
import { act, render, screen } from "@testing-library/react";
import { BaseModal, ConfirmDialog } from "@/src/components/ui/Modal";
import { Drawer } from "@/src/components/ui/Drawer";
import { overlayMotion } from "@/src/lib/overlayMotion";

jest.mock("@/src/contexts/I18nContext", () => ({ useI18n: () => ({ t: (k: string) => k }) }));

let finish: () => void;
beforeEach(() => {
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  HTMLElement.prototype.getAnimations = () => [{ finished } as unknown as Animation];
});
afterEach(() => {
  delete (HTMLElement.prototype as Partial<HTMLElement>).getAnimations;
  document.body.replaceChildren();
});

const copies = () => [...document.querySelectorAll<HTMLElement>("body > [aria-hidden=true][inert], body > [aria-hidden=true]")].filter((n) => n.querySelector("[data-ending-style]") || n.hasAttribute("data-ending-style"));
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 40)); });

it.each([
  ["BaseModal", <BaseModal key="m" isOpen title="T" onClose={() => {}}><input defaultValue="x" id="f" /></BaseModal>],
  ["ConfirmDialog", <ConfirmDialog key="c" isOpen title="T" message="m" onConfirm={() => {}} onCancel={() => {}} />],
  ["Drawer", <Drawer key="d" isOpen title="T" onClose={() => {}}>body</Drawer>],
])("%s: unmounted while open, an inert copy plays the exit and then goes", async (_name, overlay) => {
  const view = render(overlay);
  await settle();
  expect(document.querySelectorAll("[data-starting-style]")).toHaveLength(0); // the entrance was let go
  view.rerender(<></>);
  await settle();
  expect(copies()).toHaveLength(2); // the scrim and the panel
  expect(screen.queryByRole("dialog") ?? screen.queryByRole("alertdialog")).toBeNull();
  for (const c of copies()) {
    expect(c.style.pointerEvents).toBe("none");
    expect(c.querySelectorAll("[id], [name], [role], [data-testid]")).toHaveLength(0);
  }
  finish();
  await settle();
  expect(copies()).toHaveLength(0);
});

it("starts from data-starting-style, with no transition on the way there", async () => {
  const el = document.body.appendChild(document.createElement("div"));
  overlayMotion(el);
  expect([el.hasAttribute("data-starting-style"), el.style.transition]).toEqual([true, "none"]);
  await settle();
  expect([el.hasAttribute("data-starting-style"), el.style.transition]).toEqual([false, ""]);
});

it("leaves alone an overlay Base UI has already closed", async () => {
  const el = document.body.appendChild(document.createElement("div"));
  const leave = overlayMotion(el) as () => void;
  el.setAttribute("data-closed", "");
  leave();
  el.remove();
  await settle();
  expect(copies()).toHaveLength(0);
});

it("gives the keyboard back to what opened it", async () => {
  const Page = ({ open }: { open: boolean }) => (
    <><button type="button">open</button>{open && <BaseModal isOpen title="T" onClose={() => {}}><input /></BaseModal>}</>
  );
  const view = render(<Page open={false} />);
  screen.getByRole("button", { name: "open" }).focus();
  view.rerender(<Page open />);
  await settle();
  view.rerender(<Page open={false} />);
  await settle();
  expect(screen.getByRole("button", { name: "open" })).toHaveFocus();
});
