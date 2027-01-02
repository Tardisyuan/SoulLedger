/**
 * 设置 › 已拉黑 (2026-11-01 用户拍板 #3): the souls I blocked in 书信, each with 「解除」.
 * A row leaves the list when the server says yes; nothing is removed on a guess. Blocking itself is in the
 * conversation (⋯ › 拉黑, or 拉黑 under a new request); the blocked soul is only ever told 「无法送达」.
 */
import { soulChatApi, type SoulChatBlock } from "@soulledger/core/api/soul-chat";
import { useState } from "react";
import { StyleSheet, View } from "react-native";

import { useChat } from "../chat";
import { RowOut, useLeavingRows } from "@soulledger/mobile-ui/src/leavingRows";
import { useToast } from "@soulledger/mobile-ui/src/feedback";
import { useI18n } from "@soulledger/mobile-ui/src/i18n";
import { Empty, Press, Screen, SectionError, Skeleton, StaleLine, Txt, useLayout, useReloadOnRefocus, useRemote, useTheme } from "@soulledger/mobile-ui/src/ui";
import { useSubmit } from "@soulledger/mobile-ui/src/useSubmit";
import { PENDING_OPACITY } from "@soulledger/mobile-ui/src/theme";

function BlockRow({ block, busy, onUnblock }: { block: SoulChatBlock; busy: boolean; onUnblock: () => void }) {
  const theme = useTheme();
  const { t } = useI18n();
  const { gutter } = useLayout();
  return (
    <View testID={`block-${block.id}`} style={[styles.row, { paddingHorizontal: gutter, borderBottomColor: theme.hair }]}>
      <Txt variant="bodyLg" style={styles.fill}>
        {block.peer_name}
      </Txt>
      <Press
        testID={`unblock-${block.id}`}
        accessibilityRole="button"
        accessibilityLabel={`${t("soul_app.chat.blocks.unblock")} ${block.peer_name}`}
        disabled={busy}
        onPress={onUnblock}
        style={[styles.action, busy && styles.dim]}
      >
        <Txt variant="bodyLg" style={styles.underline}>
          {t("soul_app.chat.blocks.unblock")}
        </Txt>
      </Press>
    </View>
  );
}

export function ChatBlocksScreen() {
  const { t } = useI18n();
  const toast = useToast();
  const { gutter } = useLayout();
  const blocks = useRemote(soulChatApi.blocks);
  const [gone, setGone] = useState<Set<string>>(new Set());
  const { running, run } = useSubmit();
  useReloadOnRefocus(blocks.reload, { data: blocks.data, error: blocks.error });
  const { reload } = useChat();

  const unblock = (id: string) => {
    void run(() =>
      soulChatApi
        .unblock(id)
        .then(
          () => {
            setGone((prev) => new Set(prev).add(id));
            toast(t("soul_app.chat.blocks.unblocked"), "success");
            void reload(); // the list and any open conversation read `peer_blocked` from it
          },
          () => toast(t("soul_app.chat.blocks.failed"), "failure")
        ),
      id
    );
  };

  const rows = blocks.data?.filter((b) => !gone.has(b.id)) ?? null;
  const shown = useLeavingRows(rows, (b) => b.id);
  return (
    <Screen testID="chat-blocks" refreshing={blocks.loading && rows !== null} onRefresh={() => void blocks.reload()}>
      <StaleLine state={blocks} onRetry={() => void blocks.reload()} />
      {rows ? (
        shown.length === 0 ? (
          <Empty testID="chat-blocks-empty" text={t("soul_app.chat.blocks.empty")} />
        ) : (
          shown.map(({ key, item: b, leaving }) => (
            <RowOut key={key} leaving={leaving}>
              <BlockRow block={b} busy={running === b.id} onUnblock={() => unblock(b.id)} />
            </RowOut>
          ))
        )
      ) : blocks.error ? (
        <SectionError testID="chat-blocks-error" onRetry={() => void blocks.reload()} />
      ) : (
        <View style={{ paddingHorizontal: gutter, paddingTop: 16 }}>
          <Skeleton lines={2} testID="chat-blocks-loading" />
        </View>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  row: { minHeight: 56, flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 12, borderBottomWidth: 1 },
  action: { minHeight: 44, minWidth: 44, justifyContent: "center", alignItems: "center", paddingHorizontal: 8 },
  underline: { textDecorationLine: "underline" },
  dim: { opacity: PENDING_OPACITY },
});
