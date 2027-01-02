/**
 * The 朋友圈 tab (handoff "灵魂簿 App · 朋友圈" 1a–1e): the feed, a new post,
 * and a post with its comments and reactions.
 *
 * What a soul can see is decided server-side (backend/apps/social/soul_circle.py);
 * nothing here filters. The rules the server also enforces are only mirrored:
 * - one reaction per soul per post, the five replace each other, the same one
 *   again removes it — except the eternal light, which is final (409
 *   `eternal_light_locked`), asked for before it is lit, and the only place the
 *   warm gold (`lamp`) appears;
 * - muted: read-only, the post / comment control becomes a dashed note with the
 *   end time in mono;
 * - pending / hidden content is its author's alone, and says so.
 *
 * Profiles, my page, search and report are in ./circlePeople.
 */
import { fetchFailureOf } from "@soulledger/core/api/client";
import { soulErrorMessage } from "@soulledger/core/api/soul";
import {
  soulSocialApi,
  type SoulComment,
  type SoulPost,
  type SoulPostVisibility,
  type SoulReactionType,
  type SoulSocialStatus,
} from "@soulledger/core/api/soul-social";
import { useSoulMediaUploads } from "@soulledger/core/hooks/useSoulMediaUploads";
import { useNavigation, useRoute, type RouteProp } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import { FlatList, KeyboardAvoidingView, Platform, Pressable, StyleSheet, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Haptics from "expo-haptics";

import { useKept } from "../kept";
import { AppHeader } from "../chrome";
import { useCommittedSend } from "../composing";
import { RowOut, useLeavingRows, type ShownRow } from "@soulledger/mobile-ui/src/leavingRows";
import { Icon } from "@soulledger/mobile-ui/src/emblems";
import { Sheet, useToast } from "@soulledger/mobile-ui/src/feedback";
import { GoneScreen, useGone } from "../gone";
import { family, quoteFamily } from "@soulledger/mobile-ui/src/fonts";
import { useI18n } from "@soulledger/mobile-ui/src/i18n";
import { formatStamp, TAG_GLYPH } from "../rules";
import { radius, touch, GONE_OPACITY, typeScale, GUTTER_PT } from "@soulledger/mobile-ui/src/theme";
import {
  Button,
  FadeModal,
  Interp,
  LandingWash,
  Notice,
  OneLine,
  PageEmptyArt,
  Press,
  RadioMark,
  Screen,
  SectionLabel,
  shade,
  Skeleton,
  StaleLine,
  Txt,
  useLayout,
  usePullRefresh,
  useReducedMotion,
  useReloadOnRefocus,
  useTheme,
} from "@soulledger/mobile-ui/src/ui";
import { useSubmit } from "@soulledger/mobile-ui/src/useSubmit";
import { useIsLost } from "../session";
import { invalidateSocialStatus, mutedReasonOf, useSocialStatus } from "../socialStatus";
import type { AppStackParams } from "../navTypes";
import { PagedFooter, useFailure, useFeed, usePaged } from "../paged";
import { ComposeMediaTray, MediaGrid, MediaViewer, pickImages, uploadBody, type PickedImage } from "./circleMedia";
import { useDiscardGuard } from "./discardGuard";
import { Glyph, Tag } from "./letters";

type Nav = NativeStackNavigationProp<AppStackParams>;

/** The server's `CONTENT_MAX` (soul_serializers.py). */
export const POST_MAX = 2000;
export const COMMENT_MAX = 500;

export const REACTIONS: { type: SoulReactionType; key: string; glyph: string }[] = [
  { type: "LIKE", key: "soul_app.circle.react.like", glyph: "◇" },
  { type: "LOVE", key: "soul_app.circle.react.love", glyph: "♡" },
  { type: "RESPECT", key: "soul_app.circle.react.respect", glyph: "△" },
  { type: "SYMPATHY", key: "soul_app.circle.react.sympathy", glyph: "○" },
  { type: "ETERNAL_LIGHT", key: "soul_app.circle.react.eternal_light", glyph: "" },
];

/**
 * The choices a soul is offered. PUBLIC is not one: in a soul's circle it reaches exactly the souls TENANT reaches
 * (`apps/social/soul_circle.py::visible_posts_for_soul` — "PUBLIC 与 TENANT 同义"), so two options named two
 * audiences that are one (review 2026-11-01). A PUBLIC post already written reads as 本文明, which is what it is.
 */
const VISIBILITY: { value: SoulPostVisibility; label: string; hint: string }[] = [
  { value: "TENANT", label: "soul_app.circle.compose.vis.tenant", hint: "soul_app.circle.compose.vis.tenant_hint" },
  { value: "FOLLOWERS", label: "soul_app.circle.compose.vis.followers", hint: "soul_app.circle.compose.vis.followers_hint" },
  { value: "PRIVATE", label: "soul_app.circle.compose.vis.private", hint: "soul_app.circle.compose.vis.private_hint" },
];
const visLabel = (v: string) => VISIBILITY.find((o) => o.value === v)?.label ?? "soul_app.circle.compose.vis.tenant";

/** The server tells the author what the word list did (never which word); `clean` / absent: nothing to say. */
const SCREENING_TOASTS = {
  masked: "soul_app.circle.screening.masked",
  pending_review: "soul_app.circle.screening.pending_review",
  hidden: "soul_app.circle.screening.hidden",
} as const;

export function tellScreening(
  toast: (message: string, kind?: "success" | "failure") => void,
  tr: (key: string) => string,
  outcome: string | null | undefined,
) {
  if (outcome && outcome in SCREENING_TOASTS) {
    toast(tr(SCREENING_TOASTS[outcome as keyof typeof SCREENING_TOASTS]), outcome === "hidden" ? "failure" : "success");
  }
}

// ── pieces ─────────────────────────────────────────────────────────────

function Mono({ children, tone = "subtle" }: { children: string; tone?: "subtle" | "muted" }) {
  return (
    <Txt variant="valueSm" tone={tone}>
      {children}
    </Txt>
  );
}

/** One reaction's mark: a glyph, or the lit lamp. */
function ReactionMark({ type, size, color }: { type: SoulReactionType; size: number; color: string }) {
  if (type === "ETERNAL_LIGHT") return <Icon name="lampLit" size={size} color={color} strokeWidth={1.2} />;
  return <Txt style={{ fontSize: size, lineHeight: size + 3, color, width: size + 1, textAlign: "center" }}>{REACTIONS.find((r) => r.type === type)?.glyph}</Txt>;
}

/** The five counts, non-zero only; the lamp in gold, mine in ink. */
function ReactionSummary({ post }: { post: SoulPost }) {
  const t = useTheme();
  const shown = REACTIONS.filter((r) => post.reaction_counts[r.type] > 0);
  if (!shown.length) return null;
  return (
    <View style={styles.summary}>
      {shown.map((r) => {
        const lamp = r.type === "ETERNAL_LIGHT";
        const color = lamp ? t.lamp : post.my_reaction === r.type ? t.ink : t.inkMuted;
        return (
          <View
            key={r.type}
            testID={`count-${r.type}`}
            style={[styles.chip, { borderColor: lamp ? t.lamp : post.my_reaction === r.type ? t.ink : t.hair2, backgroundColor: lamp ? t.lampBg : "transparent" }]}
          >
            <ReactionMark type={r.type} size={12} color={color} />
            <Txt variant="valueSm" style={{ color }}>
              {String(post.reaction_counts[r.type])}
            </Txt>
          </View>
        );
      })}
    </View>
  );
}

/** The dashed note that stands where a muted (or lost) soul's post / comment control would be (1c / 1d). */
export function MutedLock({ until, reason, testID = "muted-lock" }: { until: string | null; reason?: string | null; testID?: string }) {
  const t = useTheme();
  const { t: tr } = useI18n();
  const lost = useIsLost();
  return (
    <View testID={testID} style={[styles.lock, { borderColor: t.hair2 }]}>
      <View style={styles.nudge}>
        <Icon name="lock" size={14} color={t.inkSubtle} strokeWidth={1.2} />
      </View>
      <View style={styles.fill}>
        <Txt variant="body" tone="muted">
          {tr(lost ? "soul_app.circle.lost" : "soul_app.circle.muted.body")}
        </Txt>
        {until ? (
          <Interp
            testID={`${testID}-until`}
            variant="caption"
            tone="subtle"
            style={styles.lockUntil}
            text={tr("soul_app.circle.muted.until")}
            parts={{ time: <Mono>{formatStamp(until) ?? until}</Mono> }}
          />
        ) : null}
        {reason ? (
          <Txt testID={`${testID}-reason`} variant="caption" tone="muted" style={styles.lockUntil}>
            {tr("soul_app.circle.muted.reason", { reason })}
          </Txt>
        ) : null}
      </View>
    </View>
  );
}

/** `gone`: the post turned out to be gone when opened (O-c) -- greyed, and the card opens nothing. */
export function PostCard({
  post,
  onPress: open,
  onAuthor,
  full,
  gone,
}: {
  post: SoulPost;
  onPress?: () => void;
  onAuthor?: () => void;
  full?: boolean;
  gone?: boolean;
}) {
  const onPress = gone ? undefined : open;
  const t = useTheme();
  const { t: tr } = useI18n();
  const { gutter } = useLayout();
  const reborn = !post.author.is_active;
  const pending = post.moderation_status === "PENDING";
  const hidden = post.moderation_status === "HIDDEN";
  const [viewing, setViewing] = useState<number | null>(null);
  const body = (
    <>
      <View style={styles.cardHead}>
        <Press testID={`author-${post.id}`} accessibilityRole="button" accessibilityLabel={post.author.display_name} disabled={!onAuthor} onPress={onAuthor} hitSlop={8}>
          <Glyph text={post.author.display_name} tone={reborn ? "subtle" : "muted"} dotted={reborn} size={36} />
        </Press>
        <View style={styles.fill}>
          <View style={styles.line}>
            <OneLine style={[styles.name, { color: reborn ? t.inkSubtle : t.ink }]} onPress={onAuthor ?? onPress}>
              {post.author.display_name}
            </OneLine>
            {reborn ? <Tag testID={`reborn-${post.id}`} text={tr("soul_app.circle.post.reborn")} tone="quiet" /> : null}
          </View>
          <View style={[styles.line, styles.meta]}>
            <OneLine variant="valueSm" tone="subtle" onPress={onPress}>
              {formatStamp(post.create_time) ?? ""}
            </OneLine>
            <Tag text={tr(visLabel(post.visibility))} tone="quiet" />
            {pending ? <Tag testID={`pending-${post.id}`} text={tr("soul_app.circle.post.pending")} tone="waiting" glyph={TAG_GLYPH.pending.glyph} /> : null}
            {hidden ? (
              <View style={[styles.tagNeg, { borderColor: t.neg }]}>
                <Txt style={[styles.tagNegText, { color: t.neg }]}>{tr("soul_app.circle.post.hidden")}</Txt>
              </View>
            ) : null}
          </View>
        </View>
      </View>
      {post.content ? (
        <Txt
          numberOfLines={full ? undefined : 8}
          style={[styles.body, { color: hidden ? t.inkSubtle : t.inkMuted, fontFamily: quoteFamily(post.content) }]}
        >
          {post.content}
        </Txt>
      ) : null}
      <MediaGrid testID={`media-${post.id}`} media={post.media} onOpen={setViewing} />
      <MediaViewer media={post.media} index={viewing} onClose={() => setViewing(null)} />
      {pending ? (
        <View style={[styles.note, { borderColor: t.hair2 }]}>
          <Txt variant="caption" tone="subtle">
            {tr("soul_app.circle.post.pending_note")}
          </Txt>
        </View>
      ) : hidden ? (
        <View style={[styles.note, { borderColor: t.negStrong }]}>
          <Txt variant="caption" tone="neg">
            {tr("soul_app.circle.post.hidden_note")}
          </Txt>
        </View>
      ) : null}
      <View style={styles.cardFoot}>
        <ReactionSummary post={post} />
        <View style={styles.fill} />
        {full ? null : (
          <Txt variant="caption" tone="subtle">
            {tr("soul_app.circle.post.comments", { n: String(post.comment_count) })}
          </Txt>
        )}
      </View>
    </>
  );
  const style = [styles.card, { paddingHorizontal: gutter, borderBottomColor: t.hair }, gone && styles.gone];
  return onPress ? (
    <Pressable testID={`post-${post.id}`} accessibilityRole="button" onPress={onPress} style={({ pressed }) => [style, pressed && { backgroundColor: t.hair }]}>
      {body}
    </Pressable>
  ) : (
    <View testID={`post-${post.id}`} style={style}>
      {body}
    </View>
  );
}

// ── feed ───────────────────────────────────────────────────────────────

/**
 * One soul's posts under their page's head (a profile, my page). The head is the
 * list's header, so the page is one FlatList and nothing nests; the next page is
 * read on nearing the end, as in the feed.
 */
export function PostList({
  feed,
  header,
  footer,
  refreshing,
  onRefresh,
  testID,
}: {
  feed: ReturnType<typeof useFeed>;
  header: ReactElement;
  /** Under the posts and their "earlier posts" foot. */
  footer?: ReactElement | null;
  refreshing: boolean;
  onRefresh: () => unknown;
  testID: string;
}) {
  const { t: tr } = useI18n();
  const { gutter } = useLayout();
  const navigation = useNavigation<Nav>();
  const gone = useGone();
  const shown = useLeavingRows(feed.posts, rowKey);
  const pull = usePullRefresh(refreshing, onRefresh);
  return (
    <View style={styles.fill}>
      {pull.frame(
      <FlatList
        testID={testID}
        data={shown}
        keyExtractor={shownKey}
        extraData={gone}
        renderItem={({ item: { item: p, leaving } }) => (
          <RowOut leaving={leaving}>
            <PostCard post={p} gone={gone.has(`post:${p.id}`)} onPress={gone.has(`post:${p.id}`) ? undefined : () => navigation.navigate("CirclePost", { id: p.id })} onAuthor={noop} />
          </RowOut>
        )}
        ListHeaderComponent={header}
        ListEmptyComponent={
          feed.posts ? null : (
            <View style={[styles.pad, { paddingHorizontal: gutter }]}>
              <Skeleton lines={3} />
            </View>
          )
        }
        ListFooterComponent={
          <>
            <PagedFooter list={feed} testID="circle-more" title={tr("soul_app.circle.feed.more")} />
            {footer}
          </>
        }
        onEndReached={feed.more ?? undefined}
        onEndReachedThreshold={0.5}
        {...pull.props}
        keyboardShouldPersistTaps="handled"
      />
      )}
    </View>
  );
}

/** On a soul's own page, its name leads nowhere new. */
const noop = () => {};

/** A soul's page: mine is "my page", anyone else's is their profile. */
export function useOpenSoul() {
  const navigation = useNavigation<Nav>();
  return (card: { user_id: number }, isMine: boolean) =>
    isMine ? navigation.navigate("MyCircle") : navigation.navigate("SoulProfile", { userId: card.user_id });
}

export function CircleScreen() {
  const t = useTheme();
  const { t: tr } = useI18n();
  const { gutter } = useLayout();
  const navigation = useNavigation<Nav>();
  const gone = useGone();
  const route = useRoute<RouteProp<{ Circle: { pendingId?: string } | undefined }, "Circle">>();
  const [following, setFollowing] = useState(true);
  const feed = useFeed({ following });
  const shown = useLeavingRows(feed.posts, rowKey);
  const openSoul = useOpenSoul();
  useReloadOnRefocus(feed.reload, { data: feed.posts, error: feed.error, kept: feed.kept });
  const pendingId = route.params?.pendingId;
  const justPending = feed.posts?.some((p) => p.id === pendingId && p.moderation_status === "PENDING");
  const write = () => navigation.navigate("ComposePost");
  const pull = usePullRefresh(feed.loading && !!feed.posts, feed.reload);

  const header = (
    <>
      <View style={[styles.subTabs, { borderBottomColor: t.hair }]}>
        {([true, false] as const).map((f) => {
          const on = f === following;
          return (
            <Press
              key={String(f)}
              testID={f ? "circle-following" : "circle-tenant"}
              accessibilityRole="tab"
              accessibilityState={{ selected: on }}
              onPress={() => setFollowing(f)}
              style={[styles.subTab, { borderBottomColor: on ? t.ink : "transparent" }]}
            >
              <Txt variant="label" tone={on ? "ink" : "subtle"} style={styles.subTabText}>
                {tr(f ? "soul_app.circle.feed.following" : "soul_app.circle.feed.tenant")}
              </Txt>
            </Press>
          );
        })}
      </View>
      <Press
        testID="compose-entry"
        accessibilityRole="button"
        onPress={write}
        style={[styles.entry, { paddingHorizontal: gutter, borderBottomColor: t.hair }]}
      >
        <View style={[styles.entryBox, { borderColor: t.inkSubtle, backgroundColor: t.s1 }]}>
          <Txt style={[styles.entryText, { color: t.inkSubtle, fontFamily: quoteFamily(tr("soul_app.circle.feed.compose_hint")) }]}>
            {tr("soul_app.circle.feed.compose_hint")}
          </Txt>
        </View>
      </Press>
      {justPending ? (
        <View testID="pending-banner" style={[styles.banner, { paddingHorizontal: gutter, borderBottomColor: t.hair, borderLeftColor: t.ink, backgroundColor: t.s1 }]}>
          <Txt variant="bodyLg">{tr("soul_app.circle.compose.pending_title")}</Txt>
          <Txt variant="body" tone="muted">
            {tr("soul_app.circle.compose.pending_body")}
          </Txt>
        </View>
      ) : null}
    </>
  );
  // Shown only while there are no rows: failed, still coming, or none.
  const empty =
    feed.error && !feed.posts ? (
      <View style={[styles.pad, { paddingHorizontal: gutter }]}>
        <Notice tone="neg" onRetry={() => void feed.reload()} testID="circle-error">
          {tr("soul_app.circle.feed.error")}
        </Notice>
      </View>
    ) : !feed.posts ? (
      <View style={[styles.pad, { paddingHorizontal: gutter }]}>
        <Skeleton lines={6} testID="circle-loading" />
      </View>
    ) : (
      <View testID="circle-empty" style={styles.empty}>
        <PageEmptyArt />
        <Txt variant="bodyLg" tone="muted" style={styles.center}>
          {tr("soul_app.circle.feed.empty_title")}
        </Txt>
        <Txt variant="body" tone="subtle" style={styles.center}>
          {tr("soul_app.circle.feed.empty_body")}
        </Txt>
        <Button testID="circle-write" title={tr("soul_app.circle.feed.write")} onPress={write} />
      </View>
    );

  // A FlatList, not Screen's ScrollView + map: the feed has no end, and every
  // page read used to stay mounted. The next page is read on nearing the end.
  return (
    <Screen scroll={false} edges={["left", "right"]} testID="circle">
      {pull.frame(
      <FlatList
        testID="circle-list"
        data={shown}
        keyExtractor={shownKey}
        extraData={gone}
        renderItem={({ item: { item: p, leaving } }) => (
          <RowOut leaving={leaving}>
            <PostCard
              post={p}
              gone={gone.has(`post:${p.id}`)}
              onPress={gone.has(`post:${p.id}`) ? undefined : () => navigation.navigate("CirclePost", { id: p.id })}
              onAuthor={() => openSoul(p.author, p.is_mine)}
            />
          </RowOut>
        )}
        ListHeaderComponent={header}
        ListEmptyComponent={empty}
        ListFooterComponent={<PagedFooter list={feed} testID="circle-more" title={tr("soul_app.circle.feed.more")} />}
        onEndReached={feed.more ?? undefined}
        onEndReachedThreshold={0.5}
        {...pull.props}
        keyboardShouldPersistTaps="handled"
      />
      )}
    </Screen>
  );
}

const rowKey = (p: { id: string }) => p.id;
const shownKey = (r: { key: string }) => r.key;

// ── compose ────────────────────────────────────────────────────────────

/**
 * One id per write, kept while the same words are sent again: a response that never came back leaves the
 * server holding the first send, and the repeat (same id) gets that one back instead of making a second.
 */
function useWriteTxn() {
  const held = useRef<{ key: string; txn: string } | null>(null);
  return {
    txnFor: (key: string) => {
      if (held.current?.key !== key) held.current = { key, txn: `sl${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 10)}` };
      return held.current.txn;
    },
    done: () => {
      held.current = null;
    },
  };
}

export function ComposePostScreen() {
  const t = useTheme();
  const { t: tr } = useI18n();
  const { gutter } = useLayout();
  const navigation = useNavigation<Nav>();
  const fail = useFailure();
  const status = useSocialStatus();
  const [draft, setDraft] = useState("");
  const [visibility, setVisibility] = useState<SoulPostVisibility>("TENANT");
  const { busy, run } = useSubmit();
  const input = useRef<TextInput>(null);
  const toast = useToast();
  const writeTxn = useWriteTxn();
  const uploads = useSoulMediaUploads<PickedImage>(uploadBody);
  const guard = useDiscardGuard(!!draft.trim() || uploads.items.length > 0, "post");
  // 一张失败的上传在它自己的格子里说,这里另报一次原因(大小、格式……)。
  const reported = useRef(new Set<string>());
  useEffect(() => {
    for (const it of uploads.items) {
      if (it.status === "failed" && !reported.current.has(it.key)) {
        reported.current.add(it.key);
        fail(it.error);
      }
      if (it.status !== "failed") reported.current.delete(it.key);
    }
  }, [uploads.items, fail]);
  // 离开而没发出:传好的图删掉,不等清理命令。发出后 `clear()` 已把它们交给帖子。
  // `posted` 而不是只靠 clear():发出后界面立刻退出,清空的状态可能还没渲染就卸载了。
  const discard = useRef(uploads.discard);
  const posted = useRef(false);
  useEffect(() => {
    discard.current = uploads.discard;
  });
  useEffect(
    () => () => {
      if (!posted.current) discard.current();
    },
    []
  );

  const { run: runPick } = useSubmit();
  const addImages = () => runPick(async () => {
    const picked = await pickImages(uploads.room);
    if (picked === null) return toast(tr("soul_app.circle.media.permission"), "failure");
    // Closing the picker is { images: [], unreadable: 0 }: nothing to add, nothing to say.
    if (picked.images.length) uploads.add(picked.images);
    if (picked.unreadable) {
      const key = picked.images.length ? "soul_app.circle.media.unreadable_some" : "soul_app.circle.media.unreadable";
      toast(tr(key, { n: String(picked.unreadable) }), "failure");
    }
  });

  const submit = async (text: string) => {
    // `posted`: it is out and the page is leaving; a second press would post it again.
    if (posted.current || !uploads.ready || (!text.trim() && !uploads.mediaIds.length)) return;
    await run(async () => {
      try {
        const txn = writeTxn.txnFor(JSON.stringify([text.trim(), visibility, uploads.mediaIds]));
        const post = await soulSocialApi.createPost(text.trim(), visibility, uploads.mediaIds, txn);
        writeTxn.done();
        invalidateSocialStatus();
        posted.current = true;
        guard.release();
        uploads.clear();
        // 送审的由朋友圈顶上的「已发出，正在审核」横幅说;打码、隐藏没有别处说,这里补一条。
        if (post.screening !== "pending_review") tellScreening(toast, tr, post.screening);
        navigation.popTo("Tabs", { screen: "Circle", params: { pendingId: post.moderation_status === "PENDING" ? post.id : undefined } });
      } catch (e) {
        fail(e);
      }
    });
  };
  const { press, onEndEditing } = useCommittedSend(input, draft, (text) => void submit(text), uploads.mediaIds.length > 0);

  return (
    <Screen edges={["left", "right", "bottom"]} testID="compose-post">
      {guard.sheet}
      <View style={[styles.form, { paddingHorizontal: gutter }]}>
        <TextInput
          ref={input}
          testID="post-body"
          accessibilityLabel={tr("soul_app.circle.compose.title")}
          value={draft}
          onChangeText={setDraft}
          onEndEditing={onEndEditing}
          placeholder={tr("soul_app.circle.feed.compose_hint")}
          placeholderTextColor={t.inkSubtle}
          multiline
          maxLength={POST_MAX}
          style={[styles.postInput, { borderColor: t.inkSubtle, backgroundColor: t.s1, color: t.ink, fontFamily: quoteFamily(draft || tr("soul_app.circle.feed.compose_hint")) }]}
        />
        <View style={styles.counter}>
          <Mono>{`${draft.length} / ${POST_MAX}`}</Mono>
        </View>
        <ComposeMediaTray uploads={uploads} onAdd={() => void addImages()} />
        <SectionLabel style={styles.formLabel}>
          {tr("soul_app.circle.compose.visibility")}
        </SectionLabel>
        <View accessibilityRole="radiogroup" style={[styles.radios, { backgroundColor: t.hair, borderColor: t.hair }]}>
          {VISIBILITY.map((o) => {
            const on = o.value === visibility;
            return (
              <Press
                key={o.value}
                testID={`vis-${o.value}`}
                accessibilityRole="radio"
                accessibilityState={{ checked: on }}
                onPress={() => setVisibility(o.value)}
                style={[styles.radio, { backgroundColor: t.s0, borderLeftColor: on ? t.ink : "transparent" }]}
              >
                <View style={styles.dot}>
                  <RadioMark on={on} />
                </View>
                <View style={styles.fill}>
                  <Txt variant="bodyLg">{tr(o.label)}</Txt>
                  <Txt variant="caption" tone="subtle">
                    {tr(o.hint)}
                  </Txt>
                </View>
              </Press>
            );
          })}
        </View>
        <Txt variant="caption" tone="subtle" style={styles.scope}>
          {tr("soul_app.circle.compose.scope_note")}
        </Txt>
        {status.data && !status.data.can_write ? (
          <MutedLock until={status.data.muted_until} reason={mutedReasonOf(status.data)} />
        ) : (
          <Button
            testID="post-submit"
            title={tr("soul_app.circle.compose.submit")}
            onPress={press}
            busy={busy}
            disabled={(!draft.trim() && !uploads.mediaIds.length) || !status.data || !uploads.ready}
            reason={
              uploads.failed
                ? tr("soul_app.circle.media.failed_hint")
                : uploads.uploading
                  ? tr("soul_app.circle.media.waiting")
                  : undefined
            }
            reasonTestID="post-submit-reason"
          />
        )}
      </View>
    </Screen>
  );
}

// ── one post ───────────────────────────────────────────────────────────

function ReactionBar({ post, status, busy, onReact }: { post: SoulPost; status: SoulSocialStatus | null; /** One is on its way, or the post is being read again: a press would go by the old state. */ busy: boolean; onReact: (type: SoulReactionType) => void }) {
  const t = useTheme();
  const { t: tr } = useI18n();
  const { gutter } = useLayout();
  const lit = post.my_reaction === "ETERNAL_LIGHT";
  const [asking, setAsking] = useState(false);
  const insets = useSafeAreaInsets();
  const inert = lit || busy || !status?.can_write;
  return (
    <View testID="reactions" style={[styles.bar, { paddingHorizontal: gutter, borderBottomColor: t.hair }]}>
      <View style={styles.summary}>
        {REACTIONS.map((r) => {
          const lamp = r.type === "ETERNAL_LIGHT";
          const on = post.my_reaction === r.type;
          const color = on ? (lamp ? t.lamp : t.ink) : t.inkSubtle;
          return (
            <Press
              key={r.type}
              testID={`react-${r.type}`}
              accessibilityRole="button"
              accessibilityLabel={tr(r.key)}
              accessibilityState={{ selected: on, disabled: inert }}
              disabled={inert}
              onPress={() => (lamp ? setAsking(true) : onReact(r.type))}
              style={[
                styles.reaction,
                on
                  ? { borderColor: lamp ? t.lamp : t.ink, borderStyle: "solid", backgroundColor: lamp ? t.lampBg : "transparent" }
                  : { borderColor: t.hair2, borderStyle: lit ? "dotted" : "solid", opacity: lit ? GONE_OPACITY : 1 },
                // 补足 C17: the lamp is last and the one pill — 2px in its gold, lit or not.
                lamp && [styles.lampPill, { borderColor: t.lamp }],
              ]}
            >
              {lamp ? <Icon name={on ? "lampLit" : "lamp"} size={13} color={color} strokeWidth={1.2} /> : <ReactionMark type={r.type} size={13} color={color} />}
              <Txt variant="meta" style={{ color }}>
                {tr(r.key)}
              </Txt>
            </Press>
          );
        })}
      </View>
      {lit ? (
        <View testID="lamp-locked" style={styles.lampNote}>
          <Icon name="lampLit" size={12} color={t.lamp} strokeWidth={1.2} />
          <Txt variant="caption" style={{ color: t.lamp }}>
            {tr("soul_app.circle.react.lamp_locked")}
          </Txt>
        </View>
      ) : null}
      <Sheet open={asking} onClose={() => setAsking(false)} edge={t.lamp} closeLabel={tr("soul_app.circle.react.lamp_cancel")}>
        <View testID="lamp-sheet" accessibilityViewIsModal style={[styles.sheetBody, { paddingHorizontal: gutter }, { paddingBottom: 24 + insets.bottom }]}>
          <View style={styles.line}>
            <Icon name="lampLit" size={22} color={t.lamp} strokeWidth={1.2} />
            <Txt variant="title" style={styles.sheetTitle}>
              {tr("soul_app.circle.react.lamp_confirm_title", { name: post.author.display_name })}
            </Txt>
          </View>
          <Txt variant="body" tone="muted">
            {tr("soul_app.circle.react.lamp_confirm_body")}
          </Txt>
          <Press
            testID="lamp-confirm"
            accessibilityRole="button"
            disabled={busy}
            onPress={() => {
              setAsking(false);
              onReact("ETERNAL_LIGHT");
            }}
            style={[styles.lampButton, { backgroundColor: t.lamp }]}
          >
            <Txt style={[styles.lampButtonText, { color: t.lampBg }]}>{tr("soul_app.circle.react.lamp_confirm")}</Txt>
          </Press>
          <Button testID="lamp-cancel" kind="secondary" title={tr("soul_app.circle.react.lamp_cancel")} onPress={() => setAsking(false)} />
        </View>
      </Sheet>
    </View>
  );
}

function CommentRow({
  c,
  parent,
  onAuthor,
  onMore,
  onReply,
}: {
  c: SoulComment;
  /** The comment this one answers, when it is among those loaded; not guessed when it is not. */
  parent?: SoulComment;
  onAuthor: () => void;
  /** Mine: delete. Under my post: delete or report. Anyone else's: report. */
  onMore: () => void;
  /** Absent when nothing can be written here (muted, a sealed post) or this comment cannot be answered. */
  onReply?: () => void;
}) {
  const t = useTheme();
  const { t: tr } = useI18n();
  const { gutter } = useLayout();
  return (
    <View testID={`comment-${c.id}`} style={[styles.comment, { paddingHorizontal: gutter, borderBottomColor: t.hair }]}>
      <Press accessibilityRole="button" accessibilityLabel={c.author.display_name} onPress={onAuthor} hitSlop={8}>
        <Glyph text={c.author.display_name} tone={c.author.is_active ? "muted" : "subtle"} dotted={!c.author.is_active} size={28} />
      </Press>
      <View style={styles.fill}>
        <View style={styles.line}>
          <OneLine style={styles.commentName} onPress={onAuthor}>
            {c.author.display_name}
          </OneLine>
          <OneLine variant="valueSm" tone="subtle">
            {formatStamp(c.create_time) ?? ""}
          </OneLine>
          {c.moderation_status === "PENDING" ? <Tag testID={`comment-pending-${c.id}`} text={tr("soul_app.circle.comment.pending")} tone="waiting" glyph={TAG_GLYPH.pending.glyph} /> : null}
        </View>
        {parent ? (
          <Txt testID={`reply-to-${c.id}`} variant="caption" tone="subtle" style={styles.replyTo}>
            {tr("soul_app.circle.comment.reply_to", { name: parent.author.display_name })}
          </Txt>
        ) : null}
        {c.deleted_by_post_author ? (
          <Txt testID={`comment-deleted-${c.id}`} variant="caption" tone="subtle">
            {tr("soul_app.circle.comment.deleted_by_post_author")}
          </Txt>
        ) : (
          <Txt style={[styles.commentBody, { color: t.inkMuted, fontFamily: quoteFamily(c.content) }]}>{c.content}</Txt>
        )}
        {onReply ? (
          <Txt testID={`comment-reply-${c.id}`} accessibilityRole="button" variant="caption" tone="subtle" style={styles.replyButton} onPress={onReply}>
            {tr("soul_app.circle.comment.reply")}
          </Txt>
        ) : null}
      </View>
      {c.deleted_by_post_author ? null : <Press
        testID={`comment-more-${c.id}`}
        accessibilityRole="button"
        accessibilityLabel={tr(c.is_mine || c.can_delete ? "soul_app.circle.delete.action" : "soul_app.circle.report.comment")}
        onPress={onMore}
        // 32pt drawn, 44 to the finger.
        hitSlop={6}
        style={styles.commentMore}
      >
        <Icon name="more" size={14} color={t.inkSubtle} strokeWidth={2} />
      </Press>}
    </View>
  );
}

/**
 * Deleting my own post or comment, or someone's comment under my post (`onReport`: that one can be reported from
 * here too): "⋯" opens 删除 / 取消, and 删除 asks once
 * more before anything is sent. Deleting cannot be undone, so it is never one tap.
 */
type DeleteTarget = { kind: "post" | "comment"; id: string; onReport?: () => void };

function DeleteSheet({ target, onClose, onDeleted }: { target: DeleteTarget | null; onClose: () => void; onDeleted: () => void }) {
  const { gutter } = useLayout();
  const t = useTheme();
  const { t: tr } = useI18n();
  const insets = useSafeAreaInsets();
  const fail = useFailure();
  const [asking, setAsking] = useState(false);
  const { busy, run } = useSubmit();
  const close = () => {
    setAsking(false);
    onClose();
  };
  const remove = async () => {
    if (!target) return;
    await run(async () => {
      try {
        await (target.kind === "post" ? soulSocialApi.deletePost(target.id) : soulSocialApi.deleteComment(target.id));
        setAsking(false);
        onDeleted();
      } catch (e) {
        fail(e);
        close();
      }
    });
  };
  return (
    <FadeModal visible={!!target} onRequestClose={close}>
      <View style={[styles.scrim, { backgroundColor: t.scrim }]}>
        <Pressable style={styles.fill} accessibilityRole="button" onPress={close} accessibilityLabel={tr("soul_app.common.cancel")} />
        {asking ? (
          <View testID="delete-confirm-sheet" accessibilityViewIsModal style={[styles.sheet, { paddingHorizontal: gutter }, { backgroundColor: t.s1, borderTopColor: t.negStrong, paddingBottom: 24 + insets.bottom }]}>
            <Txt variant="title" style={styles.sheetTitle}>
              {tr(target?.kind === "post" ? "soul_app.circle.delete.post_title" : "soul_app.circle.delete.comment_title")}
            </Txt>
            <Txt variant="body" tone="muted">
              {tr(target?.onReport ? "soul_app.circle.delete.body_others" : "soul_app.circle.delete.body")}
            </Txt>
            <Button testID="delete-confirm" kind="danger" title={tr("soul_app.circle.delete.confirm")} busy={busy} onPress={() => void remove()} />
            <Button testID="delete-cancel" kind="secondary" title={tr("soul_app.common.cancel")} onPress={close} />
          </View>
        ) : (
          <View testID="delete-menu" accessibilityViewIsModal style={[styles.menu, { backgroundColor: t.s1, borderTopColor: t.hair2, paddingBottom: 20 + insets.bottom }]}>
            <Press testID="delete-row" accessibilityRole="button" onPress={() => setAsking(true)} style={[styles.menuRow, { paddingHorizontal: gutter }, { borderBottomColor: t.hair }]}>
              <Txt variant="bodyLg" tone="neg">
                {tr("soul_app.circle.delete.action")}
              </Txt>
            </Press>
            {target?.onReport ? (
              <Press
                testID="delete-menu-report"
                accessibilityRole="button"
                onPress={() => {
                  target.onReport?.();
                  close();
                }}
                style={[styles.menuRow, { paddingHorizontal: gutter }, { borderBottomColor: t.hair }]}
              >
                <Txt variant="bodyLg" tone="neg">
                  {tr("soul_app.circle.report.comment")}
                </Txt>
              </Press>
            ) : null}
            <Press testID="delete-menu-cancel" accessibilityRole="button" onPress={close} style={styles.menuCancel}>
              <Txt variant="body" tone="muted">
                {tr("soul_app.common.cancel")}
              </Txt>
            </Press>
          </View>
        )}
      </View>
    </FadeModal>
  );
}

/**
 * One post and its comments. `comment` (第四十批 S-a: a comment / reply push, or a row of 互动消息): that comment is
 * scrolled to and washed for two seconds — pages are read on until it turns up (comments run oldest first, so a new
 * one is usually on the last page); one that is gone is simply not found, and the post shows as it is.
 */
export function PostScreen({ id, comment }: { id: string; comment?: string }) {
  const t = useTheme();
  const { t: tr } = useI18n();
  const { gutter } = useLayout();
  const insets = useSafeAreaInsets();
  const fail = useFailure();
  const post = useKept(`post:${id}`, useCallback(() => soulSocialApi.post(id), [id]), false);
  const comments = usePaged<SoulComment>(id, (page) => soulSocialApi.comments(id, page));
  const status = useSocialStatus();
  const [draft, setDraft] = useState("");
  const { busy: sending, run } = useSubmit();
  const [replyTo, setReplyTo] = useState<SoulComment | null>(null);
  const [deleting, setDeleting] = useState<DeleteTarget | null>(null);
  const input = useRef<TextInput>(null);
  const navigation = useNavigation<Nav>();
  const openSoul = useOpenSoul();
  const p = post.data;
  const listRef = useRef<FlatList<ShownRow<SoulComment>>>(null);
  const reduced = useReducedMotion();
  const shownComments = useLeavingRows(p ? comments.rows : null, rowKey);
  const landedAt = comment ? shownComments.findIndex((c) => c.key === comment) : -1;
  const scrolled = useRef(false);
  const { more: moreComments, loading: commentsLoading } = comments;
  useEffect(() => {
    if (!comment || scrolled.current || !comments.rows) return;
    if (landedAt >= 0) {
      scrolled.current = true;
      listRef.current?.scrollToIndex({ index: landedAt, viewPosition: 0.3, animated: !reduced });
    } else if (moreComments && !commentsLoading) moreComments();
    else if (!moreComments) scrolled.current = true; // every page read: it is gone
  }, [comment, landedAt, comments.rows, moreComments, commentsLoading, reduced]);

  // The title bar's "⋯" (1d): delete on my own post, report on anyone else's.
  useEffect(() => {
    if (!p) return;
    navigation.setOptions({
      header: () => (
        <AppHeader
          title={tr("soul_app.circle.post.title")}
          onBack={navigation.goBack}
          action={
            p.is_mine
              ? { icon: "more", label: tr("soul_app.circle.delete.action"), testID: "post-more", onPress: () => setDeleting({ kind: "post", id: p.id }) }
              : {
                  icon: "more",
                  label: tr("soul_app.circle.report.post"),
                  testID: "post-more",
                  onPress: () => navigation.navigate("CircleReport", { target: "POST", id: p.id, preview: p.content }),
                }
          }
        />
      ),
    });
  }, [p, navigation, tr]);

  // The same mark twice takes it off again, so the second of two quick taps undid the first. Held until the post is read again.
  const { busy: reacting, run: runReact } = useSubmit();
  const react = (type: SoulReactionType) =>
    runReact(async () => {
      try {
        await soulSocialApi.react(id, type);
        // 交互与动效 第 2 轮 §长明灯: lit is felt as well as seen — the lamp only, and only once the server holds it.
        if (type === "ETERNAL_LIGHT") void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      } catch (e) {
        fail(e);
      }
      await post.reload();
    });
  const toast = useToast();
  const writeTxn = useWriteTxn();
  const send = async (text: string) => {
    if (!text.trim()) return;
    await run(async () => {
      try {
        const sent = await soulSocialApi.comment(id, text.trim(), replyTo?.id, writeTxn.txnFor(JSON.stringify([text.trim(), replyTo?.id ?? null])));
        writeTxn.done();
        invalidateSocialStatus();
        tellScreening(toast, tr, sent.screening);
        setDraft("");
        setReplyTo(null);
        void comments.reload();
        void post.reload();
      } catch (e) {
        fail(e);
      }
    });
  };
  const { press, onEndEditing } = useCommittedSend(input, draft, (text) => void send(text));
  const deleted = () => {
    const was = deleting;
    setDeleting(null);
    if (was?.kind === "post") return navigation.goBack();
    if (replyTo && replyTo.id === was?.id) setReplyTo(null);
    void comments.reload();
    void post.reload();
  };

  const pull = usePullRefresh(post.loading && !!p, () => Promise.all([post.reload(), comments.reload()]));

  if (post.error && !post.data) {
    return (
      <Screen scroll={false} edges={["left", "right"]}>
        <View style={[styles.pad, { paddingHorizontal: gutter }]}>
          {/* Deleted by its author or taken down (e.g. opened from a notification): a retry would never succeed. */}
          {fetchFailureOf(post.error) === "gone" ? (
            <GoneScreen testID="post-gone" goneKey={`post:${id}`} fallback="soul_app.circle.tab" />
          ) : (
            <Notice tone="neg" onRetry={() => void post.reload()} testID="post-error">
              {tr(soulErrorMessage(post.error).key, soulErrorMessage(post.error).params)}
            </Notice>
          )}
        </View>
      </Screen>
    );
  }
  // Pending / hidden posts, and a past life's, take neither reactions nor comments (the server refuses too).
  const open = p?.moderation_status === "PUBLISHED" && p.author.is_active;
  const muted = status.data && !status.data.can_write;
  const canWrite = open && !!status.data && !muted;
  const byId = new Map((comments.rows ?? []).map((c) => [c.id, c]));

  return (
    <KeyboardAvoidingView style={[styles.fill, { backgroundColor: t.s0 }]} behavior="padding" keyboardVerticalOffset={-insets.bottom}>
      {/* The comments are one more unbounded, paged list, so they are the FlatList and the post is its header. */}
      <Screen scroll={false} edges={["left", "right"]} testID="circle-post">
        <StaleLine state={post} onRetry={() => void post.reload()} />
        {pull.frame(
        <FlatList
          ref={listRef}
          testID="comments-list"
          data={shownComments}
          keyExtractor={shownKey}
          // Rows are not all measured yet: land near it, the second try (after layout) lands on it.
          onScrollToIndexFailed={(info) => {
            listRef.current?.scrollToOffset({ offset: info.averageItemLength * info.index, animated: false });
            setTimeout(() => listRef.current?.scrollToIndex({ index: info.index, viewPosition: 0.3, animated: false }), 50);
          }}
          renderItem={({ item: { item: c, leaving } }) => (
            <RowOut leaving={leaving}>
            <LandingWash on={c.id === comment}>
              <CommentRow
                c={c}
                parent={c.parent ? byId.get(c.parent) : undefined}
                onAuthor={() => openSoul(c.author, c.is_mine)}
                onMore={() => {
                  const report = () => navigation.navigate("CircleReport", { target: "COMMENT", id: c.id, preview: c.content });
                  if (c.is_mine) setDeleting({ kind: "comment", id: c.id });
                  else if (c.can_delete) setDeleting({ kind: "comment", id: c.id, onReport: report });
                  else report();
                }}
                onReply={
                  canWrite && c.moderation_status === "PUBLISHED" && !c.deleted_by_post_author
                    ? () => {
                        setReplyTo(c);
                        input.current?.focus();
                      }
                    : undefined
                }
              />
            </LandingWash>
            </RowOut>
          )}
          ListHeaderComponent={
            !p ? (
              <View style={[styles.pad, { paddingHorizontal: gutter }]}>
                <Skeleton lines={5} testID="post-loading" />
              </View>
            ) : (
              <>
                <PostCard post={p} full onAuthor={() => openSoul(p.author, p.is_mine)} />
                {open ? <ReactionBar post={p} status={status.data} busy={reacting} onReact={(type) => void react(type)} /> : null}
                <SectionLabel style={[styles.commentsHead, { paddingHorizontal: gutter }]}>
                  {tr("soul_app.circle.post.comments", { n: String(p.comment_count) })}
                </SectionLabel>
              </>
            )
          }
          ListEmptyComponent={
            p && !comments.rows ? (
              <View style={[styles.pad, { paddingHorizontal: gutter }]}>
                <Skeleton lines={2} />
              </View>
            ) : null
          }
          ListFooterComponent={p ? <PagedFooter list={comments} testID="comments-more" title={tr("soul_app.circle.comment.more")} /> : null}
          onEndReached={comments.more ?? undefined}
          onEndReachedThreshold={0.5}
          {...pull.props}
          keyboardShouldPersistTaps="handled"
          // Dragging the comments takes the keyboard down; iOS follows the finger.
          keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
        />
        )}
      </Screen>
      {open ? (
        <View style={[styles.dock, { paddingHorizontal: 12, paddingBottom: 12 + insets.bottom, borderTopColor: t.hair, backgroundColor: t.s1 }]}>
          {muted ? (
            <MutedLock until={status.data?.muted_until ?? null} reason={mutedReasonOf(status.data)} />
          ) : (
            <>
              {replyTo ? (
                <View testID="replying" style={styles.replying}>
                  <Txt variant="caption" tone="muted" style={styles.fill} numberOfLines={1}>
                    {tr("soul_app.circle.comment.reply_to", { name: replyTo.author.display_name })}
                  </Txt>
                  <Txt testID="reply-cancel" accessibilityRole="button" variant="caption" tone="subtle" onPress={() => setReplyTo(null)}>
                    {tr("soul_app.common.cancel")}
                  </Txt>
                </View>
              ) : null}
              <View testID="comment-composer" style={styles.composer}>
                <TextInput
                  ref={input}
                  testID="comment-body"
                  accessibilityLabel={tr("soul_app.circle.comment.hint")}
                  value={draft}
                  onChangeText={setDraft}
                  onEndEditing={onEndEditing}
                  placeholder={tr("soul_app.circle.comment.hint")}
                  placeholderTextColor={t.inkSubtle}
                  multiline
                  maxLength={COMMENT_MAX}
                  style={[styles.commentInput, { borderColor: t.inkSubtle, backgroundColor: t.s0, color: t.ink, fontFamily: quoteFamily(draft || tr("soul_app.circle.comment.hint")) }]}
                />
                <Pressable
                  testID="comment-send"
                  accessibilityRole="button"
                  accessibilityState={{ disabled: !draft.trim() || sending || !status.data }}
                  disabled={!draft.trim() || sending || !status.data}
                  onPress={press}
                  style={({ pressed }) => [styles.send, { backgroundColor: pressed ? shade(t.ink) : t.ink, opacity: draft.trim() ? 1 : GONE_OPACITY }]}
                >
                  <Txt style={[styles.sendText, { color: t.s0 }]}>{tr("soul_app.circle.comment.send")}</Txt>
                </Pressable>
              </View>
            </>
          )}
        </View>
      ) : null}
      <DeleteSheet target={deleting} onClose={() => setDeleting(null)} onDeleted={deleted} />
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  gone: { opacity: GONE_OPACITY },
  center: { textAlign: "center" },
  pad: { paddingVertical: 24 },
  line: { flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" },
  meta: { marginTop: 4 },
  name: { ...typeScale.md, flexShrink: 1 },
  card: { paddingVertical: 16, borderBottomWidth: 1 },
  cardHead: { flexDirection: "row", gap: 12, alignItems: "flex-start" },
  body: { marginTop: 12, ...typeScale.md },
  note: { marginTop: 12, borderWidth: 1, borderStyle: "dashed", paddingHorizontal: 12, paddingVertical: 8 },
  cardFoot: { flexDirection: "row", alignItems: "center", gap: 12, marginTop: 12, flexWrap: "wrap" },
  summary: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  chip: { flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 8, paddingVertical: 4, borderWidth: 1, borderRadius: radius.control },
  tagNeg: { borderWidth: 1, borderRadius: radius.control, paddingHorizontal: 8, paddingVertical: 2 },
  tagNegText: { ...typeScale.xs },
  subTabs: { flexDirection: "row", borderBottomWidth: 1 },
  subTab: { flex: 1, minHeight: 44, alignItems: "center", justifyContent: "center", borderBottomWidth: 2 },
  subTabText: { fontSize: typeScale.sm.fontSize, letterSpacing: 0.4 },
  entry: { paddingVertical: 12, borderBottomWidth: 1 },
  entryBox: { minHeight: 40, borderWidth: 1, justifyContent: "center", paddingHorizontal: 12 },
  entryText: { fontSize: typeScale.md.fontSize },
  banner: { paddingVertical: 16, borderBottomWidth: 1, borderLeftWidth: 3, gap: 4 },
  empty: { paddingVertical: 48, paddingHorizontal: 32, alignItems: "stretch", gap: 4 },
  form: { paddingVertical: 16 },
  postInput: { minHeight: 150, borderWidth: 1, borderRadius: radius.control, padding: 12, fontSize: typeScale.md.fontSize, lineHeight: 32, textAlignVertical: "top" },
  counter: { alignItems: "flex-end", marginTop: 8 },
  formLabel: { marginTop: 24, marginBottom: 12 },
  radios: { gap: 2, borderWidth: 1 },
  radio: { flexDirection: "row", gap: 12, alignItems: "flex-start", paddingHorizontal: 16, paddingVertical: 12, borderLeftWidth: 2 },
  dot: { marginTop: 4 },
  scope: { marginTop: 12, marginBottom: 24 },
  lock: { flexDirection: "row", gap: 8, alignItems: "flex-start", borderWidth: 1, borderStyle: "dashed", paddingHorizontal: 12, paddingVertical: 12 },
  nudge: { marginTop: 4 },
  lockUntil: { marginTop: 8 },
  bar: { paddingVertical: 12, borderBottomWidth: 1 },
  lampPill: { borderWidth: 2, borderRadius: radius.pill },
  reaction: { minWidth: 44, minHeight: 44, paddingHorizontal: 12, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8, borderWidth: 1, borderRadius: radius.control },
  lampNote: { flexDirection: "row", alignItems: "center", gap: 8, marginTop: 8 },
  scrim: { flex: 1 },
  sheet: { borderTopWidth: 1, borderTopLeftRadius: radius.sheet, borderTopRightRadius: radius.sheet, paddingTop: 24, paddingHorizontal: GUTTER_PT, gap: 12 },
  /** In a `Sheet`: the edge and the ground are the sheet's; its drag handle sits above. */
  sheetBody: { paddingTop: 8, paddingHorizontal: GUTTER_PT, gap: 12 },
  sheetTitle: { flexShrink: 1 },
  lampButton: { minHeight: 46, alignItems: "center", justifyContent: "center", marginTop: 8 },
  lampButtonText: { fontFamily: family.ui[600], fontSize: typeScale.md.fontSize, letterSpacing: 0.6 },
  commentsHead: { paddingTop: 16, paddingBottom: 8 },
  comment: { flexDirection: "row", gap: 12, paddingVertical: 12, borderBottomWidth: 1 },
  commentName: { ...typeScale.sm, flexShrink: 1 },
  commentBody: { marginTop: 4, ...typeScale.md },
  commentMore: { width: 32, height: 32, alignItems: "center", justifyContent: "center" },
  replyTo: { marginTop: 4 },
  /** 18pt of words, 44 to the finger: the padding grows, the negative margins keep it where it was. */
  replyButton: { marginTop: -4, marginBottom: -12, alignSelf: "flex-start", paddingVertical: 16, paddingRight: 12 },
  replying: { flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 2, paddingBottom: 8 },
  menu: { borderTopWidth: 1, borderTopLeftRadius: radius.sheet, borderTopRightRadius: radius.sheet, overflow: "hidden" },
  menuRow: { minHeight: 54, flexDirection: "row", alignItems: "center", paddingHorizontal: GUTTER_PT, borderBottomWidth: 1 },
  menuCancel: { minHeight: 54, alignItems: "center", justifyContent: "center" },
  dock: { borderTopWidth: 1, paddingTop: 12 },
  composer: { flexDirection: "row", gap: 8, alignItems: "flex-end" },
  // One empty line is 7 + 32 + 7 + the 1pt border twice = 48, level with 发送. The line stays 2× the size: under about
  // 1.8× Android clips the top of a serif first line; with no lineHeight the Huawei drew it 55 tall (2026-11-27).
  commentInput: { flex: 1, minHeight: touch.controlMd, maxHeight: 120, borderWidth: 1, borderRadius: radius.control, paddingHorizontal: 12, paddingVertical: (touch.controlMd - 32 - 2) / 2, fontSize: typeScale.md.fontSize, lineHeight: 32 }, // one empty line = the 48 send key
  send: { minHeight: touch.controlMd, minWidth: 56, paddingHorizontal: 16, alignItems: "center", justifyContent: "center" },
  sendText: { fontFamily: family.ui[600], fontSize: typeScale.sm.fontSize, letterSpacing: 0.6 },
});
