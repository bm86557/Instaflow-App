import { useState, useEffect, useCallback, useRef } from 'react';
import { auth } from '../lib/firebase';
import {
  BrandVoiceConfig,
  EngagementInboxResponse,
  ReplyChannelMode
} from '../types/engagementTypes';
import {
  fetchEngagementInbox,
  sendEngagementReply,
  toggleCommentHidden,
  deleteEngagementComment,
  toggleCommentResolved,
  saveBrandVoice
} from '../services/engagementService';

const POLL_INTERVAL_MS = 15_000;

// Module-level SWR cache keyed by Firebase UID (instant render on tab revisit)
const inboxCache = new Map<string, EngagementInboxResponse>();

export function clearEngagementInboxCache() {
  inboxCache.clear();
}

export function useEngagementInbox() {
  const uid = auth.currentUser?.uid || 'anonymous';
  const cached = inboxCache.get(uid) || null;

  const [data, setData] = useState<EngagementInboxResponse | null>(cached);
  const [isInitialLoading, setIsInitialLoading] = useState<boolean>(!cached);
  const [isSyncing, setIsSyncing] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const fingerprintRef = useRef<string | null>(cached?.fingerprint || null);
  const hasDataRef = useRef<boolean>(Boolean(cached));
  const abortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef<boolean>(true);

  const sync = useCallback(async (showSyncIndicator = false) => {
    const currentUid = auth.currentUser?.uid;
    if (!currentUid) return;

    if (abortRef.current) abortRef.current.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    if (showSyncIndicator) setIsSyncing(true);

    try {
      const next = await fetchEngagementInbox(controller.signal);
      if (!mountedRef.current) return;

      inboxCache.set(currentUid, next);
      setError(null);

      if (showSyncIndicator || fingerprintRef.current !== next.fingerprint || !hasDataRef.current) {
        fingerprintRef.current = next.fingerprint;
        hasDataRef.current = true;
        setData(next);
      }
    } catch (err: any) {
      if (err?.name === 'AbortError' || !mountedRef.current) return;
      if (!inboxCache.has(currentUid)) {
        setError(err.message || 'Failed to load engagement inbox');
      }
    } finally {
      if (mountedRef.current) {
        setIsInitialLoading(false);
        setIsSyncing(false);
      }
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    sync(false);

    const intervalId = window.setInterval(() => {
      if (document.visibilityState === 'visible') sync(false);
    }, POLL_INTERVAL_MS);

    const onVisible = () => {
      if (document.visibilityState === 'visible') sync(false);
    };

    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);

    return () => {
      mountedRef.current = false;
      window.clearInterval(intervalId);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
      if (abortRef.current) abortRef.current.abort();
    };
  }, [sync]);

  const refresh = useCallback(async () => {
    await sync(true);
  }, [sync]);

  const replyToComment = useCallback(
    async (params: {
      commentId: string;
      mediaId: string;
      commenterUsername: string;
      originalComment: string;
      message: string;
      mode: ReplyChannelMode;
    }) => {
      const result = await sendEngagementReply(params);
      const currentUid = auth.currentUser?.uid;

      setData((prev) => {
        if (!prev) return prev;
        const ownerUsername = prev.account.username || 'you';
        const updated: EngagementInboxResponse = {
          ...prev,
          items: prev.items.map((item) => {
            if (item.id !== params.commentId) return item;
            const nextReplies =
              params.mode === 'dm'
                ? item.replies
                : [
                    ...item.replies,
                    {
                      id: result.replyId || `local_${Date.now()}`,
                      username: ownerUsername,
                      text: params.message,
                      timestamp: new Date().toISOString()
                    }
                  ];
            return {
              ...item,
              status: item.status === 'auto_replied' ? 'auto_replied' : 'replied',
              dmSent: item.dmSent || Boolean(result.dmSent),
              replies: nextReplies
            };
          })
        };
        if (currentUid) inboxCache.set(currentUid, updated);
        return updated;
      });

      return result;
    },
    []
  );

  const toggleHide = useCallback(async (commentId: string, nextHide: boolean) => {
    const currentUid = auth.currentUser?.uid;
    const snapshot = (currentUid ? inboxCache.get(currentUid) : null)?.items.find((i) => i.id === commentId);
    await toggleCommentHidden(commentId, nextHide, nextHide ? snapshot : undefined);
    setData((prev) => {
      if (!prev) return prev;
      const updated: EngagementInboxResponse = {
        ...prev,
        items: prev.items.map((item) =>
          item.id === commentId ? { ...item, hidden: nextHide } : item
        )
      };
      if (currentUid) inboxCache.set(currentUid, updated);
      return updated;
    });
  }, []);

  const deleteComment = useCallback(async (commentId: string, parentCommentId?: string) => {
    await deleteEngagementComment(commentId);
    const currentUid = auth.currentUser?.uid;
    setData((prev) => {
      if (!prev) return prev;
      const updated: EngagementInboxResponse = {
        ...prev,
        items: parentCommentId
          ? prev.items.map((item) =>
              item.id === parentCommentId
                ? { ...item, replies: item.replies.filter((r) => r.id !== commentId) }
                : item
            )
          : prev.items.filter((item) => item.id !== commentId)
      };
      if (currentUid) inboxCache.set(currentUid, updated);
      return updated;
    });
  }, []);

  const toggleResolve = useCallback(async (commentId: string, nextResolved: boolean) => {
    const currentUid = auth.currentUser?.uid;
    let prevSnapshot: EngagementInboxResponse | null = null;

    setData((prev) => {
      if (!prev) return prev;
      prevSnapshot = prev;
      const updated: EngagementInboxResponse = {
        ...prev,
        items: prev.items.map((item) =>
          item.id === commentId ? { ...item, resolved: nextResolved } : item
        )
      };
      if (currentUid) inboxCache.set(currentUid, updated);
      return updated;
    });

    try {
      await toggleCommentResolved(commentId, nextResolved);
    } catch (err) {
      if (prevSnapshot && mountedRef.current) {
        if (currentUid) inboxCache.set(currentUid, prevSnapshot);
        setData(prevSnapshot);
      }
      throw err;
    }
  }, []);

  const updateBrandVoice = useCallback(async (voice: BrandVoiceConfig) => {
    const res = await saveBrandVoice(voice);
    const currentUid = auth.currentUser?.uid;
    setData((prev) => {
      if (!prev) return prev;
      const updated: EngagementInboxResponse = { ...prev, brandVoice: res.brandVoice };
      if (currentUid) inboxCache.set(currentUid, updated);
      return updated;
    });
    return res.brandVoice;
  }, []);

  return {
    data,
    isInitialLoading,
    isSyncing,
    error,
    refresh,
    replyToComment,
    toggleHide,
    deleteComment,
    toggleResolve,
    updateBrandVoice
  };
}
