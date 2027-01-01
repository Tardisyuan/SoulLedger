"use client";

import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { workflowApi, type ReplacedTemplate, type TemplateValidationIssue } from "@soulledger/core/api";
import { workflowKeys } from "@soulledger/core/query_keys";
import { ConfirmDialog } from "@/src/components/ui/Modal";
import { Button } from "@/src/components/ui/Button";
import { useI18n } from "@/src/contexts/I18nContext";
import { useToast } from "@/src/contexts/ToastContext";
import { replacesMessage, staffingRefusal } from "@/src/components/workflow/page/templateService";

/** 「启用」一份已停用的模板。同类型只启用一份:会换掉谁,先写明再确认(与发布同一条 409 `replaces_active`)。 */
export function EnableTemplateButton({ id }: { id: string }) {
  const { t, locale } = useI18n();
  const { showToast } = useToast();
  const queryClient = useQueryClient();
  const [replaces, setReplaces] = useState<ReplacedTemplate[] | null>(null);
  const enable = useMutation({
    mutationFn: (confirm: boolean) => workflowApi.templates.update(id, { is_active: true, confirm }),
    onSuccess: () => {
      setReplaces(null);
      queryClient.invalidateQueries({ queryKey: workflowKeys.templates.all });
      showToast(t("workflow.enabled"), "success");
    },
    onError: (error: unknown) => {
      const refused = (error as { response?: { data?: { code?: string; issues?: TemplateValidationIssue[]; replaces?: ReplacedTemplate[] } } })
        ?.response?.data;
      if (refused?.code === "replaces_active" && refused.replaces) return setReplaces(refused.replaces);
      setReplaces(null);
      showToast(
        staffingRefusal(refused?.issues, t, locale) ??
          t(refused?.code === "case_type_not_for_civilization" ? "workflow.editor.case_type_not_for_civilization" : "workflow.enable_failed"),
        "error"
      );
    },
  });
  return (
    <>
      <Button type="button" variant="secondary" loading={enable.isPending} onClick={() => enable.mutate(false)}>
        {t("workflow.enable")}
      </Button>
      <ConfirmDialog
        isOpen={replaces !== null}
        title={t("workflow.enable_replace_title")}
        message={replacesMessage(replaces ?? [], t, locale)}
        confirmText={t("workflow.enable_replace_confirm")}
        variant="warning"
        confirmLoading={enable.isPending}
        onConfirm={() => enable.mutate(true)}
        onCancel={() => setReplaces(null)}
      />
    </>
  );
}
