import { authApi } from "@soulledger/core/api";

/**
 * The localStorage era's per-user key. Read ONCE, as a migration: local says done and the
 * server says not → write true to the server, then remove the key. If that write fails the
 * key stays and the next visit tries again. Nothing writes the key any more.
 */
const LEGACY_ONBOARDED_KEY = "soulledger_onboarded";
const legacyKeyFor = (userId: number) => `${LEGACY_ONBOARDED_KEY}:${userId}`;

function readLegacy(userId: number): boolean {
  try {
    return localStorage.getItem(legacyKeyFor(userId)) === "1";
  } catch {
    return false;
  }
}

function clearLegacy(userId: number): void {
  try {
    localStorage.removeItem(legacyKeyFor(userId));
  } catch {
    // Storage disabled: there is nothing there to clear either.
  }
}

/** Has this user done (or skipped) the setup? The server's answer (`asked`, when the caller already has the request), migrating a local one once. */
export async function loadOnboarded(userId: number, asked = authApi.preferences()): Promise<boolean> {
  let server: boolean;
  try {
    server = (await asked).data.onboarded === true;
  } catch {
    // Server unreadable: do not trap the operator in setup on every visit.
    return true;
  }
  if (server) {
    clearLegacy(userId);
    return true;
  }
  if (!readLegacy(userId)) return false;
  try {
    await authApi.updatePreferences({ onboarded: true });
    clearLegacy(userId);
  } catch {
    // Kept locally; the next visit migrates it instead.
  }
  return true;
}
