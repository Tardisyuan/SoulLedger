/**
 * What this soul last saw, kept so that a page opens with it at once and a dropped network still shows it
 * (user, 2027-01-02; the officer app's counterpart is mobile-officer/src/readCache.ts).
 *
 * HOW IT IS USED. `useKept(key, fetcher)` is `useRemote` that starts with the kept answer, asks the server as always
 * and replaces it. Nothing here is ever sent back. A server that says 403 / 404 is believed: the copy goes.
 *
 * WHERE. In memory, and with `disk` (the default) in the persistent store too, which a cold start reads. The circle
 * and the settings are memory only. NEVER kept: two-step verification, sign-in sessions and records, the data
 * export, the circle status, the rebirth seat and its quota, anything holding a credential; letters have their own
 * store (chat.tsx).
 *
 * WHOSE. One soul's at a time: `openKept(code)` at sign-in and at a cold start, `clearKept()` wherever the session
 * ends (session.tsx). Each handle remembers the session it was made in, so an answer that lands after the
 * sign-out -- or after the next soul signed in -- is not written.
 */
import type { MeProfile } from "@soulledger/core/api/soul";
import { platform } from "@soulledger/core/platform";
import { useMemo } from "react";

import { useRemote, type Kept } from "@soulledger/mobile-ui/src/ui";

export const KEPT_KEY = "soulledger.kept";
/** Android's AsyncStorage cannot read back a row past ~2 MB; a JSON character is at most 3 bytes in UTF-8. */
export const KEPT_MAX_CHARS = 500_000;
/** Pages kept in all: the circle's posts and profiles would otherwise grow for as long as the app runs. */
export const KEPT_MAX_ENTRIES = 60;
export const KEPT_WRITE_DELAY_MS = 500;

interface Entry {
  at: number;
  data: unknown;
  disk: boolean;
}

let owner: string | null = null;
/** Goes up whenever the owner changes: what a handle compares before it writes. */
let session = 0;
/** Oldest first: a write moves its entry to the end. */
let entries = new Map<string, Entry>();
/** Entries older than something this soul has since changed: not shown again until the server answers (`outdateKept`). */
const outdated = new Set<string>();
let pending: ReturnType<typeof setTimeout> | null = null;

function reset(next: string | null): void {
  if (pending) clearTimeout(pending);
  pending = null;
  owner = next;
  session += 1;
  entries = new Map();
  outdated.clear();
}

/** From now on the store is this soul's. What the phone holds of another's goes. */
export function openKept(code: string): void {
  if (owner === code) return;
  reset(code);
  try {
    const stored = JSON.parse(platform().persistent.get(KEPT_KEY) ?? "null") as { owner?: unknown; rows?: unknown } | null;
    if (stored?.owner === code && Array.isArray(stored.rows)) {
      // Stored newest first.
      for (const [key, at, data] of (stored.rows as [string, number, unknown][]).slice().reverse()) entries.set(key, { at, data, disk: true });
      return;
    }
  } catch {
    // Unreadable: as good as nobody's.
    entries = new Map();
  }
  platform().persistent.remove(KEPT_KEY);
}

export function clearKept(): void {
  reset(null);
  platform().persistent.remove(KEPT_KEY);
}

/** The pending write, now: when the app goes to the background (session.tsx), and from tests. */
export function flushKept(): void {
  if (!pending) return;
  clearTimeout(pending);
  pending = null;
  const rows: string[] = [];
  let size = 0;
  for (const [key, e] of [...entries].reverse()) {
    if (!e.disk) continue;
    const row = JSON.stringify([key, e.at, e.data]);
    size += row.length + 1;
    if (size > KEPT_MAX_CHARS) break;
    rows.push(row);
  }
  platform().persistent.set(KEPT_KEY, `{"owner":${JSON.stringify(owner)},"rows":[${rows.join(",")}]}`);
}

function save(): void {
  if (pending) clearTimeout(pending);
  pending = setTimeout(flushKept, KEPT_WRITE_DELAY_MS);
}

/** One kept answer, for the session it is made in. */
export function keptFor<T>(key: string, disk = true): Kept<T> {
  const mine = session;
  return {
    read() {
      const hit = mine === session && !outdated.has(key) ? entries.get(key) : undefined;
      return hit ? { at: hit.at, data: hit.data as T } : null;
    },
    write(data) {
      if (mine !== session || owner === null) return;
      entries.delete(key);
      outdated.delete(key);
      if (data !== null) entries.set(key, { at: Date.now(), data, disk });
      if (entries.size > KEPT_MAX_ENTRIES) {
        const oldest = [...entries].find(([, e]) => !e.disk) ?? [...entries][0];
        entries.delete(oldest[0]);
      }
      if (disk) save();
    },
  };
}

/**
 * This soul changed something on the server (any successful non-GET, session.tsx): a copy from before it would show a
 * withdrawn appeal as still open, with its button. The copy stays on disk -- offline later it is still the last thing
 * seen -- but this process does not show it again before the server has answered.
 */
export function outdateKept(url: string): void {
  if (/\/(soul-auth|push-tokens|welcomed|assist)\//.test(url)) return;
  const memoryOnly = /\/(social|chat|notification-settings|contact-email)\//.test(url);
  for (const [key, e] of entries) if (!memoryOnly || !e.disk) outdated.add(key);
}

/** The `/me/` a cold start lands on (session.tsx). Written only for the soul the store belongs to. */
export const keptProfile = () => keptFor<MeProfile>("profile").read()?.data ?? null;
export function keepProfile(profile: MeProfile): void {
  if (profile.soul_code === owner) keptFor<MeProfile>("profile").write(profile);
}

/** `useRemote` that opens with what was kept under `key` and keeps each new answer. */
export function useKept<T>(key: string, fetcher: () => Promise<T>, disk = true) {
  const kept = useMemo(() => keptFor<T>(key, disk), [key, disk]);
  return useRemote(fetcher, kept);
}
