"use client";

import { verdictText } from "@/src/lib/domainNames";
import { useId, type ReactNode } from "react";
import type { ConcludeJudgmentPayload, JudgmentVerdict } from "@soulledger/core/api";
import { useJudgmentDestinations } from "@soulledger/core/hooks/useJudgments";
import { useI18n } from "@/src/contexts/I18nContext";
import { JudgmentSectionHead } from "@/src/components/judgment/JudgmentGroundsPanel";
import { SelectField, TextAreaField, TextField } from "@/src/components/ui/Field";
import { MAX_TERM_YEARS, isLongTerm } from "@/src/lib/dispositionTerm";

/**
 * 戊 · 发落(原审判):目的地与刑期。都不选 = 自动分派,与以前一样 —— 所以空的发落不往结案
 * 请求里写任何字段。目的地是 `GET /judgment/{id}/destinations/?candidate_verdict=` 给的界域,
 * 一张平铺的名单(第三类 F 组 2.5,地府就是各殿的殿名):可选的在前;已满的写「已满」、照样可选
 * (容量只是读数,自动分派也不看它,2026-12-30);去不了的(`not_applicable`)列在后面、禁用,写「不适用于 <裁决>」,
 * 或灵魂的登记缺哪一项(`blocked_reason`,欧洲三扇门)。其余校验(永恒)在结案事务里,拒绝以 `code` 回来,显示在这一节。
 *
 * 选择随判词草稿自动保存(同一个 `draft/`、同一个版本号与 409),重开页面时还原,标题行右侧
 * 写「已自动保存 HH:MM」;结案时服务端清空。
 */
export interface Placement {
  /** 选这份发落时的裁决。裁决一换,这份发落就不再作数(见 `placementFor`)。 */
  verdict: string;
  realmId: string;
  /** 只存正整数的十进制字符串,或空。 */
  term: string;
  eternal: boolean;
  /** 刑期超过默认十倍时写的理由。不随草稿保存。 */
  termReason?: string;
}

export const EMPTY_PLACEMENT: Placement = { verdict: "", realmId: "", term: "", eternal: false };

/** 这份发落在 `verdict` 之下要加进结案请求的字段;为别的裁决选的发落一律不带。 */
export function placementFor(
  p: Placement,
  verdict: string
): Pick<ConcludeJudgmentPayload, "destination_realm_id" | "term_years" | "eternal" | "term_reason"> {
  if (p.verdict !== verdict) return {};
  return {
    ...(p.realmId ? { destination_realm_id: p.realmId } : {}),
    ...(p.eternal ? { eternal: true } : p.term ? { term_years: Number(p.term) } : {}),
    ...(p.termReason?.trim() ? { term_reason: p.termReason.trim() } : {}),
  };
}

/** 这份发落作为草稿存下的三个字段(`PATCH /judgment/{id}/draft/`)。不是为 `verdict` 选的就存空 —— 与结案同一条。 */
export function placementDraftFields(p: Placement, verdict: string) {
  const mine = !!verdict && p.verdict === verdict;
  return {
    draft_destination_realm_id: mine && p.realmId ? p.realmId : null,
    draft_term_years: mine && !p.eternal && p.term ? Number(p.term) : null,
    draft_eternal: mine && p.eternal,
  };
}

/** 存下的草稿还原成一份发落;它是为草稿里的裁决选的。什么都没存就是 null。 */
export function placementFromDraft(d: {
  draft_verdict?: string | null;
  draft_destination_realm_id?: string | null;
  draft_term_years?: number | null;
  draft_eternal?: boolean;
}): Placement | null {
  if (!d.draft_destination_realm_id && !d.draft_term_years && !d.draft_eternal) return null;
  return {
    verdict: d.draft_verdict ?? "",
    realmId: d.draft_destination_realm_id ?? "",
    term: d.draft_term_years ? String(d.draft_term_years) : "",
    eternal: !!d.draft_eternal,
  };
}

/** 这份发落在 `verdict`(与本次选的理由)之下真正落到哪一处、默认几年、要不要写理由。两处读同一份:发落一节与落印层。 */
function useChosenPlacement(judgmentId: string, verdict: string, value: Placement, failReason?: string) {
  const query = useJudgmentDestinations(judgmentId, (verdict || null) as JudgmentVerdict | null, failReason);
  const current = value.verdict === verdict ? value : { ...EMPTY_PLACEMENT, verdict };
  const options = query.data?.options ?? [];
  const defaultRealm = options.find((o) => o.id === query.data?.default_realm_id);
  const chosen = options.find((o) => o.id === current.realmId) ?? (current.realmId ? undefined : defaultRealm);
  const canBeEternal = !!chosen?.is_eternal;
  const longTerm = !current.eternal && !canBeEternal && isLongTerm(Number(current.term), chosen?.default_term_years);
  return { query, current, options, defaultRealm, chosen, canBeEternal, longTerm };
}

/** 刑期超过默认十倍、理由还没写:落印键不亮(服务端同一条 `long_term_reason_required`)。 */
export function useLongTermReasonMissing(judgmentId: string, verdict: string, value: Placement, failReason?: string): boolean {
  const { longTerm, current } = useChosenPlacement(judgmentId, verdict, value, failReason);
  return longTerm && !current.termReason?.trim();
}

function TermReasonField({ value, defaultYears, onChange, className }: {
  value: string; defaultYears: number | null | undefined; onChange: (next: string) => void; className?: string;
}) {
  const { t } = useI18n();
  return (
    <TextAreaField
      className={className}
      label={t("judgment.placement.term_reason")}
      description={t("judgment.placement.term_reason_hint", { n: String(defaultYears) })}
      required
      rows={2}
      maxLength={500}
      modEnterSubmits={false}
      value={value}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

/**
 * 落印层里的发落:真正的去处与刑期。理由(罪目、否认灵魂不灭)在这一层里才选,去处与默认年数随它变,
 * 所以在这里按选好的理由再读一次;刑期超过那一处默认的十倍就写明,并在这里要理由。没有去处的裁决不画。
 */
export function PlacementReadback({ judgmentId, verdict, value, failReason, noTerm, permanent = false, onChange }: {
  judgmentId: string;
  verdict: string;
  value: Placement;
  failReason?: string;
  noTerm: boolean;
  /** 希腊不可医者:永罚于塔尔塔罗斯,选过的去处与年数不随请求发出。 */
  permanent?: boolean;
  onChange: (next: Placement) => void;
}) {
  const { t } = useI18n();
  const { current, chosen, canBeEternal, longTerm } = useChosenPlacement(
    judgmentId, verdict, permanent ? EMPTY_PLACEMENT : value, failReason);
  if (!chosen) return null;
  const years = current.term ? Number(current.term) : null;
  const termText = permanent || canBeEternal || current.eternal
    ? t("judgment.placement.eternal")
    : years
      ? t("judgment.placement.term_years", { n: String(years) })
      : chosen.default_term_years != null
        ? t("judgment.placement.term_by_default", { n: String(chosen.default_term_years) })
        : null;
  return (
    <div data-testid="placement-readback" className="mt-4 border-t border-[oklch(var(--color-line))] pt-4 text-left">
      <span className="block text-2xs uppercase text-[oklch(var(--color-ink-subtle))]">{t("judgment.placement.destination")}</span>
      <span className="mt-1 block text-sm text-[oklch(var(--color-ink))]">
        {noTerm || !termText ? chosen.name : `${chosen.name} · ${termText}`}
      </span>
      {!noTerm && longTerm && (
        <>
          <p role="status" className="mt-2 text-sm text-[oklch(var(--color-ink))]">
            <span aria-hidden="true">! </span>
            {t("judgment.placement.long_term_notice", { n: String(years), d: String(chosen.default_term_years) })}
          </p>
          <TermReasonField
            className="mt-3"
            value={current.termReason ?? ""}
            defaultYears={chosen.default_term_years}
            onChange={(termReason) => onChange({ ...current, termReason })}
          />
        </>
      )}
    </div>
  );
}

export function JudgmentPlacement({
  judgmentId,
  verdict,
  value,
  onChange,
  refusal,
  savedAt,
  noTerm = false,
  lead,
  civilization,
  failReason,
}: {
  judgmentId: string;
  verdict: string;
  value: Placement;
  onChange: (next: Placement) => void;
  /** The conclude refusal code, when it is one of `PLACEMENT_REFUSALS` (`@soulledger/core/api/judgment`). */
  refusal?: string | null;
  /** The draft's `draft_saved_at`: 「已自动保存 HH:MM」 at the right of the header while there is a draft. */
  savedAt?: string | null;
  /** 埃及:芦苇原与第二死都不服刑(docs/02 §5.2、03 §五),不给刑期一栏;服务端拒收 `term_not_applicable`。 */
  noTerm?: boolean;
  /** 画在标题下、目的地之上:地府的罪目(第五十七批 D-1,罪目决定送哪一殿,和发落是一件事)。 */
  lead?: ReactNode;
  /** 案子的文明:句子里的裁决名按文明叫(PURGATORY 欧洲炼狱、埃及天平摇摆)。 */
  civilization?: string | null;
  /** 本次选的「不过」理由:地府罪目与「否认灵魂不灭」决定自动分派的去处。 */
  failReason?: string;
}) {
  const { t, formatDateTime } = useI18n();
  const { query, current, options, defaultRealm, chosen, canBeEternal, longTerm } =
    useChosenPlacement(judgmentId, verdict, value, failReason);
  const { data, isLoading, isError } = query;
  const eternalId = useId();
  const set = (patch: Partial<Placement>) => onChange({ ...current, ...patch, verdict });

  const isFull = (o: { capacity: number | null; occupancy: number }) => o.capacity !== null && o.occupancy >= o.capacity;
  const verdictName = verdict ? verdictText(t, civilization, verdict) : "";

  let body;
  if (!verdict) {
    body = <p className="py-2 text-sm text-[oklch(var(--color-ink-subtle))]">{t("judgment.placement.pick_verdict")}</p>;
  } else if (isLoading) {
    body = <p className="py-2 text-sm text-[oklch(var(--color-ink-subtle))]">{t("common.loading")}</p>;
  } else if (isError) {
    body = <p className="py-2 text-sm text-[oklch(var(--color-ink-subtle))]">{t("judgment.placement.load_error")}</p>;
  } else if (options.length === 0) {
    body = <p className="py-2 text-sm text-[oklch(var(--color-ink-subtle))]">{t("judgment.placement.none")}</p>;
  } else {
    body = (
      <div className={`grid gap-3 pt-3 ${noTerm ? "" : "md:grid-cols-[minmax(0,1fr)_10rem]"}`}>
        <SelectField
          label={t("judgment.placement.destination")}
          description={t("judgment.placement.filtered_by", { verdict: verdictName })}
          value={current.realmId}
          onChange={(e) => {
            // 永恒界域不收年数(服务端 `term_not_applicable`):换到那里时把写过的年数一并清掉。
            const next = options.find((o) => o.id === e.target.value) ?? defaultRealm;
            set({ realmId: e.target.value, eternal: false, termReason: undefined, ...(next?.is_eternal ? { term: "" } : {}) });
          }}
          options={[
            {
              value: "",
              label: defaultRealm
                ? t("judgment.placement.auto", {
                    name: `${defaultRealm.name}${isFull(defaultRealm) ? ` · ${t("judgment.placement.full")}` : ""}`,
                  })
                : t("judgment.placement.auto_plain"),
            },
            ...options.map((o) => {
              const load = o.capacity === null ? `${o.occupancy}` : `${o.occupancy} / ${o.capacity}`;
              return {
                value: o.id,
                label: `${o.name} · ${load}${isFull(o) ? ` · ${t("judgment.placement.full")}` : ""}`,
              };
            }),
            // 这个裁决去不了的界域:同样列出、禁用、写明「不适用于 <裁决>」。结案时服务端拒收 realm_not_allowed。
            ...(data?.not_applicable ?? []).map((o) => ({
              value: o.id,
              label: `${o.name} · ${
                o.blocked_reason
                  ? t(`judgment.placement.blocked.${o.blocked_reason}`)
                  : t("judgment.placement.not_applicable", { verdict: verdictName })
              }`,
              disabled: true,
            })),
          ]}
        />
        {!noTerm && <TextField
          label={t("judgment.placement.term")}
          inputMode="numeric"
          value={current.eternal || canBeEternal ? "" : current.term}
          // 不填就按这扇门的默认刑期(2026-10-29,服务端 `disposition.default_terms`):占位写出年数,说明「可改」。
          placeholder={canBeEternal ? t("judgment.placement.eternal") : chosen?.default_term_years != null && !current.eternal ? String(chosen.default_term_years) : undefined}
          description={
            chosen?.default_term_years != null && !current.eternal
              ? t("judgment.placement.term_default", { n: String(chosen.default_term_years) })
              : undefined
          }
          disabled={current.eternal || canBeEternal}
          // 只收正整数:非数字剥掉,前导零与单独的 0 归空;超过系统上限写成上限。
          onChange={(e) => {
            const term = String(Math.min(Number(e.target.value.replace(/\D/g, "")), MAX_TERM_YEARS) || "");
            set({ term, ...(isLongTerm(Number(term), chosen?.default_term_years) ? {} : { termReason: undefined }) });
          }}
        />}
        {!noTerm && longTerm && (
          <TermReasonField
            className="md:col-span-2"
            value={current.termReason ?? ""}
            defaultYears={chosen?.default_term_years}
            onChange={(termReason) => set({ termReason })}
          />
        )}
        {canBeEternal && (
          <label htmlFor={eternalId} className="flex items-center gap-2 text-sm text-[oklch(var(--color-ink))] md:col-span-2">
            <input
              id={eternalId}
              type="checkbox"
              checked={current.eternal}
              onChange={(e) => set({ eternal: e.target.checked })}
              className="h-4 w-4 accent-[oklch(var(--color-accent))]"
            />
            {t("judgment.placement.eternal")}
          </label>
        )}
      </div>
    );
  }

  // 草稿:选了目的地或刑期、还没落判。随判词草稿一起自动保存(`useDraftAutosave`),结案时清空。
  const drafted = !!verdict && (current.realmId !== "" || current.term !== "" || current.eternal);
  return (
    <section className="mt-6" data-testid="placement">
      <JudgmentSectionHead
        mark="戊"
        title={t("judgment.placement.title")}
        meta={
          drafted ? (
            <>
              <span data-testid="placement-draft" className="border border-dashed border-[oklch(var(--color-ink-subtle))] px-2 font-mono text-2xs">
                {t("judgment.placement.draft")}
              </span>
              {savedAt && (
                <span data-testid="placement-saved" className="ml-3">
                  {t("judgment.draft.saved_at", { time: formatDateTime(savedAt, { hour: "2-digit", minute: "2-digit" }) })}
                </span>
              )}
            </>
          ) : undefined
        }
      />
      {lead && <div className="mt-3">{lead}</div>}
      {body}
      {refusal && (
        <p role="alert" className="mt-2 text-xs text-[oklch(var(--color-danger))]">
          <span aria-hidden="true">! </span>
          {t(`judgment.placement.errors.${refusal}`)}
        </p>
      )}
    </section>
  );
}
