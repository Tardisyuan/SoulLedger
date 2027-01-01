import type { ReplacedTemplate, TemplateValidationIssue } from "@soulledger/core/api";

type T = (key: string, params?: Record<string, string>) => string;

/** Whether new cases use this template: one per case type is in service, the rest are off or have never been published. */
export function templateState(tmpl: { is_active?: boolean; node_count?: number }): "in_use" | "off" | "draft" {
  if (!tmpl.node_count) return "draft";
  return tmpl.is_active === false ? "off" : "in_use";
}

/** What a 409 `replaces_active` says would stop being used, as the confirmation's text. */
export function replacesMessage(replaces: readonly ReplacedTemplate[], t: T, locale: string): string {
  return replaces
    .map((r) =>
      t(r.id === null ? "workflow.editor.replace_built_in" : "workflow.editor.replace_template", {
        name: locale === "zh-Hans" ? r.name : r.name_en || r.name,
      })
    )
    .join(" ");
}

/** The `invalid_draft` issues about people: a station nobody can decide, a 会签 wanting more people than the hall has. */
export function staffingRefusal(issues: readonly TemplateValidationIssue[] | undefined, t: T, locale: string): string | null {
  const list = Array.isArray(issues) ? issues : [];
  const stuck = list.filter((i) => i.code === "nobody_can_act").map((i) => String(i.name ?? ""));
  const said = list
    .filter((i) => i.code === "too_few_signers")
    .map((i) => t("workflow.editor.too_few_signers", { node: String(i.name ?? ""), needs: String(i.needs), has: String(i.has) }));
  if (stuck.length > 0) said.unshift(t("workflow.editor.publish_unstaffed", { nodes: stuck.join(locale === "zh-Hans" ? "、" : ", ") }));
  return said.length > 0 ? said.join(" ") : null;
}
