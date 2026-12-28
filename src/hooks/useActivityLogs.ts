import { useState, useEffect, useCallback, useRef } from 'react';
import { auth } from '../lib/firebase';
import { ActivityLogResponse } from '../types/notificationTypes';
import { fetchActivityLogs, markActivityLogsRead } from '../services/notificationsService';

const POLL_INTERVAL_MS = 15_000;

// Module-level SWR cache keyed by Firebase UID so tab switches show cached data immediately
const activityCache = new Map<string, ActivityLogResponse>();

export function clearActivityLogsCache() {
  activityCache.clear();
}

interface UseActivityLogsResult {
  data: ActivityLogResponse | null;
  isInitialLoading: boolean;
  isSyncing: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  markAllAsRead: () => Promise<void>;
  markOneAsRead: (id: string) => Promise<void>;
}

export function useActivityLogs(limit = 60): UseActivityLogsResult {
  const uid = auth.currentUser?.uid || 'anonymous';
  const cached = activityCache.get(uid) || null;

  const [data, setData] = useState<ActivityLogResponse | null>(cached);
  const [isInitialLoading, setIsInitialLoading] = useState<boolean>(!cached);
  const [isSyncing, setIsSyncing] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const fingerprintRef = useRef<string | null>(cached?.fingerprint || null);
  const hasDataRef = useRef<boolean>(Boolean(cached));
  const abortControllerRef = useRef<AbortController | null>(null);
  const isMountedRef = useRef<boolean>(true);

  const sync = useCallback(
    async (options: { showSyncIndicator?: boolean } = {}) => {
      const currentUid = auth.currentUser?.uid;
      if (!currentUid) return;

      // Cancel any superseded in-flight request
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
      const controller = new AbortController();
      abortControllerRef.current = controller;

      if (options.showSyncIndicator) {
        setIsSyncing(true);
      }

      try {
        const next = await fetchActivityLogs(limit, controller.signal);
        if (!isMountedRef.current) return;

        // Always update SWR cache
        activityCache.set(currentUid, next);
        setError(null);

        // Skip React state update on background polls if nothing changed; always update on manual refresh
        if (options.showSyncIndicator || fingerprintRef.current !== next.fingerprint || !hasDataRef.current) {
          fingerprintRef.current = next.fingerprint;
          hasDataRef.current = true;
          setData(next);
        }
      } catch (err: any) {
        if (err?.name === 'AbortError' || !isMountedRef.current) return;
        // Only surface blocking error if we have no cached data to show
        if (!activityCache.has(currentUid)) {
          setError(err.message || 'Failed to load activity logs');
        }
      } finally {
        if (isMountedRef.current) {
          setIsInitialLoading(false);
          setIsSyncing(false);
        }
      }
    },
    [limit]
  );

  useEffect(() => {
    isMountedRef.current = true;
    // Initial background sync (shows skeleton only if cache was empty)
    sync({ showSyncIndicator: false });

    const intervalId = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        sync({ showSyncIndicator: false });
      }
    }, POLL_INTERVAL_MS);

    const handleVisibilityOrFocus = () => {
      if (document.visibilityState === 'visible') {
        sync({ showSyncIndicator: false });
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityOrFocus);
    window.addEventListener('focus', handleVisibilityOrFocus);

    return () => {
      isMountedRef.current = false;
      window.clearInterval(intervalId);
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
      window.removeEventListener('focus', handleVisibilityOrFocus);
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
    };
  }, [sync]);

  const refresh = useCallback(async () => {
    await sync({ showSyncIndicator: true });
  }, [sync]);

  const markAllAsRead = useCallback(async () => {
    const currentUid = auth.currentUser?.uid;
    if (!currentUid) return;

    let previousSnapshot: ActivityLogResponse | null = null;
    setData((prev) => {
      if (!prev || prev.unreadCount === 0) return prev;
      previousSnapshot = prev;
      const updated: ActivityLogResponse = {
        ...prev,
        unreadCount: 0,
        fingerprint: `${prev.account.instagramUserId}|0|${prev.items[0]?.id || 'none'}|${prev.items[0]?.timestamp || '0'}|${prev.items.length}`,
        items: prev.items.map((item) => (item.unread ? { ...item, unread: false } : item))
      };
      fingerprintRef.current = updated.fingerprint;
      activityCache.set(currentUid, updated);
      return updated;
    });

    try {
      await markActivityLogsRead({ markAll: true });
    } catch (err) {
      // Roll back optimistic state on error
      if (previousSnapshot && isMountedRef.current) {
        fingerprintRef.current = (previousSnapshot as ActivityLogResponse).fingerprint;
        activityCache.set(currentUid, previousSnapshot);
        setData(previousSnapshot);
      }
    }
  }, []);

  const markOneAsRead = useCallback(async (id: string) => {
    const currentUid = auth.currentUser?.uid;
    if (!currentUid) return;

    let previousSnapshot: ActivityLogResponse | null = null;
    let shouldPersist = false;

    setData((prev) => {
      if (!prev) return prev;
      const target = prev.items.find((item) => item.id === id);
      if (!target || !target.unread) return prev;

      shouldPersist = true;
      previousSnapshot = prev;
      const nextUnreadCount = Math.max(0, prev.unreadCount - 1);
      const updated: ActivityLogResponse = {
        ...prev,
        unreadCount: nextUnreadCount,
        fingerprint: `${prev.account.instagramUserId}|${nextUnreadCount}|${prev.items[0]?.id || 'none'}|${prev.items[0]?.timestamp || '0'}|${prev.items.length}`,
        items: prev.items.map((item) => (item.id === id ? { ...item, unread: false } : item))
      };
      fingerprintRef.current = updated.fingerprint;
      activityCache.set(currentUid, updated);
      return updated;
    });

    if (!shouldPersist) return;

    try {
      await markActivityLogsRead({ ids: [id] });
    } catch (err) {
      if (previousSnapshot && isMountedRef.current) {
        fingerprintRef.current = (previousSnapshot as ActivityLogResponse).fingerprint;
        activityCache.set(currentUid, previousSnapshot);
        setData(previousSnapshot);
      }
    }
  }, []);

  return {
    data,
    isInitialLoading,
    isSyncing,
    error,
    refresh,
    markAllAsRead,
    markOneAsRead
  };
}
