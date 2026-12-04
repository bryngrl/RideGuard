import { useFocusEffect } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppState } from "react-native";

import { useAuthStore } from "@/modules/auth/store/auth.store";

import { ALERTS_PAGE_SIZE } from "../constants";
import { getSavedAlerts } from "../services/alerts.api";
import { alertTimeValue } from "../services/alerts.mapper";
import { useAlertsStore } from "../store/alerts.store";
import type { AlertFields } from "../types/alert.types";

// The backend filters archive state before pagination. "unread" filters the
// fetched active alerts locally, not through a separate backend status.
export type AlertListStatus = "active" | "archived";

// Fallback only: the global Ably subscription in shared/hooks/use-ably.ts
// delivers new alerts, and the screen already refreshes on focus and on
// foreground. This timer exists for the case where realtime never connects, so
// it is deliberately slow — every tick costs one read per row (`limit + 1`).
const VISIBLE_REFRESH_MS = 300_000;

/** True when an entity belongs in the selected view. */
function matchesStatus(alert: AlertFields, status: AlertListStatus): boolean {
  if (alert.isFalseAlarm) return false;
  return status === "archived" ? alert.isArchived : !alert.isArchived;
}

/**
 * Owns one view's list: it pages through saved alerts, keeps its own
 * pagination cursor and ordered membership, and
 * refreshes on focus, on foreground, on a slow fallback timer while visible,
 * and whenever the auto-archive preference changes. Membership uses the
 * returned isArchived field, so an alert that moves lists drops out on
 * refresh; a brand-new realtime alert is still shown immediately on the active
 * list.
 *
 * The store holds alert *entities* (so seen/false-alarm/archive updates reflect
 * live); this hook holds the ordered IDs for its status.
 */
export function useAlertsList(status: AlertListStatus, enabled = true) {
  const user = useAuthStore((state) => state.user);
  const alerts = useAlertsStore((state) => state.alerts);
  const mergeAlerts = useAlertsStore((state) => state.mergeAlerts);
  const listRefreshNonce = useAlertsStore((state) => state.listRefreshNonce);

  // IDs matching this view, in page order.
  const [ids, setIds] = useState<string[]>([]);
  const [cachedIds, setCachedIds] = useState<Set<string>>(new Set());
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadedStatuses, setLoadedStatuses] = useState<Set<AlertListStatus>>(new Set());

  const cursorRef = useRef<string | null>(null);
  const cursorStatusRef = useRef(status);
  const hasMoreRef = useRef(true);
  const isFetchingRef = useRef(false);
  const fetchingStatusRef = useRef<AlertListStatus | null>(null);
  const requestIdRef = useRef(0);
  const currentStatusRef = useRef(status);
  currentStatusRef.current = status;
  const currentUserRef = useRef(user);
  currentUserRef.current = user;
  const currentAlertsRef = useRef(alerts);
  currentAlertsRef.current = alerts;

  useEffect(() => () => {
    // Home also consumes this hook: a request may outlive a tab or account.
    requestIdRef.current += 1;
    isFetchingRef.current = false;
    fetchingStatusRef.current = null;
  }, [user]);

  // Invalidate a pending live response when a development preview is selected.
  useEffect(() => {
    if (enabled) return;
    requestIdRef.current += 1;
    isFetchingRef.current = false;
    fetchingStatusRef.current = null;
    setIsRefreshing(false);
    setIsLoadingMore(false);
  }, [enabled]);

  const fetchPage = useCallback(
    async (mode: "reset" | "more") => {
      if (!enabled || !user || (isFetchingRef.current && fetchingStatusRef.current === status)) return;
      if (mode === "more" && cursorStatusRef.current !== status) return;
      if (mode === "more" && (!hasMoreRef.current || !cursorRef.current)) return;

      const requestId = ++requestIdRef.current;
      isFetchingRef.current = true;
      fetchingStatusRef.current = status;
      setError(null);
      setIsRefreshing(mode === "reset");
      setIsLoadingMore(mode === "more");
      const cachedBeforeRefresh = new Set(
        currentAlertsRef.current.map((alert) => alert.alertId).filter((id): id is string => typeof id === "string"),
      );
      try {
        const token = await user.getIdToken();
        if (requestIdRef.current !== requestId || currentUserRef.current?.uid !== user.uid) return;
        const cursor = mode === "more" ? cursorRef.current : null;
        // One request per refresh or explicit older-page action. The server
        // selects archive state before applying the page limit.
        const page = await getSavedAlerts(token, {
          limit: ALERTS_PAGE_SIZE,
          cursor: cursor ?? undefined,
          status,
        });
        if (!enabled || requestIdRef.current !== requestId || currentStatusRef.current !== status || currentUserRef.current?.uid !== user.uid) return;

        mergeAlerts(page.alerts);
        const pageIds = page.alerts
          .filter((alert) => matchesStatus(alert, status))
          .map((alert) => alert.alertId)
          .filter((id): id is string => typeof id === "string");
        const nextCursor = page.nextCursor === cursor ? null : page.nextCursor;

        setIds((previous) =>
          mode === "reset"
            ? pageIds
            : [...previous, ...pageIds.filter((id) => !previous.includes(id))],
        );
        if (mode === "reset") setCachedIds(cachedBeforeRefresh);

        cursorStatusRef.current = status;
        cursorRef.current = nextCursor;
        hasMoreRef.current = nextCursor !== null;
      } catch (error) {
        if (requestIdRef.current === requestId) setError("Couldn't load alerts.");
        console.info(`[Alerts] ${status} alerts unavailable; retry on refresh.`);
      } finally {
        if (requestIdRef.current === requestId) {
          isFetchingRef.current = false;
          fetchingStatusRef.current = null;
          if (mode === "reset") setIsRefreshing(false);
          else setIsLoadingMore(false);
          if (mode === "reset") {
            setLoadedStatuses((previous) => {
              if (previous.has(status)) return previous;
              const next = new Set(previous);
              next.add(status);
              return next;
            });
          }
        }
      }
    },
    [enabled, user, status, mergeAlerts],
  );

  const refresh = useCallback(() => {
    void fetchPage("reset");
  }, [fetchPage]);

  const loadMore = useCallback(() => {
    void fetchPage("more");
  }, [fetchPage]);

  // Preference changes use this same path, avoiding a second mount effect.
  // Focus + foreground + periodic refresh, all bounded to "while this screen is
  // visible": the interval and AppState listener are set up on focus and torn
  // down on blur.
  useFocusEffect(
    useCallback(() => {
      if (!enabled || !user) return;
      let interval: ReturnType<typeof setInterval> | undefined;
      let appState = AppState.currentState;
      const stop = () => clearInterval(interval);
      const start = () => {
        stop();
        refresh();
        interval = setInterval(refresh, VISIBLE_REFRESH_MS);
      };
      if (appState === "active") start();
      const subscription = AppState.addEventListener("change", (state) => {
        if (state === appState) return;
        appState = state;
        if (state === "active") start();
        else stop();
      });

      return () => {
        stop();
        subscription.remove();
      };
    }, [enabled, user, refresh, listRefreshNonce]),
  );

  // Resolve membership IDs to entities, keep only those still matching this
  // status, and (for the active list) fold in realtime alerts not yet paged in.
  const visibleAlerts = useMemo(() => {
    const byId = new Map(
      alerts
        .filter((alert) => typeof alert.alertId === "string")
        .map((alert) => [alert.alertId as string, alert]),
    );

    const seen = new Set<string>();
    const resolved: AlertFields[] = [];

    for (const id of ids) {
      const alert = byId.get(id);
      if (alert && matchesStatus(alert, status) && !seen.has(id)) {
        resolved.push(alert);
        seen.add(id);
      }
    }

    if (status === "active") {
      // Only fold in alerts received since the last refresh began. Older cached
      // rows absent from a filtered page may have been archived on the server;
      // they must not be restored to the active list from stale store fields.
      for (const alert of alerts) {
        const id = alert.alertId;
        if (id && !seen.has(id) && !cachedIds.has(id) && matchesStatus(alert, status)) {
          resolved.push(alert);
          seen.add(id);
        }
      }
    }

    return resolved.sort(
      (a, b) => alertTimeValue(b.timeStamp) - alertTimeValue(a.timeStamp),
    );
  }, [alerts, ids, cachedIds, status]);

  return {
    visibleAlerts,
    isRefreshing,
    isLoadingMore,
    error,
    isInitialLoading: enabled && Boolean(user) && !loadedStatuses.has(status),
    hasMore: cursorStatusRef.current === status && hasMoreRef.current && cursorRef.current !== null,
    refresh,
    loadMore,
  };
}
