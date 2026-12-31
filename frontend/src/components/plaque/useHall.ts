"use client";

import { useI18n } from "@/src/contexts/I18nContext";
import { useTenant } from "@/src/contexts/TenantContext";
import { useImpersonation } from "@/src/components/impersonation/useImpersonation";
import { civSkinOf } from "@/src/lib/civSkin";
import { tenantLabel } from "@/src/lib/domainNames";

/**
 * 页头的殿名:本殿自己的名字(`Tenant.hall_names`,用户 2027-01-01,推翻 10-02 的「<冥界名> · 第十殿」)。
 * 地府分司,司名(`plaque.office.*`)或当前案子的殿接在后面;其余三个文明没有「刑名司」这种机构,只写殿名。
 * 未绑殿、也没进殿的全局管理员不在任何一殿 → undefined,页头不写殿名。交给 `usePlaque({ hall })`。
 */
export function useHall(place?: string | null): string | undefined {
  const { t, locale } = useI18n();
  const code = useHallCode();
  const tenant = useTenant().user?.tenant;
  const name = useHallName();
  const hall = name || tenantLabel(t, code === tenant?.code ? tenant : { code }, locale);
  if (!hall) return undefined;
  return place && place !== hall && civSkinOf(code) === "cn" ? `${hall} · ${place}` : hall;
}

/**
 * 此刻所在的殿的文明短码(`cn` / `eu` / `eg` / `gr`),认不出是 undefined。申诉只在本殿审,
 * 所以申诉页拿它给 `verdictNamespace`(欧洲的 PURGATORY 叫「炼狱」,不叫「存疑」)。
 */
export function useHallCivilization(): string | undefined {
  const civ = civSkinOf(useHallCode());
  return civ === "neutral" ? undefined : civ;
}

/** 此刻所在的殿:进殿查看时是所进的殿,否则是账号绑的殿;都没有是 null。 */
function useHallCode(): string | null {
  const viewed = useImpersonation()?.hallView?.code;
  const own = useTenant().user?.tenant?.code;
  return viewed ?? own ?? null;
}

/**
 * 此刻所在的殿的殿名,按界面语言(页头的地府记号,第四十五批;用户 2026-11-14 定「殿名随殿变」)。
 * 来源:代看 / 进殿查看时是 `target.hall`,否则是账号所在殿的 `hall_names`(都来自 `Tenant.hall_names`)。
 * egy 没填时后端退回 zh,这里改退英文(用户定:egy 界面不露汉字殿名)。都没有(旧的缓存信封)是 undefined。
 */
export function useHallName(): string | undefined {
  const { locale } = useI18n();
  const viewed = useImpersonation()?.target?.hall;
  const own = useTenant().user?.tenant?.hall_names;
  const names = viewed ?? own;
  if (!names) return undefined;
  const zh = names["zh-Hans"];
  if (locale === "zh-Hans") return zh || undefined;
  if (locale === "egy" && names.egy && names.egy !== zh) return names.egy;
  return names.en || undefined;
}
