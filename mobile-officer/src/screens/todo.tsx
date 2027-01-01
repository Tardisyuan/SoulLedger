/** 待办: the kinds of item waiting on this officer, grouped, each group titled with its count. */
import { localNodeName } from "@soulledger/core/domain/localName";
import { officerAppApi, type Todo, type TodoGroup, type TodoItem, type TodoItemExtra, type TodoKind } from "@soulledger/core/api/officer-app";
import { platform } from "@soulledger/core/platform";
import { civKey } from "@soulledger/core/domain/sentenceNodeStates";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Share, StyleSheet, View } from "react-native";

import { RowOut, useLeavingRows } from "@soulledger/mobile-ui/src/leavingRows";
import { discardReply, retryReply, useOutbox, type OutboxEntry } from "../outbox";
import { MoreRow, useMoreRows } from "../paged";
import { unassignedShown } from "../todoFacts";
import { useCachedRemote, useOnBump } from "../readCache";

import { ActionButton, FilterChips, RefreshFailed, Row, StateView, viewStateOf } from "../kit";
import { TODO_GROUPS, VIEW_ONLY_KINDS, deskUrl, goneKey, isDenied, isTodoKind, onlySoul, pickRowLines, todoTitle, type ItemKind } from "../rules";
import { useSession } from "../session";
import { Button, Notice, Screen, SectionLabel, SmallButton, Txt, publishVoiceNumber, radius, space, useI18n, useTheme, Press } from "../shared";
import { formatWhen } from "../format";

export interface ItemRef {
  kind: ItemKind;
  id: string;
  /** The name the row shows (in a `sequence`, for 「下一件」's 「{name} · 还剩 {n} 件」, 第五十批 C1). */
  name?: string;
}

/** 类型筛选 (Design batch 28 O2): the chosen kinds, on this phone. Nothing chosen = all. */
export const TODO_FILTER_KEY = "officer_todo_filter";

function readFilter(): TodoKind[] {
  try {
    const parsed: unknown = JSON.parse(platform().persistent.get(TODO_FILTER_KEY) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter(isTodoKind) : [];
  } catch {
    return [];
  }
}

/** A server that predates a group (an older build) does not send it: that group is empty, not an error. */
const countOf = (data: Todo, field: keyof Todo): number => data[field]?.count ?? 0;

/** `gone`: rows whose detail turned out to be gone (O-c), greyed and not pressable -- keyed by `goneKey`. */
/**
 * `initialFilter`: a filter for this visit only (城隍初审中 on 案卷台 opens 待办 on 城隍初审; user 2026-11-13) -- the
 * saved one is not overwritten, and the next ordinary open of 待办 shows it. A chip the officer then taps is a choice
 * of their own and is saved as usual.
 */
export function TodoTab({
  onOpen,
  highlight,
  gone,
  version,
  initialFilter,
}: {
  /** `sequence`: the openable rows of the group it sits in, in order -- for 「下一件」 after a decision (D1). */
  onOpen: (item: ItemRef, sequence?: ItemRef[]) => void;
  highlight: ItemRef | null;
  gone?: ReadonlySet<string>;
  version?: number;
  initialFilter?: TodoKind[];
}) {
  const { t, locale } = useI18n();
  const { state } = useSession();
  const role = state.status === "signedIn" ? state.user.role : "";
  // 「受刑请求」 in 地府, 「去处请求」 elsewhere (batch 13 §3): by the officer's hall.
  const hall = state.status === "signedIn" ? state.user.tenant?.code : null;
  const groupLabel = (label: string) => t(civKey(t, label, hall));
  // 「新的审批、移交和申请会推送给你」 only to an officer who can be given one (decision 30); others get a sentence that promises nothing they cannot get.
  const held = state.status === "signedIn" ? (state.user.permissions ?? []) : [];
  const approver = held.includes("workflow.approve") || held.includes("dispatch.approve");
  // The shell bumps `version` whenever the list should ask again (a push, the foreground): reloaded in place.
  const load = useCallback(() => officerAppApi.todo().then((r) => r.data), []);
  const { data, error, loading, reload, cached } = useCachedRemote("list:todo", load);
  useOnBump(version, reload);
  // Siri's 「有几件待办」 speaks this total back (voiceCache.ts): a number and a time, never a case.
  // Stamped with now, so only an answer that is from now.
  useEffect(() => {
    if (data && !cached) publishVoiceNumber("todo", TODO_GROUPS.reduce((sum, g) => sum + countOf(data, g.field), 0));
  }, [data, cached]);
  const [chosen, setChosen] = useState<TodoKind[]>(() => initialFilter ?? readFilter());
  const toggle = (kind: TodoKind) =>
    setChosen((prev) => {
      const next = prev.includes(kind) ? prev.filter((k) => k !== kind) : [...prev, kind];
      if (next.length === 0) platform().persistent.remove(TODO_FILTER_KEY);
      else platform().persistent.set(TODO_FILTER_KEY, JSON.stringify(next));
      return next;
    });
  const clear = () => {
    platform().persistent.remove(TODO_FILTER_KEY);
    setChosen([]);
  };
  const shown = TODO_GROUPS.filter((g) => chosen.length === 0 || chosen.includes(g.kind));
  const kinds = chosen.length === 0 ? "" : shown.map((g) => groupLabel(g.label)).join(locale === "zh-Hans" ? "、" : ", "); // Design batch 29: en / egy use ", "
  // 未分配的书信 is not a filter chip (it is not "on me"): it shows when no filter is chosen.
  const unassigned = data?.unassigned_letters ?? null;
  const rowsShown = (data ? shown.reduce((sum, g) => sum + countOf(data, g.field), 0) : 0) + (chosen.length === 0 ? (unassigned?.count ?? 0) : 0);
  const view = viewStateOf({ data, error }, (d) => TODO_GROUPS.every((g) => countOf(d, g.field) === 0) && (d.unassigned_letters?.count ?? 0) === 0, isDenied);

  return (
    // No big title (Design 第四十批 第四节 5): the top bar already says 待办, as on the other four tabs.
    <Screen testID="tab-todo-screen" edges={["left", "right"]} refreshing={loading && data !== null} onRefresh={reload}>
      <OutboxRows onOpen={onOpen} />
      <RefreshFailed data={data} error={error} onRetry={reload} />
      {view ? (
        <StateView
          state={view}
          onRetry={reload}
          role={role}
          area={t("officer_app.areas.todo")}
          error={error}
          emptyTitle={t("officer_app.todo.empty_title")}
          emptyBody={t(approver ? "officer_app.todo.empty_body" : "officer_app.todo.empty_body_other")}
        />
      ) : (
        <>
          <FilterChips
            testID="todo-filter"
            options={TODO_GROUPS.map((g) => ({ key: g.kind, label: groupLabel(g.label), count: countOf(data!, g.field) }))}
            selected={chosen}
            onToggle={toggle}
          />
          {chosen.length > 0 ? (
            <View style={styles.summary}>
              <Txt testID="todo-filter-summary" variant="body" tone="muted" style={styles.summaryText}>
                {t("officer_app.todo.filter_summary", { kinds, n: String(rowsShown) })}
              </Txt>
              <Press testID="todo-filter-clear" accessibilityRole="button" accessibilityLabel={t("officer_app.todo.filter_clear")} hitSlop={{ left: 8, right: 8 }} onPress={clear} style={styles.summaryClear}>
                <Txt variant="body">{t("officer_app.todo.filter_clear")}</Txt>
              </Press>
            </View>
          ) : null}
          {rowsShown === 0 ? (
            <>
              <StateView state="empty" emptyTitle={t("officer_app.todo.filter_empty_title", { kinds })} emptyBody={t("officer_app.todo.filter_empty_body")} />
              <View style={{ paddingHorizontal: space[5] }}>
                <Button testID="todo-filter-clear-empty" kind="secondary" title={t("officer_app.todo.filter_clear")} onPress={clear} />
              </View>
            </>
          ) : null}
        {shown.map(({ field, kind, label }) => {
          const group = data![field];
          if (!group || group.count === 0) return null;
          return <TodoGroupRows key={kind} kind={kind} label={groupLabel(label)} group={group} highlight={highlight} gone={gone} onOpen={onOpen} />;
        })}
        {chosen.length === 0 && unassigned && unassigned.count > 0 ? <UnassignedRows group={unassigned} highlight={highlight} gone={gone} onOpen={onOpen} /> : null}
        </>
      )}
    </Screen>
  );
}

/**
 * One group: the server sends the first 10; 「加载更多」 asks for the next 10 of this group only.
 * A view-only group (受刑计划变更, O-f) has rows that open nothing and one bar under them: 「在电脑上处理」.
 */
function TodoGroupRows({
  kind,
  label,
  group,
  highlight,
  gone,
  onOpen,
}: {
  kind: TodoKind | "unassigned_letter";
  label: string;
  group: TodoGroup;
  highlight: ItemRef | null;
  gone?: ReadonlySet<string>;
  onOpen: (item: ItemRef, sequence?: ItemRef[]) => void;
}) {
  const { t } = useI18n();
  const viewOnly = (VIEW_ONLY_KINDS as readonly string[]).includes(kind);
  const size = group.items.length;
  const first = useMemo(() => ({ results: group.items, next: size < group.count ? "more" : null }), [group, size]);
  const fetchPage = useCallback(
    (page: number) =>
      officerAppApi.todoGroup(kind, (page - 1) * size).then((r) => ({ results: r.data.items, next: (page - 1) * size + r.data.items.length < r.data.count ? "more" : null })),
    [kind, size]
  );
  const { rows, more, moreState } = useMoreRows(first, fetchPage);
  const shown = useLeavingRows(rows, todoKey);
  return (
    <View testID={`todo-group-${kind}`}>
      <View style={{ paddingHorizontal: space[5], paddingVertical: space[3] }}>
        <SectionLabel>{`${label} · ${group.count}`}</SectionLabel>
      </View>
      {shown.map(({ key, item, leaving }) => (
        <RowOut key={key} leaving={leaving}>
        <TodoRow item={item} highlight={highlight?.kind === item.kind && highlight.id === item.id} gone={gone} onOpen={viewOnly ? undefined : (ref) => onOpen(ref, refsOf(rows!))} />
        </RowOut>
      ))}
      <MoreRow more={more} state={moreState} />
      {viewOnly ? (
        <View style={{ paddingHorizontal: space[5], paddingVertical: space[3] }}>
          <ActionButton
            testID={`todo-desk-${kind}`}
            kind="outline"
            title={t("officer_app.todo.on_desk_only")}
            onPress={() => void Share.share({ message: deskUrl({ kind: "sentence_change", id: "", soul: onlySoul(rows as TodoItemExtra[], group.count) }) }).catch(() => {})}
          />
        </View>
      ) : null}
    </View>
  );
}

/** 未分配的书信: 3 rows after 待回书信, 「全部 N 封」 opens the whole group (paged like the others). */
function UnassignedRows({ group, highlight, gone, onOpen }: { group: TodoGroup; highlight: ItemRef | null; gone?: ReadonlySet<string>; onOpen: (item: ItemRef) => void }) {
  const { t } = useI18n();
  const [all, setAll] = useState(false);
  const label = t("officer_app.todo.groups.unassigned_letters");
  const shown = useLeavingRows(unassignedShown(group.items, false), todoKey);
  if (all) return <TodoGroupRows kind="unassigned_letter" label={label} group={group} highlight={highlight} gone={gone} onOpen={onOpen} />;
  return (
    <View testID="todo-group-unassigned_letter">
      <View style={{ paddingHorizontal: space[5], paddingVertical: space[3] }}>
        <SectionLabel>{`${label} · ${group.count}`}</SectionLabel>
      </View>
      {shown.map(({ key, item, leaving }) => (
        <RowOut key={key} leaving={leaving}>
          <TodoRow item={item} highlight={highlight?.kind === item.kind && highlight.id === item.id} gone={gone} onOpen={onOpen} />
        </RowOut>
      ))}
      {group.count > 3 ? (
        <View style={{ padding: space[5], alignItems: "center" }}>
          <SmallButton testID="todo-unassigned-all" title={t("officer_app.todo.see_all", { n: String(group.count) })} onPress={() => setAll(true)} />
        </View>
      ) : null}
    </View>
  );
}

/** 回信 queued offline: a row with the dashed 「待发出」 tag, or, when the send failed, why and what can be done. */
function OutboxRows({ onOpen }: { onOpen: (item: ItemRef) => void }) {
  const { t } = useI18n();
  const theme = useTheme();
  const shown = useLeavingRows(useOutbox(), (e) => e.id);
  return (
    <>
      {shown.map(({ key, item: entry, leaving }) => (
        <RowOut key={key} leaving={leaving}>
        {entry.state === "queued" ? (
          <Row
            testID={`outbox-row-${entry.id}`}
            glyph="◐"
            strong
            title={t("officer_app.outbox.row", { name: entry.name })}
            lines={[t("officer_app.outbox.auto")]}
            right={
              <View testID={`outbox-pending-${entry.id}`} style={[styles.pending, { borderColor: theme.inkSubtle }]}>
                <Txt variant="caption" numberOfLines={1}>{t("officer_app.outbox.pending")}</Txt>
              </View>
            }
            onPress={() => onOpen({ kind: "letter", id: entry.id })}
          />
        ) : (
          <OutboxFailure entry={entry} onOpen={onOpen} />
        )}
        </RowOut>
      ))}
    </>
  );
}

function OutboxFailure({ entry, onOpen }: { entry: OutboxEntry; onOpen: (item: ItemRef) => void }) {
  const { t } = useI18n();
  const reason = entry.reason ?? "retry";
  // 「删除我的草稿」 cannot be undone: asked in its own place first (review 2026-11-01).
  const [discarding, setDiscarding] = useState(false);
  return (
    <View testID={`outbox-failed-${entry.id}`} style={styles.failure}>
      <Notice tone="neg">{t("officer_app.outbox.failed_title", { name: entry.name })}</Notice>
      <Txt testID={`outbox-reason-${entry.id}`} variant="body">
        {t(`officer_app.outbox.${reason}`)}
      </Txt>
      <View style={styles.actions}>
        {reason === "retry" ? <SmallButton testID={`outbox-retry-${entry.id}`} title={t("common.retry")} onPress={() => void retryReply(entry.id)} /> : null}
        {reason === "answered" || reason === "archived" ? (
          <SmallButton testID={`outbox-view-${entry.id}`} title={t("officer_app.outbox.view_existing")} onPress={() => onOpen({ kind: "letter", id: entry.id })} />
        ) : null}
        {discarding ? null : <SmallButton testID={`outbox-discard-${entry.id}`} title={t("officer_app.outbox.discard")} onPress={() => setDiscarding(true)} />}
      </View>
      {discarding ? (
        <View testID={`outbox-discard-ask-${entry.id}`} style={{ gap: space[2] }}>
          <Txt variant="body">{t("officer_app.outbox.discard_confirm")}</Txt>
          <View style={styles.actions}>
            <SmallButton testID={`outbox-discard-cancel-${entry.id}`} title={t("soul_app.common.cancel")} onPress={() => setDiscarding(false)} />
            <SmallButton testID={`outbox-discard-ok-${entry.id}`} title={t("officer_app.outbox.discard_ok")} onPress={() => discardReply(entry.id)} />
          </View>
        </View>
      ) : null}
    </View>
  );
}

/** 帮助与反馈 (Design 第二十八批 S5): a letter that came from the soul app's feedback form carries one of four words. Only the tag. */
const FEEDBACK_TAGS: Record<string, string> = {
  account: "soul_inbox.feedback.tags.account",
  record: "soul_inbox.feedback.tags.record",
  app: "soul_inbox.feedback.tags.app",
  other: "soul_inbox.feedback.tags.other",
};

const todoKey = (item: TodoItem) => `${item.kind}:${item.id}`;

/** The rows a group shows, as what opens them (only the kinds a detail can open). */
function refsOf(rows: readonly TodoItem[]): ItemRef[] {
  return rows.flatMap((r) => (isTodoKind(r.target.kind) ? [{ kind: r.target.kind, id: r.target.id, name: r.title }] : []));
}

/** `onOpen` absent: a view-only row (no ›, nothing to press). */
function TodoRow({ item, highlight, gone, onOpen }: { item: TodoItem; highlight: boolean; gone?: ReadonlySet<string>; onOpen?: (item: ItemRef) => void }) {
  const { t, enumLabel, locale } = useI18n();
  const tagKey = item.feedback_tag ? FEEDBACK_TAGS[item.feedback_tag] : undefined;
  const tag = tagKey ? t("soul_inbox.feedback.label", { category: t(tagKey) }) : null;
  // 受刑计划变更: which kind of request (加项 / 减项 · 重开审判), in the desk's words.
  const requestKind = (item as TodoItemExtra).request_kind;
  const request = requestKind ? t(`sentence_plan.request_kinds.${requestKind}`) : null;
  // S4: every line here is a label, an identifier or a time -- one line each, long-press for the whole.
  // 待我选站 (O-1): who convened it and where this realm stands, then 「已在门口等 · N 天」 or 「前面还有 N 站」 -- no time.
  const pick = item.kind === "pick" ? pickRowLines(item as TodoItemExtra, t, (civ) => enumLabel("souls.civilizations", civ).label ?? "", locale) : null;
  // 城隍初审(第五十三批 M-1):状态(枉死照样带上)/ 城隍 · 出身地。
  const extra = item as TodoItemExtra;
  const cityGod =
    item.kind === "city_god"
      ? [
          [t(`cityGodCases.status.${extra.city_god_status ?? "PENDING"}`), extra.untimely ? t("cityGodCases.untimely_badge") : null].filter(Boolean).join(" · "),
          [extra.city_god_name, extra.origin_location].filter(Boolean).join(" · "),
        ]
      : null;
  // 枉死申诉(第五十九批 M-3):城隍 · 冤情等级 / 已申诉 · 待审 · 月-日。
  const wangsi =
    item.kind === "wangsi"
      ? [
          t("officer_app.wangsi.row_meta", { city_god: extra.city_god_name ?? "", level: extra.grievance_level ? t(`judgment.grievance_levels.${extra.grievance_level}`) : t("judgment.wangsi.unset") }),
          `${t("judgment.grievance_statuses.FILED")} · ${formatWhen(item.created_at).slice(5, 10)}`,
        ]
      : null;
  const lines = pick
    ? [{ one: pick.meta }, { one: pick.wait }]
    : wangsi
      ? wangsi.map((one) => ({ one }))
      : cityGod
        ? cityGod.filter(Boolean).map((one) => ({ one }))
        : [tag, request, extra.soul_name, item.soul_code, localNodeName(item, locale, t), formatWhen(item.created_at)].filter((x): x is string => !!x).map((one) => ({ one }));
  return (
    <Row
      testID={`todo-row-${item.kind}-${item.id}`}
      glyph={pick?.atGate ? "◌" : "◐"}
      strong
      title={todoTitle(item, t, locale) || t(`officer_app.kinds.${item.kind}`)}
      lines={lines}
      highlight={highlight}
      gone={gone?.has(goneKey({ type: "todo", kind: item.target.kind, id: item.target.id }))}
      right={onOpen ? <Txt tone="muted">›</Txt> : undefined}
      onPress={
        onOpen
          ? () => {
              if (isTodoKind(item.target.kind)) onOpen({ kind: item.target.kind, id: item.target.id });
            }
          : undefined
      }
    />
  );
}

const styles = StyleSheet.create({
  summary: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space[3], paddingHorizontal: space[5] },
  summaryText: { flex: 1 },
  pending: { borderWidth: 1, borderStyle: "dashed", borderRadius: radius.control, paddingHorizontal: space[2], paddingVertical: 2 },
  failure: { paddingHorizontal: space[5], paddingVertical: space[3], gap: space[2] },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: space[3] },
  summaryClear: { minHeight: 44, justifyContent: "center" },
});
