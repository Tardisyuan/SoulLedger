"use client";

import { localName } from "@soulledger/core/domain/localName";
import { presetEnglish, presetLabel } from "@soulledger/core/config/workflowPresetEnglish";
import { Suspense, useState, useMemo } from "react";
import { useSearchParams } from "next/navigation";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { workflowApi } from "@soulledger/core/api";
import { workflowKeys } from "@soulledger/core/query_keys";
import { useI18n } from "@/src/contexts/I18nContext";
import { useTenant } from "@/src/contexts/TenantContext";
import { useToast } from "@/src/contexts/ToastContext";
import { LazyWorkflowEditor } from "@/src/components/charts/LazyWorkflowEditor";
import { ListSkeleton } from "@/components/ui/skeleton";
import { WORKFLOW_TEMPLATES, presetRouting, type TemplateKey } from "@soulledger/core/config/workflow-templates";
import { nodeTypeFor } from "@soulledger/core/config/workflow-node-types";
import { RequirePermission } from "@/src/components/rbac/RequirePermission";
import { MenuGloss } from "@/src/components/layout/MenuGloss";
import { DomainEnum } from "@/src/components/ui/DomainValue";
import { PageShell } from "@/src/components/ui/PageShell";
import { TAB_BASE, TAB_ON, TAB_OFF } from "@/src/lib/tabClasses";
import { Button } from "@/src/components/ui/Button";
import { EmptyState } from "@/src/components/ui/EmptyState";
import { WorkflowInstancesPanel } from "@/src/components/workflow/page/WorkflowInstanceList";
import { TemplateDetailModal } from "@/src/components/workflow/page/TemplateDetailModal";
import { EnableTemplateButton } from "@/src/components/workflow/page/EnableTemplateButton";
import { templateState } from "@/src/components/workflow/page/templateService";
import { DeleteTemplateModal } from "@/src/components/workflow/page/DeleteTemplateModal";
import {
  TemplatePreview,
  backendPreviewModel,
  presetPreviewModel,
} from "@/src/components/workflow/page/TemplatePreview";
import { QueryError } from "@/src/components/ui/PageError";
import { usePlaque } from "@/src/components/plaque/Plaque";
import { useHall } from "@/src/components/plaque/useHall";
import { PermissionDenied } from "@/src/components/rbac/PermissionDenied";
import type {
  BackendTemplate,
  FrontendNode,
  TemplatePreviewData,
} from "@/src/components/workflow/page/types";
import { workflowTemplatesQuery } from "@soulledger/core/hooks/sharedQueries";

/* 模板列表的行(第三十六批 第一节第 3 条,四个文明同一写法):文明色只给顶线、印、卷宗脊、焦点四处 ——
   选中是墨 7% 的底加 3px 墨色竖线(与案卷台的选中行同一写法,用户 2026-11-14),别处不上文明色。分组标题与案卷台的分组同一写法(12 · 500 · faint · .06em)。 */
const ROW_SELECTED = "bg-[color-mix(in_oklch,oklch(var(--color-ink))_7%,transparent)] border-[oklch(var(--color-line))] shadow-[inset_3px_0_0_oklch(var(--color-ink))] text-[oklch(var(--color-ink))]";
const ROW_IDLE = "bg-[oklch(var(--color-surface-1))] border-[oklch(var(--color-line))] text-[oklch(var(--color-ink-muted))] hover:bg-[oklch(var(--color-surface-2))]";

/** 已下架的内置模板:不再列出来给人挑。配置留着 —— 用它们建过的模板还要靠它找英文名。 */
const RETIRED_PRESETS: ReadonlySet<TemplateKey> = new Set([
  "CHINESE_ABYSS", "CHINESE_REINCARNATION", "CHINESE_EMERGENCY", "EUROPEAN_HELL_CIRCLE", "EUROPEAN_EMERGENCY",
  "EGYPTIAN_TRIALS", "EGYPTIAN_EMERGENCY",
  "EGYPTIAN_APPEAL", // 两真之殿的判决不能申诉(2027-01-01)
]);

export default function WorkflowPage() {
  // `useSearchParams` 要在 Suspense 里(静态预渲染时它会挂起)。
  // 页级门(rbac-web L-1):模板与实例接口都要 workflow.read。
  return (
    <RequirePermission permissions="workflow.read" fallback={<PermissionDenied permission="workflow.read" />}>
      <Suspense fallback={null}>
        <WorkflowPageContent />
      </Suspense>
    </RequirePermission>
  );
}

function WorkflowPageContent() {
  const { t, locale } = useI18n();
  const { showToast } = useToast();

  // 本殿的文明(分管一个文明的管理员:那个文明);系统管理员没有,四个文明都列。
  const { user } = useTenant();
  const myCiv = user?.tenant?.civilization ?? user?.civilization ?? null;
  const [picked, setSelectedTemplate] = useState<TemplateKey | null>(null);
  const [editingTemplateId, setEditingTemplateId] = useState<string | null>(null);
  const [editingTemplateData, setEditingTemplateData] = useState<TemplatePreviewData | null>(null);
  const [viewingTemplate, setViewingTemplate] = useState<TemplatePreviewData | null>(null);
  const [viewModalOpen, setViewModalOpen] = useState(false);
  /** 「查看」取模板详情期间置灰，连点不会发两次、开两回。 */
  const [viewLoading, setViewLoading] = useState(false);
  const [confirmModalOpen, setConfirmModalOpen] = useState(false);
  const [confirmingTemplate, setConfirmingTemplate] = useState<BackendTemplate | null>(null);

  // Fetch templates from backend
  // `isError` / `refetch` here too, for the same reason they were pulled out
  // for `workflows` (now in `WorkflowInstancesPanel`) and by the same measurement. This query had neither,
  // and its render branch ended `: null` — so a FAILED templates fetch drew
  // **nothing at all**: no error, no "you have no custom templates yet", just
  // the predefined list below it where the operator's own templates should be.
  // Silently missing is the worst of the three, because there is nothing on
  // screen to disbelieve.
  //
  // The `workflows` query on this same page was fixed in an earlier round and
  // this one was not. Two queries, one page, one of them corrected — which is
  // exactly the per-QUERY shape the guard's per-FILE rules cannot see.
  const {
    data: templatesData,
    isLoading: isTemplatesLoading,
    isError: isTemplatesError,
    error: templatesError,
    refetch: refetchTemplates,
  } = useQuery(workflowTemplatesQuery());

  // WorkflowTemplateViewSet sets pagination_class = None, so this list is a
  // bare array — there was never a `.results` on it to unwrap.
  const templates = templatesData ?? [];
  const queryClient = useQueryClient();

  // Delete template mutation
  const deleteMutation = useMutation({
    mutationFn: async (id: string) => {
      await workflowApi.templates.delete(id);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: workflowKeys.templates.all });
      setEditingTemplateId(null);
    },
    onError: () => showToast(t("workflow.delete_error"), "error"),
  });


  // Group templates by civilization
  const templatesByCiv = useMemo(() => {
    const groups: Record<string, { key: TemplateKey; name: string; description: string }[]> = {};
    for (const [key, template] of Object.entries(WORKFLOW_TEMPLATES)) {
      const civ = template.civilization;
      if (RETIRED_PRESETS.has(key) || (myCiv && civ !== myCiv)) continue;
      if (!groups[civ]) groups[civ] = [];
      groups[civ].push({ key: key as TemplateKey, name: template.name, description: template.description });
    }
    return groups;
  }, [myCiv]);
  const selectedTemplate = picked ?? Object.values(templatesByCiv)[0]?.[0]?.key ?? "CHINESE_ROUTINE";
  const currentTemplate = WORKFLOW_TEMPLATES[selectedTemplate];

  const tabs = [
    { key: "existing", label: t("workflow.existing") },
    { key: "editor", label: t("workflow.editor.title") },
    { key: "instances", label: t("workflow.instances") },
  ] as const;
  // `?tab=instances`:首页待办条「审批待我处理」带来的,直接落在实例列表。
  const [tab, setTab] = useState<"existing" | "editor" | "instances">(
    useSearchParams()?.get("tab") === "instances" ? "instances" : "existing"
  );

  // 页头(v4 第十四批 §4):编辑器页签的题字是模板名(新模板退回「审批流编辑器」),右栏一行状态
  // 「文明 · 已发布 vN」。版本取模板列表里那一行的 `published_version`;「草稿 N 处改动」只有编辑器内部知道,
  // 这里不写。页头光与水印跟当前殿的文明走,不跟模板的。其他页签退回面包屑。
  const editingRow = editingTemplateId ? templates.find((x) => String(x.id) === editingTemplateId) : undefined;
  const editingSource = editingRow ?? editingTemplateData;
  const editingName = editingSource ? localName(editingSource, locale) : undefined;
  const hall = useHall(t("plaque.office.rules"));
  usePlaque({
    hall,
    title: tab === "editor" ? editingName || t("plaque.workflow_editor") : undefined,
    meta:
      tab === "editor" && editingSource
        ? [
            editingSource.civilization ? t(`workflow.civilizations.${editingSource.civilization}`) : null,
            editingRow?.published_version
              ? t("workflow.editor.version.published", { n: String(editingRow.published_version) })
              : t("workflow.editor.version.unpublished"),
          ]
            .filter(Boolean)
            .join(" · ")
        : undefined,
  });

  return (
    /* `page` (1200px), up from the `max-w-6xl` (1152) this page chose for
       itself. */
    <PageShell
      /* The editor tab is a three-pane canvas (200 · canvas · 360, v4 第十四批) and takes the full width; the other two tabs keep the page column. */
      variant="full"
      title={
        <>
          {t("workflow.title")}
          <MenuGloss path="/workflow" />
        </>
      }
      /* These three ARE page-level tabs — they decide what the whole page is
         showing — so unlike the strip on /workflow/[id] they belong in the
         shell's slot. They stay plain <button>s rather than becoming `Button`;
         that reading of the cva is written once, in `src/lib/tabClasses.ts`
         beside the classes themselves. */
      tabs={tabs.map((tabItem) => (
        <button
          key={tabItem.key}
          type="button"
          aria-pressed={tab === tabItem.key}
          onClick={() => setTab(tabItem.key)}
          className={`${TAB_BASE} ${tab === tabItem.key ? TAB_ON : TAB_OFF}`}
        >
          {tabItem.label}
        </button>
      ))}
    >
        {tab === "existing" ? (
          <>
            {/* Header */}
            <div className="flex flex-wrap items-center justify-between gap-3 mb-6">
              <div>
                {/* 06 是区块标题那一档。 */}
                <h2 className="font-title text-lg text-[oklch(var(--color-ink))]">{t("workflow.templates")}</h2>
                <p className="text-sm text-[oklch(var(--color-ink-muted))]">{t("workflow.select_template")}</p>
              </div>
              <RequirePermission permissions="workflow.create">
                <Button
                  type="button"
                  variant="primary"
                  className="shrink-0"
                  onClick={() => {
                    setEditingTemplateId(null);
                    // Both, not one. This cleared only the id, so "new
                    // template" opened pre-filled with whichever preset was
                    // last opened for editing, and saving it minted a copy of
                    // that preset (FL-07). `onClose`/`onSave` below clear both
                    // as well; this is the third exit that has to agree.
                    setEditingTemplateData(null);
                    setTab("editor");
                  }}
                >
                  {t("workflow.new_template")}
                </Button>
              </RequirePermission>
            </div>

            {/* 左右布局：窄屏改为上下堆叠。
                固定的 `w-80 shrink-0` 在 393px 视口下会吃掉整行宽度
                （345px 可用 − 320px 列 − 24px gap = 1px），右侧预览被压成
                一条竖线；lg 以下先竖排，lg 起才回到双栏。 */}
            <div className="flex flex-col gap-6 lg:flex-row">
              {/* 左侧：模板列表 */}
              <div className="w-full space-y-4 lg:w-80 lg:shrink-0">
                {/* 后端模板列表 */}
                {isTemplatesError ? (
                  <QueryError onRetry={() => void refetchTemplates()} error={templatesError} />
                ) : isTemplatesLoading ? (
                  <ListSkeleton count={3} />
                ) : templates.length === 0 ? (
                  <EmptyState
                    title={t("workflow.custom_templates")}
                    reason={t("workflow.no_custom_templates")}
                  />
                ) : (
                  <div className="space-y-2">
                    {/* 01 是 uppercase 小标签那一档，这两行原本是 `text-xs
                        font-semibold` 拼出来的同一个东西。 */}
                    <div className="text-2xs uppercase text-[oklch(var(--color-ink-muted))] px-2">{t("workflow.custom_templates")}</div>
                    {templates.map((tmpl: BackendTemplate) => (
                      /* Stays a plain <button>, not `Button`. These are
                         selectable list rows: full-width, left-aligned, two
                         lines of content with a truncating title. `Button`'s
                         base is `inline-flex justify-center` on one line — the
                         three overrides it would take to undo that are the
                         signal that this is not the same control. */
                      <button
                        key={tmpl.id}
                        type="button"
                        onClick={() => {
                          setEditingTemplateId(String(tmpl.id));
                        }}
                        className={`w-full text-left rounded-control px-3 py-2 pointer-coarse:min-h-11 border transition-colors ${
                          editingTemplateId === String(tmpl.id)
                            ? ROW_SELECTED
                            : ROW_IDLE
                        }`}
                      >
                        <div title={localName(tmpl, locale)} className="text-sm font-medium truncate">{localName(tmpl, locale)}</div>
                        <div className="text-xs text-[oklch(var(--color-ink-subtle))] mt-1">
                          <DomainEnum namespace="workflow.civilizations" value={tmpl.civilization} /> · <DomainEnum namespace="workflow.case_types" value={tmpl.case_type} /> · {t(`workflow.state.${templateState(tmpl)}`)}
                        </div>
                      </button>
                    ))}
                  </div>
                )}

                {/* 预定义模板列表 */}
                <div className="space-y-2">
                  <div className="text-2xs uppercase text-[oklch(var(--color-ink-muted))] px-2">{t("workflow.predefined_templates")}</div>
                  {Object.entries(templatesByCiv).map(([civ, civTemplates]) => (
                    <div key={civ} className="space-y-1">
                      <div className="text-xs font-medium tracking-[.06em] text-[oklch(var(--color-faint-text))] px-2 py-1">
                        {t(`workflow.civilizations.${civ}`)}
                      </div>
                      {civTemplates.map((tmpl) => (
                        <button
                          key={tmpl.key}
                          type="button"
                          onClick={() => {
                            setSelectedTemplate(tmpl.key);
                            setEditingTemplateId(null); // 预定义模板用selectedTemplate
                          }}
                          className={`w-full text-left rounded-control px-3 py-2 pointer-coarse:min-h-11 border transition-colors text-sm ${
                            selectedTemplate === tmpl.key && !editingTemplateId
                              ? ROW_SELECTED
                              : ROW_IDLE
                          }`}
                        >
                          {presetLabel(tmpl.name, locale)}
                        </button>
                      ))}
                    </div>
                  ))}
                </div>
              </div>

              {/* 右侧：预览 */}
              <div className="flex-1 min-w-0">
                {/* 预览内容 */}
                {(editingTemplateId || selectedTemplate) && (
                  <div className="v4-card rounded-panel bg-[oklch(var(--color-surface-1))] border border-[oklch(var(--color-line))] p-4">
                    {/* 后端模板预览。标记在 `TemplatePreview`，两种来源共用一份；
                        差在字段名的部分收在 `backendPreviewModel` 这个适配器里。
                        按钮不进组件——这里有三颗且「查看」要发一次请求，预设那份
                        只有两颗且「查看」是纯本地构造。 */}
                    {editingTemplateId && templates.find((tpl: BackendTemplate) => String(tpl.id) === editingTemplateId) && (() => {
                      const tmpl = templates.find((tpl: BackendTemplate) => String(tpl.id) === editingTemplateId)!;
                      return (
                        <TemplatePreview
                          model={backendPreviewModel(tmpl, locale, t)}
                          actions={
                            <>
                              <Button
                                type="button"
                                loading={viewLoading}
                                onClick={async () => {
                                  if (viewLoading) return;
                                  setViewLoading(true);
                                  try {
                                    const res = await workflowApi.templates.get(String(tmpl.id));
                                    setViewingTemplate(res.data);
                                    setViewModalOpen(true);
                                  } catch (e) {
                                    // FL-14: this used to fall back to `tmpl`
                                    // (the list row, no `nodes`/`nodes_json`)
                                    // and open the modal anyway — a failed
                                    // fetch rendered as a successfully opened,
                                    // merely-empty detail view, with nothing
                                    // on screen to say the request failed.
                                    showToast(t("workflow.view_error"), "error");
                                  } finally {
                                    setViewLoading(false);
                                  }
                                }}
                              >
                                {t("workflow.view")}
                              </Button>
                              <RequirePermission permissions="workflow.update">
                                <Button
                                  type="button"
                                  variant="secondary"
                                  onClick={() => {
                                    setEditingTemplateId(String(tmpl.id));
                                    setTab("editor");
                                  }}
                                >
                                  {t("common.edit")}
                                </Button>
                              </RequirePermission>
                              {templateState(tmpl) === "off" && (
                                <RequirePermission permissions="workflow.update">
                                  <EnableTemplateButton key={tmpl.id} id={String(tmpl.id)} />
                                </RequirePermission>
                              )}
                              <RequirePermission permissions="workflow.delete">
                                <Button
                                  type="button"
                                  variant="secondary"
                                  onClick={() => {
                                    setConfirmingTemplate(tmpl);
                                    setConfirmModalOpen(true);
                                  }}
                                >
                                  {t("common.delete")}
                                </Button>
                              </RequirePermission>
                            </>
                          }
                        />
                      );
                    })()}

                    {/* 预定义模板预览。同一个 `TemplatePreview`，适配器换成
                        `presetPreviewModel`——`nodeTypeFor` 那一步就在它里面。 */}
                    {!editingTemplateId && selectedTemplate && currentTemplate && (
                      <TemplatePreview
                        model={presetPreviewModel(currentTemplate, locale, t)}
                        actions={
                          <>
                            <Button
                              type="button"
                              onClick={() => {
                                setViewingTemplate({
                                  ...currentTemplate,
                                  name_en: presetEnglish(currentTemplate.name),
                                  description_en: presetEnglish(currentTemplate.description),
                                  nodes_json: currentTemplate.nodes.map((n: FrontendNode) => ({
                                    id: n.id,
                                    node_name: n.name,
                                    name_en: presetEnglish(n.name),
                                    court_code: n.court,
                                    // `n.type` 是中文步骤名，不是 NodeType 成员——
                                    // 原样放进 node_type 是「编辑预设必定 400」的
                                    // 源头（见 src/config/workflow-node-types.ts）。
                                    // 预览走的是同一个映射，好让预览看到的类型和
                                    // 保存后存下的类型是同一个。
                                    node_type: nodeTypeFor(n.type),
                                  })),
                                });
                                setViewModalOpen(true);
                              }}
                            >
                              {t("workflow.view")}
                            </Button>
                            <RequirePermission permissions="workflow.update">
                              <Button
                                type="button"
                                variant="secondary"
                                onClick={() => {
                                  setEditingTemplateData({
                                    name: currentTemplate.name,
                                    name_en: presetEnglish(currentTemplate.name),
                                    description: currentTemplate.description,
                                    description_en: presetEnglish(currentTemplate.description),
                                    civilization: currentTemplate.civilization,
                                    case_type: currentTemplate.caseType,
                                    // Carried through, or the three 紧急审判流程
                                    // presets would arrive in the editor as
                                    // ordinary ones and be saved back at 0 —
                                    // the preset's `priority: 1` would be a
                                    // value nothing could ever read.
                                    priority: currentTemplate.priority,
                                    nodes_json: currentTemplate.nodes.map((n: FrontendNode) => ({
                                      id: n.id,
                                      node_name: n.name,
                                      name_en: presetEnglish(n.name),
                                      court_code: n.court,
                                      // 这一行就是缺陷所在：原本是 `n.type`，把
                                      //「分流」「初审」「终审」…送进 WorkflowEditor，
                                      // getTemplateNodes() 再 POST 成 node_type，而
                                      // WorkflowTemplateNodeSerializer 的 ChoiceField
                                      // 只收五个 NodeType 成员 → 400。
                                      node_type: nodeTypeFor(n.type),
                                      // 不按 order 直走的预设（希腊）带上去向，否则编辑器画成直线。
                                      ...presetRouting(currentTemplate, n.id),
                                    })),
                                  });
                                  setTab("editor");
                                }}
                              >
                                {t("common.edit")}
                              </Button>
                            </RequirePermission>
                          </>
                        }
                      />
                    )}
                  </div>
                )}

                {/* 未选中状态 */}
                {!editingTemplateId && !selectedTemplate && (
                  <div className="v4-card rounded-panel bg-[oklch(var(--color-surface-1))] border border-[oklch(var(--color-line))] px-4">
                    <EmptyState title={t("workflow.select_from_left")} />
                  </div>
                )}
              </div>
            </div>
          </>
        ) : tab === "editor" ? (
          /* Editor tab. The fixed height is the canvas's (xyflow fills its
             parent); below 1024 px the editor is the read-only view, which is
             a document and takes the height its content needs.
             Fills the viewport below the toolbar: 52 (`--below-band`) + 190 for this page's own head
             + 24 for PageShell's `py-6` under it, so the page ends at the viewport's bottom and does not scroll.
             The head was 153 (title, tabs, padding — measured 2026-10-02 at 1440; +6 on 2026-10-03 when the
             underline tabs went from 38 to the 44 touch target) under a 96 identity band that `--below-band` carried;
             第三十批 dropped the band and the head grew by 37, worked out, not yet measured (24 / 16 padding, the
             topline inside the top one, + the 22 mono line with the hall + 32 title + the 28 line under it with the
             editor's meta, against 32 / 24 padding + a 28 title + a 1 rule). The e2e allows 8.
             `e2e/workflow-editor-fits-viewport.spec.ts` holds the bottom edge to the viewport. */
          <div data-testid="workflow-editor-frame" className="lg:h-[calc(100vh-var(--below-band)-214px)] lg:min-h-[480px]">
            <LazyWorkflowEditor
              templateId={editingTemplateId || undefined}
              initialTemplateData={editingTemplateData}
              onClose={() => {
                setTab("existing");
                setEditingTemplateId(null);
                setEditingTemplateData(null);
              }}
            />
          </div>
        ) : (
          /* Instances tab:筛选、翻页、导出、「发起审批」都在面板里。 */
          <WorkflowInstancesPanel hall={hall} />
        )}

        {/* 查看模板详情弹窗 */}
        <TemplateDetailModal
          isOpen={viewModalOpen}
          onClose={() => setViewModalOpen(false)}
          template={viewingTemplate}
        />

        {/* 删除确认弹窗 */}
        <DeleteTemplateModal
          isOpen={confirmModalOpen}
          onClose={() => setConfirmModalOpen(false)}
          onConfirm={(id) => deleteMutation.mutate(id)}
          template={confirmingTemplate}
          isPending={deleteMutation.isPending}
        />
    </PageShell>
  );
}
