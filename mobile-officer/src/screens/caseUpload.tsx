/**
 * 案卷附件的「添加」一侧(Design 第五十四批 P-1 / P-2):拍照 / 从相册选 / 选 PDF 三个入口,可多选,
 * 每个文件一行各自显示进度;传完通知父级重新取列表,失败的行留在原处,能重试的给「重试」,服务端明确拒绝的只给「移除」。
 * 错误文案与网页共用 `case.attachments.*`。离线三个按钮置灰并写原因;没认领(也没有 judgment.execute)只写一行;已结案不画入口。
 */
import { answered, errorCode } from "@soulledger/core/api/errors";
import { judgmentApi, type CaseAttachmentList } from "@soulledger/core/api/judgment";
import { useRef, useState } from "react";
import { View } from "react-native";

import { pickerAvailable, pickFiles, type Picked, type PickKind } from "../attachmentPicker";
import { ActionButton } from "../kit";
import { SmallButton, Txt, fileField, space, useI18n, useOnline } from "../shared";

type Local = { key: number; file: Picked; state: "uploading" | "failed"; percent: number; message?: string; retryable?: boolean };

const ERROR_KEY: Record<string, string> = {
  bad_type: "case.attachments.failed_type",
  too_large: "case.attachments.too_large",
  case_full: "case.attachments.full",
  too_many: "case.attachments.too_many",
};
const KINDS: { kind: PickKind; label: string }[] = [
  { kind: "camera", label: "officer_app.case.attach_camera" },
  { kind: "library", label: "officer_app.case.attach_library" },
  { kind: "file", label: "officer_app.case.attach_file" },
];

/** Long enough for the second tap of a double tap, too short to notice when cancelling on purpose. */
const CANCEL_AFTER_MS = 500;

type Sending = { controller: AbortController; at: number };
const startSending = (): Sending => ({ controller: new AbortController(), at: Date.now() });
// 「取消」 comes up where 「重试」 was: the second of two quick taps landed on it and threw the file away (emulator 2027-01-02).
const cancelSending = (s: Sending) => {
  if (Date.now() - s.at >= CANCEL_AFTER_MS) s.controller.abort();
};

export function CaseUpload({ judgmentId, list, canWrite, onUploaded }: { judgmentId: string; list: CaseAttachmentList | null; canWrite: boolean; onUploaded: () => void }) {
  const { t } = useI18n();
  const { offline } = useOnline();
  const [rows, setRows] = useState<Local[]>([]);
  const seq = useRef(0);
  const aborts = useRef(new Map<number, Sending>());
  const patch = (key: number, next: Partial<Local>) => setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...next } : r)));
  const drop = (key: number) => {
    aborts.current.delete(key);
    setRows((rs) => rs.filter((r) => r.key !== key));
  };
  const cancel = (key: number) => {
    const sending = aborts.current.get(key);
    if (sending) cancelSending(sending);
  };
  const maxMb = Math.round((list?.max_file_bytes ?? 20 * 1048576) / 1048576);

  if (list?.concluded) return <Txt variant="caption" tone="muted" testID="attach-concluded">{t("officer_app.case.attach_concluded")}</Txt>;
  if (!canWrite) return <Txt variant="caption" tone="muted" testID="attach-need-claim">{t("officer_app.case.attach_need_claim")}</Txt>;

  const send = async (key: number, file: Picked) => {
    if (aborts.current.has(key)) return; // this row is on its way: a second 重试 would send the file twice
    const sending = startSending();
    const { controller } = sending;
    aborts.current.set(key, sending);
    patch(key, { state: "uploading", percent: 0, message: undefined });
    const body = new FormData();
    body.append("file", fileField(file));
    try {
      await judgmentApi.uploadAttachment(judgmentId, body, { signal: controller.signal, onProgress: (f) => patch(key, { percent: Math.round(f * 100) }) });
      drop(key);
      onUploaded();
    } catch (e) {
      if (controller.signal.aborted) return drop(key);
      aborts.current.delete(key);
      // By shape, so a thrown null or undefined reads as no answer instead of throwing here.
      const code = errorCode(e);
      if (code && ERROR_KEY[code]) {
        const max = code === "too_many" ? (list?.max_count ?? 30) : maxMb;
        patch(key, { state: "failed", message: t(ERROR_KEY[code], { max: String(max) }), retryable: false });
      } else {
        patch(key, { state: "failed", message: t(answered(e) ? "case.attachments.failed_generic" : "case.attachments.failed_network"), retryable: true });
      }
    }
  };

  const add = (picked: Picked[]) => {
    for (const file of picked) {
      const key = ++seq.current;
      const refuse = (message: string) => setRows((rs) => [...rs, { key, file, state: "failed", percent: 0, message, retryable: false }]);
      if (!/^(image\/|application\/pdf)/.test(file.type)) refuse(t("case.attachments.failed_type"));
      else if (file.size > (list?.max_file_bytes ?? 20 * 1048576)) refuse(t("case.attachments.too_large", { max: String(maxMb) }));
      else {
        setRows((rs) => [...rs, { key, file, state: "uploading", percent: 0 }]);
        void send(key, file);
      }
    }
  };
  const pick = (kind: PickKind) => void pickFiles(kind).then(add, () => {});

  return (
    <View testID="case-upload" style={{ gap: space[2] }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[2] }}>
        {KINDS.filter((k) => pickerAvailable(k.kind)).map((k) => (
          <ActionButton key={k.kind} kind="outline" testID={`attach-${k.kind}`} title={t(k.label)} disabled={offline} onPress={() => pick(k.kind)} />
        ))}
      </View>
      {offline ? <Txt variant="caption" tone="muted" testID="attach-offline">{t("case.attachments.failed_network")}</Txt> : null}
      {rows.map((r) => (
        <View key={r.key} testID={`attach-row-${r.key}`} style={{ gap: space[1] }}>
          <Txt variant="body" numberOfLines={1}>{r.file.name}</Txt>
          <Txt variant="caption" tone="muted">{r.state === "uploading" ? t("officer_app.case.attach_uploading", { percent: String(r.percent) }) : r.message}</Txt>
          <View style={{ flexDirection: "row", gap: space[2] }}>
            {r.state === "uploading" ? (
              <SmallButton testID={`attach-cancel-${r.key}`} title={t("officer_app.case.attach_cancel")} onPress={() => cancel(r.key)} />
            ) : (
              <>
                {r.retryable ? <SmallButton testID={`attach-retry-${r.key}`} title={t("common.retry")} onPress={() => void send(r.key, r.file)} /> : null}
                <SmallButton testID={`attach-remove-${r.key}`} title={t("case.attachments.remove")} onPress={() => drop(r.key)} />
              </>
            )}
          </View>
        </View>
      ))}
      <Txt variant="caption" tone="muted">{t("officer_app.case.attach_privacy")}</Txt>
    </View>
  );
}
