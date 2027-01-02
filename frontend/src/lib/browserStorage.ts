/**
 * The one place the web app touches `localStorage` / `sessionStorage` (`browserStorageHasOneDoor.test.ts`).
 * Nothing here throws: on the server, in a private window, with site data blocked or the quota full, a read
 * is null and a write or remove does nothing. The token ports in `lib/platform/web.ts` are separate.
 */
export type StorageArea = "local" | "session";

// Inside each `try`: with site data blocked, reading the property itself throws.
const area = (which: StorageArea): Storage => (which === "local" ? window.localStorage : window.sessionStorage);

export function readStored(which: StorageArea, key: string): string | null {
  try {
    return area(which).getItem(key);
  } catch {
    return null;
  }
}

export function writeStored(which: StorageArea, key: string, value: string): void {
  try {
    area(which).setItem(key, value);
  } catch {
    // Not remembered.
  }
}

export function removeStored(which: StorageArea, key: string): void {
  try {
    area(which).removeItem(key);
  } catch {
    // Nothing to remove.
  }
}

/** The parsed value, or null when there is none or it is not JSON. The caller checks its shape. */
export function readStoredJson(which: StorageArea, key: string): unknown {
  try {
    return JSON.parse(readStored(which, key) ?? "null");
  } catch {
    return null;
  }
}
