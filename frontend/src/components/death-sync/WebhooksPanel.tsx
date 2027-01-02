"use client";

import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  deathSyncApi,
  PAGE_SIZE,
  type AdminWebhook,
  type AdminWebhookCreate,
  type AdminWebhookEvent,
  type WebhookDelivery,
  type WebhookDeliveryStatus,
} from "@soulledger/core/api";
import { useI18n } from "@/src/contexts/I18nContext";
import { useTenant } from "@/src/contexts/TenantContext";
import { useToast } from "@/src/contexts/ToastContext";
import { useCopy } from "@/src/hooks/useCopy";
import { DataTable } from "@/components/ui/data-table";
import { PageSection } from "@/components/ui/page-section";
import { Button } from "@/src/components/ui/Button";
import { BaseModal, ConfirmDialog } from "@/src/components/ui/Modal";
import { SelectField, TextField } from "@/src/components/ui/Field";
import { MissingValue } from "@/src/components/ui/DomainValue";
import { EVENT_LABELS } from "@/lib/events/eventHandlers";
import { StatusBadge } from "@/src/components/ui/StatusBadge";
import type { BadgeTone } from "@/src/components/ui/Badge";
import { problemFieldErrors, responseCode } from "@soulledger/core/api/client";

const WEBHOOKS_QUERY = ["death-sync", "webhooks"] as const;
const DELIVERIES_QUERY = ["death-sync", "webhook-deliveries"] as const;
/** The event name of a 「发测试事件」 delivery (`apps/events/models.py::WEBHOOK_TEST_EVENT`); not an `EventType`. */
const TEST_EVENT = "WEBHOOK_TEST";
const DELIVERY_TONE: Record<WebhookDeliveryStatus, BadgeTone> = {
  PENDING: "neutral",
  SUCCESS: "success",
  FAILED: "warning",
  ABANDONED: "error",
};

/** What `EventWebhookDelivery.error` starts with (`apps/events/tasks.py::_error_code`), worded per language on the page. */
const DELIVERY_REASONS = ["timeout", "unreachable", "address_refused", "http_status", "no_secret", "disabled", "gave_up"];

/** Why a delivery failed. The server's own text stays in `title`; a row from before the codes shows it as it is. */
function DeliveryError({ error }: { error: string }) {
  const { t } = useI18n();
  const code = error.split(":", 1)[0];
  return <span title={error}>{DELIVERY_REASONS.includes(code) ? t(`death_sync.webhooks.delivery.reason.${code}`) : error}</span>;
}

/**
 * Death-Sync webhooks: list, create, edit, disable, delete, and the delivery log.
 * ADMIN-only on the wire (`AdminWebhookViewSet`), so the route mounts this
 * inside `RequireAdmin` and nothing here re-checks the role.
 *
 * WHERE THE SECRET LIVES: `_signing_secret` arrives once, in the 201 of
 * `create`, and is kept in this component's `useState` only — same shape as
 * `ApiKeysPanel`. Closing the dialog drops it; the server cannot show it again.
 *
 * The event checklist is `GET admin-webhooks/event-types/` — the events really
 * delivered — plus whatever else this webhook was saved with, marked as never sent. Each is shown by its readable name
 * (`EVENT_LABELS`, the one table every event type has a row in), with the wire name under it in
 * small mono, because that name is what the receiver sees in
 * `X-SoulLedger-Event` (review-2026-11-01 Web 6: the list showed codes only).
 */
/** An event type by its readable name; the wire name stays in `title`. A type with no label shows raw. */
function EventName({ value, className }: { value: string; className?: string }) {
  const { t } = useI18n();
  // The only STATE_CHANGED a webhook gets is a dispatch step (`WEBHOOK_EVENTS` in webhook_handler.py).
  const key = value === "STATE_CHANGED" ? "death_sync.webhooks.dispatch_event" : EVENT_LABELS[value];
  return (
    <span title={value} className={className}>
      {key ? t(key) : value}
    </span>
  );
}

export function WebhooksPanel() {
  const { t } = useI18n();
  const { user } = useTenant();
  const { showToast } = useToast();
  const queryClient = useQueryClient();
  const [page, setPage] = useState(1);
  const [editing, setEditing] = useState<AdminWebhook | "new" | null>(null);
  const [created, setCreated] = useState<AdminWebhook | null>(null);
  const [disabling, setDisabling] = useState<AdminWebhook | null>(null);
  const [deleting, setDeleting] = useState<AdminWebhook | null>(null);
  const [deliveriesFor, setDeliveriesFor] = useState<AdminWebhook | null>(null);

  const { data, isLoading, isError, error: listError, refetch } = useQuery({
    queryKey: [...WEBHOOKS_QUERY, page],
    queryFn: async () => (await deathSyncApi.webhooks({ page: String(page) })).data,
    placeholderData: (previous) => previous,
  });
  const hooks = data?.results ?? [];
  const invalidate = () => queryClient.invalidateQueries({ queryKey: WEBHOOKS_QUERY });

  const disable = useMutation({
    mutationFn: (id: string) => deathSyncApi.disableWebhook(id),
    onSuccess: () => {
      showToast(t("death_sync.webhooks.disabled_ok"), "success");
      setDisabling(null);
      void invalidate();
    },
    onError: () => showToast(t("death_sync.webhooks.disable_failed"), "error"),
  });
  const remove = useMutation({
    mutationFn: (hook: AdminWebhook) => deathSyncApi.deleteWebhook(hook.id),
    onSuccess: (_res, hook) => {
      showToast(t("death_sync.webhooks.deleted_ok"), "success");
      setDeleting(null);
      if (deliveriesFor?.id === hook.id) setDeliveriesFor(null);
      void invalidate();
    },
    onError: () => showToast(t("death_sync.webhooks.delete_failed"), "error"),
  });
  // 「发测试事件」(审计 2026-10-17 第 14 条):排一条 WEBHOOK_TEST 投递,然后把下方的投递记录切到这个端点。
  const sendTest = useMutation({
    mutationFn: (hook: AdminWebhook) => deathSyncApi.testWebhook(hook.id),
    onSuccess: (_res, hook) => {
      showToast(t("death_sync.webhooks.test_sent"), "success");
      setDeliveriesFor(hook);
      void queryClient.invalidateQueries({ queryKey: DELIVERIES_QUERY });
    },
    onError: (error) =>
      showToast(
        responseCode(error) === "webhook_inactive" ? t("death_sync.webhooks.inactive") : t("death_sync.webhooks.test_failed"),
        "error"
      ),
  });
  const enable = useMutation({
    mutationFn: (id: string) => deathSyncApi.updateWebhook(id, { is_active: true }),
    onSuccess: () => {
      showToast(t("death_sync.webhooks.saved_ok"), "success");
      void invalidate();
    },
    onError: () => showToast(t("death_sync.webhooks.save_failed"), "error"),
  });

  return (
    <div className="space-y-6">
      <PageSection
        title={t("death_sync.webhooks.title")}
        actions={
          // A webhook hangs on one of the hall's own keys: an administrator without a hall has none to give it.
          user?.tenant ? (
            <Button type="button" size="sm" onClick={() => setEditing("new")}>
              {t("death_sync.webhooks.create")}
            </Button>
          ) : undefined
        }
      >
        <p className="text-sm text-[oklch(var(--color-ink-muted))]">{t("death_sync.webhooks.intro")}</p>
        <DataTable<AdminWebhook>
          phone="tablet"
          caption={t("death_sync.webhooks.title")}
          columns={[
            { key: "url", header: t("death_sync.webhooks.url") },
            { key: "api_key", header: t("death_sync.webhooks.api_key") },
            { key: "events", header: t("death_sync.webhooks.events") },
            { key: "status", header: t("death_sync.webhooks.status_label") },
            { key: "actions", header: t("common.row_actions"), align: "right", srOnlyHeader: true },
          ]}
          data={hooks}
          isLoading={isLoading}
          isError={isError}
          error={listError}
          onRetry={() => refetch()}
          emptyMessage={t("death_sync.webhooks.no_webhooks")}
          keyExtractor={(hook) => hook.id}
          renderRow={(hook) => (
            <>
              <td className="px-3 py-2 min-w-60 font-mono text-xs break-all text-[oklch(var(--color-ink))]">
                {hook.url}
                {hook.url.startsWith("https://") ? null : (
                  <span className="block font-sans text-[oklch(var(--color-status-warning))]">{t("death_sync.webhooks.plain_http")}</span>
                )}
              </td>
              <td className="px-3 py-2 text-sm text-[oklch(var(--color-ink-muted))]">{hook.api_key_name}</td>
              <td data-testid="webhook-events" className="px-3 py-2 text-xs text-[oklch(var(--color-ink-muted))]">
                {(hook.events ?? []).length === 0
                  ? t("death_sync.webhooks.all_events")
                  : (hook.events ?? []).map((ev, i) => (
                      <span key={ev}>
                        {i > 0 ? "、" : null}
                        <EventName value={ev} />
                      </span>
                    ))}
              </td>
              <td className="px-3 py-2 whitespace-nowrap">
                <StatusBadge
                  namespace="death_sync.webhooks.status"
                  value={hook.is_active ? "ACTIVE" : "DISABLED"}
                  tone={hook.is_active ? "success" : "neutral"}
                />
              </td>
              <td className="px-3 py-2 text-right whitespace-nowrap">
                <Button type="button" variant="ghost" size="sm" onClick={() => setDeliveriesFor(hook)}>
                  {t("death_sync.webhooks.deliveries")}
                </Button>
                {hook.is_active && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    loading={sendTest.isPending && sendTest.variables?.id === hook.id}
                    onClick={() => sendTest.mutate(hook)}
                  >
                    {t("death_sync.webhooks.send_test")}
                  </Button>
                )}
                <Button type="button" variant="ghost" size="sm" onClick={() => setEditing(hook)}>
                  {t("common.edit")}
                </Button>
                {hook.is_active ? (
                  <Button type="button" variant="ghost" size="sm" onClick={() => setDisabling(hook)}>
                    {t("death_sync.webhooks.disable")}
                  </Button>
                ) : (
                  <Button type="button" variant="ghost" size="sm" loading={enable.isPending} onClick={() => enable.mutate(hook.id)}>
                    {t("death_sync.webhooks.enable")}
                  </Button>
                )}
                <Button type="button" variant="ghost" size="sm" onClick={() => setDeleting(hook)}>
                  {t("common.delete")}
                </Button>
              </td>
            </>
          )}
          page={page}
          totalPages={Math.max(1, Math.ceil((data?.count ?? 0) / PAGE_SIZE))}
          totalCount={data?.count ?? 0}
          onPageChange={setPage}
        />

        {editing !== null && (
          <WebhookDialog
            webhook={editing === "new" ? null : editing}
            onClose={() => setEditing(null)}
            onSaved={(hook, isNew) => {
              setEditing(null);
              if (isNew) setCreated(hook);
              else showToast(t("death_sync.webhooks.saved_ok"), "success");
              void invalidate();
            }}
          />
        )}
        {created && <SecretDialog webhook={created} onClose={() => setCreated(null)} />}
        <ConfirmDialog
          isOpen={disabling !== null}
          title={t("death_sync.webhooks.disable_title", { url: disabling?.url ?? "" })}
          message={t("death_sync.webhooks.disable_message")}
          confirmText={t("death_sync.webhooks.disable")}
          confirmLoading={disable.isPending}
          onConfirm={() => disabling && disable.mutate(disabling.id)}
          onCancel={() => setDisabling(null)}
        />
        <ConfirmDialog
          isOpen={deleting !== null}
          title={t("death_sync.webhooks.delete_title", { url: deleting?.url ?? "" })}
          message={t("death_sync.webhooks.delete_message")}
          confirmText={t("common.delete")}
          confirmLoading={remove.isPending}
          onConfirm={() => deleting && remove.mutate(deleting)}
          onCancel={() => setDeleting(null)}
        />
      </PageSection>

      <DeliveriesSection key={deliveriesFor?.id ?? "all"} webhook={deliveriesFor} onClear={() => setDeliveriesFor(null)} />
    </div>
  );
}

function WebhookDialog({
  webhook,
  onClose,
  onSaved,
}: {
  webhook: AdminWebhook | null;
  onClose: () => void;
  onSaved: (hook: AdminWebhook, isNew: boolean) => void;
}) {
  const { t } = useI18n();
  const { showToast } = useToast();
  const [url, setUrl] = useState(webhook?.url ?? "");
  const [apiKey, setApiKey] = useState(webhook?.api_key ?? "");
  const [events, setEvents] = useState<AdminWebhookEvent[]>(webhook?.events ?? []);
  // 提交过一次才在地址格下说差什么(审计 2026-11-26 B6:按钮不再灰着不说原因)。
  const [tried, setTried] = useState(false);

  // ponytail: first page of keys only (20); a key-picker with search if a tenant ever has more.
  const keys = useQuery({
    queryKey: ["death-sync", "api-keys", "for-webhook"],
    queryFn: async () => (await deathSyncApi.apiKeys({ page: "1" })).data.results.filter((k) => k.is_active),
    enabled: webhook === null,
  });
  const eventTypes = useQuery({
    queryKey: ["death-sync", "webhook-event-types"],
    queryFn: async () => (await deathSyncApi.webhookEventTypes()).data,
    staleTime: Infinity, // 后端的常量(WEBHOOK_EVENTS),换版本才变
  });
  const delivered = eventTypes.data ?? [];
  const neverSent = eventTypes.data ? (webhook?.events ?? []).filter((ev) => !delivered.includes(ev)) : [];
  const keyOptions = keys.data ?? [];
  const selectedKey = apiKey || keyOptions[0]?.id || "";

  const save = useMutation({
    mutationFn: (body: AdminWebhookCreate) =>
      webhook ? deathSyncApi.updateWebhook(webhook.id, { url: body.url, events: body.events }) : deathSyncApi.createWebhook(body),
    onSuccess: ({ data }) => onSaved(data, webhook === null),
    onError: (error) =>
      showToast(t(problemFieldErrors(error).url ? "death_sync.webhooks.url_refused" : "death_sync.webhooks.save_failed"), "error"),
  });
  // 服务端同一条规则:只许 https、至少一项事件;以前存下的 http 与「全部事件」不动那一栏就照旧。
  const urlOk = /^https:\/\/\S+$/.test(url.trim()) || (webhook !== null && url.trim() === webhook.url);
  const eventsOk = events.length > 0 || (webhook !== null && (webhook.events ?? []).length === 0);
  const urlError = !tried || urlOk ? undefined : url.trim() ? t("death_sync.webhooks.url_invalid") : t("common.field_required");
  // 没有可用密钥时表单里已有一句 `no_keys_hint`,这里不再重复。
  const valid = urlOk && eventsOk && (webhook !== null || selectedKey !== "");
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!valid) {
      setTried(true);
      return;
    }
    save.mutate({ url: url.trim(), api_key: selectedKey, events });
  };
  const toggle = (ev: AdminWebhookEvent, on: boolean) =>
    setEvents((prev) => (on ? [...prev, ev] : prev.filter((x) => x !== ev)));
  const formId = "death-sync-webhook-form";

  return (
    <BaseModal
      isOpen
      onClose={onClose}
      title={webhook ? t("death_sync.webhooks.edit_title") : t("death_sync.webhooks.create")}
      footer={
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="secondary" onClick={onClose} disabled={save.isPending}>
            {t("common.cancel")}
          </Button>
          <Button type="submit" form={formId} loading={save.isPending}>
            {webhook ? t("common.save") : t("common.create")}
          </Button>
        </div>
      }
    >
      <form id={formId} onSubmit={submit} className="space-y-4">
        <TextField
          label={t("death_sync.webhooks.url")}
          required
          type="url"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          error={urlError}
        />
        {webhook === null &&
          (keyOptions.length === 0 && !keys.isLoading ? (
            <p role="alert" className="text-sm text-[oklch(var(--color-status-warning))]">
              {t("death_sync.webhooks.no_keys_hint")}
            </p>
          ) : (
            <SelectField
              label={t("death_sync.webhooks.api_key")}
              value={selectedKey}
              options={keyOptions.map((k) => ({ value: k.id, label: `${k.name} (${k.key_prefix}…)` }))}
              onChange={(e) => setApiKey(e.target.value)}
            />
          ))}
        <fieldset className="space-y-2">
          <legend className="text-sm text-[oklch(var(--color-ink-muted))]">{t("death_sync.webhooks.events")}</legend>
          <p className="text-xs text-[oklch(var(--color-ink-subtle))]">{t("death_sync.webhooks.events_hint")}</p>
          {tried && !eventsOk ? (
            <p role="alert" className="text-xs text-[oklch(var(--color-danger))]">
              {t("death_sync.webhooks.events_required")}
            </p>
          ) : null}
          <div className="grid max-h-64 grid-cols-1 gap-1 overflow-y-auto sm:grid-cols-2">
            {[...delivered, ...neverSent].map((ev) => (
              <label key={ev} className="flex items-start gap-2 text-xs">
                <input type="checkbox" className="mt-0.5" checked={events.includes(ev)} onChange={(e) => toggle(ev, e.target.checked)} />
                <span className="min-w-0">
                  <EventName value={ev} className="block text-[oklch(var(--color-ink))]" />
                  {neverSent.includes(ev) ? (
                    <span className="block text-[oklch(var(--color-status-warning))]">{t("death_sync.webhooks.never_sent")}</span>
                  ) : null}
                  <span className="block break-all font-mono text-2xs text-[oklch(var(--color-ink-subtle))]">{ev}</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>
      </form>
    </BaseModal>
  );
}

/** The plaintext, exactly once. Outside clicks are ignored — a stray click would destroy what cannot be fetched again. */
function SecretDialog({ webhook, onClose }: { webhook: AdminWebhook; onClose: () => void }) {
  const { t } = useI18n();
  const { showToast } = useToast();
  const secret = webhook._signing_secret ?? "";
  const { copy: copyText } = useCopy();
  const copy = async () => {
    if (await copyText(secret)) showToast(t("death_sync.api_keys.copied"), "success");
    else showToast(t("death_sync.api_keys.copy_failed"), "error");
  };
  return (
    <BaseModal
      isOpen
      onClose={onClose}
      dismissOnOutsideClick={false}
      title={t("death_sync.webhooks.shown_title")}
      footer={
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="primary" onClick={onClose}>
            {t("death_sync.api_keys.close")}
          </Button>
        </div>
      }
    >
      <div className="space-y-4">
        <p role="alert" className="text-sm text-[oklch(var(--color-status-warning))]">
          {t("death_sync.webhooks.shown_warning")}
        </p>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
          <dt className="text-[oklch(var(--color-ink-subtle))]">{t("death_sync.webhooks.url")}</dt>
          <dd className="font-mono text-xs break-all text-[oklch(var(--color-ink))]">{webhook.url}</dd>
          <dt className="text-[oklch(var(--color-ink-subtle))]">{t("death_sync.webhooks.secret_label")}</dt>
          <dd className="font-mono text-md break-all select-all text-[oklch(var(--color-ink))]" data-testid="revealed-webhook-secret">
            {secret}
          </dd>
        </dl>
        <Button type="button" size="sm" variant="secondary" onClick={() => void copy()}>
          {t("death_sync.webhooks.copy")}
        </Button>
      </div>
    </BaseModal>
  );
}

function DeliveriesSection({ webhook, onClear }: { webhook: AdminWebhook | null; onClear: () => void }) {
  const { t, formatDateTime } = useI18n();
  const { showToast } = useToast();
  const queryClient = useQueryClient();
  const [page, setPage] = useState(1);
  // 「重投」:失败的投递再发一次,新写一行,原行留着。还在自动重试的,服务端 409 `not_finished`。
  const redeliver = useMutation({
    mutationFn: (id: string) => deathSyncApi.redeliverWebhook(id),
    onSuccess: () => {
      showToast(t("death_sync.webhooks.redelivered"), "success");
      void queryClient.invalidateQueries({ queryKey: DELIVERIES_QUERY });
    },
    onError: (error) => {
      const code = responseCode(error);
      showToast(
        code === "not_finished"
          ? t("death_sync.webhooks.redeliver_not_finished")
          : code === "already_redelivered"
            ? t("death_sync.webhooks.already_redelivered")
            : code === "webhook_inactive"
              ? t("death_sync.webhooks.inactive")
              : t("death_sync.webhooks.redeliver_failed"),
        "error"
      );
    },
  });
  // 「全部重投」(6-D4):对方恢复后,把已放弃的一次补上;列表只看一个端点时只投那一个。
  const redeliverAll = useMutation({
    mutationFn: () => deathSyncApi.redeliverAll(webhook ? { webhook: webhook.id } : {}),
    onSuccess: ({ data: { queued, remaining } }) => {
      showToast(
        queued === 0
          ? t("death_sync.webhooks.redeliver_all_none")
          : t(remaining > 0 ? "death_sync.webhooks.redeliver_all_more" : "death_sync.webhooks.redeliver_all_ok", {
              count: String(queued),
              remaining: String(remaining),
            }),
        "success"
      );
      void queryClient.invalidateQueries({ queryKey: DELIVERIES_QUERY });
    },
    onError: () => showToast(t("death_sync.webhooks.redeliver_failed"), "error"),
  });
  const params = { page: String(page), ...(webhook ? { webhook: webhook.id } : {}) };
  const { data, isLoading, isError, error: listError, refetch } = useQuery({
    queryKey: [...DELIVERIES_QUERY, webhook?.id ?? "all", page],
    queryFn: async () => (await deathSyncApi.webhookDeliveries(params)).data,
    placeholderData: (previous) => previous,
  });
  const rows = data?.results ?? [];
  return (
    <PageSection
      title={webhook ? t("death_sync.webhooks.deliveries_for", { url: webhook.url }) : t("death_sync.webhooks.deliveries")}
      actions={
        <>
          {webhook && (
            <Button type="button" variant="ghost" size="sm" onClick={onClear}>
              {t("death_sync.webhooks.all_deliveries")}
            </Button>
          )}
          <Button type="button" variant="secondary" size="sm" loading={redeliverAll.isPending} onClick={() => redeliverAll.mutate()}>
            {t("death_sync.webhooks.redeliver_all")}
          </Button>
        </>
      }
    >
      <DataTable<WebhookDelivery>
        phone="tablet"
        caption={t("death_sync.webhooks.deliveries")}
        columns={[
          { key: "time", header: t("death_sync.webhooks.delivery.time") },
          { key: "event", header: t("death_sync.webhooks.delivery.event") },
          { key: "url", header: t("death_sync.webhooks.url") },
          { key: "status", header: t("death_sync.webhooks.status_label") },
          { key: "attempt", header: t("death_sync.webhooks.delivery.attempt"), align: "right" },
          { key: "response", header: t("death_sync.webhooks.delivery.response"), align: "right" },
          { key: "error", header: t("death_sync.webhooks.delivery.error") },
          { key: "actions", header: t("common.row_actions"), align: "right", srOnlyHeader: true },
        ]}
        data={rows}
        isLoading={isLoading}
        isError={isError}
          error={listError}
        onRetry={() => refetch()}
        isFiltered={webhook !== null}
        emptyMessage={t("death_sync.webhooks.no_deliveries")}
        filteredEmptyMessage={t("death_sync.webhooks.no_deliveries")}
        keyExtractor={(row) => row.id}
        renderRow={(row) => (
          <>
            <td className="px-3 py-2 font-mono text-xs whitespace-nowrap text-[oklch(var(--color-ink-muted))]">
              {formatDateTime(row.create_time)}
            </td>
            <td className="px-3 py-2 text-xs">
              {row.event_type === TEST_EVENT ? (
                t("death_sync.webhooks.test_event")
              ) : (
                <EventName value={row.event_type} />
              )}
            </td>
            <td className="px-3 py-2 font-mono text-xs break-all text-[oklch(var(--color-ink-muted))]">{row.webhook_url}</td>
            <td className="px-3 py-2 whitespace-nowrap">
              <StatusBadge namespace="death_sync.webhooks.delivery.status" value={row.status} tone={DELIVERY_TONE[row.status]} />
            </td>
            <td className="px-3 py-2 text-right font-mono text-xs tabular-nums">{row.attempt}</td>
            <td className="px-3 py-2 text-right font-mono text-xs tabular-nums">
              {row.response_status ?? <MissingValue kind="inapplicable" />}
            </td>
            <td className="px-3 py-2 text-xs break-all text-[oklch(var(--color-ink-muted))]">
              {row.error ? <DeliveryError error={row.error} /> : <MissingValue kind="inapplicable" />}
            </td>
            <td className="px-3 py-2 text-right whitespace-nowrap">
              {(row.status === "FAILED" || row.status === "ABANDONED") && !row.redelivered_at && row.webhook_active && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  loading={redeliver.isPending && redeliver.variables === row.id}
                  onClick={() => redeliver.mutate(row.id)}
                >
                  {t("death_sync.webhooks.redeliver")}
                </Button>
              )}
            </td>
          </>
        )}
        page={page}
        totalPages={Math.max(1, Math.ceil((data?.count ?? 0) / PAGE_SIZE))}
        totalCount={data?.count ?? 0}
        onPageChange={setPage}
      />
    </PageSection>
  );
}
