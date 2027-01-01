/**
 * The read cache (Design batch 28 O3): what the officer last saw, so a dropped network still shows it.
 *
 * WHAT IS KEPT. The to-do list (`list:todo`, which carries the letters group), the judgment queue's
 * first page per group (`list:queue:<group>`), the first page of 通知 (`list:notices`), and the
 * DETAIL_KEEP most recently opened details (`detail:<kind>:<id>`: approval / dispatch / rebirth /
 * cooldown / letter threads / judgments; a judgment's comments are not kept). One JSON value in the persistent store. Pictures are NOT kept: a picture that cannot load
 * offline is a grey block (letterImages.tsx).
 *
 * WHEN IT IS USED. At once on opening, while the server is asked behind it (not past COPY_MAX_MS old), and for as
 * long as there is no answer: offline, or a request that dies. A server that ANSWERS (403, 404, 500) is shown as what
 * it said, never papered over with old data. It is a read cache: nothing here is ever sent back, and no decision is
 * taken on it (`cached`).
 *
 * WHEN IT GOES. `resetReadCache()` when the officer's hall, civilization, role or permissions change;
 * `clearReadCache()` on sign-out and on a session the server ended (session.tsx), beside
 * `clearDrafts()`: the next officer on the phone must not find the last one's cases. Stored as
 * `{ owner, lists, details }` (owner.ts), so whatever a path that did not clear left behind reads as empty.
 */
import { answered, errorStatus } from "@soulledger/core/api/errors";
import { platform } from "@soulledger/core/platform";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { currentOwner, readOwned } from "./owner";
import { clearRecent } from "./recentOpened";
import { clearRemembered, sameOfficer } from "./remembered";
import { runTopline, useOnline, useReloadOnReconnect, useRemote } from "./shared";

export const CACHE_KEY = "officer_read_cache";
export const DETAIL_KEEP = 20;
/** Online, a copy older than this is not shown while the server is asked. Offline it is, with its time. */
export const COPY_MAX_MS = 24 * 60 * 60 * 1000;
/** A list asked for less than this ago is not asked again when a detail closes with nothing written. */
export const LIST_FRESH_MS = 30_000;

interface Entry {
  key: string;
  at: number;
  data: unknown;
}
interface Store {
  lists: Entry[];
  details: Entry[]; // newest first
}

/**
 * The parsed store lives here, for the officer it belongs to (opt-apps2 N5): every read used to parse the whole
 * JSON value and every write stringify it, on the JS thread, per list and per detail opened. Writes reach the
 * persistent store WRITE_DELAY_MS after the last one, and no larger than CACHE_MAX_CHARS -- the oldest details go
 * first, then the oldest lists. Android's AsyncStorage cannot read back a row past ~2 MB (its cursor window), and
 * a JSON character is at most 3 bytes in UTF-8, so 500,000 characters stay under 1.5 MB.
 */
export const CACHE_MAX_CHARS = 500_000;
export const WRITE_DELAY_MS = 500;

let mem: { owner: string | null; store: Store; dirty?: boolean } | null = null;
let pending: ReturnType<typeof setTimeout> | null = null;

function read(): Store {
  const owner = currentOwner();
  if (mem && mem.owner === owner) return mem.store;
  flushReadCache(); // another officer's unsaved writes are saved under that officer's name before switching
  const parsed = readOwned<Partial<Store>>(CACHE_KEY);
  mem = { owner, store: { lists: Array.isArray(parsed?.lists) ? parsed.lists : [], details: Array.isArray(parsed?.details) ? parsed.details : [] } };
  return mem.store;
}

/** What is stored: the store, trimmed to CACHE_MAX_CHARS (the memory copy keeps everything until restart). */
function serialize(store: Store, owner: string | null): string {
  const lists = [...store.lists];
  const details = [...store.details];
  let text = JSON.stringify({ lists, details, owner });
  while (text.length > CACHE_MAX_CHARS && (details.length || lists.length)) {
    // Both are newest first (cacheWrite puts each write at the front), so the last one is the oldest.
    if (details.length) details.pop();
    else lists.pop();
    text = JSON.stringify({ lists, details, owner });
  }
  return text;
}

/** The pending write, now. Also before switching officers, and from tests. */
export function flushReadCache(): void {
  if (pending) clearTimeout(pending);
  pending = null;
  if (!mem?.dirty) return;
  mem.dirty = false;
  try {
    platform().persistent.set(CACHE_KEY, serialize(mem.store, mem.owner));
  } catch {
    // A full store loses the cache, never the screen.
  }
}

export function cacheRead<T>(key: string): { at: number; data: T } | null {
  const store = read();
  const hit = [...store.lists, ...store.details].find((e) => e.key === key);
  return hit ? { at: hit.at, data: hit.data as T } : null;
}

/** Keys starting `list:` are kept always; any other key is a detail, and only the newest DETAIL_KEEP stay. */
export function cacheWrite(key: string, data: unknown): number {
  const at = Date.now();
  const store = read();
  const entry: Entry = { key, at, data };
  if (key.startsWith("list:")) store.lists = [entry, ...store.lists.filter((e) => e.key !== key)];
  else store.details = [entry, ...store.details.filter((e) => e.key !== key)].slice(0, DETAIL_KEEP);
  save();
  return at;
}

function save(): void {
  mem!.dirty = true;
  if (pending) clearTimeout(pending);
  pending = setTimeout(flushReadCache, WRITE_DELAY_MS);
}

function cacheDrop(key: string): void {
  const store = read();
  store.lists = store.lists.filter((e) => e.key !== key);
  store.details = store.details.filter((e) => e.key !== key);
  save();
}

/** Whether a list kept under `prefix` was fetched within LIST_FRESH_MS. */
export const listIsFresh = (prefix: string) => read().lists.some((e) => e.key.startsWith(prefix) && Date.now() - e.at < LIST_FRESH_MS);

export function clearReadCache(): void {
  if (pending) clearTimeout(pending);
  pending = null;
  mem = null;
  platform().persistent.remove(CACHE_KEY);
  clearRecent(); // 查询's 「最近打开」 goes with it (recentOpened.ts)
  clearRemembered();
  setShownAt(null);
}

/** Goes up when what this officer may see changed: the screens that are open ask again. */
let accessEpoch = 0;
const epochListeners = new Set<() => void>();

/** Same officer, other hall / civilization / role / permissions: nothing read under the old ones may be shown. */
export function resetReadCache(): void {
  clearReadCache();
  accessEpoch += 1;
  epochListeners.forEach((l) => l());
}

export function useAccessEpoch(): number {
  return useSyncExternalStore(
    (l) => {
      epochListeners.add(l);
      return () => epochListeners.delete(l);
    },
    () => accessEpoch,
  );
}

// ── the time the banner names ───────────────────────────────────────────

let shown: number | null = null;
const listeners = new Set<() => void>();

function setShownAt(at: number | null): void {
  if (shown === at) return;
  shown = at;
  listeners.forEach((l) => l());
}

/**
 * Each mounted screen that reads through the cache says what it shows: the time of its content, or null when
 * it has none (a miss offline: 「没取到」). The banner names the one opened last -- the screen on top -- so a
 * detail with nothing in it does not borrow the list's time underneath, and going back gives the list's back.
 */
const screens: { id: number; at: number | null }[] = [];
let nextScreen = 0;

function publishScreen(id: number, at: number | null): void {
  const entry = screens.find((s) => s.id === id);
  if (entry) entry.at = at;
  else screens.push({ id, at });
  setShownAt(screens[screens.length - 1].at);
}

function dropScreen(id: number): void {
  const i = screens.findIndex((s) => s.id === id);
  if (i < 0) return;
  screens.splice(i, 1);
  setShownAt(screens.length ? screens[screens.length - 1].at : null);
}

/** When the content on screen was last fetched (or cached): 「显示的是 HH:MM 的内容」. */
export function useShownAt(): number | null {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => shown,
  );
}

/** A 403 / 404: the server says this is not the officer's to see, or is no more. */
const refused = (e: unknown) => [403, 404].includes(errorStatus(e) ?? 0);

/** `of`: which hook key it answers. `copy`: from the cache, not from the server now. `old`: past COPY_MAX_MS. */
interface Answer<T> {
  of: string;
  value: T;
  at: number;
  copy: boolean;
  old: boolean;
}

function copyOf<T>(key: string, of: string): Answer<T> | null {
  const hit = cacheRead<T>(key);
  return hit && { of, value: hit.data, at: hit.at, copy: true, old: Date.now() - hit.at > COPY_MAX_MS };
}

/**
 * `useRemote` with the cache in front of it. The kept copy shows from the first render while the server is asked;
 * `cached` stays true until its answer arrives, and NOTHING MAY BE DECIDED on a `cached` copy. Offline the copy is the
 * answer, without asking (a request on a dead network can hang). A request that dies with no answer leaves the copy up
 * with `error` beside it; a server that answers with an error is believed, and a 403 / 404 drops the copy for good.
 * Reloads by itself when the network returns.
 */
export function useCachedRemote<T>(key: string, fetcher: () => Promise<T>) {
  const { offline } = useOnline();
  const offlineNow = useRef(offline);
  useEffect(() => {
    offlineNow.current = offline;
  }, [offline]);
  // Another access epoch is another question, like another key: what is on screen goes and is asked again.
  const of = `${useAccessEpoch()}:${key}`;
  const opening = useMemo(() => copyOf<T>(key, of), [key, of]);
  useEffect(() => {
    if (opening && !opening.old && !offlineNow.current) runTopline(); // 第五十八批 M8: a refresh of what is on screen
  }, [opening]);
  const wrapped = useCallback(async (): Promise<Answer<T>> => {
    const copy = offlineNow.current ? copyOf<T>(key, of) : null;
    if (copy) return copy;
    const same = sameOfficer();
    try {
      const value = await fetcher();
      // Signed out, or another officer, on the way: neither kept under the wrong name nor shown.
      if (!same()) throw new Error("another session's answer");
      return { of, value, at: cacheWrite(key, value), copy: false, old: false };
    } catch (e) {
      if (same() && refused(e)) cacheDrop(key);
      throw e;
    }
  }, [key, of, fetcher]);
  const { data, error, loading, reload } = useRemote(wrapped);
  const live = data && !data.copy && data.of === of ? data : null;
  const copy = data ? (data.copy && data.of === of ? data : null) : opening;
  const shown = refused(error) ? null : (live ?? (copy && (offline || !copy.old) && !answered(error) ? copy : null));
  // Back online: only what failed, has nothing, or is showing the cache asks again (opt-apps2 N3).
  useReloadOnReconnect(reload, { data: live, error });
  const at = shown?.at ?? null;
  const [screen] = useState(() => ++nextScreen);
  const missed = shown === null && error != null;
  useEffect(() => {
    if (at !== null) publishScreen(screen, at);
    else if (missed) publishScreen(screen, null);
  }, [screen, at, missed]);
  useEffect(() => () => dropScreen(screen), [screen]);
  const cached = shown !== null && shown.copy;
  return {
    data: shown ? shown.value : null,
    // Offline the banner already says what the copy is.
    error: cached && offline ? null : error,
    // The first answer behind a copy is not a pull: no refresh spinner over it.
    loading: loading && !(data === null && cached),
    reload,
    cached,
  };
}

/**
 * Runs `run` whenever `bump` changes after the first render: the shell's `version` (a push, the foreground, a
 * detail closed) reloads a tab in place instead of remounting it, so its scroll and its extra pages stay (opt-apps2 N1).
 */
export function useOnBump(bump: number | undefined, run: () => unknown): void {
  const latest = useRef(run);
  useEffect(() => {
    latest.current = run;
  });
  const seen = useRef(bump);
  useEffect(() => {
    if (bump === seen.current) return;
    seen.current = bump;
    // 第五十八批 M8: a reload in place of what is on screen runs the top line once (no spinner).
    runTopline();
    void latest.current();
  }, [bump]);
}
