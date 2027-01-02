/**
 * The app lock over native Modals. An RN `Modal` is a window of its own, above everything the app draws, the lock's
 * cover included: a photo or the 问一问 drawer left open stayed readable while the app was 「已锁定」, and a link opened
 * one on top of the lock (security review 2027-01-02). So the page `LockView` shows is also drawn inside each Modal,
 * last. Every Modal of both apps is this one: eslint refuses `Modal` from react-native anywhere else.
 */
import { useSyncExternalStore, type ReactNode } from "react";
// eslint-disable-next-line no-restricted-imports -- the one place
import { Modal, type ModalProps } from "react-native";

let page: ReactNode = null;
const heard = new Set<() => void>();

/** What is up over the app right now (`LockView` only), or null. */
export function setLockPage(next: ReactNode): void {
  page = next;
  heard.forEach((fn) => fn());
}

const subscribe = (fn: () => void) => {
  heard.add(fn);
  return () => void heard.delete(fn);
};

export function LockableModal({ children, onRequestClose, ...rest }: ModalProps) {
  const lock = useSyncExternalStore(subscribe, () => page);
  return (
    // Android's back key goes to the Modal's window: under the lock it must not close what the officer or soul cannot see.
    <Modal {...rest} onRequestClose={(e) => (lock ? undefined : onRequestClose?.(e))}>
      {children}
      {lock}
    </Modal>
  );
}
