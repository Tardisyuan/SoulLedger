/**
 * Does a realtime event actually invalidate anything?
 *
 * `eventRegistry.test.ts` pins the query key each event asks to invalidate,
 * against a `queryClient` that is `{ invalidateQueries: jest.fn() }`. A mock
 * records the REQUEST. It cannot know whether any query was cached at that key,
 * so a handler that asks to invalidate a key nothing uses looks identical to
 * one that works — and four of them were exactly that:
 *
 *   handler asked for                        cache was actually at
 *   ["social","comments","post",id]          ["social","comments","list",{post:id}]
 *   ["social","reactions","post",id]         ["social","reactions",{post:id}]
 *   ["social","follows","followers",id]      ["social","follows","followers"]
 *   ["social","profile",id]                  ["social","profiles","detail",id]
 *
 * plus two page-level keys spelled in the singular — `["workflow", id]` and
 * `["judgment", id]` / `["soul", id]` — which diverged from
 * `workflowKeys.detail` / `judgmentKeys.detail` / `soulKeys.detail` at the
 * first segment. Comment threads, reaction counts, follow lists, profile pages,
 * the workflow an approver was looking at and the soul panel on a judgment all
 * failed to update on a push, and the suite was green the whole time. One test
 * was even NAMED for the behaviour that was not happening: "invalidates the
 * thread for the specific post on COMMENT_CREATED".
 *
 * This file uses a REAL QueryClient. It seeds the cache at the keys the app's
 * hooks and pages really use, dispatches the event, and asks the cache whether
 * the entry came back invalidated. There is no spelling to agree with: either
 * the push reaches the data on screen or it does not.
 *
 * WHY BOTH FILES. Key-level pinning is still worth having — it reads as a
 * table and it catches an over-broad invalidation that this file would happily
 * call a pass. That one answers "what did it ask for"; this one answers "did
 * anyone hear it".
 */
import path from "node:path";
import { existsSync, readFileSync, readdirSync } from "node:fs";

import { QueryClient } from "@tanstack/react-query";

import {
  dispatchEvent,
  flushEventInvalidations,
  type EventContext,
  type EventPayload,
} from "@/lib/events/event_registry";
import {
  dispositionKeys,
  judgmentKeys,
  notificationKeys,
  schedulerKeys,
  socialKeys,
  soulKeys,
  workflowKeys,
} from "@soulledger/core/query_keys";

/**
 * Every cache entry a push is supposed to be able to reach, keyed the way the
 * code that owns it keys it. `owner` is the file whose query key must keep
 * matching the handler.
 *
 * `owner` USED TO BE PROSE. It was described as "where to look when one of
 * these goes red" and nothing asserted it, so it was free to rot — and it had.
 * The `soul detail` row named `useSouls.ts` while the page that actually
 * rendered a soul detail held its copy in `useState` and read no cache entry at
 * all (fixed in fa81139); the row was true of `judgment/[id]` and quietly false
 * of the page a reader would have gone looking for.
 *
 * That is the `d15890a` class exactly: a documentation-only anchor survives a
 * file split or a rewrite, keeps its old text, and nothing turns red. Four
 * references to `AppLayout.tsx:418` sat 43 lines off the thing they named for
 * over a week (c3d4269), inside a file whose own subject is defects that
 * "不报错、不报类型、不影响任何断言".
 *
 * So the two assertions below make `owner` carry weight. Deliberately NOT a
 * third copy of the key: nothing here restates which factory a row uses, since
 * a restatement is one more thing that can disagree. They check the two
 * properties a stale anchor actually violates — the path still exists, and the
 * file it names is still in the query-key business.
 */
const CACHED: { label: string; owner: string; key: readonly unknown[] }[] = [
  { label: "soul detail", owner: "packages/core/src/hooks/useSouls.ts", key: soulKeys.detail("s1") },
  { label: "soul list", owner: "packages/core/src/hooks/useSouls.ts", key: soulKeys.list() },
  // 2026-10-30: a soul's event reaches that soul's keys and the cross-soul views, not every soul in the cache.
  { label: "soul ledger", owner: "packages/core/src/hooks/useSouls.ts", key: soulKeys.ledger("s1") },
  { label: "soul timeline", owner: "app/souls/[id]/page.tsx", key: [...soulKeys.all, "events", "timeline", "s1"] },
  { label: "capture due list", owner: "app/judgment/capture-due/page.tsx", key: soulKeys.captureDue() },
  // One key for the soul page's 轮回记录 and the judgment desk's 前世 (the desk `select`s the array), 2026-10-30.
  { label: "prior lives", owner: "app/judgment/[id]/page.tsx", key: soulKeys.reincarnationTimeline("s1") },
  { label: "another soul's detail", owner: "packages/core/src/hooks/useSouls.ts", key: soulKeys.detail("s2") },
  { label: "another soul's timeline", owner: "app/souls/[id]/page.tsx", key: [...soulKeys.all, "events", "timeline", "s2"] },
  { label: "workflow detail", owner: "app/workflow/[id]/page.tsx", key: workflowKeys.detail("w1") },
  { label: "judgment detail", owner: "app/judgment/[id]/page.tsx", key: judgmentKeys.detail("j1") },
  { label: "another judgment's detail", owner: "app/judgment/[id]/page.tsx", key: judgmentKeys.detail("j2") },
  { label: "claim queue page", owner: "src/components/judgment/JudgmentClaimQueue.tsx", key: judgmentKeys.list({ group: "unclaimed" }) },
  { label: "disposition section", owner: "app/disposition/page.tsx", key: dispositionKeys.list({ section: "pending" }) },
  { label: "notification list", owner: "app/notifications/page.tsx", key: notificationKeys.list() },
  { label: "unread badge", owner: "src/components/layout/AppLayout.tsx", key: notificationKeys.unreadCount },
  { label: "post feed", owner: "packages/core/src/hooks/useSocial.ts", key: socialKeys.posts.feed() },
  { label: "post detail", owner: "packages/core/src/hooks/useSocial.ts", key: socialKeys.posts.detail("p1") },
  // Three of the four that were unreachable (the fourth, the reaction list, is gone
  // with its key: counts ride on the rows, 2026-10-31). Keyed here EXACTLY as useSocial.ts keys
  // them — including the params object, which is where the post id actually
  // lives and which is what the old per-post keys got wrong.
  { label: "comment thread", owner: "packages/core/src/hooks/useSocial.ts", key: socialKeys.comments.list({ post: "p1" }) },
  { label: "followers list", owner: "packages/core/src/hooks/useSocial.ts", key: socialKeys.follows.followers },
  { label: "following list", owner: "packages/core/src/hooks/useSocial.ts", key: socialKeys.follows.following },
  { label: "profile detail", owner: "packages/core/src/hooks/useSocial.ts", key: socialKeys.profiles.detail("u2") },
  { label: "scheduler jobs", owner: "packages/core/src/hooks/useScheduler.ts", key: schedulerKeys.jobs },
  // Keyed with a filter object the way the runs drawer keys it — the handler
  // cannot know the filters, which is why it invalidates the root.
  {
    label: "scheduler runs page",
    owner: "packages/core/src/hooks/useScheduler.ts",
    key: schedulerKeys.runs.list({ job: 3, status: "FAILURE", page: 2 }),
  },
];

function seededClient() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  for (const { key } of CACHED) {
    client.setQueryData(key, { seeded: true });
  }
  return client;
}

function makeCtx(client: QueryClient) {
  const showToast = jest.fn();
  return { ctx: { queryClient: client, showToast } satisfies EventContext, showToast };
}

/** Labels of every seeded entry the dispatch marked stale. */
function invalidatedLabels(client: QueryClient): string[] {
  return CACHED.filter(({ key }) => client.getQueryState(key)?.isInvalidated === true).map(
    ({ label }) => label
  );
}

let warnSpy: jest.SpyInstance;
beforeEach(() => {
  warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => warnSpy.mockRestore());

describe("the seeding is real", () => {
  it("seeds every entry, and none of them start invalidated", () => {
    const client = seededClient();
    for (const { key, label } of CACHED) {
      expect([label, client.getQueryState(key)?.data]).toEqual([label, { seeded: true }]);
    }
    expect(invalidatedLabels(client)).toEqual([]);
  });

  it("has no duplicate keys, which would make one entry stand for two", () => {
    const serialised = CACHED.map(({ key }) => JSON.stringify(key));
    expect(new Set(serialised).size).toBe(CACHED.length);
  });
});

describe("a realtime push reaches the cache", () => {
  /** What any event about soul s1 reaches: its own keys and the cross-soul lists — never soul s2's. */
  const SOUL_S1 = ["soul detail", "soul list", "soul ledger", "soul timeline", "capture due list", "prior lives"];
  /** With no soul_id there is nothing to narrow by: the whole family, as before 2026-10-30. */
  const ALL_SOULS = [...SOUL_S1, "another soul's detail", "another soul's timeline"];
  const CASES: { name: string; payload: EventPayload; reaches: string[] }[] = [
    {
      name: "STATE_CHANGED refreshes the soul list and that soul's own keys, not another soul's",
      payload: { domain: "soul", event: "STATE_CHANGED", soul_id: "s1" } as EventPayload,
      reaches: SOUL_S1,
    },
    {
      name: "a soul event without a soul_id refreshes every soul",
      payload: { domain: "soul", event: "RECORD_ADDED" } as unknown as EventPayload,
      reaches: ALL_SOULS,
    },
    {
      name: "DISPOSITION_CREATED / _EXPIRED refresh the soul and the /disposition sections (another key family)",
      payload: { domain: "soul", event: "DISPOSITION_EXPIRED", soul_id: "s1" } as EventPayload,
      reaches: [...SOUL_S1, "disposition section"],
    },
    {
      name: "JUDGMENT_CONCLUDED refreshes the queue and that case, not the case another judge has open",
      payload: { domain: "soul", event: "JUDGMENT_CONCLUDED", soul_id: "s1", judgment_id: "j1" } as unknown as EventPayload,
      reaches: [...SOUL_S1, "judgment detail", "claim queue page"],
    },
    {
      name: "a plain soul event does not touch the disposition sections",
      payload: { domain: "soul", event: "RECORD_ADDED", soul_id: "s1" } as EventPayload,
      reaches: SOUL_S1,
    },
    {
      name: "a sentence-plan event refreshes that soul",
      payload: { domain: "sentence_plan", event: "SENTENCE_NODE_COMPLETED", soul_id: "s1" } as unknown as EventPayload,
      reaches: SOUL_S1,
    },
    {
      name: "a dispatch's own STATE_CHANGED refreshes that soul",
      payload: { domain: "dispatch", event: "STATE_CHANGED", soul_id: "s1" } as EventPayload,
      reaches: SOUL_S1,
    },
    {
      name: "WORKFLOW_APPROVED refreshes the workflow an approver has open",
      payload: {
        domain: "workflow",
        event: "WORKFLOW_APPROVED",
        workflow_id: "w1",
        soul_id: "s1",
      } as EventPayload,
      reaches: [...SOUL_S1, "workflow detail"],
    },
    {
      name: "a notification refreshes both the list and the masthead badge",
      payload: { domain: "notification", event: "NOTIFICATION_CREATED" } as EventPayload,
      reaches: ["notification list", "unread badge"],
    },
    {
      name: "COMMENT_CREATED refreshes the thread it was posted into",
      payload: { domain: "social", event: "COMMENT_CREATED", post_id: "p1" } as EventPayload,
      reaches: ["post feed", "post detail", "comment thread"],
    },
    {
      name: "REACTION_ADDED (no backend sender) reaches nothing",
      payload: { domain: "social", event: "REACTION_ADDED", post_id: "p1" } as EventPayload,
      reaches: [],
    },
    {
      name: "USER_FOLLOWED refreshes both follow lists and the followed profile",
      payload: {
        domain: "social",
        event: "USER_FOLLOWED",
        follower_id: "u1",
        following_id: "u2",
      } as EventPayload,
      reaches: ["followers list", "following list", "profile detail"],
    },
    {
      name: "SCHEDULER_RUN_UPDATED refreshes the job rows and an open runs page",
      payload: { domain: "scheduler", event: "SCHEDULER_RUN_UPDATED", job_id: 3, run_id: 9 } as EventPayload,
      reaches: ["scheduler jobs", "scheduler runs page"],
    },
  ];

  it.each(CASES.map((c) => [c.name, c] as const))("%s", (_name, testCase) => {
    const client = seededClient();
    const { ctx } = makeCtx(client);

    dispatchEvent(testCase.payload, ctx);
    // Nothing is invalidated synchronously: dispatch coalesces for INVALIDATION_BATCH_MS.
    expect(invalidatedLabels(client)).toEqual([]);
    flushEventInvalidations(client);

    // Sorted and compared whole: this asserts the entries that must NOT go
    // stale stay valid too. An over-broad handler that invalidated the entire
    // cache would satisfy a `toContain` check on every case above.
    expect(invalidatedLabels(client).sort()).toEqual([...testCase.reaches].sort());
  });

  it("an unregistered event invalidates nothing at all", () => {
    const client = seededClient();
    const { ctx } = makeCtx(client);

    const result = dispatchEvent(
      { domain: "soul", event: "NOT_A_REAL_EVENT" } as EventPayload,
      ctx
    );

    expect(result.success).toBe(false);
    flushEventInvalidations(client);
    expect(invalidatedLabels(client)).toEqual([]);
  });

  it("a burst about two souls reaches both, and still not a third", () => {
    const client = seededClient();
    client.setQueryData(soulKeys.detail("s3"), { seeded: true });
    const { ctx } = makeCtx(client);

    dispatchEvent({ domain: "soul", event: "RECORD_ADDED", soul_id: "s1" } as EventPayload, ctx);
    dispatchEvent({ domain: "soul", event: "KARMA_RECALCULATED", soul_id: "s2" } as EventPayload, ctx);
    flushEventInvalidations(client);

    expect(invalidatedLabels(client).sort()).toEqual([...ALL_SOULS].sort());
    expect(client.getQueryState(soulKeys.detail("s3"))?.isInvalidated).toBe(false);
  });
});

/**
 * The half this file cannot see on its own.
 *
 * Everything above seeds the cache FROM THE FACTORIES, so it proves the
 * handlers agree with `lib/query_keys.ts`. It cannot see a page that caches
 * under a key of its own invention — and that is how two of the six defects
 * happened: `app/workflow/[id]/page.tsx` cached at `["workflow", id]` and
 * `app/judgment/[id]/page.tsx` at `["judgment", id]` / `["soul", id]`. Mutating
 * those three back and re-running the block above leaves it GREEN, which is
 * measured, not assumed.
 *
 * Every factory family is a plural noun. The singular is therefore never a
 * correct first segment, and is what a hand-typed key reaches for. That is a
 * shape a grep reads with no ambiguity, so it is checked as text.
 *
 * `["profile"]` in app/profile/page.tsx is deliberately NOT here: it is the
 * account profile from `authApi.profile()`, it has no factory family to
 * collide with, and the page both reads and invalidates it — self-consistent,
 * and no realtime handler aims at it. The rule is about singulars that SHADOW
 * a family, not about singular keys generally.
 */
describe("no source file caches under a singular form of a factory family", () => {
  const FRONTEND_ROOT = path.join(__dirname, "..", "..");

  /** Plural family root → the singular that would shadow it. */
  const SHADOWS: Record<string, string> = {
    souls: "soul",
    judgments: "judgment",
    workflows: "workflow",
    notifications: "notification",
    dispositions: "disposition",
    permissions: "permission",
    users: "user",
  };

  /** `file:line:text` for every .ts / .tsx line under app/, src/, lib/ matching `pattern`. */
  function grep(pattern: RegExp): string[] {
    const hits: string[] = [];
    const walk = (rel: string): void => {
      for (const e of readdirSync(path.join(FRONTEND_ROOT, rel), { withFileTypes: true })) {
        const child = `${rel}/${e.name}`;
        if (e.isDirectory()) walk(child);
        else if (/\.tsx?$/.test(e.name))
          readFileSync(path.join(FRONTEND_ROOT, child), "utf8")
            .split("\n")
            .forEach((line, i) => {
              if (pattern.test(line)) hits.push(`${child}:${i + 1}:${line}`);
            });
      }
    };
    for (const dir of ["app", "src", "lib"]) walk(dir);
    return hits;
  }

  it.each(CACHED.map((c) => [c.label, c.owner] as const))(
    "the owner named for %s exists on disk",
    (_label, owner) => {
      // Paths are written two ways: repo-root-relative for the package
      // (`packages/core/...`) and frontend-relative for the app (`app/...`).
      // Try both rather than normalising the table, which would mean editing
      // thirteen rows to satisfy a test.
      const candidates = [
        path.join(FRONTEND_ROOT, owner),
        path.join(FRONTEND_ROOT, "..", owner),
      ];
      const found = candidates.find((c) => existsSync(c));
      expect(found ?? `neither ${candidates[0]} nor ${candidates[1]}`).toEqual(
        expect.stringContaining(path.basename(owner))
      );
    }
  );

  it.each(CACHED.map((c) => [c.label, c.owner] as const))(
    "the owner named for %s is still in the query-key business",
    (_label, owner) => {
      const resolved = [
        path.join(FRONTEND_ROOT, owner),
        path.join(FRONTEND_ROOT, "..", owner),
      ].find((c) => existsSync(c));
      if (!resolved) throw new Error(`owner not on disk: ${owner}`);
      // Comments are stripped first. This repo's comment density is extreme and
      // its comments name the very symbols they discuss — a raw read would let
      // a file that merely *mentions* soulKeys in a tombstone note pass as its
      // owner. (A prior count of six "production files" referencing a symbol
      // became zero after stripping.)
      const src = readFileSync(resolved, "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/(^|[^:])\/\/.*$/gm, "$1");
      expect(src).toMatch(/\b(soulKeys|workflowKeys|judgmentKeys|notificationKeys|socialKeys|schedulerKeys)\b/);
    }
  );

  it("the grep works, or this whole block is a no-op", () => {
    // Proves the search reaches real files and the plural spelling is in use;
    // without this, a broken invocation would report zero matches and pass.
    expect(grep(/queryKey: \["souls"/).length + grep(/soulKeys\./).length).toBeGreaterThan(0);
  });

  it.each(Object.entries(SHADOWS).map(([plural, singular]) => [singular, plural] as const))(
    "nothing keys under [\"%s\"] where the family is \"%s\"",
    (singular, _plural) => {
      expect(grep(new RegExp(`queryKey: \\["${singular}"`))).toEqual([]);
    }
  );
});
