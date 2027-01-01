"use client";

import { useState, useId } from "react";
import { BaseModal } from "@/src/components/ui/Modal";
import { Button } from "@/src/components/ui/Button";
import { SelectField, TextField } from "@/src/components/ui/Field";
import { useI18n } from "@/src/contexts/I18nContext";
import { usePermissions } from "@/src/hooks/usePermissions";
import { useUpdateSoul } from "@soulledger/core/hooks/useSouls";
import { CONTINENTS, type Soul, type SoulBaptism, type SoulContinent, type SoulDuatPassage, type SoulFerryPassage, type SoulOriginRegion } from "@soulledger/core/api";
import { OriginRegionField } from "@/src/components/souls/OriginRegion";
import { problemFieldCodes } from "@soulledger/core/api/problem";
import { soulUpdateSchema } from "@soulledger/core/validations/schemas";
import { useFormValidation } from "@soulledger/core/validations/useFormValidation";
import { localDateString } from "@soulledger/core/domain/dates";
import { type HistoricalDate } from "@/lib/utils";

interface SoulEditModalProps {
  isOpen: boolean;
  onClose: () => void;
  soul: Soul;
  onUpdated: () => void;
}

/** Convert HistoricalDate to HTML date input format (YYYY-MM-DD). */
const historicalDateToInputValue = (date: HistoricalDate | null | undefined): string => {
  if (!date || !date.month || !date.day) return "";
  const year = Math.abs(date.year).toString().padStart(4, "0");
  const month = date.month.toString().padStart(2, "0");
  const day = date.day.toString().padStart(2, "0");
  return `${year}-${month}-${day}`;
};

/**
 * Rendered only while open, keyed by the soul: the form starts from `soul` on every open (a `key`, not an effect that
 * copies props into state; audit 2026-11-26 §2.5). A refetch of the same soul while the form is open no longer
 * overwrites what the operator has typed.
 */
export function SoulEditModal(props: SoulEditModalProps) {
  return props.isOpen ? <SoulEditForm key={props.soul.id} {...props} /> : null;
}

function SoulEditForm({ isOpen, onClose, soul, onUpdated }: SoulEditModalProps) {
  const { t } = useI18n();
  const { hasPermission } = usePermissions();
  const updateMutation = useUpdateSoul();
  const { validate, getError, clearFieldError } = useFormValidation(soulUpdateSchema);

  // Unique prefix so field/error ids never collide across multiple
  // SoulEditModal instances mounted at once. The `-error` id is no longer
  // spelled out here: `Field` derives `${controlId}-error` and wires
  // `aria-describedby` to it, producing the same string this file used to.
  const formId = useId();
  const nameId = `${formId}-name`;
  const birthDateId = `${formId}-birth-date`;
  const deathDateId = `${formId}-death-date`;
  const fatedDateId = `${formId}-fated-death-date`;
  const locationId = `${formId}-location`;
  const regionId = `${formId}-origin-region`;
  const duatId = `${formId}-duat-passage`;
  const continentId = `${formId}-birth-continent`;
  const baptismId = `${formId}-baptism`;
  const deniedId = `${formId}-denied-immortality`;
  const repentedId = `${formId}-denial-repented`;
  const neutralId = `${formId}-neutral-in-life`;
  const ferryId = `${formId}-ferry-passage`;

  // The soul as it was when the form opened. Only what the operator changed since is sent: others write these fields too
  // (a heresy trial rules on `denied_immortality`), and sending the form's old copy back undid their write.
  const [opened] = useState(soul);
  const [name, setName] = useState(soul.name || "");
  const [birthDate, setBirthDate] = useState(() => historicalDateToInputValue(soul.birth_date));
  const [deathDate, setDeathDate] = useState(() => historicalDateToInputValue(soul.death_date));
  const [fatedDate, setFatedDate] = useState(() => historicalDateToInputValue(soul.fated_death_date));
  const [originLocation, setOriginLocation] = useState(soul.origin_location || "");
  const [originRegion, setOriginRegion] = useState<SoulOriginRegion>(soul.origin_region ?? "");
  const [duatPassage, setDuatPassage] = useState<SoulDuatPassage>(soul.duat_passage ?? "");
  const [birthContinent, setBirthContinent] = useState<SoulContinent>(soul.birth_continent ?? "");
  const [baptism, setBaptism] = useState<SoulBaptism>(soul.baptism ?? "UNRECORDED");
  const [deniedImmortality, setDeniedImmortality] = useState<boolean | null>(soul.denied_immortality ?? null);
  const [denialRepented, setDenialRepented] = useState<boolean | null>(soul.denial_repented ?? null);
  const [neutralInLife, setNeutralInLife] = useState<boolean | null>(soul.neutral_in_life ?? null);
  const [ferryPassage, setFerryPassage] = useState<SoulFerryPassage>(soul.ferry_passage ?? "");

  // 开案后死亡日期不改(服务端 `death_date_fixed`):审判与期限都从它算起。没开案的可以更正(用户 2026-12-30)。
  const deathIsFixed = !!soul.death_date_locked;
  // 阳寿(第五十一批 F-1):只有地府登记;别的文明连字段一起不画,也不发。
  const hasFatedDate = soul.civilization === "CHINESE";
  // 入殿前情形(review P2-9):只有埃及登记,同阳寿一样别的文明不画、不发。
  const hasDuatPassage = soul.civilization === "EGYPTIAN";
  // 受洗与否认灵魂不灭(review E-2):只有欧洲登记 —— 第一圈 Limbo 与第六圈读它们,别的文明不画、不发。
  const hasInfernoFacts = soul.civilization === "EUROPEAN";
  // 过河(2026-10-28):只有希腊登记 —— 未葬 / 无渡资者滞留阿刻戎岸边。
  const hasFerryPassage = soul.civilization === "GREEK";


  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();

    // Dates compare as the box shows them: it cannot hold a year-only date (it shows blank), so an untouched box must
    // not clear one. A blank place or region is sent as "", which clears it.
    const before = {
      birth_date: historicalDateToInputValue(opened.birth_date),
      death_date: historicalDateToInputValue(opened.death_date),
      fated_death_date: historicalDateToInputValue(opened.fated_death_date),
    };
    const formData = {
      // Always sent: the schema requires it.
      name: name.trim(),
      ...(birthDate !== before.birth_date ? { birth_date: birthDate || null } : {}),
      ...(deathDate !== before.death_date ? { death_date: deathDate || null } : {}),
      ...(hasFatedDate && fatedDate !== before.fated_death_date ? { fated_death_date: fatedDate || null } : {}),
      ...(originLocation !== (opened.origin_location || "") ? { origin_location: originLocation } : {}),
      ...(originRegion !== (opened.origin_region ?? "") ? { origin_region: originRegion } : {}),
      ...(hasDuatPassage && duatPassage !== (opened.duat_passage ?? "") ? { duat_passage: duatPassage } : {}),
      ...(hasInfernoFacts && baptism !== (opened.baptism ?? "UNRECORDED") ? { baptism } : {}),
      ...(hasInfernoFacts && deniedImmortality !== (opened.denied_immortality ?? null)
        ? { denied_immortality: deniedImmortality }
        : {}),
      // Only with the denial: the server clears it together with the denial, and refuses it alone.
      ...(hasInfernoFacts && deniedImmortality && denialRepented !== (opened.denial_repented ?? null)
        ? { denial_repented: denialRepented }
        : {}),
      ...(hasInfernoFacts && neutralInLife !== (opened.neutral_in_life ?? null) ? { neutral_in_life: neutralInLife } : {}),
      ...(hasFerryPassage && ferryPassage !== (opened.ferry_passage ?? "") ? { ferry_passage: ferryPassage } : {}),
      // 四大部洲(docs/07 §人道):与阳寿一样只地府登记,别的文明不画、不发。
      ...(hasFatedDate && birthContinent !== (opened.birth_continent ?? "") ? { birth_continent: birthContinent } : {}),
    };

    const result = validate(formData);
    if (!result.success || !result.data) {
      return;
    }

    updateMutation.mutate(
      {
        id: soul.id,
        data: result.data,
      },
      {
        // No toasts here. `useUpdateSoul` already toasts on both outcomes, so
        // every soul edit raised TWO banners — `souls.form.update_success`
        // from this callback and the hook's own, which are the same sentence.
        // The callbacks stay: closing the modal is this component's job, not
        // the hook's.
        onSuccess: () => {
          onUpdated();
          onClose();
        },
      }
    );
  }

  /**
   * SAVE WAS PAINTED `amber-500 fill`, AND THAT LOOKED FINE, WHICH IS THE POINT.
   *
   * Tailwind's `amber-500` is `#f59e0b` = `hsl(38 92% 50%)`, and
   * `app/globals.css:322` declares `--color-accent: 38 92% 50%` — byte for
   * byte the same colour in both themes today. So no screenshot, no contrast
   * check and no reviewer could see anything wrong with it.
   *
   * What made it a defect is `app/globals.css:334`: `--color-accent` is
   * **configurable by the operator at runtime**. The moment anyone picks
   * another accent, every primary button in the product follows it and this
   * one save button — plus `UserModal`'s, the other copy — stays amber. Two
   * save buttons in two modals, different colours, and nothing anywhere goes
   * red: a palette literal cannot follow a token, and no test can assert a
   * value that is equal today.
   *
   * `Button variant="primary"` is the fix, and it brings the rest of the
   * primitive with it: `aria-busy` and a `<Spinner>` in place of the inline
   * `animate-spin` SVG, `active:` feedback that none of the 190 hand-rolled
   * buttons had, and one `disabled:` answer instead of this file's private one.
   * The label size moves text-sm → text-sm (the primitive's `md`), which is
   * what its six sibling modals already used — this file was the odd one.
   */
  const footer = (
    <div className="flex justify-end gap-2">
      <Button
        type="button"
        variant="secondary"
        onClick={onClose}
        disabled={updateMutation.isPending}
      >
        {t("common.cancel")}
      </Button>
      <Button
        type="submit"
        form="soul-edit-form"
        variant="primary"
        loading={updateMutation.isPending}
        disabled={!name.trim()}
      >
        {updateMutation.isPending ? t("souls.form.updating") : t("common.save")}
      </Button>
    </div>
  );

  return (
    <BaseModal
      isOpen={isOpen}
      onClose={onClose}
      title={t("souls.form.edit_title") || "Edit Soul"}
      footer={footer}
    >
      {/* Four hand-wired label+control triples became `Field`. The name field
          carried the same `red-500 border red-500 focus border` / `red-500 text`
          that `Field.tsx:22-28` was written to remove: `red-500` is a palette
          literal and follows neither theme, so light mode was served the
          dark-mode error tone. `--color-status-error` is measured twice
          (`0 84% 62%` dark, `0 78% 44%` light) and follows.

          The `focus:` → `focus-visible:` switch rides along, and the state
          `<select>` is the case it was argued for: a mouse click on a select
          stops matching `:focus-visible`, so the accent border it used to paint
          on every click — which no keyboard user asked for and no mouse user
          could dismiss without clicking elsewhere — is gone, while Tab still
          shows it. A click into the text inputs still matches, so they keep it.

          Control text goes text-sm → text-sm (the primitive's `md`), matching
          the six sibling modals; the labels move to the shared
          `text-2xs uppercase` treatment for the same reason. */}
      <form id="soul-edit-form" onSubmit={handleSubmit} className="space-y-4">
        <TextField
          id={nameId}
          label={t("souls.form.name_label")}
          type="text"
          autoFocus
          value={name}
          onChange={(e) => {
            setName(e.target.value)
            clearFieldError('name')
          }}
          disabled={updateMutation.isPending}
          error={getError('name')}
          placeholder={t("souls.form.name_placeholder")}
        />

        {/* 生卒一行(第五十一批 F-1):出生 / 死亡 / 阳寿,写法与校验相同;阳寿只在地府出现。 */}
        <div className={`grid grid-cols-1 gap-3 items-start ${hasFatedDate ? "sm:grid-cols-3" : "sm:grid-cols-2"}`}>
          <TextField
            id={birthDateId}
            label={t("souls.form.birth_date_label")}
            type="date"
            value={birthDate}
            onChange={(e) => {
              setBirthDate(e.target.value)
              clearFieldError('birth_date')
            }}
            max={localDateString()}
            error={getError('birth_date')}
            disabled={updateMutation.isPending}
          />
          <TextField
            id={deathDateId}
            label={t("souls.death")}
            type="date"
            value={deathDate}
            onChange={(e) => {
              setDeathDate(e.target.value)
              clearFieldError('death_date')
            }}
            max={localDateString()}
            error={getError('death_date')}
            disabled={updateMutation.isPending || deathIsFixed}
            description={deathIsFixed ? t("souls.form.death_date_fixed") : undefined}
          />
          {hasFatedDate && (
            <TextField
              id={fatedDateId}
              label={`${t("souls.fated_death_date")} · ${t("hall_settings.visit.optional")}`}
              type="date"
              value={fatedDate}
              onChange={(e) => setFatedDate(e.target.value)}
              disabled={updateMutation.isPending}
              // 牒已发出,阳寿不能往后改:先撤牒(服务端 `warrant_open`,用户 2027-01-01)。
              error={problemFieldCodes(updateMutation.error).fated_death_date?.includes("warrant_open")
                ? t("souls.form.fated_warrant_open") : undefined}
            />
          )}
        </div>
        {hasFatedDate && (
          <div className="-mt-2 space-y-1 text-xs">
            <p className="m-0 text-[oklch(var(--color-ink-muted))]">{t("souls.fated_death_help")}</p>
            {/* 三个都填了、死亡早于阳寿:保存前就说这桩审判会候审。死亡晚于或等于阳寿时不说。 */}
            {birthDate && deathDate && fatedDate && deathDate < fatedDate && (
              <p data-testid="fated-death-preview" className="m-0 text-[oklch(var(--color-ink))]">
                {t("souls.fated_death_preview", { date: fatedDate })}
              </p>
            )}
          </div>
        )}

        {hasFatedDate && (
          <div className="space-y-1">
            <SelectField
              id={continentId}
              label={t("souls.birth_continent.label")}
              value={birthContinent}
              onChange={(e) => setBirthContinent(e.target.value as SoulContinent)}
              disabled={updateMutation.isPending}
              options={(["", ...CONTINENTS] as const).map((v) => ({
                value: v,
                label: t(`souls.birth_continent.${v || "NONE"}`),
              }))}
            />
            <p className="m-0 text-xs text-[oklch(var(--color-ink-muted))]">{t("souls.birth_continent.help")}</p>
          </div>
        )}

        {hasDuatPassage && (
          <div className="space-y-1">
            <SelectField
              id={duatId}
              label={t("souls.duat_passage.label")}
              value={duatPassage}
              onChange={(e) => setDuatPassage(e.target.value as SoulDuatPassage)}
              disabled={updateMutation.isPending}
              // 早夭只由殿管理员标(服务端 403);已经标着的照样列出,别的官员看得到。
              options={(["", "EARLY_DEATH", "NAMELESS", "IMPROPER_BURIAL"] as const).filter((v) => v !== "EARLY_DEATH" || opened.duat_passage === v || hasPermission("judgment.assign")).map((v) => ({
                value: v,
                label: t(`souls.duat_passage.${v || "NONE"}`),
              }))}
            />
            <p className="m-0 text-xs text-[oklch(var(--color-ink-muted))]">{t("souls.duat_passage.help")}</p>
          </div>
        )}

        {hasInfernoFacts && (
          <div className="space-y-3">
            <div className="space-y-1">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-start">
                <SelectField
                  id={baptismId}
                  label={t("souls.baptism.label")}
                  value={baptism}
                  onChange={(e) => setBaptism(e.target.value as SoulBaptism)}
                  disabled={updateMutation.isPending}
                  options={(["UNRECORDED", "BAPTISED", "UNBAPTISED", "BEFORE_CHRIST"] as const).map((v) => ({
                    value: v,
                    label: t(`souls.baptism.${v}`),
                  }))}
                />
                <SelectField
                  id={deniedId}
                  label={t("souls.denied_immortality.label")}
                  value={deniedImmortality === null ? "UNRECORDED" : deniedImmortality ? "YES" : "NO"}
                  onChange={(e) => setDeniedImmortality(e.target.value === "UNRECORDED" ? null : e.target.value === "YES")}
                  disabled={updateMutation.isPending}
                  options={(["UNRECORDED", "YES", "NO"] as const).map((v) => ({
                    value: v,
                    label: t(`souls.denied_immortality.${v}`),
                  }))}
                />
              </div>
              <p className="m-0 text-xs text-[oklch(var(--color-ink-muted))]">{t("souls.baptism.help")}</p>
              <p className="m-0 text-xs text-[oklch(var(--color-ink-muted))]">{t("souls.denied_immortality.help")}</p>
            </div>
            {deniedImmortality && (
              <div className="space-y-1">
                <SelectField
                  id={repentedId}
                  label={t("souls.denial_repented.label")}
                  value={denialRepented === null ? "UNRECORDED" : denialRepented ? "YES" : "NO"}
                  onChange={(e) => setDenialRepented(e.target.value === "UNRECORDED" ? null : e.target.value === "YES")}
                  disabled={updateMutation.isPending}
                  options={(["UNRECORDED", "YES", "NO"] as const).map((v) => ({
                    value: v,
                    label: t(`souls.denial_repented.${v}`),
                  }))}
                />
                <p className="m-0 text-xs text-[oklch(var(--color-ink-muted))]">{t("souls.denial_repented.help")}</p>
              </div>
            )}
            <div className="space-y-1">
              <SelectField
                id={neutralId}
                label={t("souls.neutral_in_life.label")}
                value={neutralInLife === null ? "UNRECORDED" : neutralInLife ? "YES" : "NO"}
                onChange={(e) => setNeutralInLife(e.target.value === "UNRECORDED" ? null : e.target.value === "YES")}
                disabled={updateMutation.isPending}
                options={(["UNRECORDED", "YES", "NO"] as const).map((v) => ({
                  value: v,
                  label: t(`souls.neutral_in_life.${v}`),
                }))}
              />
              <p className="m-0 text-xs text-[oklch(var(--color-ink-muted))]">{t("souls.neutral_in_life.help")}</p>
            </div>
          </div>
        )}

        {hasFerryPassage && (
          <div className="space-y-1">
            <SelectField
              id={ferryId}
              label={t("souls.ferry_passage.label")}
              value={ferryPassage}
              onChange={(e) => setFerryPassage(e.target.value as SoulFerryPassage)}
              disabled={updateMutation.isPending}
              options={(["", "UNBURIED", "NO_FARE"] as const).map((v) => ({
                value: v,
                label: t(`souls.ferry_passage.${v || "NONE"}`),
              }))}
            />
            <p className="m-0 text-xs text-[oklch(var(--color-ink-muted))]">{t("souls.ferry_passage.help")}</p>
          </div>
        )}

        {/* 籍贯与出身地域同一行(Design W-1);文明在这里改不了,说明跟着灵魂自己的文明。 */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-start">
          <TextField
            id={locationId}
            label={t("souls.form.location_edit_label")}
            type="text"
            value={originLocation}
            onChange={(e) => setOriginLocation(e.target.value)}
            disabled={updateMutation.isPending}
            placeholder={t("souls.form.location_placeholder")}
          />
          <OriginRegionField
            id={regionId}
            value={originRegion}
            onChange={setOriginRegion}
            disabled={updateMutation.isPending}
            civilization={soul.civilization}
          />
        </div>
      </form>
    </BaseModal>
  );
}
