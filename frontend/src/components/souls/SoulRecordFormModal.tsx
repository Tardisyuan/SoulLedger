"use client";

import { useId, useState } from "react";
import { problemErrors, responseCode, responseStatus } from "@soulledger/core/api/client";
import type { LedgerRecord } from "@soulledger/core/api/ledger";
import type { SoulRecordEntry } from "@soulledger/core/api/souls";
import { RECORD_REFUSALS, useAddSoulRecord, useUpdateSoulRecord } from "@soulledger/core/hooks/useSouls";
import { useAllStatutes } from "@soulledger/core/hooks/useStatutes";
import { Button } from "@/src/components/ui/Button";
import { SelectField, TextAreaField, TextField } from "@/src/components/ui/Field";
import { BaseModal } from "@/src/components/ui/Modal";
import { useI18n } from "@/src/contexts/I18nContext";
import { civKey } from "@soulledger/core/domain/sentenceNodeStates";

/**
 * 功过台账的「新增一条 / 修改」表单。新增走 `add_record`,修改走 `PATCH …/records/<id>/`;
 * 两条写路径是同一个后端序列化器,校验只在后端有一份 —— 这里只拦「空着提交」与「次数 / 条款不成对」
 * 这两种不必往返一趟就知道的错,其余后端的 400 按字段原样显示在字段下。
 *
 * 律条只列这个灵魂所属文明的语料(后端也拒绝别的文明的律条);条款来自律条 `payload_json.clauses`。
 * 存好之后若引用了律条,窗口不立刻关,先给一张「已存入的律条快照」—— 快照由后端在存的那一刻冻结,
 * 之后律条改了它也不变。
 *
 * 事件日期是年 / 月 / 日三个数字框(年可为负 = 公元前,月日可空),与后端
 * `event_year / event_month / event_day` 一一对应;只在被动过时才随修改发出。
 *
 * 超度回向(第五十一批 D-1):不另开入口,类别选它弹层就地变形 —— 功过锁成功德;「证据来源」
 * 换成必填的「来源(谁 · 何种法事)」(写进 `evidence_note`,也作事目);日期改称「法事日期」;
 * 加一句说明,并说明要另一名官员确认才计分。灵魂不在审判中 / 受刑中(后端只收 JUDGING / DISPOSED)时这一项置灰、写原因,不隐藏。
 */

const RECORD_TYPES = ["MERIT", "DEMERIT"] as const;
/** 类目随「功 / 过」分组(与后端 `record_models.MERIT_CATEGORIES / DEMERIT_CATEGORIES` 同一张表)。 */
const CATEGORIES: Record<string, readonly string[]> = {
  MERIT: ["CHARITY", "COMPASSION", "HONESTY", "COURAGE", "WISDOM", "PIETY", "DEDICATION", "OTHER"],
  DEMERIT: ["CRUELTY", "DECEPTION", "COWARDICE", "GREED", "BLASPHEMY", "MURDER", "OTHER"],
};
const LIFE_STAGES = ["CHILDHOOD", "YOUTH", "ADULTHOOD", "OLD_AGE"] as const;
const EVIDENCE_SOURCES = ["REGISTRY", "WITNESS", "SELF_ACCOUNT", "OTHER"] as const;
/** 超度回向只登给这两种状态的灵魂(`SoulRecordSerializer._check_dedication`)。 */
const DEDICATION_STATES = ["JUDGING", "DISPOSED"];

type FieldKey =
  | "category" | "description" | "weight" | "event_date" | "occurrence_count" | "statute"
  | "statute_clause" | "life_stage" | "evidence_source" | "evidence_note" | "late_reason";
const FIELD_KEYS = [
  "category", "description", "weight", "event_date", "occurrence_count", "statute", "statute_clause",
  "life_stage", "evidence_source", "evidence_note", "late_reason",
] as const;
/** 事件日期一定晚于今天(只填到年 / 月的,同一年 / 月不算)。月、日没填是 0。 */
function isAfterToday(year: number, month: number, day: number): boolean {
  const now = new Date();
  const [y, m, d] = [now.getFullYear(), now.getMonth() + 1, now.getDate()];
  return year > y || (year === y && (month > m || (month === m && day > d)));
}

type Errors = Partial<Record<FieldKey, string>> & { general?: string };

/** 后端稳定的错误码 → 文案键。码在校验问题每条 `errors` 的 `code`;不认识的码退回后端原文。 */
function messageKeyOf(field: string, code: string | undefined): string | null {
  if (code === "statute_other_civilization") return "ledger.book.form.err.statute_civ";
  if (code === "category_side") return "ledger.book.form.err.category_side";
  if (code === "clause_count_pair") return "ledger.book.form.err.pair";
  if (field === "occurrence_count" && code === "min_value") return "ledger.book.form.err.count_min";
  if (field === "weight" && (code === "min_value" || code === "max_value")) return "ledger.book.form.weight_range";
  if (code === "event_in_future") return "ledger.book.form.err.date_future";
  if (code === "invalid_choice") return "ledger.book.form.err.unknown_enum";
  return null;
}

/** 400 校验问题的 `errors`:认得的码译成当前语言,否则用原文;认得的字段落到字段下(每个字段第一条),
 *  其余(整份的)落到表单顶上。 */
export function recordFormErrorsOf(error: unknown, t: (key: string) => string): Errors {
  // 整份被拒的稳定码:落印后补记要写理由(落到那一框),其余写在表单顶上。
  const code = responseCode(error);
  if (code === "late_reason_required") return { late_reason: t("ledger.book.form.err.late_reason_required") };
  if (code && RECORD_REFUSALS.includes(code)) return { general: t(`ledger.book.form.err.${code}`) };
  if (responseStatus(error) !== 400) return {};
  const out: Errors = {};
  for (const e of problemErrors(error)) {
    const key = e.field ?? "non_field_errors";
    const mapped = messageKeyOf(key, e.code);
    const message = mapped ? t(mapped) : e.detail;
    if ((FIELD_KEYS as readonly string[]).includes(key)) out[key as FieldKey] ??= message;
    else out.general = message;
  }
  return out;
}

/** `'<code>:<条款原文>'` 的条款原文那一半。 */
export function clauseText(statuteClause: string): string {
  const i = statuteClause.indexOf(":");
  return i < 0 ? "" : statuteClause.slice(i + 1).trim();
}

export interface SoulRecordFormModalProps {
  isOpen: boolean;
  onClose: () => void;
  soulId: string;
  /** 灵魂所属文明(`Soul.civilization`):只列这一文明的律条。 */
  civilization: string;
  /** 有 = 修改这一条;没有 = 新增。 */
  record?: LedgerRecord | null;
  /** 灵魂此刻的状态与名字:超度回向只登给审判中 / 受刑中的灵魂,不符合时置灰并说是谁、现在是什么状态。没给就不拦。 */
  soulState?: string;
  soulName?: string;
}

/**
 * Rendered only while open, keyed by the record: the form starts from `record` (or empty for a new one) on every open
 * (a `key`, not an effect that copies props into state; audit 2026-11-26 §2.5).
 */
export function SoulRecordFormModal(props: SoulRecordFormModalProps) {
  return props.isOpen ? <SoulRecordForm key={props.record?.id ?? "new"} {...props} /> : null;
}

function SoulRecordForm({ isOpen, onClose, soulId, civilization, record, soulState, soulName }: SoulRecordFormModalProps) {
  const { t, locale } = useI18n();
  const formId = useId();
  const add = useAddSoulRecord();
  const update = useUpdateSoulRecord();
  const pending = add.isPending || update.isPending;
  const statutes = useAllStatutes({ enabled: isOpen });

  const [recordType, setRecordType] = useState<string>(record?.type ?? "MERIT");
  const [category, setCategory] = useState<string>(record?.category ?? "OTHER");
  const [description, setDescription] = useState(record?.description ?? "");
  const [weight, setWeight] = useState(String(record?.original_weight ?? 1));
  const [count, setCount] = useState(record?.occurrence_count != null ? String(record.occurrence_count) : "");
  const [dateYear, setDateYear] = useState(record?.event_date ? String(record.event_date.year) : "");
  const [dateMonth, setDateMonth] = useState(record?.event_date?.month ? String(record.event_date.month) : "");
  const [dateDay, setDateDay] = useState(record?.event_date?.day ? String(record.event_date.day) : "");
  const [dateTouched, setDateTouched] = useState(false);
  const [lifeStage, setLifeStage] = useState(record?.life_stage ?? "");
  const [statuteId, setStatuteId] = useState(record?.statute_snapshot?.statute_id ?? "");
  const [clause, setClause] = useState(record ? clauseText(record.statute_clause) : "");
  const [evidenceSource, setEvidenceSource] = useState(record?.evidence_source ?? "");
  // 超度回向的来源就是事目;旧记录没写 evidence_note 时从事目取。
  const [evidenceNote, setEvidenceNote] = useState(
    record?.evidence_note || (record?.category === "DEDICATION" ? record.description : "")
  );
  const [sinGravity, setSinGravity] = useState(record?.sin_gravity ?? "");
  // 案子落印之后补记 / 修改要写理由。表单不知道案子到了哪一步,由后端的 `late_reason_required` 叫它出现。
  const [lateReason, setLateReason] = useState(record?.late_reason ?? "");
  const [lateAsked, setLateAsked] = useState(Boolean(record?.late_reason));
  const [errors, setErrors] = useState<Errors>({});
  const [saved, setSaved] = useState<SoulRecordEntry | null>(null);


  const dedication = category === "DEDICATION";
  // 欧洲的过分大罪 / 小罪(2026-10-28,docs/03 §二):结案时与裁决核对。别的文明、功、回向都不画、不发。
  const hasGravity = civilization === "EUROPEAN" && recordType === "DEMERIT" && !dedication;
  // 旧记录里功过与类目不符的那一对照样显示:不动它就能保存(后端只拒新写入)。
  const categories = CATEGORIES[recordType] ?? [];
  const shownCategories =
    record && record.type === recordType && !categories.includes(record.category) ? [record.category, ...categories] : categories;
  const dedicationAllowed = !soulState || DEDICATION_STATES.includes(soulState);

  const own = (statutes.data ?? []).filter((s) => s.civilization === civilization);
  const chosen = own.find((s) => s.id === statuteId);
  const titleKey = locale === "zh-Hans" ? "zh" : locale === "egy" ? "egy" : "en";
  const statuteOptions = [
    { value: "", label: t("ledger.book.form.statute_none") },
    ...own.map((s) => ({ value: s.id, label: `${s.code} ${s.display_title}`.trim() })),
    // 列表没载入(没有读律条的权限、或还在载入)时,已引用的那条仍要能显示、不被改掉。
    ...(statuteId && !chosen ? [{ value: statuteId, label: record?.statute_snapshot?.code ?? statuteId }] : []),
  ];
  const clauses = ((chosen?.payload_json?.clauses as { condition_zh?: string }[] | undefined) ?? [])
    .map((c) => c.condition_zh ?? "")
    .filter(Boolean);
  const clauseOptions = [
    { value: "", label: t("ledger.book.form.clause_none") },
    ...[...new Set(clause && !clauses.includes(clause) ? [clause, ...clauses] : clauses)].map((c) => ({ value: c, label: c })),
  ];
  const stageOptions = [
    { value: "", label: t("common.value.unrecorded") },
    ...LIFE_STAGES.map((v) => ({ value: v, label: t(`souls.life_stages.${v}`) })),
  ];
  const sourceOptions = [
    { value: "", label: t("common.value.unrecorded") },
    ...EVIDENCE_SOURCES.map((v) => ({ value: v, label: t(`souls.evidence_sources.${v}`) })),
  ];

  function submit(e: React.FormEvent) {
    e.preventDefault();
    const next: Errors = {};
    const weightNumber = Number(weight);
    if (dedication) {
      if (!evidenceNote.trim()) next.evidence_note = t("common.field_required");
    } else if (!description.trim()) next.description = t("common.field_required");
    if (!Number.isInteger(weightNumber) || weightNumber < 1 || weightNumber > 100) next.weight = t("ledger.book.form.weight_range");
    const code = chosen?.code ?? (statuteId ? record?.statute_snapshot?.code : undefined);
    const [y, m, d] = [dateYear.trim(), dateMonth.trim(), dateDay.trim()];
    if (y || m || d) {
      const [yn, mn, dn] = [Number(y), Number(m), Number(d)];
      if (!y || (d && !m)) next.event_date = t("ledger.book.form.err.date_order");
      else if (!Number.isInteger(yn) || yn === 0 || (m && !(Number.isInteger(mn) && mn >= 1 && mn <= 12))
        || (d && !(Number.isInteger(dn) && dn >= 1 && dn <= 31))) next.event_date = t("ledger.book.form.err.date_invalid");
      else if (isAfterToday(yn, mn, dn)) next.event_date = t("ledger.book.form.err.date_future");
    }
    if (count.trim() && !clause) next.statute_clause = t("ledger.book.form.count_needs_clause");
    if (!count.trim() && clause) next.occurrence_count = t("ledger.book.form.clause_needs_count");
    if (clause && !code) next.statute = t("common.field_required");
    if (lateAsked && !lateReason.trim()) next.late_reason = t("ledger.book.form.err.late_reason_required");
    setErrors(next);
    if (Object.keys(next).length > 0) return;

    const data = {
      record_type: dedication ? "MERIT" : recordType,
      category,
      description: dedication ? evidenceNote.trim() : description.trim(),
      weight: weightNumber,
      occurrence_count: count.trim() ? Number(count) : null,
      statute_clause: clause && code ? `${code}:${clause}` : "",
      statute: statuteId || null,
      life_stage: lifeStage,
      evidence_source: evidenceSource,
      evidence_note: evidenceNote.trim(),
      ...(hasGravity ? { sin_gravity: sinGravity } : {}),
      ...(lateAsked ? { late_reason: lateReason.trim() } : {}),
      ...(dateTouched || (!record && dateYear.trim())
        ? {
            event_date: dateYear.trim()
              ? { year: Number(dateYear), month: dateMonth.trim() ? Number(dateMonth) : null, day: dateDay.trim() ? Number(dateDay) : null }
              : null,
          }
        : {}),
    };
    const handlers = {
      onSuccess: (res: { data: SoulRecordEntry }) => {
        if (res.data.statute_snapshot) setSaved(res.data);
        else onClose();
      },
      onError: (error: unknown) => {
        const refused = recordFormErrorsOf(error, t);
        if (refused.late_reason) setLateAsked(true);
        setErrors(refused);
      },
    };
    if (record) update.mutate({ id: soulId, recordId: record.id, data }, handlers);
    else add.mutate({ id: soulId, data }, handlers);
  }

  if (saved) {
    const snap = saved.statute_snapshot;
    return (
      <BaseModal
        isOpen={isOpen}
        onClose={onClose}
        title={t("ledger.book.form.snapshot")}
        footer={
          <div className="flex justify-end">
            <Button type="button" variant="primary" onClick={onClose}>
              {t("common.close")}
            </Button>
          </div>
        }
      >
        <p data-testid="record-snapshot" className="text-sm text-[oklch(var(--color-ink))]">
          <span className="font-mono">{snap?.code}</span> {snap?.title[titleKey] ?? ""}
        </p>
      </BaseModal>
    );
  }

  const clear = (key: FieldKey) => setErrors((prev) => ({ ...prev, [key]: undefined }));

  return (
    <BaseModal
      isOpen={isOpen}
      onClose={() => !pending && onClose()}
      title={record ? t("ledger.book.form.edit_title") : t("ledger.book.form.add_title")}
      wide
      footer={
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={onClose} disabled={pending}>
            {t("common.cancel")}
          </Button>
          <Button type="submit" form={formId} variant="primary" loading={pending}>
            {t("common.save")}
          </Button>
        </div>
      }
    >
      <form id={formId} onSubmit={submit} className="space-y-4" noValidate>
        {errors.general ? (
          <p role="alert" className="text-sm text-[oklch(var(--color-danger))]">
            <span aria-hidden="true">✕ </span>
            {errors.general}
          </p>
        ) : null}
        <div className="grid gap-4 md:grid-cols-2">
          <SelectField
            label={t("ledger.book.form.type")}
            value={dedication ? "MERIT" : recordType}
            onChange={(e) => {
              setRecordType(e.target.value);
              if (!CATEGORIES[e.target.value].includes(category)) setCategory("OTHER");
              clear("category");
            }}
            disabled={pending || dedication}
            options={RECORD_TYPES.map((v) => ({
              value: v,
              label: t(civKey(t, v === "MERIT" ? "ledger.book.col_merit" : "ledger.book.col_demerit", civilization)),
            }))}
          />
          <SelectField
            label={t("ledger.journal.category")}
            value={category}
            onChange={(e) => {
              setCategory(e.target.value);
              clear("category");
              if (e.target.value === "DEDICATION") setRecordType("MERIT");
            }}
            disabled={pending}
            error={errors.category}
            description={
              dedicationAllowed
                ? undefined
                : t(civKey(t, "souls.dedication.not_eligible", civilization), { name: soulName ?? "", state: t(`souls.states.${soulState}`) })
            }
            options={shownCategories.map((v) => ({
              value: v,
              label: t(civKey(t, `souls.categories.${v}`, civilization)),
              disabled: v === "DEDICATION" && !dedicationAllowed && record?.category !== "DEDICATION",
            }))}
          />
        </div>
        {dedication ? (
          <p data-testid="dedication-body" className="m-0 text-xs text-[oklch(var(--color-ink-muted))]">
            {t(civKey(t, "souls.dedication.body", civilization))} {t("souls.dedication.needs_confirmation")}
          </p>
        ) : (
          <TextAreaField
            label={t("ledger.book.col_item")}
            required
            rows={2}
            value={description}
            onChange={(e) => { setDescription(e.target.value); clear("description"); }}
            disabled={pending}
            error={errors.description}
          />
        )}
        {dedication && (
          <TextAreaField
            label={t("souls.dedication.source_label")}
            required
            rows={2}
            value={evidenceNote}
            onChange={(e) => { setEvidenceNote(e.target.value); clear("evidence_note"); }}
            disabled={pending}
            error={errors.evidence_note}
          />
        )}
        <div className="grid gap-4 md:grid-cols-2">
          <TextField
            label={t("ledger.figure_scale_weight")}
            required
            type="number"
            min={1}
            max={100}
            step={1}
            value={weight}
            onChange={(e) => { setWeight(e.target.value); clear("weight"); }}
            disabled={pending}
            error={errors.weight}
          />
          <SelectField
            label={t("ledger.book.form.life_stage")}
            value={lifeStage}
            onChange={(e) => setLifeStage(e.target.value)}
            disabled={pending}
            error={errors.life_stage}
            options={stageOptions}
          />
        </div>
        {/* 年可为负(公元前,-612 = 公元前 612 年);月、日可空,但日须有月、月须有年(后端同此规则)。 */}
        <div className="grid grid-cols-3 gap-4">
          <TextField
            label={`${t(dedication ? "souls.dedication.date_label" : "ledger.book.col_date")} · ${t("ledger.book.form.date_year")}`}
            type="number"
            step={1}
            placeholder="-612"
            value={dateYear}
            onChange={(e) => { setDateYear(e.target.value); setDateTouched(true); clear("event_date"); }}
            disabled={pending}
            error={errors.event_date}
          />
          <TextField
            label={t("ledger.book.form.date_month")}
            type="number"
            min={1}
            max={12}
            step={1}
            value={dateMonth}
            onChange={(e) => { setDateMonth(e.target.value); setDateTouched(true); clear("event_date"); }}
            disabled={pending}
          />
          <TextField
            label={t("ledger.book.form.date_day")}
            type="number"
            min={1}
            max={31}
            step={1}
            value={dateDay}
            onChange={(e) => { setDateDay(e.target.value); setDateTouched(true); clear("event_date"); }}
            disabled={pending}
          />
        </div>
        <div className="grid gap-4 md:grid-cols-2">
          <SelectField
            label={t("ledger.book.form.statute")}
            value={statuteId}
            onChange={(e) => { setStatuteId(e.target.value); setClause(""); clear("statute"); }}
            disabled={pending}
            error={errors.statute}
            options={statuteOptions}
          />
          <SelectField
            label={t("ledger.book.clause")}
            value={clause}
            onChange={(e) => { setClause(e.target.value); clear("statute_clause"); }}
            disabled={pending || !statuteId}
            error={errors.statute_clause}
            options={clauseOptions}
          />
        </div>
        {hasGravity && (
          <div className="space-y-1">
            <SelectField
              label={t("souls.sin_gravity.label")}
              value={sinGravity}
              onChange={(e) => setSinGravity(e.target.value)}
              disabled={pending}
              options={(["", "MORTAL", "MORTAL_ABSOLVED", "VENIAL"] as const).map((v) => ({
                value: v,
                label: t(`souls.sin_gravity.${v || "NONE"}`),
              }))}
            />
            <p className="m-0 text-xs text-[oklch(var(--color-ink-muted))]">{t("souls.sin_gravity.help")}</p>
          </div>
        )}
        <TextField
          label={t("ledger.book.form.occurrence_count")}
          type="number"
          min={1}
          step={1}
          value={count}
          onChange={(e) => { setCount(e.target.value); clear("occurrence_count"); }}
          disabled={pending}
          error={errors.occurrence_count}
        />
        {!dedication && (
        <div className="grid gap-4 md:grid-cols-2">
          <SelectField
            label={t("ledger.book.form.evidence_source")}
            value={evidenceSource}
            onChange={(e) => setEvidenceSource(e.target.value)}
            disabled={pending}
            error={errors.evidence_source}
            options={sourceOptions}
          />
          <TextAreaField
            label={t("ledger.book.form.evidence_note")}
            rows={2}
            value={evidenceNote}
            onChange={(e) => setEvidenceNote(e.target.value)}
            disabled={pending}
            error={errors.evidence_note}
          />
        </div>
        )}
        {lateAsked && (
          <TextAreaField
            label={t("ledger.book.form.late_reason")}
            description={t("ledger.book.form.late_reason_hint")}
            required
            rows={2}
            maxLength={500}
            value={lateReason}
            onChange={(e) => { setLateReason(e.target.value); clear("late_reason"); }}
            disabled={pending}
            error={errors.late_reason}
          />
        )}
      </form>
    </BaseModal>
  );
}
