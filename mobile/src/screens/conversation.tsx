/**
 * One conversation (handoff 1c ①–⑦, 1d): a soul, or a hall.
 *
 * The state comes from `chatMode` (@soulledger/core/domain/soulChat): the server's facts for this
 * conversation plus what this device's timeline has seen. Each state changes
 * three things and nothing else — the band under the title, how the bubbles
 * look, and what sits where the composer would be:
 *
 *   free / incoming / outgoing_open / hall  → a composer
 *   outgoing_locked                         → a dotted line and the mono time it opens (never a disabled box)
 *   muted                                   → no composer; the hall button right under the reason
 *   closed / hall_sealed                    → no composer at all (as sealed past lives: no after-image)
 *
 * Images (2026-10-10): the composer of a free conversation and of the hall also has the 图 key;
 * an image is its own message (chatImages.tsx). A request room (throttled) has no key: a request is text.
 *
 * `chat_unavailable` is not a state of the conversation but of the service: the
 * composer stays and still takes text — it queues — and only the send key
 * steps down to secondary (1c ⑦).
 */
import { soulChatApi, soulChatErrorMessage, type SoulConversation } from "@soulledger/core/api/soul-chat";
import { soulSocialApi } from "@soulledger/core/api/soul-social";
import { hasRead, type ChatMessage } from "@soulledger/core/api/matrix";
import { useFocusEffect, useNavigation, type NavigationProp } from "@react-navigation/native";
import * as Clipboard from "expo-clipboard";
import { memo, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import {
  Animated,
  FlatList,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  StyleSheet,
  TextInput,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useChat, type Outgoing } from "../chat";
import { useCommittedSend } from "../composing";
import { chatMode, type ChatMode, type ClosedReason } from "@soulledger/core/domain/soulChat";
import { groupLetters, type LetterFacts, type LetterGroup } from "@soulledger/core/domain/letters";
import { hhmm } from "@soulledger/core/domain/dates";
import { bubbleStamp, dayOf } from "../chatRules";
import { PlaqueFrame, usePageTheme } from "../chrome";
import { Icon } from "@soulledger/mobile-ui/src/emblems";
import { family, quoteFamily } from "@soulledger/mobile-ui/src/fonts";
import { useI18n } from "@soulledger/mobile-ui/src/i18n";
import { daysLeft, formatStamp, TAG_GLYPH } from "../rules";
import { mutedReasonOf } from "../socialStatus";
import { radius, touch, PENDING_OPACITY, RECEDE_OPACITY, typeScale, LETTER_GROUP_GAP, GUTTER_PT } from "@soulledger/mobile-ui/src/theme";
import { useToast } from "@soulledger/mobile-ui/src/feedback";
import { Button, FadeModal, Interp, Loader, Notice, OneLine, Skeleton, SmallButton, ThemeContext, Txt, shade, useLandingFade, useReducedMotion, useTheme, Press, useLayout } from "@soulledger/mobile-ui/src/ui";
import { useSubmit } from "@soulledger/mobile-ui/src/useSubmit";
import type { AppStackParams } from "../navTypes";
import { useCurrentHall } from "../useCurrentHall";
import { useNow } from "../useNow";
import { CHAT_IMAGE_MAX, ChatImageMessage, ChatImageViewer, ImageButton, LetterPicture, PendingImage, ROW_HIT } from "./chatImages";
import { compressWithSize, pickImages } from "./circleMedia";
import { ANDROID, Glyph, Tag, hallOf, wash } from "./letters";

type Line =
  | { kind: "day"; key: string; day: string }
  | { kind: "message"; key: string; m: ChatMessage; mine: boolean }
  | { kind: "group"; key: string; group: LetterGroup<ChatMessage> }
  | { kind: "pending"; key: string; o: Outgoing };

const lineKey = (line: Line) => line.key;
/** One empty list for a room sync has not brought yet, so the memos below see the same "nothing" each render. */
const NO_MESSAGES: ChatMessage[] = [];

const Mono = ({ children, tone = "muted" }: { children: string; tone?: "muted" | "negInk" }) => (
  <Txt variant="valueSm" tone={tone}>
    {children}
  </Txt>
);

export function ConversationScreen({ id, landed }: { id: string; landed?: boolean }) {
  const { gutter } = useLayout();
  const t = useTheme();
  const { t: tr, locale } = useI18n();
  const chat = useChat();
  const insets = useSafeAreaInsets();
  const hallName = useCurrentHall();
  const navigation = useNavigation<NavigationProp<AppStackParams>>();
  // The draft lives in the Dock (R2): a keystroke re-renders the composer, not this screen and its thread.
  const toast = useToast();
  const [viewing, setViewing] = useState<number | null>(null);
  const [picking, setPicking] = useState(false);
  /** `undefined`: not asked yet, or the status could not be read. `null`: the server says no mute is running. */
  const [mutedUntil, setMutedUntil] = useState<string | null | undefined>(undefined);
  const [mutedReason, setMutedReason] = useState<string | null>(null);
  // 书信申请的拒绝与拉黑 (2026-11-01): one request at a time; the block asks first.
  const { busy: deciding, run } = useSubmit();
  const [askBlock, setAskBlock] = useState(false);
  // The server said yes but the list could not be read again: read-only anyway (1c ⑥), until a newer list speaks.
  const [blockedOver, setBlockedOver] = useState<SoulConversation[] | null | undefined>(undefined);
  const list = useRef<FlatList<Line>>(null);
  // `gone`: it left the list while open — the server closed it; still readable (1c ⑥).
  const c = chat.conversations?.find((row) => row.id === id) ?? chat.gone[id] ?? null;
  const room = c ? chat.timeline.rooms[c.room_id] : undefined;
  const messages = room?.messages ?? NO_MESSAGES;
  const now = useNow();

  const mode: ChatMode | null = c
    ? chatMode(c, {
        now,
        peerHasSpoken: messages.some((m) => m.sender !== chat.me),
        // A reply still on its way counts: 拒绝 / 拉黑 must not stay on offer under it. A failed one has not been said.
        iHaveSpoken: messages.some((m) => m.sender === chat.me) || chat.outbox.some((o) => o.conversationId === c.id && o.state !== "failed"),
        refused: blockedOver === chat.conversations ? { code: "peer_blocked", retryAt: null } : (chat.refused[c.id] ?? null),
      })
    : null;

  // Older history a page at a time: once when the room opens with only what sync
  // brought, then each time the reader nears the top. One request at a time — the
  // list's end-reached fires again and again while the reader lingers up there, and
  // a ref, because two of those can land before the re-render.
  const roomId = c?.room_id;
  const prevBatch = room?.prevBatch;
  const { loadOlder, markRead } = chat;
  const olderBusy = useRef(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const older = useCallback(() => {
    if (!roomId || !prevBatch || olderBusy.current) return;
    olderBusy.current = true;
    setLoadingOlder(true);
    void loadOlder(roomId).finally(() => {
      olderBusy.current = false;
      setLoadingOlder(false);
    });
  }, [roomId, prevBatch, loadOlder]);
  const paged = useRef(false);
  useEffect(() => {
    if (paged.current || !prevBatch) return;
    paged.current = true;
    older();
  }, [prevBatch, older]);

  // A new newest letter (theirs, or a send of mine) brings the thread back down to it.
  // Keyed on the newest only: a page of older history must not pull the reader down.
  const newestId = messages.length ? messages[messages.length - 1].eventId : "";
  const outboxCount = chat.outbox.length;
  useEffect(() => {
    list.current?.scrollToOffset({ offset: 0, animated: true });
  }, [newestId, outboxCount]);

  // Mark what the other side wrote as read while this screen is in front.
  const lastTheirs = [...messages].reverse().find((m) => m.sender !== chat.me);
  const lastTheirsId = lastTheirs?.eventId;
  const unread = room?.unread ?? 0;
  useFocusEffect(
    useCallback(() => {
      if (roomId && lastTheirsId && unread > 0) markRead(roomId, lastTheirsId);
    }, [roomId, lastTheirsId, unread, markRead])
  );

  useEffect(() => {
    if (mode?.kind !== "muted") return;
    let alive = true;
    soulSocialApi
      .status()
      .then((s) => {
        if (!alive) return;
        setMutedUntil(s.muted_until);
        setMutedReason(mutedReasonOf(s));
      })
      .catch(() => {});
    return () => {
      alive = false;
      setMutedUntil(undefined);
    };
  }, [mode?.kind]);

  // The mute ran out, or was lifted, with this screen open: the list says "muted" until it is asked again. Once it
  // has answered, not again (the list may lag the status); while it cannot answer, again on each minute's tick.
  const { reload } = chat;
  const muteOver = mode?.kind === "muted" && mutedUntil !== undefined && (mutedUntil === null || Date.parse(mutedUntil) <= now);
  const muteReloaded = useRef(false);
  useEffect(() => {
    if (!muteOver) muteReloaded.current = false;
    else if (!muteReloaded.current) {
      void reload().then((ok) => {
        muteReloaded.current = ok;
      });
    }
  }, [muteOver, now, reload]);

  // Not in the list yet — a push for a letter newer than the last sync (audit 2026-10-17 #10):
  // ask for the list once, with the skeleton up, before saying it is closed.
  const missing = !c && !!chat.conversations && chat.availability !== "not_configured";
  const asked = useRef<string | null>(null);
  const [rechecked, setRechecked] = useState<string | null>(null);
  const [recheckFailed, setRecheckFailed] = useState(false);
  // A list that did not come back says nothing about this conversation: "closed" only from a list that did.
  const recheck = useCallback(() => {
    setRecheckFailed(false);
    void reload().then((ok) => (ok ? setRechecked(id) : setRecheckFailed(true)));
  }, [id, reload]);
  useEffect(() => {
    if (!missing || asked.current === id) return;
    asked.current = id;
    recheck();
  }, [missing, id, recheck]);

  // Bubbles: the timeline, day dividers, and this device's sends not yet echoed back. Memoized on what they are
  // made of, so a re-render that changed none of it (a minute ticking, a refusal elsewhere) hands the list the
  // same rows. No "" in the set: a message without a txn id (theirs, history) must not match a send with no event id yet.
  const conversationId = c?.id;
  const { outbox, me } = chat;
  const hallRoom = c?.kind === "OFFICER_INBOX";
  const { pending, rows } = useMemo(() => {
    const echoed = new Set(messages.flatMap((m) => (m.txnId ? [m.eventId, m.txnId] : [m.eventId])));
    const pending = outbox.filter((o) => o.conversationId === conversationId && !(o.eventId && echoed.has(o.eventId)) && !echoed.has(o.txnId));
    const lines: Line[] = [];
    let lastDay = "";
    if (hallRoom) {
      // 第六十四批: letters to the hall read as the officer app and the web read them -- one column, grouped by side
      // (the hall is one author here: the soul never sees officers' names), the soul's own groups on the card2 panel.
      const factsOf = (m: ChatMessage): LetterFacts => (m.sender === me ? { ts: m.ts, side: "soul", author: "me" } : { ts: m.ts, side: "hall", author: "hall" });
      for (const row of groupLetters(messages, factsOf)) {
        if (row.kind === "day") {
          lines.push(row);
          lastDay = row.day;
        } else lines.push({ kind: "group", key: row.key, group: row });
      }
      for (const o of pending) {
        const day = dayOf(o.ts);
        if (day !== lastDay) lines.push({ kind: "day", key: `d${day}`, day });
        lastDay = day;
        lines.push({ kind: "pending", key: o.txnId, o });
      }
      return { pending, rows: lines.reverse() };
    }
    for (const item of [...messages.map((m) => ({ ts: m.ts, m })), ...pending.map((o) => ({ ts: o.ts, o }))]) {
      const day = dayOf(item.ts);
      if (day !== lastDay) lines.push({ kind: "day", key: `d${day}`, day });
      lastDay = day;
      if ("m" in item) lines.push({ kind: "message", key: item.m.eventId, m: item.m, mine: item.m.sender === me });
      else lines.push({ kind: "pending", key: item.o.txnId, o: item.o });
    }
    // Inverted list: newest first.
    return { pending, rows: lines.reverse() };
  }, [messages, outbox, conversationId, me, hallRoom]);

  // The viewer pages through every image in the thread, oldest first, and opens on the one tapped.
  const gallery = useMemo(() => messages.flatMap((m) => (m.image ? [m.image] : [])), [messages]);
  const landedOn = landed ? lastTheirs?.eventId : undefined;
  const inboxRoom = hallRoom;
  const { progress, resend, dismiss } = chat;
  const draftBack = useRef<((text: string) => void) | null>(null);
  const composerOpen = !!mode && !["outgoing_locked", "muted", "lost", "closed", "hall_sealed"].includes(mode.kind);
  // The words are the soul's: a deleted letter goes back to the box, and is also copied when no box is showing.
  const takeBack = useCallback(
    (o: Outgoing) => {
      dismiss(o.txnId);
      if (o.image) return;
      draftBack.current?.(o.body);
      if (!composerOpen) {
        Clipboard.setStringAsync(o.body).then(
          () => toast(tr("soul_app.chat.receipt.copied"), "success"),
          () => {}
        );
      }
    },
    [dismiss, composerOpen, toast, tr]
  );
  // One function for as long as what the rows show is the same, so the list does not redraw every row each render.
  const renderLine = useCallback(
    ({ item: line }: { item: Line }) => {
      const read = (m: ChatMessage) => !inboxRoom && Object.keys(room?.readUpTo ?? {}).some((u) => u !== me && hasRead(room, u, m));
      const openImage = (imageId: string) => setViewing(Math.max(0, gallery.findIndex((g) => g.id === imageId)));
      if (line.kind === "day") {
        return inboxRoom ? (
          <HallDay day={line.day} />
        ) : (
          <Txt variant="value" tone="subtle" style={styles.day}>
            {line.day}
          </Txt>
        );
      }
      if (line.kind === "group") return <HallLetterGroup group={line.group} onOpenImage={openImage} />;
      if (line.kind === "pending") {
        if (inboxRoom && !line.o.image) return <HallPendingLetter o={line.o} onResend={() => resend(line.o.txnId)} onDismiss={() => takeBack(line.o)} now={now} />;
        return line.o.image ? (
          <PendingImage o={line.o} progress={progress[line.o.txnId]} onResend={() => resend(line.o.txnId)} onDismiss={() => takeBack(line.o)} />
        ) : (
          <PendingBubble o={line.o} onResend={() => resend(line.o.txnId)} onDismiss={() => takeBack(line.o)} now={now} />
        );
      }
      if (line.m.image) {
        const image = line.m.image;
        return (
          <ChatImageMessage
            image={image}
            mine={line.mine}
            ts={line.m.ts}
            now={now}
            onOpen={() => openImage(image.id)}
            receipt={line.mine ? tr(read(line.m) ? "soul_app.chat.receipt.read" : "soul_app.chat.receipt.sent") : undefined}
          />
        );
      }
      if (line.mine) return <Bubble mine m={line.m} now={now} read={read(line.m)} />;
      return <Bubble m={line.m} now={now} landed={line.m.eventId === landedOn} />;
    },
    [inboxRoom, room, me, progress, resend, takeBack, now, gallery, tr, landedOn]
  );
  // 第六十四批: the hall's status line, right above the box. No wait time on the soul's side (it would read as a nudge).
  const hallLast = pending.some((o) => o.state !== "failed") ? "soul" : messages.length ? (messages[messages.length - 1].sender === me ? "soul" : "hall") : null;

  const goHall = async () => {
    try {
      const inbox = await chat.openInbox();
      navigation.navigate("Conversation", { id: inbox.id });
    } catch {
      // chat_unavailable: the band at the top already says so.
    }
  };

  /** Their unanswered request, turned down this once: it leaves my list, so the screen closes. */
  const decline = async () => {
    if (!c) return;
    await run(async () => {
      try {
        await soulChatApi.decline(c.id);
        toast(tr("soul_app.chat.request.declined"), "success");
        await chat.reload(c.id);
        navigation.goBack();
      } catch (error) {
        const m = soulChatErrorMessage(error);
        toast(tr(m.key, m.params), "failure");
      }
    });
  };

  /** After the server says yes the list says `peer_blocked` and the screen turns read-only on its own; if the list cannot be read, `blockedOver` does it. */
  const block = async () => {
    if (!c) return;
    await run(async () => {
      try {
        await soulChatApi.block(c.id);
        setAskBlock(false);
        toast(tr("soul_app.chat.block.done"), "success");
        if (!(await chat.reload())) setBlockedOver(chat.conversations);
      } catch {
        toast(tr("soul_app.chat.block.failed"), "failure");
      }
    });
  };

  if (!c || !mode) {
    return (
      <View style={[styles.fill, { backgroundColor: t.s0 }]}>
        <PlaqueFrame testID="header">
          <Header onBack={navigation.goBack} title="" />
        </PlaqueFrame>
        <View style={[styles.pad, { paddingHorizontal: gutter }]}>
          {chat.availability === "not_configured" ? (
            <Notice tone="neutral" testID="chat-not-configured">
              {tr("soul_app.chat.not_configured")}
            </Notice>
          ) : recheckFailed || (!chat.conversations && chat.listError) ? (
            <Notice tone="neutral" onRetry={recheck} testID="conversation-recheck-failed">
              {tr("soul_app.chat.unavailable.list")}
            </Notice>
          ) : chat.conversations && rechecked === id ? (
            <Notice tone="neutral" testID="conversation-gone">
              {tr("soul_app.chat.errors.closed")}
            </Notice>
          ) : (
            <Skeleton lines={3} />
          )}
        </View>
      </View>
    );
  }

  const inbox = c.kind === "OFFICER_INBOX";
  const sealed = mode.kind === "closed" || mode.kind === "hall_sealed";
  const unavailable = chat.availability === "unavailable";

  /** True when a letter went into the outbox: the Dock then empties its box. */
  const send = (text: string) => {
    const body = text.trim();
    if (!body) return false;
    chat.send(c, body);
    return true;
  };

  // Images: the same picker and compression as the circle. Each lands in the outbox as its own message,
  // as the compressed file (the thing that is still there after a restart).
  const unfinished = pending.filter((o) => o.image && o.state !== "failed").length;
  const addImages = async () => {
    if (picking) return;
    const room = CHAT_IMAGE_MAX - unfinished;
    if (room <= 0) return toast(tr("soul_app.circle.media.limit", { max: String(CHAT_IMAGE_MAX) }), "failure");
    setPicking(true);
    try {
      const got = await pickImages(room);
      if (got === null) return toast(tr("soul_app.circle.media.permission"), "failure");
      if (got.unreadable) {
        const key = got.images.length ? "soul_app.circle.media.unreadable_some" : "soul_app.circle.media.unreadable";
        toast(tr(key, { n: String(got.unreadable) }), "failure");
      }
      if (!got.images.length) return;
      const files = await Promise.all(got.images.map(compressWithSize));
      chat.sendImages(c, files.map(({ file, width, height }) => ({ ...file, width, height })));
    } finally {
      setPicking(false);
    }
  };

  return (
    <KeyboardAvoidingView
      style={[styles.fill, { backgroundColor: t.s0 }]}
      // Both platforms: Android draws edge-to-edge (SDK 57), so the window no longer shrinks for the
      // keyboard (adjustResize) and the composer would sit under it.
      behavior="padding"
      // The dock already pads for the home indicator / gesture bar; over the keyboard that inset is a gap.
      keyboardVerticalOffset={-insets.bottom}
      testID={`conversation-${mode.kind}`}
    >
      {/* v2 补足 C15: a sub-page's title bar is the simplified plaque. */}
      <PlaqueFrame testID="header">
        {inbox ? (
          <HallHeader hall={hallOf(c, locale)} sealed={mode.kind === "hall_sealed"} onBack={navigation.goBack} />
        ) : (
          <Header
            onBack={navigation.goBack}
            title={c.peer_name}
            muted={sealed}
            subtitle={sealed ? undefined : tr(c.mutual ? "soul_app.chat.badge.mutual" : "soul_app.chat.badge.not_mutual")}
            right={
              <View style={styles.rightSlot}>
                {sealed ? <Tag testID="closed-tag" text={tr("soul_app.chat.badge.closed")} tone="quiet" glyph={TAG_GLYPH.closed.glyph} /> : null}
                {c.peer_user != null ? (
                  <PeerMenu
                    userId={c.peer_user}
                    name={c.peer_name}
                    onBlock={mode.kind === "closed" && mode.reason === "peer_blocked" ? undefined : () => setAskBlock(true)}
                  />
                ) : ANDROID ? null : (
                  <View style={styles.icon} />
                )}
              </View>
            }
          />
        )}
      </PlaqueFrame>
      {unavailable ? (
        <View testID="chat-unavailable" style={[styles.unavailable, { backgroundColor: t.s1, borderBottomColor: t.hair }]}>
          <View style={[styles.square, { backgroundColor: t.neg }]} />
          <Txt variant="body" tone="muted" style={styles.fill}>
            {tr("soul_app.chat.unavailable.banner")}
          </Txt>
          <Press testID="chat-reconnect" accessibilityRole="button" onPress={chat.reconnect} style={[styles.smallButton, { borderColor: t.faint }]}>
            <Txt variant="meta">
              {tr("soul_app.chat.unavailable.retry")}
            </Txt>
          </Press>
        </View>
      ) : null}
      <Band
        mode={mode}
        mutedUntil={mutedUntil ?? null}
        mutedReason={mutedReason}
        hall={hallName}
        onHall={() => void goHall()}
        now={now}
        onDecline={() => void decline()}
        onBlock={() => setAskBlock(true)}
      />
      {/* Inverted: offset 0 is the newest letter, so the thread opens there and stays there as the
          keyboard shrinks the view; older pages join at the far end (the top) without moving it.
          Muted: the history stays fully legible — not dimmed, not blurred (1c ⑤). Only sealed rooms recede. */}
      <FlatList
        ref={list}
        testID="thread"
        inverted
        data={rows}
        keyExtractor={lineKey}
        style={[styles.fill, sealed && styles.sealed]}
        contentContainerStyle={[styles.thread, { paddingHorizontal: gutter }]}
        keyboardShouldPersistTaps="handled"
        // Dragging the thread takes the keyboard down, as the system's messages do; iOS follows the finger.
        keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
        onEndReached={prevBatch ? older : undefined}
        onEndReachedThreshold={0.5}
        renderItem={renderLine}
        // Inverted, the header sits under the newest letter and the footer above the oldest.
        ListHeaderComponent={
          <>
            {/* Where the thread stops: the server's `closed_at` (the other soul's rebirth closed it). A declined
                request also has `closed_at`, but no rebirth: its band says why, without this line. */}
            {!inbox && c.closed_at && mode.kind === "closed" && mode.reason === "closed" ? (
              <Txt testID="closed-marker" variant="value" tone="subtle" style={styles.day}>
                {tr("soul_app.chat.closed.marker", { date: dayOf(Date.parse(c.closed_at)) })}
              </Txt>
            ) : null}
            {mode.kind === "outgoing_locked" && mode.rejected ? (
              <View style={styles.rejected}>
                <Notice tone="neg" testID="request-throttled">
                  <Interp text={tr("soul_app.chat.request.throttled")} parts={{ time: <Mono tone="negInk">{formatStamp(mode.nextAt) ?? ""}</Mono> }} variant="body" tone="negInk" />
                </Notice>
              </View>
            ) : null}
          </>
        }
        // Scrolling up reads the next page on its own; the button is for a screen reader, or a reader who stopped short.
        ListFooterComponent={
          !prevBatch ? null : loadingOlder ? (
            <View style={styles.older}>
              <Loader size={18} testID="chat-older-loading" />
            </View>
          ) : (
            <View style={styles.older}>
              <SmallButton testID="chat-older" title={tr("soul_app.chat.older")} onPress={older} />
            </View>
          )
        }
      />
      <ChatImageViewer images={gallery} index={viewing} onClose={() => setViewing(null)} />
      {mode.kind === "hall" && hallLast ? (
        <View style={[styles.hallState, { paddingHorizontal: gutter }]}>
          <Txt testID="hall-state" variant="body" tone="muted" style={styles.hallStateText}>
            {tr(hallLast === "soul" ? "soul_app.chat.state.awaiting_hall" : "soul_app.chat.state.awaiting_me")}
          </Txt>
        </View>
      ) : null}
      <Dock
        mode={mode}
        onSend={send}
        onImage={() => void addImages()}
        picking={picking}
        secondary={unavailable}
        hallName={hallName}
        onHall={() => void goHall()}
        bottom={insets.bottom}
        restore={draftBack}
      />
      <BlockSheet name={c.peer_name} open={askBlock} busy={deciding} onConfirm={() => void block()} onClose={() => setAskBlock(false)} />
    </KeyboardAvoidingView>
  );
}

// ── header ─────────────────────────────────────────────────────────────

function BackButton({ onBack }: { onBack: () => void }) {
  const t = useTheme();
  const { t: tr } = useI18n();
  return (
    <Press testID="header-back" accessibilityRole="button" accessibilityLabel={tr("common.back")} onPress={onBack} hitSlop={6} style={styles.icon}>
      {/* 1e: Android's back is an arrow, iOS's the chevron. */}
      <Icon name={Platform.OS === "android" ? "arrow" : "back"} size={Platform.OS === "android" ? 20 : 17} color={t.inkMuted} strokeWidth={1.4} />
    </Press>
  );
}

function Header({ onBack, title, subtitle, muted, right }: { onBack: () => void; title: string; subtitle?: string; muted?: boolean; right?: ReactNode }) {
  return (
    <View style={styles.header}>
      <BackButton onBack={onBack} />
      {/* 1e: iOS centres the title, Android sets it left. */}
      <View style={[styles.fill, !ANDROID && styles.centered]}>
        {/* v3: 20 / 28 like every other title bar; the relation line under it stays (it says something). */}
        <Txt accessibilityRole="header" variant="title" tone={muted ? "muted" : "ink"} numberOfLines={1}>
          {title}
        </Txt>
        {subtitle ? (
          <Txt testID="relation" variant="valueSm" tone="subtle">
            {subtitle}
          </Txt>
        ) : null}
      </View>
      {right ?? (ANDROID ? null : <View style={styles.icon} />)}
    </View>
  );
}

/**
 * The top-right ⋯ (Design 聊天 ①): 「看他的主页」 opens the circle profile, 「举报」 the circle's account report,
 * 「拉黑」 (2026-11-01) asks first (`BlockSheet`); absent once I have blocked them.
 */
function PeerMenu({ userId, name, onBlock }: { userId: number; name: string; onBlock?: () => void }) {
  const { gutter } = useLayout();
  const t = useTheme();
  const page = usePageTheme();
  const { t: tr } = useI18n();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation<NavigationProp<AppStackParams>>();
  const [open, setOpen] = useState(false);
  const go = (fn: () => void) => () => {
    setOpen(false);
    fn();
  };
  return (
    <>
      <Press testID="chat-menu" accessibilityRole="button" accessibilityLabel={tr("soul_app.circle.post.more")} onPress={() => setOpen(true)} hitSlop={6} style={styles.icon}>
        <Icon name="more" size={18} color={t.inkMuted} />
      </Press>
      <ThemeContext.Provider value={page}>
      <FadeModal visible={open} onRequestClose={() => setOpen(false)}>
        <View style={[styles.fill, { backgroundColor: page.scrim }]}>
          <Pressable style={styles.fill} accessibilityRole="button" onPress={() => setOpen(false)} accessibilityLabel={tr("soul_app.common.cancel")} />
          <View testID="chat-menu-sheet" accessibilityViewIsModal style={[styles.sheet, { backgroundColor: page.s1, borderTopColor: page.hair2, paddingBottom: 20 + insets.bottom }]}>
            <Press testID="chat-menu-profile" accessibilityRole="button" onPress={go(() => navigation.navigate("SoulProfile", { userId }))} style={[styles.menuRow, { paddingHorizontal: gutter }, { borderBottomColor: page.hair }]}>
              <Txt variant="bodyLg">{tr("soul_app.chat.menu.profile")}</Txt>
            </Press>
            <Press
              testID="chat-menu-report"
              accessibilityRole="button"
              onPress={go(() => navigation.navigate("CircleReport", { target: "USER", id: String(userId), preview: name }))}
              style={[styles.menuRow, { paddingHorizontal: gutter }, { borderBottomColor: page.hair }]}
            >
              <Txt variant="bodyLg" tone="neg">
                {tr("soul_app.chat.menu.report")}
              </Txt>
            </Press>
            {onBlock ? (
              <Press testID="chat-menu-block" accessibilityRole="button" onPress={go(onBlock)} style={[styles.menuRow, { paddingHorizontal: gutter }, { borderBottomColor: page.hair }]}>
                <Txt variant="bodyLg" tone="neg">
                  {tr("soul_app.chat.menu.block")}
                </Txt>
              </Press>
            ) : null}
            <Press testID="chat-menu-cancel" accessibilityRole="button" onPress={() => setOpen(false)} style={styles.menuCancel}>
              <Txt variant="body" tone="muted">
                {tr("soul_app.common.cancel")}
              </Txt>
            </Press>
          </View>
        </View>
      </FadeModal>
      </ThemeContext.Provider>
    </>
  );
}

/** 拉黑 asks once: what it does, and where it is undone. */
function BlockSheet({ name, open, busy, onConfirm, onClose }: { name: string; open: boolean; busy: boolean; onConfirm: () => void; onClose: () => void }) {
  const { gutter } = useLayout();
  const t = useTheme();
  const { t: tr } = useI18n();
  const insets = useSafeAreaInsets();
  return (
    <FadeModal visible={open} onRequestClose={onClose}>
      <View style={[styles.fill, { backgroundColor: t.scrim }]}>
        <Pressable style={styles.fill} accessibilityRole="button" onPress={onClose} accessibilityLabel={tr("soul_app.common.cancel")} />
        <View testID="block-sheet" accessibilityViewIsModal style={[styles.sheet, styles.confirmSheet, { paddingHorizontal: gutter }, { backgroundColor: t.s1, borderTopColor: t.hair2, paddingBottom: 20 + insets.bottom }]}>
          <Txt variant="bodyLg">{tr("soul_app.chat.block.confirm_title", { name })}</Txt>
          <Txt variant="body" tone="muted">
            {tr("soul_app.chat.block.confirm_body")}
          </Txt>
          <Button testID="block-cancel" kind="secondary" title={tr("soul_app.common.cancel")} onPress={onClose} />
          <Button testID="block-confirm" title={tr("soul_app.chat.block.confirm")} busy={busy} onPress={onConfirm} />
        </View>
      </View>
    </FadeModal>
  );
}

function HallHeader({ hall, sealed, onBack }: { hall: string; sealed: boolean; onBack: () => void }) {
  const { t: tr } = useI18n();
  return (
    <View
      style={styles.hallHeader}
    >
      <BackButton onBack={onBack} />
      <Glyph text={tr("soul_app.chat.section.hall")} tone={sealed ? "subtle" : "ink"} dotted={sealed} />
      <View style={styles.fill}>
        <Txt accessibilityRole="header" variant="title" tone={sealed ? "muted" : "ink"}>
          {tr("soul_app.chat.hall.title", { hall })}
        </Txt>
        <Txt variant="caption" tone={sealed ? "subtle" : "muted"} style={styles.hallSub}>
          {sealed ? tr("soul_app.chat.hall.not_current", { hall }) : tr("soul_app.chat.hall.subtitle")}
        </Txt>
      </View>
      {sealed ? <Tag testID="sealed-tag" text={tr("soul_app.chat.badge.sealed")} tone="quiet" glyph={TAG_GLYPH.sealed.glyph} /> : null}
    </View>
  );
}

// ── the band under the title ───────────────────────────────────────────

/** Why a soul conversation is read-only. `undeliverable` is all a blocked soul is told (2026-11-01). */
const CLOSED_COPY: Record<ClosedReason, string> = {
  closed: "soul_app.chat.closed.peer_reborn",
  peer_retired: "soul_app.chat.closed.peer_retired",
  declined: "soul_app.chat.closed.declined",
  peer_blocked: "soul_app.chat.closed.peer_blocked",
  undeliverable: "soul_app.chat.closed.undeliverable",
};

function Band({
  mode,
  mutedUntil,
  mutedReason,
  hall,
  onHall,
  now,
  onDecline,
  onBlock,
}: {
  mode: ChatMode;
  mutedUntil: string | null;
  mutedReason: string | null;
  hall: string;
  onHall: () => void;
  now: number;
  onDecline: () => void;
  onBlock: () => void;
}) {
  const { gutter } = useLayout();
  const t = useTheme();
  const { t: tr } = useI18n();
  const box = [styles.band, { paddingHorizontal: gutter }, { backgroundColor: t.s1, borderBottomColor: t.hair }];
  const line = (icon: "info" | "lock", text: ReactNode, testID: string) => (
    <View style={styles.bandRow}>
      <View style={styles.nudge}>
        <Icon name={icon} size={15} color={t.inkSubtle} strokeWidth={1.2} />
      </View>
      <View style={styles.fill}>
        {typeof text === "string" ? (
          <Txt testID={testID} variant="caption" tone="muted">
            {text}
          </Txt>
        ) : (
          text
        )}
      </View>
    </View>
  );
  switch (mode.kind) {
    case "outgoing_open":
    case "outgoing_locked":
      return <View style={box}>{line("info", tr("soul_app.chat.request.outgoing_hint"), "hint-outgoing")}</View>;
    case "incoming":
      // 2026-11-01: their request can be turned down this once, or its sender blocked.
      return (
        <View style={box}>
          {line("info", tr("soul_app.chat.request.incoming_hint"), "hint-incoming")}
          <View style={styles.requestActions}>
            <SmallButton testID="request-decline" title={tr("soul_app.chat.request.decline")} onPress={onDecline} />
            <SmallButton testID="request-block" title={`${tr("soul_app.chat.request.block")}…`} onPress={onBlock} />
          </View>
        </View>
      );
    case "closed":
      return <View style={box}>{line("lock", tr(CLOSED_COPY[mode.reason]), "closed-reason")}</View>;
    case "lost":
      return <View style={box}>{line("lock", tr("soul_app.chat.lost"), "lost-reason")}</View>;
    case "muted":
      return (
        <View style={box} testID="muted-band">
          {line(
            "lock",
            mutedUntil ? (
              <Interp
                testID="muted-reason"
                variant="caption"
                tone="muted"
                text={tr("soul_app.chat.muted.banner")}
                parts={{ days: <Mono>{String(daysLeft(mutedUntil, now, 1))}</Mono>, time: <Mono>{formatStamp(mutedUntil) ?? ""}</Mono> }}
              />
            ) : (
              <Txt testID="muted-reason" variant="caption" tone="muted">
                {tr("soul_app.chat.errors.muted")}
              </Txt>
            ),
            "muted-reason"
          )}
          {/* The hall's own words, when it gave any (`muted_reason`, 2026-11-01); none → nothing. */}
          {mutedReason ? (
            <Txt testID="muted-hall-reason" variant="caption" tone="muted">
              {tr("soul_app.circle.muted.reason", { reason: mutedReason })}
            </Txt>
          ) : null}
          <Button testID="muted-to-hall" kind="secondary" title={tr("soul_app.chat.muted.to_hall", { hall })} onPress={onHall} style={styles.bandButton} />
        </View>
      );
    default:
      return null;
  }
}

// ── bubbles ────────────────────────────────────────────────────────────

/** Memoized: a message object is kept by the timeline until it changes, so an unchanged bubble skips re-rendering. */
const Bubble = memo(function Bubble({ m, mine, read, landed, now }: { m: ChatMessage; mine?: boolean; read?: boolean; landed?: boolean; now: number }) {
  const t = useTheme();
  const { t: tr } = useI18n();
  const reduced = useReducedMotion();
  // The tag goes on the shared landing recipe (held 1600, faded over 400; 第四十批 S-e).
  const fade = useLandingFade(!!landed, reduced);
  return (
    <View style={[styles.bubbleRow, mine && styles.mineRow]}>
      <View
        testID={landed ? "landing-highlight" : undefined}
        style={[
          styles.bubble,
          mine
            ? { borderColor: t.inkSubtle, backgroundColor: wash(t) }
            : landed
              ? { borderColor: t.ink, borderLeftWidth: 3, backgroundColor: t.s1 }
              : { borderColor: t.hair2, backgroundColor: t.s1 },
        ]}
      >
        {landed && !reduced ? (
          <Animated.View pointerEvents="none" style={[styles.newTag, { borderColor: t.ink, backgroundColor: t.s0, opacity: fade }]}>
            <Txt testID="landing-tag" style={[styles.newTagText, { color: t.ink }]}>
              {tr("soul_app.chat.new_marker")}
            </Txt>
          </Animated.View>
        ) : null}
        <Body text={m.body} />
        <View style={[styles.meta, mine && styles.metaMine]}>
          <OneLine variant="valueSm" tone="subtle">
            {bubbleStamp(m.ts, now)}
          </OneLine>
          {mine ? (
            <Txt testID={read ? "receipt-read" : "receipt-sent"} variant="meta" tone="subtle">
              {tr(read ? "soul_app.chat.receipt.read" : "soul_app.chat.receipt.sent")}
            </Txt>
          ) : null}
        </View>
      </View>
    </View>
  );
});

function Body({ text, dim }: { text: string; dim?: boolean }) {
  const t = useTheme();
  return <Txt style={[styles.body, { fontFamily: quoteFamily(text), color: dim ? t.inkMuted : t.ink }]}>{text}</Txt>;
}

function PendingBubble({ o, onResend, onDismiss, now }: { o: Outgoing; onResend: () => void; onDismiss: () => void; now: number }) {
  const t = useTheme();
  const { t: tr } = useI18n();
  const failed = o.state === "failed";
  const queued = o.state === "queued";
  // A refused request may be sent again once its time has come; any other refusal is final here.
  const resendable = failed && (!o.refused || (o.refused.code === "request_throttled" && !!o.refused.retryAt && Date.parse(o.refused.retryAt) <= now));
  const receipt = { sending: "soul_app.chat.receipt.sending", sent: "soul_app.chat.receipt.sent", queued: "soul_app.chat.receipt.queued", failed: "soul_app.chat.receipt.failed" }[o.state];
  return (
    <View style={[styles.bubbleRow, styles.mineRow]}>
      <View
        testID={`pending-${o.state}`}
        style={[
          styles.bubble,
          failed
            ? { borderColor: t.negStrong, backgroundColor: t.negBg }
            : queued
              ? { borderColor: t.hair2, backgroundColor: t.s1, opacity: PENDING_OPACITY }
              : { borderColor: t.inkSubtle, backgroundColor: wash(t) },
        ]}
      >
        <Body text={o.body} dim={failed || queued} />
        <View style={[styles.meta, styles.metaMine]}>
          {queued || o.state === "sending" ? <Loader size={14} /> : null}
          <Txt variant="meta" tone={failed ? "negInk" : "subtle"}>
            {tr(receipt)}
          </Txt>
          {resendable ? (
            <Press testID="resend" accessibilityRole="button" onPress={onResend} hitSlop={ROW_HIT}>
              <Txt variant="meta" tone="ink" style={styles.underline}>
                {tr("soul_app.chat.receipt.retry")}
              </Txt>
            </Press>
          ) : null}
          {failed ? (
            <Press testID="dismiss" accessibilityRole="button" onPress={onDismiss} hitSlop={ROW_HIT}>
              <Txt variant="meta" tone="ink" style={styles.underline}>
                {tr("soul_app.chat.receipt.delete")}
              </Txt>
            </Press>
          ) : null}
        </View>
      </View>
    </View>
  );
}

// ── letters to the hall (第六十四批) ────────────────────────────────────
//
// One full-width column, as the officer app and the web draw the same letters: the soul is "self" here, so the
// soul's groups sit on the neutral card2 panel and the hall's replies are plain text on the canvas. No alignment,
// no tail, no civilization colour or ornament (the paper corners of 文明气质 1f are gone with the bubble). The
// group head says 「我」 / 「殿司」, never an officer's name.

/** A new day: 11 faint on the left, a hairline to the right. */
function HallDay({ day }: { day: string }) {
  const t = useTheme();
  return (
    <View testID={`hall-day-${day}`} style={styles.hallDay}>
      <Txt variant="meta" tone="subtle" style={styles.hallDayText}>
        {day}
      </Txt>
      <View style={[styles.fill, styles.hallDayRule, { borderTopColor: t.hair }]} />
    </View>
  );
}

function HallHead({ own, ts }: { own: boolean; ts: number | null }) {
  const { t: tr } = useI18n();
  return (
    <View style={styles.hallHead}>
      <Txt variant="meta" style={[styles.hallName, styles.fill]}>
        {tr(own ? "soul_app.chat.side.me" : "soul_app.chat.side.hall")}
      </Txt>
      {ts !== null ? (
        <Txt variant="meta" tone="subtle" style={styles.hallTime}>
          {hhmm(new Date(ts))}
        </Txt>
      ) : null}
    </View>
  );
}

/** One group: one head, the letters 16 apart; a letter 30+ minutes after the one before it gets its own small time. */
const HallLetterGroup = memo(function HallLetterGroup({ group, onOpenImage }: { group: LetterGroup<ChatMessage>; onOpenImage: (id: string) => void }) {
  const t = useTheme();
  const own = group.side === "soul";
  return (
    <View testID={`hall-group-${own ? "me" : "hall"}`} style={[styles.hallGroup, own && { backgroundColor: t.s2, borderRadius: radius.dialog, padding: 12 }]}>
      <HallHead own={own} ts={group.ts} />
      {group.letters.map(({ item: m, stamp }) => (
        <View key={m.eventId} testID={`hall-letter-${m.eventId}`} style={styles.hallLetter}>
          {stamp ? (
            <Txt variant="meta" tone="subtle" style={[styles.hallTime, styles.hallStamp]}>
              {hhmm(new Date(m.ts))}
            </Txt>
          ) : null}
          {m.image ? <LetterPicture image={m.image} onOpen={() => onOpenImage(m.image!.id)} /> : <Body text={m.body} />}
        </View>
      ))}
    </View>
  );
});

/**
 * A letter to the hall not yet confirmed: the soul's panel, unfilled, in a 1px dashed frame. 「◌ 待发出」 while it is
 * on its way; 「没发出 · 重试」 (neg) when it failed, with 删除 to take the words back. Once it is echoed it is an
 * ordinary panel in the group above; no animation either way.
 */
function HallPendingLetter({ o, onResend, onDismiss, now }: { o: Outgoing; onResend: () => void; onDismiss: () => void; now: number }) {
  const t = useTheme();
  const { t: tr } = useI18n();
  const failed = o.state === "failed";
  const resendable = failed && (!o.refused || (o.refused.code === "request_throttled" && !!o.refused.retryAt && Date.parse(o.refused.retryAt) <= now));
  return (
    <View testID={`pending-${o.state}`} style={[styles.hallGroup, { borderWidth: 1, borderStyle: "dashed", borderColor: t.inkSubtle, borderRadius: radius.dialog, padding: 12 }]}>
      <HallHead own ts={null} />
      <Body text={o.body} />
      {failed ? (
        <View testID="pending-not-sent" style={styles.meta}>
          <Txt variant="meta" tone="neg">
            {`${tr("letters.not_sent")} ·`}
          </Txt>
          {resendable ? (
            <Press testID="resend" accessibilityRole="button" onPress={onResend} hitSlop={ROW_HIT}>
              <Txt variant="meta" tone="ink" style={styles.underline}>
                {tr("common.retry")}
              </Txt>
            </Press>
          ) : null}
          <Press testID="dismiss" accessibilityRole="button" onPress={onDismiss} hitSlop={ROW_HIT}>
            <Txt variant="meta" tone="ink" style={styles.underline}>
              {tr("soul_app.chat.receipt.delete")}
            </Txt>
          </Press>
        </View>
      ) : (
        <Txt testID="pending-queued-line" variant="meta" tone="muted">
          {`◌ ${tr("letters.queued")}`}
        </Txt>
      )}
    </View>
  );
}

// ── the dock: composer, or what replaces it ────────────────────────────

function Dock({
  mode,
  onSend,
  onImage,
  picking,
  secondary,
  hallName,
  onHall,
  bottom,
  restore,
}: {
  mode: ChatMode;
  /** Called with the text to send — on iOS, what the field holds once the keyboard has committed it. True: it went, empty the box. */
  onSend: (text: string) => boolean;
  onImage: () => void;
  picking: boolean;
  secondary: boolean;
  hallName: string;
  onHall: () => void;
  bottom: number;
  /** The screen hands a deleted letter's words back through this. */
  restore: RefObject<((text: string) => void) | null>;
}) {
  const { gutter } = useLayout();
  const t = useTheme();
  const { t: tr } = useI18n();
  const input = useRef<TextInput>(null);
  // Here, not in the screen (R2): typing re-renders this composer only. The same component stays mounted across
  // the dock's states, so the words survive a lock and come back with the box, as they did in the screen.
  const [draft, setDraft] = useState("");
  useImperativeHandle(restore, () => (text: string) => setDraft((held) => (held ? `${text}\n${held}` : text)), []);
  const pad = { paddingBottom: 16 + bottom, borderTopColor: t.hair };
  const { press, onEndEditing } = useCommittedSend(input, draft, (text) => {
    if (onSend(text)) setDraft("");
  });
  switch (mode.kind) {
    case "outgoing_locked":
      return (
        <View testID="dock-locked" style={[styles.dock, { paddingHorizontal: gutter }, pad, { backgroundColor: t.s1 }]}>
          <View style={[styles.lockedLine, { borderColor: t.hair2 }]}>
            <Txt variant="body" tone="subtle">
              {tr("soul_app.chat.request.locked")}
            </Txt>
          </View>
          <View style={styles.nextAt}>
            <View style={styles.nudge}>
              <Icon name="clock" size={14} color={t.inkSubtle} strokeWidth={1.3} />
            </View>
            <Interp
              testID="next-at"
              variant="caption"
              tone="muted"
              style={styles.fill}
              text={tr("soul_app.chat.request.next_at")}
              parts={{ time: <Mono>{formatStamp(mode.nextAt) ?? ""}</Mono> }}
            />
          </View>
        </View>
      );
    case "muted":
    case "lost":
    case "closed":
      return <View style={{ height: bottom }} />;
    case "hall_sealed":
      return (
        <View style={[styles.dock, { paddingHorizontal: gutter }, pad]}>
          <Button testID="go-current-hall" kind="secondary" title={tr("soul_app.chat.hall.go_current", { hall: hallName })} onPress={onHall} />
        </View>
      );
    default: {
      const placeholder =
        mode.kind === "incoming" ? "soul_app.chat.compose.reply_placeholder" : mode.kind === "hall" ? "soul_app.chat.compose.hall_placeholder" : "soul_app.chat.compose.placeholder";
      // 48 on both platforms, like the comment and assistant composers (Design batch 67 一; user 2026-11-28).
      const size = touch.controlMd;
      return (
        <View testID="composer" style={[styles.dock, { paddingHorizontal: gutter }, styles.composer, pad]}>
          {/* A request room (throttled) takes text only: the server refuses an image there. */}
          {mode.kind === "free" || mode.kind === "hall" ? <ImageButton size={size} onPress={onImage} disabled={picking} /> : null}
          <TextInput
            ref={input}
            testID="compose"
            accessibilityLabel={tr(placeholder)}
            value={draft}
            onChangeText={setDraft}
            onEndEditing={onEndEditing}
            placeholder={tr(placeholder)}
            placeholderTextColor={t.inkSubtle}
            multiline
            maxLength={4000}
            style={[styles.input, { minHeight: size, paddingVertical: (size - 32 - 2) / 2, backgroundColor: t.s1, borderColor: t.inkSubtle, color: t.ink, fontFamily: quoteFamily(draft || tr(placeholder)) }]}
          />
          <Pressable
            testID="send"
            accessibilityRole="button"
            accessibilityLabel={tr("soul_app.chat.compose.send")}
            accessibilityState={{ disabled: !draft.trim() }}
            onPress={press}
            style={({ pressed }) => [
              styles.send,
              { minHeight: size, minWidth: size },
              secondary
                ? { borderWidth: 1, borderColor: t.faint, backgroundColor: pressed ? t.s1 : "transparent" }
                : { backgroundColor: pressed ? shade(t.ink) : t.ink },
            ]}
          >
            {ANDROID ? (
              <Icon name="send" size={20} color={secondary ? t.inkSubtle : t.s0} strokeWidth={1.5} />
            ) : (
              <Txt testID={secondary ? "send-secondary" : "send-primary"} style={[styles.sendText, { color: secondary ? t.inkSubtle : t.s0 }]}>
                {tr("soul_app.chat.compose.send")}
              </Txt>
            )}
          </Pressable>
        </View>
      );
    }
  }
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  centered: { alignItems: "center" },
  pad: { padding: GUTTER_PT },
  underline: { textDecorationLine: "underline" },
  header: { minHeight: 52, flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 8 },
  icon: { width: ANDROID ? 48 : 44, height: ANDROID ? 48 : 44, alignItems: "center", justifyContent: "center" },
  rightSlot: { flexDirection: "row", alignItems: "center" },
  sheet: { borderTopWidth: 1, borderTopLeftRadius: radius.sheet, borderTopRightRadius: radius.sheet, overflow: "hidden" },
  menuRow: { minHeight: 54, flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: GUTTER_PT, borderBottomWidth: 1 },
  menuCancel: { minHeight: 54, alignItems: "center", justifyContent: "center" },
  hallHeader: { flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 12, paddingRight: 16 },
  hallSub: { marginTop: 2 },
  unavailable: { flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 16, paddingVertical: 8, borderBottomWidth: 1 },
  square: { width: 9, height: 9 },
  smallButton: { borderWidth: 1, borderRadius: radius.control, paddingHorizontal: 12, paddingVertical: 4, minHeight: ANDROID ? 48 : 32, justifyContent: "center" },
  band: { paddingHorizontal: GUTTER_PT, paddingVertical: 16, borderBottomWidth: 1 },
  bandRow: { flexDirection: "row", gap: 8, alignItems: "flex-start" },
  requestActions: { flexDirection: "row", gap: 8, paddingTop: 12, paddingLeft: 24 },
  confirmSheet: { paddingHorizontal: GUTTER_PT, paddingTop: GUTTER_PT, gap: 12 },
  bandButton: { marginTop: 12 },
  nudge: { marginTop: 2 },
  // flex-end in the inverted list is the visual top: a short thread starts under the band, as before.
  thread: { paddingHorizontal: GUTTER_PT, paddingVertical: 16, flexGrow: 1, justifyContent: "flex-end" },
  sealed: { opacity: RECEDE_OPACITY },
  older: { alignItems: "center", paddingBottom: 16 },
  day: { textAlign: "center", fontSize: typeScale.xs.fontSize, marginBottom: 16 },
  bubbleRow: { flexDirection: "row", marginBottom: 16 },
  mineRow: { justifyContent: "flex-end" },
  bubble: { maxWidth: "76%", borderWidth: 1, borderRadius: radius.dialog, paddingHorizontal: 16, paddingVertical: 12 },
  body: { ...typeScale.md },
  // 第六十四批: the hall thread. Groups 20 apart (as the officer app), letters in a group 16 apart.
  hallGroup: { gap: 16, alignSelf: "stretch", marginBottom: LETTER_GROUP_GAP },
  hallLetter: { gap: 8 },
  hallHead: { flexDirection: "row", alignItems: "baseline", gap: 8 },
  hallName: { ...typeScale.sm },
  hallTime: { fontVariant: ["tabular-nums"] },
  hallStamp: { textAlign: "right" },
  hallDay: { flexDirection: "row", alignItems: "center", gap: 8, marginBottom: LETTER_GROUP_GAP },
  hallDayText: { ...typeScale["2xs"] },
  hallDayRule: { borderTopWidth: 1 },
  hallState: { paddingHorizontal: GUTTER_PT, paddingBottom: 8 },
  hallStateText: { ...typeScale.sm },
  meta: { flexDirection: "row", alignItems: "center", gap: 8, marginTop: 8 },
  metaMine: { justifyContent: "flex-end" },
  newTag: { position: "absolute", right: 10, top: -9, borderWidth: 1, borderRadius: radius.control, paddingHorizontal: 8, paddingVertical: 2 },
  newTagText: { fontFamily: family.ui[500], ...typeScale.xs },
  rejected: { marginTop: 2 },
  dock: { paddingHorizontal: GUTTER_PT, paddingTop: 16, borderTopWidth: 1 },
  composer: { flexDirection: "row", gap: 12, alignItems: "flex-end" },
  // 32 at 16: the Han text is Noto Serif SC, and under about 1.8× Android clips the top of the first line. The
  // vertical padding is set beside `size` so one empty line (padding + 32 + the border twice) is exactly the send key.
  input: { flex: 1, borderWidth: 1, borderRadius: radius.control, paddingHorizontal: 12, fontSize: typeScale.md.fontSize, lineHeight: 32, maxHeight: 140 },
  send: { paddingHorizontal: ANDROID ? 0 : 16, alignItems: "center", justifyContent: "center" },
  sendText: { fontFamily: family.ui[600], ...typeScale.sm },
  lockedLine: { minHeight: 44, borderWidth: 1, borderStyle: "dotted", justifyContent: "center", paddingHorizontal: 12 },
  nextAt: { flexDirection: "row", gap: 8, alignItems: "flex-start", marginTop: 12 },
});
