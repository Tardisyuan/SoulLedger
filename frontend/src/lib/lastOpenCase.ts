import { readStoredJson, removeStored, writeStored } from "@/src/lib/browserStorage";

/**
 * 「插入审判台」要去的那件案子:这个用户**最后打开的一件未结案**,只记在这台浏览器里。
 *
 * 按用户分键:同一台机器上换人登录,不会把上一个人的案子当成自己的。审判台打开一件
 * 未结案就记下它,打开的是已结案、且正是记着的那件,就忘掉 —— 它已经不能再引用了。
 * 存储被禁时记不住,只是退回「选一件」。
 */
export interface RememberedCase {
  id: string;
  soul_name: string;
}

const key = (userId: string | number) => `soulledger_last_open_case:${userId}`;

export function lastOpenCase(userId: string | number): RememberedCase | null {
  const value = readStoredJson("local", key(userId)) as Partial<RememberedCase> | null;
  return value && typeof value.id === "string" ? { id: value.id, soul_name: String(value.soul_name ?? "") } : null;
}

export function rememberOpenCase(userId: string | number, c: RememberedCase): void {
  writeStored("local", key(userId), JSON.stringify(c));
}

/** Signing out: the note carries a soul's name. */
export function forgetLastOpenCase(userId: string | number): void {
  removeStored("local", key(userId));
}

export function forgetOpenCase(userId: string | number, id: string): void {
  if (lastOpenCase(userId)?.id === id) removeStored("local", key(userId));
}
