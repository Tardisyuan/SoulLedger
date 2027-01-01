/**
 * Answers kept in memory for a short time (a soul's tabs 60 s, the hall's figures 5 min, the reply templates 10 min),
 * and the two things every kept answer depends on: whose it is, and whether this app has written since.
 *
 * Never on disk -- that is readCache.ts, whose `clearReadCache()` empties this too (sign-out, a session the server
 * ended, an officer whose hall or permissions changed).
 */
import { currentOwner } from "./owner";

const kept = new Map<string, { until: number; acrossWrites: boolean; data: unknown }>();
let session = 0;
let writes = 0;

/** How many requests that may have changed something the server has answered so far (session.tsx reports them). */
export const writeCount = () => writes;

/** Any non-GET, accepted or refused: what was remembered from before it may no longer be so. */
export function noteWrite(): void {
  writes += 1;
  for (const [key, e] of kept) if (!e.acrossWrites) kept.delete(key);
}

/** Taken before a request; the answer is this officer's to keep and show only while it still returns true. */
export function sameOfficer(): () => boolean {
  const mine = session;
  const owner = currentOwner();
  return () => mine === session && owner === currentOwner();
}

/** `fetcher`'s answer, or the one it gave less than `ms` ago. `acrossWrites`: what this app writes does not change it. */
export async function remembered<T>(key: string, ms: number, fetcher: () => Promise<T>, acrossWrites = false): Promise<T> {
  const now = Date.now();
  const hit = kept.get(key);
  if (hit && now < hit.until) return hit.data as T;
  const same = sameOfficer();
  const before = writes;
  const data = await fetcher();
  if (same() && (acrossWrites || before === writes)) {
    for (const [k, e] of kept) if (e.until <= now) kept.delete(k);
    kept.set(key, { until: now + ms, acrossWrites, data });
  }
  return data;
}

export const forget = (key: string) => void kept.delete(key);

export function clearRemembered(): void {
  session += 1;
  kept.clear();
}
