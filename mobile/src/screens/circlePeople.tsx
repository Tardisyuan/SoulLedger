/**
 * 朋友圈, people (handoff "灵魂簿 App · 朋友圈" 1f–1i): another soul's page,
 * my page, the follow lists, search, and report.
 *
 * What the server keeps from a soul is kept here too: a card never shows a
 * soul code (not even one found by its code), a past life has no follow button
 * and no "⋯", and search answers every miss with the same one sentence.
 */
import { soulErrorCode } from "@soulledger/core/api/soul";
import { soulChatErrorMessage } from "@soulledger/core/api/soul-chat";
import {
  soulSocialApi,
  type SoulProfile,
  type SoulRelationCard,
  type SoulReportReason,
  type SoulReportTarget,
  type SoulSearchResult,
} from "@soulledger/core/api/soul-social";
import { useNavigation } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { useCallback, useContext, useRef, useState } from "react";
import { FlatList, Pressable, StyleSheet, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useKept } from "../kept";
import { useChat } from "../chat";
import { AppHeader } from "../chrome";
import { useCommittedSend } from "../composing";
import { Emblem, Icon } from "@soulledger/mobile-ui/src/emblems";
import { useToast } from "@soulledger/mobile-ui/src/feedback";
import { family, quoteFamily } from "@soulledger/mobile-ui/src/fonts";
import { useI18n } from "@soulledger/mobile-ui/src/i18n";
import { SessionContext } from "../session";
import { radius, touch, typeScale, GUTTER_PT } from "@soulledger/mobile-ui/src/theme";
import { Button, Empty, FadeModal, Input, Notice, Press, RadioMark, Screen, SectionLabel, shade, Skeleton, SmallButton, StaleLine, Txt, useLayout, useReloadOnRefocus, useTheme } from "@soulledger/mobile-ui/src/ui";
import { useSubmit } from "@soulledger/mobile-ui/src/useSubmit";
import { fetchSocialStatus, invalidateSocialStatus } from "../socialStatus";
import type { AppStackParams } from "../navTypes";
import { PostList } from "./circle";
import { PagedFooter, useFailure, useFeed, usePaged } from "../paged";
import { Glyph, Tag } from "./letters";

type Nav = NativeStackNavigationProp<AppStackParams>;

/** The server's report reasons; their copy is the moderation section's (egy settled there). */
const REASONS: SoulReportReason[] = ["SPAM", "ABUSE", "SEXUAL", "ILLEGAL", "OTHER"];

/**
 * The display-name field's face. A name is not something said: the interface face, not the serif (v3) — but Archivo has no Han, so a Han
 * name fell back to the phone's own face (a script face on the test Huawei, 10-31). `nameFace` gives Han
 * the bundled Noto Serif SC and keeps a Latin name in the interface face. Since v4 (2026-11-06) the
 * interface face carries Han itself (SoulLedger Sans), so the reason is gone; the choice is not yet revisited.
 */
export const nameFace = (name: string) => (quoteFamily(name) === family.serifHan ? family.serifHan : family.ui[500]);

/** The civilization the soul is in now, by name, with its mark — the only "where" a card carries. */
function CivMark() {
  const t = useTheme();
  const session = useContext(SessionContext);
  const name = session?.state.status === "signedIn" ? session.state.profile.tenant.display_name : "";
  return (
    <View style={styles.civ}>
      <Emblem civ={t.civ} size={12} stroke={t.inkMuted} strokeWidth={2.4} />
      <Txt style={[styles.civText, { color: t.inkMuted }]}>{name}</Txt>
    </View>
  );
}

function Count({ n, label, onPress, testID }: { n: number; label: string; onPress?: () => void; testID: string }) {
  const t = useTheme();
  const body = (
    <>
      <Txt style={styles.countLabel} tone="subtle">
        {label}
      </Txt>
      <View style={styles.countValue}>
        <Txt variant="value" style={styles.countN}>
          {String(n)}
        </Txt>
        {onPress ? <Icon name="chevron" size={11} color={t.inkSubtle} /> : null}
      </View>
    </>
  );
  return onPress ? (
    <Pressable testID={testID} accessibilityRole="button" onPress={onPress} style={({ pressed }) => [styles.countCell, { borderColor: t.hair }, pressed && { backgroundColor: t.hair }]}>
      {body}
    </Pressable>
  ) : (
    <View testID={testID} style={[styles.countCell, { borderColor: t.hair }]}>
      {body}
    </View>
  );
}

/** 关注 / 回关 / 已关注 / 互相关注 (1f). The secondary ones undo the follow. */
function FollowButton({ following, followedBy, onPress, busy, compact }: { following: boolean; followedBy: boolean; onPress: () => void; busy?: boolean; compact?: boolean }) {
  const { t: tr } = useI18n();
  const t = useTheme();
  const label = following
    ? tr(followedBy ? "soul_app.circle.profile.mutual" : "soul_app.circle.profile.followed")
    : tr(followedBy ? "soul_app.circle.profile.follow_back" : "soul_app.circle.profile.follow");
  if (!compact) return <Button testID="follow" kind={following ? "secondary" : "primary"} title={label} onPress={onPress} busy={busy} />;
  return (
    <Pressable
      testID="follow"
      accessibilityRole="button"
      accessibilityState={{ busy: !!busy }}
      disabled={busy}
      // 34pt drawn, 44 to the finger.
      hitSlop={5}
      onPress={onPress}
      style={({ pressed }) => [
        styles.smallFollow,
        following ? { borderWidth: 1, borderColor: t.faint } : { backgroundColor: pressed ? shade(t.ink) : t.ink },
      ]}
    >
      <Txt style={[styles.smallFollowText, { color: following ? t.inkMuted : t.s0 }]}>{label}</Txt>
    </Pressable>
  );
}

function useFollow(onDone: () => unknown) {
  const fail = useFailure();
  const { running, run } = useSubmit();
  const toggle = async (userId: number, following: boolean) => {
    await run(async () => {
      try {
        await (following ? soulSocialApi.unfollow(userId) : soulSocialApi.follow(userId));
      } catch (e) {
        fail(e);
      }
      // Held until the page is read again: till then the button still says what it said before.
      await onDone();
    }, String(userId));
  };
  return { busy: running === null ? null : Number(running), toggle };
}

// ── another soul ───────────────────────────────────────────────────────

export function SoulProfileScreen({ userId }: { userId: number }) {
  const t = useTheme();
  const { t: tr } = useI18n();
  const { gutter } = useLayout();
  const navigation = useNavigation<Nav>();
  const insets = useSafeAreaInsets();
  const chat = useChat();
  const toast = useToast();
  const profile = useKept(`profile:${userId}`, useCallback(() => soulSocialApi.profile(userId), [userId]), false);
  const feed = useFeed({ author: userId });
  const follow = useFollow(() => Promise.all([profile.reload(), feed.reload()]));
  const [menu, setMenu] = useState(false);
  const p: SoulProfile | null = profile.data;
  const reborn = p ? !p.is_active : false;
  const refresh = () => Promise.all([profile.reload(), feed.reload()]);

  const { run } = useSubmit();
  const letter = async () => {
    setMenu(false);
    await run(async () => {
      try {
        const c = await chat.openDirect(userId);
        navigation.navigate("Conversation", { id: c.id });
      } catch (e) {
        const m = soulChatErrorMessage(e);
        toast(tr(m.key, m.params), "failure");
      }
    });
  };

  return (
    <View style={[styles.fill, { backgroundColor: t.s0 }]}>
      <AppHeader
        title={p?.display_name ?? ""}
        onBack={navigation.goBack}
        action={p && !reborn && !p.is_self ? { icon: "more", label: tr("soul_app.circle.post.more"), testID: "profile-more", onPress: () => setMenu(true) } : undefined}
      />
      {/* Once the profile is here the page is one FlatList: the head is its header, the posts its rows. */}
      <Screen edges={["left", "right"]} testID="soul-profile" scroll={!p} refreshing={false} onRefresh={refresh}>
        <StaleLine state={profile} onRetry={() => void profile.reload()} />
        {profile.error && !p ? (
          <View style={[styles.pad, { paddingHorizontal: gutter }]}>
            {/* Another civilization, an officer, nobody: one answer (the server's 404). */}
            <Empty testID="profile-not-found" text={tr("soul_app.circle.search.not_found")} />
          </View>
        ) : !p ? (
          <View style={[styles.pad, { paddingHorizontal: gutter }]}>
            <Skeleton lines={4} testID="profile-loading" />
          </View>
        ) : (
          <PostList
            testID="profile-posts"
            feed={feed}
            refreshing={profile.loading}
            onRefresh={refresh}
            header={
              <View style={[styles.head, { paddingHorizontal: gutter, borderBottomColor: t.hair }]}>
                <View style={styles.row}>
                  <Glyph text={p.display_name} tone={reborn ? "subtle" : "muted"} dotted={reborn} size={60} />
                  <View style={styles.fill}>
                    <Txt variant="title" tone={reborn ? "muted" : "ink"}>
                      {p.display_name}
                    </Txt>
                    <CivMark />
                  </View>
                </View>
                <View style={styles.counts}>
                  <Count testID="count-following" n={p.following_count} label={tr("soul_app.circle.profile.following")} />
                  <Count testID="count-followers" n={p.followers_count} label={tr("soul_app.circle.profile.followers")} />
                </View>
                {p.is_followed_by && !p.is_following && !reborn ? (
                  <Txt testID="follows-you" variant="caption" tone="subtle">
                    {tr("soul_app.circle.profile.follows_you")}
                  </Txt>
                ) : null}
                {reborn ? (
                  <View testID="profile-reborn" style={[styles.reborn, { borderColor: t.hair2, backgroundColor: t.s1 }]}>
                    <Tag text={tr("soul_app.circle.profile.reborn")} tone="quiet" />
                    <Txt variant="caption" tone="muted" style={styles.fill}>
                      {tr("soul_app.circle.profile.reborn_body")}
                    </Txt>
                  </View>
                ) : (
                  <FollowButton following={p.is_following} followedBy={p.is_followed_by} busy={follow.busy === userId} onPress={() => void follow.toggle(userId, p.is_following)} />
                )}
              </View>
            }
            footer={
              !reborn && !p.is_following ? (
                <Txt testID="more-hint" variant="caption" tone="subtle" style={[styles.pad, { paddingHorizontal: gutter }]}>
                  {tr("soul_app.circle.profile.more_hint")}
                </Txt>
              ) : null
            }
          />
        )}
      </Screen>
      <FadeModal visible={menu} onRequestClose={() => setMenu(false)}>
        <View style={[styles.scrim, { backgroundColor: t.scrim }]}>
          <Pressable style={styles.fill} accessibilityRole="button" onPress={() => setMenu(false)} accessibilityLabel={tr("soul_app.common.cancel")} />
          <View testID="profile-menu" accessibilityViewIsModal style={[styles.sheet, { backgroundColor: t.s1, borderTopColor: t.hair2, paddingBottom: 20 + insets.bottom }]}>
            {chat.availability !== "not_configured" && p ? (
              <>
                <Press testID="menu-letter" accessibilityRole="button" onPress={() => void letter()} style={[styles.menuRow, { paddingHorizontal: gutter }, { borderBottomColor: t.hair }]}>
                  <Txt variant="bodyLg" style={styles.fill}>
                    {tr("soul_app.circle.profile.menu.letter")}
                  </Txt>
                  <Txt variant="caption" tone="subtle">
                    {tr(p.is_mutual ? "soul_app.circle.profile.menu.letter_mutual" : "soul_app.circle.profile.menu.letter_request")}
                  </Txt>
                </Press>
                {p.is_mutual ? null : (
                  <Txt testID="menu-letter-rule" variant="caption" tone="subtle" style={[styles.menuNote, { paddingHorizontal: gutter }, { borderBottomColor: t.hair }]}>
                    {tr("soul_app.circle.profile.menu.letter_rule")}
                  </Txt>
                )}
              </>
            ) : null}
            <Press
              testID="menu-report"
              accessibilityRole="button"
              onPress={() => {
                setMenu(false);
                if (p) navigation.navigate("CircleReport", { target: "USER", id: String(userId), preview: p.display_name });
              }}
              style={[styles.menuRow, { paddingHorizontal: gutter }, { borderBottomColor: t.hair }]}
            >
              <Txt variant="bodyLg" tone="neg">
                {tr("soul_app.circle.profile.menu.report")}
              </Txt>
            </Press>
            <Press testID="menu-cancel" accessibilityRole="button" onPress={() => setMenu(false)} style={styles.menuCancel}>
              <Txt variant="body" tone="muted">
                {tr("soul_app.common.cancel")}
              </Txt>
            </Press>
          </View>
        </View>
      </FadeModal>
    </View>
  );
}

// ── me ─────────────────────────────────────────────────────────────────

/** The server's refusals for a new name (soul_circle.rename); each leaves the old name in place. */
const RENAME_REFUSALS: Record<string, string> = {
  display_name_length: "soul_app.circle.me.name_length",
  display_name_sensitive: "soul_app.circle.me.name_sensitive",
  display_name_taken: "soul_app.circle.me.name_taken",
  display_name_reserved: "soul_app.circle.me.name_reserved",
  rename_limit: "soul_app.circle.me.name_limit",
};

/** Editing my circle name in place. The rules are the server's; a refusal is said under the field. */
function RenameField({ value, onChange, onDone, onCancel }: { value: string; onChange: (v: string) => void; onDone: () => void; onCancel: () => void }) {
  const { t: tr } = useI18n();
  const fail = useFailure();
  const toast = useToast();
  const { busy, run } = useSubmit();
  const [refusal, setRefusal] = useState<string | null>(null);
  const input = useRef<TextInput>(null);
  const save = async (text: string) => {
    await run(async () => {
      setRefusal(null);
      try {
        await soulSocialApi.rename(text.trim());
        toast(tr("soul_app.circle.me.name_saved"), "success");
        onDone();
      } catch (e) {
        const code = soulErrorCode(e);
        if (code && code in RENAME_REFUSALS) setRefusal(RENAME_REFUSALS[code]);
        else fail(e);
      }
    });
  };
  const { press, onEndEditing } = useCommittedSend(input, value, (text) => void save(text));
  return (
    <View testID="rename" style={styles.rename}>
      <Input
        inputRef={input}
        testID="name-input"
        label={tr("soul_app.circle.me.display_name")}
        labelHidden
        invalid={!!refusal}
        value={value}
        onChangeText={(v) => {
          onChange(v);
          setRefusal(null);
        }}
        onEndEditing={onEndEditing}
        autoFocus
        maxLength={20}
        // nameFace, not Input's quote face: see the note on nameFace.
        style={{ fontFamily: nameFace(value) }}
      />
      {refusal ? (
        <Txt testID="name-refusal" variant="caption" tone="negInk" accessibilityRole="alert">
          {tr(refusal)}
        </Txt>
      ) : (
        <Txt variant="caption" tone="subtle">
          {tr("soul_app.circle.me.name_hint")}
        </Txt>
      )}
      <View style={styles.row}>
        <Button testID="name-save" title={tr("soul_app.circle.me.name_save")} onPress={press} busy={busy} disabled={!value.trim()} style={styles.fill} />
        <Button testID="name-cancel" kind="secondary" title={tr("soul_app.common.cancel")} onPress={onCancel} style={styles.fill} />
      </View>
    </View>
  );
}

export function MyCircleScreen() {
  const t = useTheme();
  const { t: tr } = useI18n();
  const { gutter } = useLayout();
  const navigation = useNavigation<Nav>();
  // My user id is the circle status's; my page is my profile as others would ask for it.
  const me = useKept("profile:me", useCallback(async () => soulSocialApi.profile((await fetchSocialStatus()).user_id), []), false);
  const feed = useFeed({ author: me.data?.user_id ?? 0 }, !!me.data);
  // A post deleted from its own page comes back here.
  useReloadOnRefocus(feed.reload, { data: feed.posts, error: feed.error, kept: feed.kept });
  /** The name being edited; null when not editing. */
  const [name, setName] = useState<string | null>(null);

  return (
    // Once my profile is here the page is one FlatList: the head is its header, my posts its rows.
    <Screen edges={["left", "right"]} testID="my-circle" scroll={!me.data}>
      <StaleLine state={me} onRetry={() => void me.reload()} />
      {me.error && !me.data ? (
        <View style={[styles.pad, { paddingHorizontal: gutter }]}>
          <Notice tone="neg" onRetry={() => void me.reload()}>
            {tr("soul_app.circle.feed.error")}
          </Notice>
        </View>
      ) : !me.data ? (
        <View style={[styles.pad, { paddingHorizontal: gutter }]}>
          <Skeleton lines={4} testID="me-loading" />
        </View>
      ) : (
        <PostList
          testID="my-posts"
          feed={feed}
          refreshing={me.loading}
          onRefresh={() => Promise.all([me.reload(), feed.reload()])}
          header={
            <View style={[styles.head, { paddingHorizontal: gutter, borderBottomColor: t.hair }]}>
              <View style={styles.row}>
                <Glyph text={me.data.display_name} tone="muted" size={60} />
                <Press
                  testID="edit-name"
                  accessibilityRole="button"
                  accessibilityLabel={`${tr("soul_app.circle.me.display_name")} · ${tr("soul_app.circle.me.edit_name")}`}
                  disabled={name !== null}
                  onPress={() => setName(me.data?.display_name ?? "")}
                  style={styles.fill}
                >
                  <Txt variant="title">{me.data.display_name}</Txt>
                  <Txt variant="caption" tone="subtle">
                    {tr("soul_app.circle.me.display_name")}
                    {name === null ? ` · ${tr("soul_app.circle.me.edit_name")}` : ""}
                  </Txt>
                </Press>
              </View>
              {name !== null ? <RenameField value={name} onChange={setName} onDone={() => { setName(null); void me.reload(); }} onCancel={() => setName(null)} /> : null}
              <View style={[styles.countBox, { borderColor: t.hair }]}>
                <Count testID="my-following" n={me.data.following_count} label={tr("soul_app.circle.profile.following")} onPress={() => navigation.navigate("CircleFollows", { relation: "following" })} />
                <Count testID="my-followers" n={me.data.followers_count} label={tr("soul_app.circle.profile.followers")} onPress={() => navigation.navigate("CircleFollows", { relation: "followers" })} />
              </View>
            </View>
          }
        />
      )}
    </Screen>
  );
}

// ── lists ──────────────────────────────────────────────────────────────

export function FollowListScreen({ relation }: { relation: "following" | "followers" }) {
  const t = useTheme();
  const { t: tr } = useI18n();
  const { gutter } = useLayout();
  const navigation = useNavigation<Nav>();
  const [count, setCount] = useState(0);
  // A page at a time, one request at a time (usePaged). A card has no string id; its user id becomes one.
  const list = usePaged<SoulRelationCard & { id: string }>(relation, async (page) => {
    const res = await (relation === "following" ? soulSocialApi.following(page) : soulSocialApi.followers(page));
    setCount(res.count);
    return { next: res.next, results: res.results.map((r) => ({ ...r, id: String(r.user_id) })) };
  });
  const rows = list.rows;
  // A follow changes the rows' buttons: every page held is read again, not folded back to the first.
  const follow = useFollow(list.reload);
  const title = tr(relation === "following" ? "soul_app.circle.list.following_title" : "soul_app.circle.list.followers_title", { n: String(count) });

  return (
    <View style={[styles.fill, { backgroundColor: t.s0 }]}>
      <AppHeader title={title} onBack={navigation.goBack} />
      <Screen edges={["left", "right", "bottom"]} testID={`follows-${relation}`} scroll={false}>
        {list.error && !rows ? (
          <View style={[styles.pad, { paddingHorizontal: gutter }]}>
            <Notice tone="neg" onRetry={() => void list.reload()}>
              {tr("soul_app.circle.feed.error")}
            </Notice>
          </View>
        ) : !rows ? (
          <View style={[styles.pad, { paddingHorizontal: gutter }]}>
            <Skeleton lines={4} />
          </View>
        ) : (
          <FlatList
            testID="follows-list"
            data={rows}
            keyExtractor={cardKey}
            renderItem={({ item: r }) => (
              <Pressable
                testID={`soul-${r.user_id}`}
                accessibilityRole="button"
                onPress={() => navigation.navigate("SoulProfile", { userId: r.user_id })}
                style={({ pressed }) => [styles.listRow, { paddingHorizontal: gutter, borderBottomColor: t.hair }, pressed && { backgroundColor: t.hair }]}
              >
                <Glyph text={r.display_name} tone={r.is_active ? "muted" : "subtle"} dotted={!r.is_active} size={36} />
                <View style={styles.fill}>
                  <Txt variant="bodyLg" tone={r.is_active ? "ink" : "subtle"}>
                    {r.display_name}
                  </Txt>
                  {r.is_active ? null : (
                    <Txt variant="caption" tone="subtle">
                      {tr("soul_app.circle.profile.reborn")}
                    </Txt>
                  )}
                </View>
                {r.is_active ? (
                  <FollowButton compact following={r.is_following} followedBy={r.is_followed_by} busy={follow.busy === r.user_id} onPress={() => void follow.toggle(r.user_id, r.is_following)} />
                ) : null}
              </Pressable>
            )}
            onEndReached={list.more ?? undefined}
            onEndReachedThreshold={0.5}
            ListFooterComponent={
              <>
                <PagedFooter list={list} testID="follows-more" title={tr("soul_app.circle.feed.more")} />
                {rows.some((r) => !r.is_active) ? (
                  <Txt variant="caption" tone="subtle" style={[styles.pad, { paddingHorizontal: gutter }]}>
                    {tr("soul_app.circle.list.reborn_note")}
                  </Txt>
                ) : null}
              </>
            }
          />
        )}
      </Screen>
    </View>
  );
}

const cardKey = (r: { id: string }) => r.id;

// ── search ─────────────────────────────────────────────────────────────

/** The server's page size for search (`SEARCH_LIMIT`). */
const SEARCH_PAGE = 20;

/** A soul code is 10 letters and digits; anything else is a name. (Only for the label — the server decides.) */
const looksLikeCode = (q: string) => /^[A-Z0-9]{10}$/i.test(q);

export function CircleSearchScreen() {
  const t = useTheme();
  const { t: tr } = useI18n();
  const { gutter } = useLayout();
  const navigation = useNavigation<Nav>();
  const session = useContext(SessionContext);
  const civ = session?.state.status === "signedIn" ? session.state.profile.tenant.display_name : "";
  const [q, setQ] = useState("");
  const [asked, setAsked] = useState("");
  const [rows, setRows] = useState<SoulSearchResult[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const ticket = useRef(0);
  // The server answers a bare list of at most SEARCH_PAGE; a full one may have a next page.
  const [pageNo, setPageNo] = useState(1);
  const [full, setFull] = useState(false);
  const [moreBusy, setMoreBusy] = useState(false);

  const loadMore = async () => {
    if (moreBusy || !rows) return;
    const mine = ticket.current;
    setMoreBusy(true);
    try {
      const res = await soulSocialApi.search(asked, pageNo + 1);
      if (mine !== ticket.current) return;
      setRows((prev) => [...(prev ?? []), ...res.filter((r) => !(prev ?? []).some((p) => p.user_id === r.user_id))]);
      setPageNo(pageNo + 1);
      setFull(res.length >= SEARCH_PAGE);
    } catch (e) {
      if (mine === ticket.current) setError(e);
    } finally {
      setMoreBusy(false);
    }
  };

  const search = async (typed: string) => {
    const query = typed.trim();
    const mine = ++ticket.current;
    setAsked(query);
    setRows(null);
    setError(null);
    setPageNo(1);
    setFull(false);
    if (!query) return;
    try {
      const res = await soulSocialApi.search(query);
      if (mine === ticket.current) {
        setRows(res);
        setFull(res.length >= SEARCH_PAGE);
      }
    } catch (e) {
      if (mine === ticket.current) setError(e);
    }
  };

  return (
    <Screen edges={["left", "right", "bottom"]} testID="circle-search">
      <View style={[styles.searchBar, { paddingHorizontal: 16, borderBottomColor: t.hair }]}>
        <View style={[styles.searchBox, { borderColor: asked ? t.ink : t.inkSubtle, backgroundColor: t.s1 }]}>
          <Icon name="search" size={15} color={t.inkSubtle} />
          <TextInput
            testID="search-input"
            accessibilityLabel={tr("soul_app.circle.search.hint")}
            value={q}
            onChangeText={setQ}
            onSubmitEditing={(e) => void search(e.nativeEvent.text)}
            placeholder={tr("soul_app.circle.search.hint")}
            placeholderTextColor={t.inkSubtle}
            returnKeyType="search"
            autoCorrect={false}
            autoCapitalize="none"
            style={[styles.searchInput, { color: t.ink, fontFamily: quoteFamily(q || tr("soul_app.circle.search.hint")) }]}
          />
        </View>
      </View>
      {!asked ? (
        <Txt testID="search-scope" variant="caption" tone="subtle" style={[styles.pad, { paddingHorizontal: gutter }]}>
          {tr("soul_app.circle.search.scope", { civ })}
        </Txt>
      ) : error ? (
        <View style={[styles.pad, { paddingHorizontal: gutter }]}>
          <Notice tone="neg" onRetry={() => void search(asked)}>
            {tr("soul_app.circle.feed.error")}
          </Notice>
        </View>
      ) : !rows ? (
        <View style={[styles.pad, { paddingHorizontal: gutter }]}>
          <Skeleton lines={2} testID="search-loading" />
        </View>
      ) : rows.length === 0 ? (
        // One sentence for every miss: another civilization, a past life, a mistyped code.
        <Empty testID="search-none" text={tr("soul_app.circle.search.not_found")} />
      ) : (
        <>
          <Txt variant="label" tone="subtle" style={[styles.resultsHead, { paddingHorizontal: gutter }]}>
            {looksLikeCode(asked) ? tr("soul_app.circle.search.by_code") : tr("soul_app.circle.search.count", { n: String(rows.length) })}
          </Txt>
          {rows.map((r) => (
            <Pressable
              key={r.user_id}
              testID={`result-${r.user_id}`}
              accessibilityRole="button"
              onPress={() => navigation.navigate("SoulProfile", { userId: r.user_id })}
              style={({ pressed }) => [styles.listRow, { paddingHorizontal: gutter, borderBottomColor: t.hair }, pressed && { backgroundColor: t.hair }]}
            >
              <Glyph text={r.display_name} tone="muted" size={36} />
              <View style={styles.fill}>
                <Txt variant="bodyLg">{r.display_name}</Txt>
                <CivMark />
              </View>
              <Icon name="chevron" size={12} color={t.inkSubtle} />
            </Pressable>
          ))}
          {full ? (
            <View style={styles.more}>
              <SmallButton testID="search-more" title={tr("soul_app.circle.search.more")} onPress={() => void loadMore()} />
            </View>
          ) : null}
          <Txt variant="caption" tone="subtle" style={[styles.pad, { paddingHorizontal: gutter }]}>
            {tr("soul_app.circle.search.result_note")}
          </Txt>
        </>
      )}
    </Screen>
  );
}

// ── report ─────────────────────────────────────────────────────────────

const REPORT_TITLES: Record<SoulReportTarget, string> = {
  POST: "soul_app.circle.report.post",
  COMMENT: "soul_app.circle.report.comment",
  USER: "soul_app.circle.report.user",
};

export function ReportScreen({ target, id, preview }: { target: SoulReportTarget; id: string; preview: string }) {
  const t = useTheme();
  const { t: tr } = useI18n();
  const { gutter } = useLayout();
  const navigation = useNavigation<Nav>();
  const fail = useFailure();
  const [reason, setReason] = useState<SoulReportReason | null>(null);
  const [detail, setDetail] = useState("");
  const { busy, run } = useSubmit();
  const [done, setDone] = useState(false);
  const input = useRef<TextInput>(null);

  const submit = async (text: string) => {
    if (!reason) return;
    await run(async () => {
      try {
        await soulSocialApi.report(target, id, reason, text.trim());
        invalidateSocialStatus();
        setDone(true);
      } catch (e) {
        fail(e);
      }
    });
  };
  // The detail may be the focused field when the button is pressed: send what the keyboard committed.
  const { press, onEndEditing } = useCommittedSend(input, detail, (text) => void submit(text));
  // The detail is optional: with nothing typed there is nothing to commit.
  const send = () => (detail.trim() ? press() : void submit(""));

  return (
    <View style={[styles.fill, { backgroundColor: t.s0 }]}>
      <AppHeader title={tr(REPORT_TITLES[target])} onBack={navigation.goBack} />
      {done ? (
        <View testID="report-done" style={[styles.done, { paddingHorizontal: gutter }]}>
          <Icon name="check" size={28} color={t.pos} />
          <Txt variant="title">{tr("soul_app.circle.report.done_title")}</Txt>
          <Txt variant="body" tone="muted" style={styles.center}>
            {tr("soul_app.circle.report.done_body")}
          </Txt>
          <Button testID="report-back" kind="secondary" title={tr("common.back")} onPress={navigation.goBack} style={styles.stretch} />
        </View>
      ) : (
        <Screen edges={["left", "right", "bottom"]} testID="report">
          <View style={[styles.form, { paddingHorizontal: gutter }]}>
            {target === "USER" ? (
              <View style={styles.row}>
                <Glyph text={preview} tone="muted" size={32} />
                <Txt variant="bodyLg">{preview}</Txt>
              </View>
            ) : (
              <Txt numberOfLines={3} style={[styles.preview, { borderLeftColor: t.hair2, color: t.inkSubtle, fontFamily: quoteFamily(preview) }]}>
                {preview}
              </Txt>
            )}
            <SectionLabel style={styles.formLabel}>
              {tr("soul_app.circle.report.reason")}
            </SectionLabel>
            <View accessibilityRole="radiogroup" style={[styles.radios, { backgroundColor: t.hair, borderColor: t.hair }]}>
              {REASONS.map((r) => {
                const on = r === reason;
                return (
                  <Press
                    key={r}
                    testID={`reason-${r}`}
                    accessibilityRole="radio"
                    accessibilityState={{ checked: on }}
                    onPress={() => setReason(r)}
                    style={[styles.radio, { backgroundColor: t.s0, borderLeftColor: on ? t.ink : "transparent" }]}
                  >
                    <RadioMark on={on} />
                    <Txt variant="bodyLg">{tr(`social_moderation.reason.${r}`)}</Txt>
                  </Press>
                );
              })}
            </View>
            <SectionLabel style={styles.formLabel}>
              {tr("soul_app.circle.report.detail")}
            </SectionLabel>
            <TextInput
              ref={input}
              testID="report-detail"
              accessibilityLabel={tr("soul_app.circle.report.detail")}
              value={detail}
              onChangeText={setDetail}
              onEndEditing={onEndEditing}
              placeholder={tr("soul_app.circle.report.detail_hint")}
              placeholderTextColor={t.inkSubtle}
              multiline
              maxLength={500}
              style={[styles.detail, { borderColor: t.inkSubtle, backgroundColor: t.s1, color: t.ink, fontFamily: quoteFamily(detail || tr("soul_app.circle.report.detail_hint")) }]}
            />
            <Button testID="report-submit" title={tr("soul_app.circle.report.submit")} onPress={send} busy={busy} disabled={!reason} style={styles.submit} />
          </View>
        </Screen>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  more: { alignItems: "center", paddingVertical: 16 },
  center: { textAlign: "center" },
  stretch: { alignSelf: "stretch", marginTop: 12 },
  pad: { paddingVertical: 16 },
  row: { flexDirection: "row", alignItems: "center", gap: 16 },
  head: { paddingTop: 24, paddingBottom: 16, gap: 16, borderBottomWidth: 1 },
  civ: { flexDirection: "row", alignItems: "center", gap: 8, marginTop: 8 },
  civText: { ...typeScale.xs },
  counts: { flexDirection: "row", gap: 24 },
  countBox: { flexDirection: "row", borderWidth: 1 },
  countCell: { flex: 1, minHeight: 52, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, paddingHorizontal: 16, borderLeftWidth: 0 },
  countLabel: { ...typeScale.xs },
  countValue: { flexDirection: "row", alignItems: "center", gap: 8 },
  countN: { ...typeScale.md },
  reborn: { flexDirection: "row", gap: 12, alignItems: "flex-start", borderWidth: 1, paddingHorizontal: 16, paddingVertical: 12 },
  smallFollow: { minHeight: 34, paddingHorizontal: 12, alignItems: "center", justifyContent: "center" },
  smallFollowText: { fontFamily: family.ui[600], fontSize: typeScale.xs.fontSize },
  listRow: { minHeight: 62, flexDirection: "row", alignItems: "center", gap: 12, borderBottomWidth: 1, paddingVertical: 12 },
  scrim: { flex: 1 },
  sheet: { borderTopWidth: 1, borderTopLeftRadius: radius.sheet, borderTopRightRadius: radius.sheet, overflow: "hidden" },
  menuRow: { minHeight: 54, flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: GUTTER_PT, borderBottomWidth: 1 },
  menuNote: { paddingHorizontal: GUTTER_PT, paddingTop: 12, paddingBottom: 12, borderBottomWidth: 1 },
  menuCancel: { minHeight: 54, alignItems: "center", justifyContent: "center" },
  searchBar: { paddingVertical: 12, borderBottomWidth: 1 },
  searchBox: { minHeight: touch.controlMd, borderWidth: 1, borderRadius: radius.control, flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12 },
  searchInput: { flex: 1, minHeight: touch.controlMd - 2, fontSize: typeScale.md.fontSize },
  resultsHead: { paddingTop: 12, paddingBottom: 8 },
  done: { flex: 1, alignItems: "center", gap: 12, paddingTop: 32 },
  form: { paddingVertical: 16 },
  preview: { borderLeftWidth: 2, paddingLeft: 12, ...typeScale.md },
  formLabel: { marginTop: 24, marginBottom: 12 },
  radios: { gap: 2, borderWidth: 1 },
  radio: { minHeight: 48, flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 16, borderLeftWidth: 2 },
  detail: { minHeight: 86, borderWidth: 1, borderRadius: radius.control, padding: 12, fontSize: typeScale.sm.fontSize, lineHeight: 28, textAlignVertical: "top" },
  submit: { marginTop: 16 },
  rename: { gap: 8 },
});
