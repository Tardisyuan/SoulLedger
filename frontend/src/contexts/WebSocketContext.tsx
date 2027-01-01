"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import { WSClient, type WSStatus, type WSMessage } from "@soulledger/core/ws/client";
import { onAccessTokenChanged, onSessionResume } from "@soulledger/core/platform";
import { authApi } from "@soulledger/core/api/auth";
import { useTenant } from "./TenantContext";
import { useToast } from "./ToastContext";
import { dispatchEvent, REALTIME_KEY_FAMILIES, type EventPayload } from "@/lib/events/event_registry";
import { menuKeys } from "@soulledger/core/query_keys";
import { runTopLine } from "@/lib/topLine";

/**
 * What a socket that was down may have missed: every family the realtime handlers keep fresh
 * (`REALTIME_KEY_FAMILIES`, checked against the handlers in `eventRegistry.test.ts`).
 * Invalidated once on every `connected` after the first, so a push sent while the link was down is not
 * lost until the next unrelated event or a reload. Only queries on screen refetch; the rest are marked stale.
 */
const KEYS_MISSED_WHILE_DISCONNECTED = REALTIME_KEY_FAMILIES;

// ── Types ────────────────────────────────────────────────────────────

interface WebSocketContextValue {
  /** Current connection status */
  status: WSStatus;
  /** Whether the WebSocket is connected */
  isConnected: boolean;
  /** Send a message to the server */
  send: (data: WSMessage) => void;
  /** Manually reconnect */
  reconnect: () => void;
  /**
   * Listen to every generic realtime frame, after the registry has handled it.
   * Returns the unsubscribe. For page-local reactions (the scheduler page's
   * failure toast) that must not fire on every other page the way a registry
   * handler would.
   */
  subscribe: (listener: RealtimeListener) => () => void;
}

type RealtimeListener = (event: EventPayload) => void;

// ── Context ──────────────────────────────────────────────────────────

const WebSocketContext = createContext<WebSocketContextValue>({
  status: "disconnected",
  isConnected: false,
  send: () => {},
  reconnect: () => {},
  subscribe: () => () => {},
});

// ── Provider ─────────────────────────────────────────────────────────

export function WebSocketProvider({ children }: { children: ReactNode }) {
  const { user, refreshFromServer } = useTenant();
  const { showToast } = useToast();
  const queryClient = useQueryClient();
  // As a string: `AuthUser.id` is a number and the social payload's
  // `following_id` arrives as a string off the wire, so comparing them raw
  // would be false for the one case the gate exists to catch.
  const currentUserId = user ? String(user.id) : undefined;
  // What the server binds a socket to when it opens (its user and hall groups, the role's data scope). Nothing else
  // on `user` reconnects it: a reconnect starts a new client, which no longer knows it has events to catch up on.
  const socketIdentity = user ? JSON.stringify([user.id, user.tenant?.code ?? null, user.role]) : null;
  const [status, setStatus] = useState<WSStatus>("disconnected");
  const clientRef = useRef<WSClient | null>(null);
  const listenersRef = useRef(new Set<RealtimeListener>());

  const handleNotification = useCallback(
    (notification: Record<string, unknown>) => {
      // Route through event registry
      dispatchEvent(
        {
          domain: "notification",
          event: "NOTIFICATION_CREATED",
          notification: notification as EventPayload["notification"],
        } as EventPayload,
        { queryClient, showToast, currentUserId },
      );
    },
    [queryClient, showToast, currentUserId],
  );

  const handleWorkflowEvent = useCallback(
    (event: Record<string, unknown>) => {
      dispatchEvent(
        {
          domain: "workflow",
          event: (event.event as string) || "",
          workflow_id: event.workflow_id as string,
          workflow_name: event.workflow_name as string,
          soul_name: event.soul_name as string,
          soul_id: event.soul_id as string,
          status: event.status as string,
          verdict: event.verdict as string,
        } as EventPayload,
        { queryClient, showToast, currentUserId },
      );
    },
    [queryClient, showToast, currentUserId],
  );

  const handleGenericEvent = useCallback(
    (event: Record<string, unknown>) => {
      dispatchEvent(event as EventPayload, { queryClient, showToast, currentUserId });
      for (const listener of listenersRef.current) {
        // One broken page listener must not stop the others, or the socket's onmessage.
        try {
          listener(event as EventPayload);
        } catch (err) {
          console.error("[WebSocket] event listener failed", err);
        }
      }
    },
    [queryClient, showToast, currentUserId],
  );

  // Connect / disconnect based on user state
  useEffect(() => {
    // The demo has no server to hold a socket open: every attempt failed and the pill said 「已断开 · 重连」.
    if (process.env.NEXT_PUBLIC_DEMO_MODE === "1") return;
    if (!socketIdentity) {
      clientRef.current?.disconnect();
      clientRef.current = null;
      return;
    }

    let connectedBefore = false;
    const client = new WSClient({
      onStatusChange: setStatus,
      // A re-connect (not the first connect): refetch what a push may have changed while the link was down.
      onConnected: () => {
        if (connectedBefore) {
          // 第六十批 P2: the refresh after a reconnect is one the page head's top line runs for (a poll or a push is not).
          runTopLine();
          for (const queryKey of KEYS_MISSED_WHILE_DISCONNECTED) queryClient.invalidateQueries({ queryKey });
        }
        connectedBefore = true;
      },
      onNotification: handleNotification,
      onWorkflowEvent: handleWorkflowEvent,
      onGenericEvent: handleGenericEvent,
      // 登录被服务端结束(别的设备改了密码)且这台设备重连被拒:发一个普通请求,
      // 拦截器刷新失败就走 onUnauthorized 回登录页,而不是让横幅一直转。
      onSessionEnded: () => {
        authApi.profile().catch(() => {});
      },
      // The server pushes this after the user's role or a grant of their role changed (decision 10): the
      // socket's own gate is already updated server-side; re-read the permissions the pages gate on.
      onPermissionsRefreshed: () => {
        refreshFromServer?.();
        // The server filters the menus by role and grants, and both sit in the cache for five minutes.
        queryClient.invalidateQueries({ queryKey: ["menus-sidebar"] });
        queryClient.invalidateQueries({ queryKey: menuKeys.buttons });
      },
    });

    clientRef.current = client;
    client.connect();

    return () => {
      client.disconnect();
      clientRef.current = null;
    };
  }, [socketIdentity, handleNotification, handleWorkflowEvent, handleGenericEvent, refreshFromServer, queryClient]);

  /**
   * A suspended session coming back re-opens the socket.
   *
   * `WSClient` keeps liveness with a `setInterval` heartbeat and re-opens from
   * exactly one place — `onclose` → `scheduleReconnect()` — and both are
   * timers. A host that freezes the JavaScript loop (React Native
   * backgrounding the app; a browser stashing the page in the bfcache) stops
   * both: the socket dies with nothing running to notice, and the client comes
   * back either believing it is still connected or holding a backoff timer
   * paused mid-count. `WSClient.reconnect()` has existed the whole time. This
   * is the trigger it was missing, and it is the line
   * `packages/core/src/platform/index.ts` names in the doc on `onSessionResume`
   * as not yet written.
   *
   * NO STATUS GUARD, AND THAT IS THE DELIBERATE PART. `client.reconnect()` is
   * called unconditionally because the two obvious guards are both wrong here:
   *
   *   - `getStatus() === "connected"` → skip. That skips exactly the case this
   *     exists for. `setStatus` only leaves `"connected"` from inside
   *     `onclose`; if that callback was dropped while the loop was frozen, the
   *     status still reads `"connected"` over a socket that is gone, and the
   *     guard would decline to fix the one failure it was written for.
   *   - reconnect unconditionally *by tearing down first* — what this
   *     context's own `reconnect()` below does, `disconnect()` then
   *     `connect()`. That would drop a healthy socket every time the operator
   *     steps back into the tab, trading a rare dead link for a guaranteed gap
   *     in delivery.
   *
   * So the decision is left where the fact lives: `WSClient.connect()` returns
   * early when `readyState` is OPEN or CONNECTING, so `reconnect()` over a
   * healthy link is a no-op, and over a dead one — including a dead one whose
   * `_status` still says `"connected"` — it builds a fresh socket. That early
   * return is in a file this one does not own, so it is pinned from here by an
   * assertion that counts sockets rather than reading a status string:
   * `WebSocketContext.sessionResume.test.tsx`, "opens no second socket, and
   * closes none, when the link is already healthy".
   *
   * Empty deps on purpose. The handler reaches the client through `clientRef`
   * at call time instead of closing over it, so it cannot go stale the way the
   * three `useCallback` handlers above did before `a3a6e8f` — and the
   * subscription is therefore installed once for the life of the provider
   * rather than being torn down and rebuilt on every `user` identity change
   * that `TenantContext`'s hydration causes. The returned unsubscribe is the
   * cleanup: this listener sits on `window`, which outlives the tree.
   */
  useEffect(() => onSessionResume(() => clientRef.current?.reconnect()), []);

  /**
   * A refreshed access token re-opens a socket the client had given up on.
   *
   * The other trigger `WSClient.reconnect()` was missing. A 4001 close is the
   * one the client refuses to retry — the token was refused, and retrying a
   * refused token is a loop, so `shouldReconnectAfterClose` says no and
   * `WebSocketContext.test.tsx` pins that it stays no. `api/client.ts` then
   * refreshes the same token on the next 401 and every REST call heals; this
   * socket stayed `"failed"` until a reload (FL-04). `setAccessToken` is the
   * one write both the login page and `rotateRefreshToken` go through, so
   * that write is the signal.
   *
   * Same argument as above for the absence of a status guard: `connect()`
   * returns early over an OPEN or CONNECTING socket, so a refresh landing on a
   * healthy link — which is every refresh on a healthy session, once per
   * thirty minutes — opens nothing and closes nothing. Counted rather than
   * assumed, in `WebSocketContext.tokenRefresh.test.tsx`. Empty deps and
   * `clientRef` at call time, for the reasons the resume subscription gives.
   */
  useEffect(() => onAccessTokenChanged(() => clientRef.current?.reconnect()), []);

  const send = useCallback((data: WSMessage) => {
    clientRef.current?.send(data);
  }, []);

  const reconnect = useCallback(() => {
    clientRef.current?.disconnect();
    clientRef.current?.connect();
  }, []);

  const subscribe = useCallback((listener: RealtimeListener) => {
    listenersRef.current.add(listener);
    return () => {
      listenersRef.current.delete(listener);
    };
  }, []);

  const value = useMemo(
    () => ({
      status,
      isConnected: status === "connected",
      send,
      reconnect,
      subscribe,
    }),
    [status, send, reconnect, subscribe]
  );

  return <WebSocketContext.Provider value={value}>{children}</WebSocketContext.Provider>;
}

// ── Hook ─────────────────────────────────────────────────────────────

export function useWebSocket() {
  return useContext(WebSocketContext);
}
