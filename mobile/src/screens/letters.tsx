/**
 * The 书信 tab (handoff "灵魂簿 App · 聊天" 1b / 1e): the conversation list and
 * the "find someone" screen.
 *
 * The list is cut in two and never interleaved (1a): the hall on top as its own
 * section — the current hall, then halls left behind, sealed — a solid rule,
 * then souls, newest first. Whether a soul is mutual is not a section; it shows
 * inside the conversation.
 *
 * iOS and Android differ in behaviour only (1e): iOS puts "new" in the title
 * bar as a 44pt framed plus; Android puts a 56dp square FAB bottom right and a
 * search icon in the bar. Corners stay 0, no ripple, no elevation.
 */
import { soulErrorCode } from "@soulledger/core/api/soul";
import { soulChatApi, soulChatErrorMessage, type SoulChatLookupResult, type SoulConversation } from "@soulledger/core/api/soul-chat";
import { soulSocialApi, type PaginatedSoulCards, type SoulCard } from "@soulledger/core/api/soul-social";
import { useNavigation, type NavigationProp } from "@react-navigation/native";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { FlatList, Platform, Pressable, StyleSheet, View } from "react-native";

import { useChat, type Chat } from "../chat";
import { letterWait } from "@soulledger/core/domain/letters";
import { CLOSED_REASONS, chatSections } from "@soulledger/core/domain/soulChat";
import { isCompleteCode, listStamp, normalizeCode } from "../chatRules";
import { Icon } from "@soulledger/mobile-ui/src/emblems";
import { family, quoteFamily } from "@soulledger/mobile-ui/src/fonts";
import { useI18n } from "@soulledger/mobile-ui/src/i18n";
import { TAG_GLYPH } from "../rules";
import { useCurrentHall } from "../useCurrentHall";
import { useNow } from "../useNow";
import { radius, touch, type Theme, RECEDE_OPACITY, typeScale, GUTTER_PT } from "@soulledger/mobile-ui/src/theme";
import { Button, Empty, FadeIn, Input, Notice, OneLine, PageEmptyArt, Screen, SectionLabel, Skeleton, Txt, pressedFace, shade, useLayout, usePullRefresh, useReloadOnReconnect, useTheme } from "@soulledger/mobile-ui/src/ui";
import type { AppStackParams } from "../navTypes";

export const ANDROID = Platform.OS === "android";
/** The ground of my own letter: s2, a step off the page — not a colour. */
export const wash = (t: Theme) => t.s2;

/** A hall's name in the interface language (`hall_names`); the server's simplified-Chinese `hall` otherwise. */
export function hallOf(c: SoulConversation, locale: string): string {
  return c.hall_names?.[locale] || c.hall;
}

/** The newest text in a room: what the row previews and when it sorts. */
export function lastOf(chat: Chat, roomId: string) {
  const messages = chat.timeline.rooms[roomId]?.messages;
  return messages?.length ? messages[messages.length - 1] : null;
}

/** A 30pt square with one character: a soul's initial, or the hall's glyph. */
export function Glyph({ text, tone, dotted, size = 30 }: { text: string; tone: "ink" | "muted" | "subtle"; dotted?: boolean; size?: number }) {
  const t = useTheme();
  const color = tone === "ink" ? t.ink : tone === "muted" ? t.inkMuted : t.inkSubtle;
  return (
    <View
      style={[
        styles.glyph,
        { width: size, height: size, borderColor: tone === "ink" ? t.ink : t.hair2, borderStyle: dotted ? "dotted" : "solid" },
      ]}
    >
      <Txt style={[styles.glyphText, { color, fontSize: size < 20 ? 9.5 : 13 }]}>{text.slice(0, 1)}</Txt>
    </View>
  );
}

/**
 * 第三十批 淡染, as `Badge`: no frame, radius 4, 28 high. `waiting` (待回复, 审核中: not settled yet) is the warn
 * tint; `marked` (互关) and `quiet` (已闭 / 封存 / 公开范围) are neutral — card2 under --sub, `marked` in ink.
 */
/**
 * `glyph` (v3: glyph + word, `TAG_GLYPH` in rules.ts) sits before the word, from the bundled glyph
 * font. It is hidden from screen readers: the tag is one accessible element labelled by the word.
 */
export function Tag({ text, tone, glyph, testID }: { text: string; tone: "waiting" | "marked" | "quiet"; glyph?: string; testID?: string }) {
  const t = useTheme();
  const color = tone === "waiting" ? t.warn : tone === "marked" ? t.ink : t.inkMuted;
  return (
    <View
      testID={testID}
      accessible
      accessibilityLabel={text}
      style={[styles.tag, { backgroundColor: tone === "waiting" ? t.warnBg : t.s2 }]}
    >
      {glyph ? (
        <Txt
          testID={testID ? `${testID}-glyph` : undefined}
          accessibilityElementsHidden
          importantForAccessibility="no"
          style={[styles.tagText, styles.tagGlyph, { color }]}
        >
          {glyph}
        </Txt>
      ) : null}
      {/* S4: a status tag keeps to one line (like `Badge`; the label above carries the whole word). */}
      <Txt numberOfLines={1} style={[styles.tagText, styles.shrink, { color }]}>
        {text}
      </Txt>
    </View>
  );
}

function ListLabel({ text }: { text: string }) {
  const t = useTheme();
  const { gutter } = useLayout();
  return (
    <View style={[styles.sectionLabel, { paddingHorizontal: gutter, borderBottomColor: t.hair }]}>
      <SectionLabel>{text}</SectionLabel>
    </View>
  );
}

function Row({
  testID,
  onPress,
  glyph,
  title,
  tag,
  stamp,
  preview,
  hint,
  waiting,
  unread,
  hall,
  dim,
}: {
  testID: string;
  onPress: () => void;
  glyph: ReactNode;
  title: string;
  tag?: ReactNode;
  stamp?: string;
  preview?: string;
  hint?: string;
  /** Under the last letter: the hall has not answered it, and how long it has waited (4-D9). */
  waiting?: string;
  unread?: boolean;
  hall?: boolean;
  dim?: boolean;
}) {
  const t = useTheme();
  const { t: tr } = useI18n();
  const { gutter, twoLine } = useLayout();
  // S4: the name and the time keep to one line each; above 1.5× text the time moves under the name.
  const time = stamp ? (
    <OneLine testID={`${testID}-stamp`} variant="valueSm" tone="subtle" onPress={onPress}>
      {stamp}
    </OneLine>
  ) : null;
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={unread ? `${title}, ${tr("soul_app.chat.unread")}` : title}
      onPress={onPress}
      style={({ pressed }) => [
        styles.row,
        { paddingHorizontal: gutter, borderBottomColor: hall ? t.hair2 : t.hair },
        hall && { backgroundColor: t.s1, borderLeftWidth: 3, borderLeftColor: t.ink, paddingLeft: gutter - 3 },
        dim && { opacity: RECEDE_OPACITY },
        // A1: no ground takes `hair`; the hall row's s1 darkens (`pressedFace`).
        pressed && pressedFace(t, hall ? t.s1 : undefined),
      ]}
    >
      {glyph}
      <View style={styles.fill}>
        <View style={styles.rowHead}>
          <OneLine style={[styles.rowTitle, { fontFamily: family.ui[hall ? 600 : 500] }]} onPress={onPress}>
            {title}
          </OneLine>
          {tag}
          <View style={styles.fill} />
          {twoLine ? null : time}
        </View>
        {twoLine ? time : null}
        {preview ? (
          <Txt numberOfLines={2} style={[styles.preview, { color: t.inkMuted, fontFamily: quoteFamily(preview) }]}>
            {preview}
          </Txt>
        ) : hint ? (
          <Txt variant="caption" tone="subtle" style={styles.hint}>
            {hint}
          </Txt>
        ) : null}
        {waiting ? (
          <Txt testID={`${testID}-waiting`} variant="caption" tone="subtle" style={styles.hint}>
            {waiting}
          </Txt>
        ) : null}
      </View>
      {unread ? <View testID={`${testID}-unread`} style={[styles.dot, { backgroundColor: t.ink }]} /> : null}
    </Pressable>
  );
}

/** Android's "new": a 56dp square in 匾色 (the primary action), bottom right. No elevation, no ripple (1e). */
export function Fab({ onPress, label }: { onPress: () => void; label: string }) {
  const t = useTheme();
  return (
    <Pressable
      testID="chat-fab"
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={({ pressed }) => [styles.fab, { backgroundColor: pressed ? shade(t.ink) : t.ink }]}
    >
      <Icon name="plus" size={22} color={t.s0} strokeWidth={1.5} />
    </Pressable>
  );
}

export function LettersScreen() {
  const { gutter } = useLayout();
  const t = useTheme();
  const { t: tr, locale } = useI18n();
  const chat = useChat();
  const hallName = useCurrentHall();
  const navigation = useNavigation<NavigationProp<AppStackParams>>();
  const now = useNow();
  const open = (c: SoulConversation) => navigation.navigate("Conversation", { id: c.id });
  const [opening, setOpening] = useState(false);
  const openHall = async (c: SoulConversation | null) => {
    if (c) return open(c);
    if (opening) return;
    setOpening(true);
    try {
      open(await chat.openInbox());
    } catch {
      // The list's own notice says when chat is down; nothing else to add here.
    } finally {
      setOpening(false);
    }
  };
  const lastTs = useCallback((roomId: string) => lastOf(chat, roomId)?.ts ?? 0, [chat]);
  const pull = usePullRefresh(false, () => chat.reload());
  // 书信不在切回时重载(会话开销大),但断网恢复时重载一次;没配 Matrix 时不重试,那是设计如此。
  const reloadOnReconnect = useCallback(() => {
    if (chat.availability !== "not_configured") void chat.reload();
  }, [chat]);
  useReloadOnReconnect(reloadOnReconnect);

  if (chat.availability === "not_configured") {
    return (
      <Screen scroll={false} edges={["left", "right"]}>
        <View style={[styles.pad, { paddingHorizontal: gutter }]}>
          <Notice tone="neutral" testID="chat-not-configured">
            {tr("soul_app.chat.not_configured")}
          </Notice>
        </View>
      </Screen>
    );
  }
  if (!chat.conversations) {
    return (
      <Screen scroll={false} edges={["left", "right"]}>
        <View style={[styles.pad, { paddingHorizontal: gutter }]}>
          {chat.listError ? (
            <Notice tone="neutral" onRetry={() => void chat.reload()} testID="chat-list-error">
              {tr("soul_app.chat.unavailable.list")}
            </Notice>
          ) : (
            <Skeleton lines={4} testID="chat-loading" />
          )}
        </View>
      </Screen>
    );
  }

  const { hall, sealedHalls, souls } = chatSections([...chat.conversations, ...Object.values(chat.gone)], lastTs);
  const hallGlyph = tr("soul_app.chat.section.hall");
  const preview = (c: SoulConversation) => {
    const last = lastOf(chat, c.room_id);
    return { stamp: last ? listStamp(last.ts, now) : undefined, preview: last?.body, unread: (chat.timeline.rooms[c.room_id]?.unread ?? 0) > 0 };
  };
  const hallWait = (c: SoulConversation) => {
    const last = lastOf(chat, c.room_id);
    if (!last || last.sender !== chat.me) return undefined;
    const { unit, n } = letterWait(last.ts, now);
    return tr("soul_app.waiting.hall", { wait: tr(`common.duration.${unit}`, { n: String(n) }) });
  };
  // Read-only — the other soul reborn, its account closed, my request declined, a block either way: 已闭, never 待回复.
  const shut = (c: SoulConversation) => (CLOSED_REASONS as readonly unknown[]).includes(c.refusal);
  const awaiting = (c: SoulConversation) =>
    c.throttled && c.initiated_by_me && !(chat.timeline.rooms[c.room_id]?.messages ?? []).some((m) => m.sender !== chat.me);

  return (
    <View style={styles.fill}>
      {/* The halls are a handful and sit in the header; the souls are the list — a FlatList, since
          every conversation a soul ever had stays in it. */}
      <Screen scroll={false} edges={["left", "right"]} testID="letters">
        <FadeIn style={styles.fill}>
          {pull.frame(
          <FlatList
            testID="letters-list"
            data={souls}
            keyExtractor={conversationKey}
            {...pull.props}
            keyboardShouldPersistTaps="handled"
            ListHeaderComponent={
              <>
                {chat.availability === "unavailable" ? (
                  <View style={[styles.pad, { paddingHorizontal: gutter }]}>
                    <Notice tone="neutral" onRetry={chat.reconnect} testID="chat-unavailable">
                      {tr("soul_app.chat.unavailable.list")}
                    </Notice>
                  </View>
                ) : null}
                <ListLabel text={tr("soul_app.chat.section.hall")} />
                <Row
                  testID="hall-row"
                  hall
                  onPress={() => void openHall(hall)}
                  glyph={<Glyph text={hallGlyph} tone="ink" />}
                  title={tr("soul_app.chat.hall.title", { hall: (hall && hallOf(hall, locale)) || hallName })}
                  hint={tr("soul_app.chat.hall.hint")}
                  {...(hall ? preview(hall) : {})}
                  waiting={hall ? hallWait(hall) : undefined}
                />
                {sealedHalls.map((c) => (
                  <Row
                    key={c.id}
                    testID={`hall-sealed-${c.id}`}
                    onPress={() => open(c)}
                    glyph={<Glyph text={hallGlyph} tone="subtle" dotted />}
                    title={tr("soul_app.chat.hall.title", { hall: hallOf(c, locale) })}
                    tag={<Tag text={tr("soul_app.chat.badge.sealed")} tone="quiet" glyph={TAG_GLYPH.sealed.glyph} />}
                    {...preview(c)}
                  />
                ))}
                <View testID="section-rule" style={{ height: 1, backgroundColor: t.hair2 }} />
                <ListLabel text={tr("soul_app.chat.section.souls")} />
              </>
            }
            ListEmptyComponent={
              <View testID="chat-empty" style={styles.empty}>
                <PageEmptyArt />
                <Txt variant="nav">{tr("soul_app.chat.empty.title")}</Txt>
                <Txt variant="body" tone="subtle" style={styles.center}>
                  {tr("soul_app.chat.empty.body")}
                </Txt>
                <Button testID="chat-empty-find" title={tr("soul_app.chat.new")} onPress={() => navigation.navigate("FindSoul")} style={styles.emptyButton} />
              </View>
            }
            renderItem={({ item: c }) => (
              <Row
                testID={`soul-row-${c.id}`}
                onPress={() => open(c)}
                glyph={<Glyph text={c.peer_name} tone={shut(c) ? "subtle" : "muted"} dotted={awaiting(c) || shut(c)} />}
                title={c.peer_name}
                dim={shut(c)}
                tag={
                  shut(c) ? (
                    <Tag testID={`closed-${c.id}`} text={tr("soul_app.chat.badge.closed")} tone="quiet" glyph={TAG_GLYPH.closed.glyph} />
                  ) : awaiting(c) ? (
                    <Tag testID={`awaiting-${c.id}`} text={tr("soul_app.chat.badge.awaiting")} tone="waiting" glyph={TAG_GLYPH.awaiting.glyph} />
                  ) : undefined
                }
                {...preview(c)}
              />
            )}
            ListFooterComponent={ANDROID ? <View style={styles.fabSpace} /> : null}
          />
          )}
        </FadeIn>
      </Screen>
      {ANDROID ? <Fab label={tr("soul_app.chat.new")} onPress={() => navigation.navigate("FindSoul")} /> : null}
    </View>
  );
}

const conversationKey = (c: SoulConversation) => c.id;

/** Follow the `next` links to the end. ponytail: 50 pages (1,000 souls) cap, a guard against a server that never says "last". */
async function everyPage(load: (page: number) => Promise<PaginatedSoulCards>): Promise<SoulCard[]> {
  const all: SoulCard[] = [];
  for (let page = 1; page <= 50; page++) {
    const r = await load(page);
    all.push(...r.results);
    if (!r.next) break;
  }
  return all;
}

// ── find ───────────────────────────────────────────────────────────────

type Lookup = { state: "idle" } | { state: "busy" } | { state: "found"; card: SoulChatLookupResult } | { state: "not_found" } | { state: "error"; key: string; params?: Record<string, string> };

export function FindSoulScreen() {
  const { gutter } = useLayout();
  const t = useTheme();
  const { t: tr } = useI18n();
  const chat = useChat();
  const navigation = useNavigation<NavigationProp<AppStackParams>>();
  const [code, setCode] = useState("");
  const [lookup, setLookup] = useState<Lookup>({ state: "idle" });
  // "error": the circle failed to load — said so, with a retry, rather than shown as an empty circle.
  const [circle, setCircle] = useState<{ card: SoulCard; mutual: boolean }[] | null | "error">(null);
  const [circleTry, setCircleTry] = useState(0);
  const [opening, setOpening] = useState<number | null>(null);

  useEffect(() => {
    let alive = true;
    // Every page of both lists: a soul followed on page 2 is still in the circle, and still mutual.
    Promise.all([everyPage(soulSocialApi.following), everyPage(soulSocialApi.followers)])
      .then(([following, followers]) => {
        if (!alive) return;
        const back = new Set(followers.map((c) => c.user_id));
        const out = new Set(following.map((c) => c.user_id));
        const seen = new Set<number>();
        const rows = [...following, ...followers]
          .filter((c) => c.is_active && !seen.has(c.user_id) && seen.add(c.user_id))
          .map((card) => ({ card, mutual: back.has(card.user_id) && out.has(card.user_id) }));
        setCircle(rows);
      })
      .catch(() => alive && setCircle("error"));
    return () => {
      alive = false;
    };
  }, [circleTry]);

  // `typed`: the submit event's own text — the `code` in this closure can be a keystroke behind.
  const find = async (typed = code) => {
    const normalized = normalizeCode(typed);
    if (!isCompleteCode(normalized)) return setLookup({ state: "error", key: "soul_app.chat.errors.invalid_code" });
    setLookup({ state: "busy" });
    try {
      setLookup({ state: "found", card: await soulChatApi.lookup(normalized) });
    } catch (error) {
      const code = soulErrorCode(error);
      // One sentence for every miss (1a rule 二): no such code, yourself, a past life, an officer.
      if (code === "not_found") setLookup({ state: "not_found" });
      else setLookup({ state: "error", ...soulChatErrorMessage(error) });
    }
  };

  // A soul found by code is opened with the lookup's one-time ticket, a soul from the circle by its id (decision 29).
  const write = async (userId: number, ticket?: string) => {
    if (opening !== null) return;
    setOpening(userId);
    try {
      const c = await chat.openDirect(ticket ? { ticket } : userId);
      navigation.navigate("Conversation", { id: c.id });
    } catch (error) {
      setLookup({ state: "error", ...soulChatErrorMessage(error) });
    } finally {
      setOpening(null);
    }
  };

  return (
    <Screen edges={["left", "right", "bottom"]} testID="find-soul">
      <View style={[styles.findBlock, { paddingHorizontal: gutter }, { borderBottomColor: t.hair }]}>
        <Input
          testID="find-code"
          label={tr("soul_app.chat.find.by_code")}
          hint={tr("soul_app.chat.find.code_hint")}
          invalid={lookup.state === "error"}
          mono
          value={code}
          onChangeText={(v) => {
            setCode(v);
            if (lookup.state !== "idle") setLookup({ state: "idle" });
          }}
          onSubmitEditing={(e) => void find(e.nativeEvent.text)}
          placeholder={tr("soul_app.chat.find.code_placeholder")}
          autoCapitalize="characters"
          autoCorrect={false}
          // As on the login screen: a pinyin / kana keyboard would compose the letters of a code into words.
          keyboardType="ascii-capable"
          maxLength={16}
          returnKeyType="search"
        />
        <Button testID="find-submit" kind="secondary" title={tr("soul_app.chat.find.title")} busy={lookup.state === "busy"} onPress={() => void find()} />
        {lookup.state === "found" ? (
          <View testID="find-result" style={[styles.card, { borderColor: t.hair, backgroundColor: t.s1 }]}>
            <View style={styles.fill}>
              <Txt variant="bodyLg">{lookup.card.display_name}</Txt>
            </View>
            <Pressable
              testID="find-write"
              accessibilityRole="button"
              onPress={() => void write(lookup.card.user_id, lookup.card.ticket)}
              style={({ pressed }) => [styles.write, { backgroundColor: pressed ? shade(t.ink) : t.ink }]}
            >
              <Txt style={[styles.writeText, { color: t.s0 }]}>{tr("soul_app.chat.find.write")}</Txt>
            </Pressable>
          </View>
        ) : lookup.state === "not_found" ? (
          <Empty testID="find-not-found" text={tr("soul_app.chat.find.not_found")} />
        ) : lookup.state === "error" ? (
          <Notice tone="neg" testID="find-error">
            {tr(lookup.key, lookup.params)}
          </Notice>
        ) : null}
      </View>
      <View style={[styles.findBlock, { paddingHorizontal: gutter }]}>
        <SectionLabel>{tr("soul_app.chat.find.from_circle")}</SectionLabel>
        <Txt variant="meta" tone="subtle">
          {tr("soul_app.chat.find.circle_hint")}
        </Txt>
        {circle === null ? (
          <Skeleton lines={2} />
        ) : circle === "error" ? (
          <Notice tone="neutral" onRetry={() => {
              setCircle(null);
              setCircleTry((n) => n + 1);
            }} testID="circle-error">
            {tr("soul_app.chat.find.circle_error")}
          </Notice>
        ) : (
          <View style={[styles.circle, { backgroundColor: t.hair }]}>
            {circle.map(({ card, mutual }) => (
              <Pressable
                key={card.user_id}
                testID={`circle-${card.user_id}`}
                accessibilityRole="button"
                onPress={() => void write(card.user_id)}
                style={({ pressed }) => [styles.circleRow, { backgroundColor: pressed ? t.s1 : t.s0 }]}
              >
                <Txt variant="body" style={styles.fill}>
                  {card.display_name}
                </Txt>
                <Tag
                  testID={`circle-tag-${card.user_id}`}
                  text={tr(mutual ? "soul_app.chat.badge.mutual" : "soul_app.chat.badge.following")}
                  tone={mutual ? "marked" : "quiet"}
                  glyph={mutual ? TAG_GLYPH.mutual.glyph : undefined}
                />
              </Pressable>
            ))}
          </View>
        )}
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  shrink: { flexShrink: 1 },
  center: { textAlign: "center" },
  pad: { padding: GUTTER_PT },
  sectionLabel: { paddingTop: 12, paddingBottom: 8, borderBottomWidth: 1 },
  row: { flexDirection: "row", gap: 12, alignItems: "flex-start", paddingVertical: 16, borderBottomWidth: 1, minHeight: 64 },
  rowHead: { flexDirection: "row", alignItems: "center", gap: 8 },
  rowTitle: { ...typeScale.md, flexShrink: 1 },
  preview: { ...typeScale.md, marginTop: 4 },
  hint: { marginTop: 4 },
  dot: { width: 8, height: 8, marginTop: 8 },
  glyph: { borderWidth: 1, alignItems: "center", justifyContent: "center" },
  glyphText: { fontFamily: family.ui[500] },
  tag: { flexDirection: "row", alignItems: "center", gap: 4, minHeight: touch.tag, borderRadius: radius.control, paddingHorizontal: 8, paddingVertical: 4 },
  tagText: { fontFamily: family.ui[500], ...typeScale.sm },
  tagGlyph: { fontFamily: family.glyph },
  empty: { alignItems: "center", gap: 12, paddingHorizontal: 24, paddingTop: 48, paddingBottom: 48 },
  emptyButton: { alignSelf: "stretch", marginTop: 4 },
  fab: { position: "absolute", right: 16, bottom: 16, width: 56, height: 56, alignItems: "center", justifyContent: "center" },
  fabSpace: { height: 88 },
  findBlock: { paddingHorizontal: GUTTER_PT, paddingVertical: 16, gap: 12, borderBottomWidth: 1, borderBottomColor: "transparent" },
  card: { flexDirection: "row", alignItems: "center", gap: 12, borderWidth: 1, borderRadius: radius.dialog, padding: 16 },
  write: { minHeight: ANDROID ? 48 : 44, paddingHorizontal: 12, alignItems: "center", justifyContent: "center" },
  writeText: { fontFamily: family.ui[600], ...typeScale.xs },
  circle: { gap: 2 },
  circleRow: { flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 12, paddingHorizontal: 2, minHeight: ANDROID ? 48 : 44 },
});
