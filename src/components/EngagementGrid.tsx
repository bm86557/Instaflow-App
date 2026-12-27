import React, { useState, useMemo, useCallback, useEffect } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import {
  MessageCircle,
  Send,
  Check,
  CheckCircle2,
  Sparkles,
  RefreshCw,
  Search,
  Instagram,
  EyeOff,
  Eye,
  Trash2,
  Mail,
  ExternalLink,
  Sliders,
  AlertCircle,
  Inbox,
  X
} from 'lucide-react';
import { cn } from '../lib/utils';
import { useEngagementInbox } from '../hooks/useEngagementInbox';
import { fetchAiReplySuggestions } from '../services/engagementService';
import {
  AiSuggestionOption,
  BrandVoiceConfig,
  CommentIntent,
  EngagementComment,
  EngagementFilter,
  ReplyChannelMode,
  ReplyTone
} from '../types/engagementTypes';

const INTENT_BADGES: Record<CommentIntent, { label: string; className: string }> = {
  lead: { label: 'Lead / Inquiry', className: 'bg-amber-500/15 text-amber-300 border-amber-500/30' },
  question: { label: 'Question', className: 'bg-cyan-500/15 text-cyan-300 border-cyan-500/30' },
  support: { label: 'Support', className: 'bg-rose-500/15 text-rose-300 border-rose-500/30' },
  positive: { label: 'Positive', className: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30' },
  general: { label: 'Audience', className: 'bg-white/10 text-white/60 border-white/10' }
};

const TONE_OPTIONS: Array<{ id: ReplyTone; label: string }> = [
  { id: 'friendly', label: 'Friendly' },
  { id: 'professional', label: 'Professional' },
  { id: 'sales', label: 'Sales / CTA' },
  { id: 'supportive', label: 'Supportive' }
];

const FILTER_TABS: Array<{ id: EngagementFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'unreplied', label: 'Unreplied' },
  { id: 'priority', label: 'Leads & Questions' },
  { id: 'replied', label: 'Replied' },
  { id: 'auto_replied', label: 'Auto-Replied' },
  { id: 'resolved', label: 'Resolved' },
  { id: 'hidden', label: 'Hidden' }
];

function formatRelativeTime(iso: string, nowMs: number): string {
  const ts = new Date(iso).getTime();
  if (!Number.isFinite(ts) || ts <= 0) return 'Recently';
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 45) return 'Just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  if (diffDays === 1) return 'Yesterday';
  if (diffDays < 7) return `${diffDays}d ago`;
  return new Date(ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

interface EngagementCommentCardProps {
  comment: EngagementComment;
  brandVoice: BrandVoiceConfig;
  nowMs: number;
  onReply: (params: {
    commentId: string;
    mediaId: string;
    commenterUsername: string;
    originalComment: string;
    message: string;
    mode: ReplyChannelMode;
  }) => Promise<any>;
  onToggleHide: (commentId: string, hide: boolean) => Promise<void>;
  onDelete: (commentId: string, parentCommentId?: string) => Promise<void>;
  onToggleResolve: (commentId: string, resolved: boolean) => Promise<void>;
  onFeedback: (type: 'success' | 'error', message: string) => void;
}

const EngagementCommentCard = React.memo(function EngagementCommentCard({
  comment,
  brandVoice,
  nowMs,
  onReply,
  onToggleHide,
  onDelete,
  onToggleResolve,
  onFeedback
}: EngagementCommentCardProps) {
  const [composerOpen, setComposerOpen] = useState(false);
  const [replyText, setReplyText] = useState('');
  const [channelMode, setChannelMode] = useState<ReplyChannelMode>('comment');
  const [tone, setTone] = useState<ReplyTone>(brandVoice.defaultTone || 'friendly');
  const [suggestions, setSuggestions] = useState<AiSuggestionOption[]>([]);
  const [aiProvider, setAiProvider] = useState<string | null>(null);
  const [aiFallbackReason, setAiFallbackReason] = useState<string | null>(null);
  const [isGenerating, setIsGenerating] = useState(false);
  const [isSending, setIsSending] = useState(false);
  const [isModerating, setIsModerating] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deletingReplyId, setDeletingReplyId] = useState<string | null>(null);

  useEffect(() => {
    setTone(brandVoice.defaultTone || 'friendly');
  }, [brandVoice.defaultTone]);

  const intentBadge = INTENT_BADGES[comment.intent] || INTENT_BADGES.general;

  const handleGenerateAi = async () => {
    setIsGenerating(true);
    try {
      const res = await fetchAiReplySuggestions({
        commentText: comment.text,
        commenterUsername: comment.username,
        postCaption: comment.postCaption,
        tone,
        brandContext: brandVoice.brandDescription,
        businessName: brandVoice.businessName,
        mode: channelMode
      });
      setSuggestions(res.suggestions || []);
      setAiProvider(res.provider || null);
      setAiFallbackReason(res.fallbackReason || null);
      if (res.suggestions?.[0]?.text) {
        setReplyText(res.suggestions[0].text);
      }
    } catch (err: any) {
      onFeedback('error', err.message || 'Failed to generate AI suggestions');
    } finally {
      setIsGenerating(false);
    }
  };

  const handleSend = async () => {
    if (!replyText.trim() || isSending) return;
    setIsSending(true);
    try {
      const res = await onReply({
        commentId: comment.id,
        mediaId: comment.mediaId,
        commenterUsername: comment.username,
        originalComment: comment.text,
        message: replyText.trim(),
        mode: channelMode
      });
      setReplyText('');
      setSuggestions([]);
      setComposerOpen(false);
      if (res?.dmError) {
        onFeedback('success', `Comment reply sent, but DM could not be delivered: ${res.dmError}`);
      } else {
        const label =
          channelMode === 'dm'
            ? 'Private DM sent'
            : channelMode === 'both'
            ? 'Public reply + Private DM sent'
            : 'Public reply posted';
        onFeedback('success', `${label} to @${comment.username}`);
      }
    } catch (err: any) {
      onFeedback('error', err.message || 'Instagram rejected the reply');
    } finally {
      setIsSending(false);
    }
  };

  const handleHideClick = async () => {
    setIsModerating(true);
    try {
      await onToggleHide(comment.id, !comment.hidden);
      onFeedback('success', comment.hidden ? 'Comment unhidden on Instagram' : 'Comment hidden on Instagram');
    } catch (err: any) {
      onFeedback('error', err.message || 'Could not update comment visibility');
    } finally {
      setIsModerating(false);
    }
  };

  const handleDeleteComment = async () => {
    setIsModerating(true);
    try {
      await onDelete(comment.id);
      onFeedback('success', 'Comment permanently deleted from Instagram');
    } catch (err: any) {
      onFeedback('error', err.message || 'Could not delete comment on Instagram');
      setConfirmingDelete(false);
    } finally {
      setIsModerating(false);
    }
  };

  const handleDeleteReply = async (replyId: string) => {
    if (!replyId || replyId.startsWith('local_')) {
      onFeedback('error', 'Refresh the inbox to sync this reply ID before deleting');
      return;
    }
    setDeletingReplyId(replyId);
    try {
      await onDelete(replyId, comment.id);
      onFeedback('success', 'Reply deleted from Instagram');
    } catch (err: any) {
      onFeedback('error', err.message || 'Could not delete reply on Instagram');
    } finally {
      setDeletingReplyId(null);
    }
  };

  const handleResolveClick = async () => {
    try {
      await onToggleResolve(comment.id, !comment.resolved);
    } catch (err: any) {
      onFeedback('error', err.message || 'Could not update resolved status');
    }
  };

  return (
    <motion.div
      layout="position"
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.18 }}
      className={cn(
        'glass rounded-3xl p-5 sm:p-6 shadow-xl border transition-all flex flex-col justify-between gap-4',
        comment.resolved
          ? 'border-white/5 opacity-70'
          : comment.intent === 'lead' && comment.status === 'unreplied'
          ? 'border-amber-500/30 bg-amber-500/[0.03]'
          : 'border-white/10 hover:border-white/20'
      )}
    >
      <div className="space-y-4">
        {/* Post context strip */}
        <div className="flex items-center gap-3 p-2.5 rounded-2xl bg-white/[0.04] border border-white/5">
          {comment.postImageUrl ? (
            <img
              src={comment.postImageUrl}
              alt="Post thumbnail"
              className="w-10 h-10 rounded-xl object-cover flex-shrink-0 bg-white/5"
            />
          ) : (
            <div className="w-10 h-10 rounded-xl bg-white/10 flex items-center justify-center flex-shrink-0">
              <Instagram className="w-4 h-4 text-white/40" />
            </div>
          )}
          <div className="min-w-0 flex-1">
            <p className="text-[11px] text-white/65 truncate">
              {comment.postCaption || 'Instagram Post'}
            </p>
            <p className="text-[10px] text-white/35">Post Context</p>
          </div>
          {comment.postPermalink && (
            <a
              href={comment.postPermalink}
              target="_blank"
              rel="noopener noreferrer"
              className="p-1.5 rounded-lg text-white/35 hover:text-white hover:bg-white/10 transition-colors"
              title="Open post on Instagram"
            >
              <ExternalLink className="w-3.5 h-3.5" />
            </a>
          )}
        </div>

        {/* Commenter Header */}
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-full bg-gradient-to-tr from-indigo-500 via-purple-500 to-pink-500 flex items-center justify-center font-bold text-xs text-white border border-white/20 flex-shrink-0">
              {(comment.username?.[0] || 'U').toUpperCase()}
            </div>
            <div className="min-w-0">
              <p className="font-bold text-sm text-white truncate">@{comment.username}</p>
              <div className="flex items-center gap-1.5 flex-wrap mt-0.5">
                <span className={cn('px-2 py-0.5 rounded-full text-[9px] font-bold uppercase tracking-wider border', intentBadge.className)}>
                  {intentBadge.label}
                </span>
                {comment.hidden && (
                  <span className="px-2 py-0.5 rounded-full text-[9px] font-bold uppercase tracking-wider bg-rose-500/20 text-rose-300 border border-rose-500/30">
                    Hidden
                  </span>
                )}
              </div>
            </div>
          </div>
          <span className="text-[10px] text-white/35 font-bold uppercase tabular-nums whitespace-nowrap">
            {formatRelativeTime(comment.timestamp, nowMs)}
          </span>
        </div>

        {/* Comment Body */}
        <p className="text-white/85 text-sm leading-relaxed break-words">
          {comment.text || '(No text)'}
        </p>

        {/* Status Badges */}
        <div className="flex items-center gap-2 flex-wrap">
          {comment.status === 'auto_replied' && (
            <span className="inline-flex items-center gap-1 text-[10px] text-emerald-300 font-bold uppercase tracking-wider px-2.5 py-1 bg-emerald-500/15 border border-emerald-500/25 rounded-full">
              <Check className="w-3 h-3" /> Auto-Replied
            </span>
          )}
          {comment.status === 'replied' && (
            <span className="inline-flex items-center gap-1 text-[10px] text-indigo-300 font-bold uppercase tracking-wider px-2.5 py-1 bg-indigo-500/15 border border-indigo-500/25 rounded-full">
              <Check className="w-3 h-3" /> Replied
            </span>
          )}
          {comment.dmSent && (
            <span className="inline-flex items-center gap-1 text-[10px] text-pink-300 font-bold uppercase tracking-wider px-2.5 py-1 bg-pink-500/15 border border-pink-500/25 rounded-full">
              <Mail className="w-3 h-3" /> DM Sent
            </span>
          )}
          {comment.resolved && (
            <span className="inline-flex items-center gap-1 text-[10px] text-white/55 font-bold uppercase tracking-wider px-2.5 py-1 bg-white/10 rounded-full">
              <CheckCircle2 className="w-3 h-3" /> Resolved
            </span>
          )}
        </div>

        {/* Existing Thread Replies */}
        {comment.replies.length > 0 && (
          <div className="space-y-2 pl-3 border-l-2 border-indigo-500/30">
            {comment.replies.slice(-2).map((rep) => (
              <div key={rep.id} className="text-xs bg-white/[0.03] rounded-xl p-2.5 group/reply">
                <div className="flex items-center justify-between gap-2 mb-0.5">
                  <span className="font-bold text-indigo-300">@{rep.username}</span>
                  <div className="flex items-center gap-1.5">
                    <span className="text-[9px] text-white/30">{formatRelativeTime(rep.timestamp, nowMs)}</span>
                    <button
                      type="button"
                      onClick={() => handleDeleteReply(rep.id)}
                      disabled={deletingReplyId === rep.id}
                      className="p-1 rounded-md text-white/30 hover:text-rose-400 hover:bg-rose-500/15 transition-colors disabled:opacity-40"
                      title="Delete this reply on Instagram"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                </div>
                <p className="text-white/70 break-words">{rep.text}</p>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Action Bar + Inline AI Composer */}
      <div className="pt-3 border-t border-white/10 space-y-3">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2">
            <button
              onClick={() => setComposerOpen((v) => !v)}
              className={cn(
                'flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold transition-colors',
                composerOpen
                  ? 'bg-indigo-500 text-white'
                  : 'bg-white/5 hover:bg-indigo-500/20 text-white/75 hover:text-indigo-200'
              )}
            >
              <MessageCircle className="w-3.5 h-3.5" />
              {composerOpen ? 'Close' : 'Reply'}
            </button>
            <button
              onClick={handleHideClick}
              disabled={isModerating}
              className={cn(
                'flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-xs font-semibold transition-colors disabled:opacity-40',
                comment.hidden
                  ? 'bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 border border-amber-500/35'
                  : 'bg-white/5 hover:bg-white/10 text-white/55 hover:text-white'
              )}
              title={comment.hidden ? 'Unhide comment on Instagram' : 'Hide comment on Instagram'}
            >
              {comment.hidden ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
              {comment.hidden ? 'Unhide' : 'Hide'}
            </button>
            {confirmingDelete ? (
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={handleDeleteComment}
                  disabled={isModerating}
                  className="px-2.5 py-1.5 rounded-xl text-xs font-bold bg-rose-600 hover:bg-rose-500 text-white transition-colors disabled:opacity-40"
                >
                  {isModerating ? 'Deleting...' : 'Confirm Delete'}
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmingDelete(false)}
                  disabled={isModerating}
                  className="px-2 py-1.5 rounded-xl text-xs font-semibold bg-white/5 hover:bg-white/10 text-white/60 hover:text-white transition-colors"
                >
                  Cancel
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmingDelete(true)}
                disabled={isModerating}
                className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-xs font-semibold bg-white/5 hover:bg-rose-500/20 text-white/55 hover:text-rose-300 transition-colors disabled:opacity-40"
                title="Delete comment on Instagram"
              >
                <Trash2 className="w-3.5 h-3.5" />
                Delete
              </button>
            )}
          </div>

          <button
            onClick={handleResolveClick}
            className={cn(
              'flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-xs font-semibold transition-colors',
              comment.resolved
                ? 'bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25'
                : 'bg-white/5 text-white/55 hover:text-emerald-300 hover:bg-emerald-500/10'
            )}
          >
            <CheckCircle2 className="w-3.5 h-3.5" />
            {comment.resolved ? 'Reopen' : 'Resolve'}
          </button>
        </div>

        <AnimatePresence>
          {composerOpen && (
            <motion.div
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: 'auto' }}
              exit={{ opacity: 0, height: 0 }}
              className="space-y-3 overflow-hidden pt-2"
            >
              {/* Channel + Tone controls */}
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-1 bg-white/5 p-1 rounded-xl">
                  {(['comment', 'dm', 'both'] as ReplyChannelMode[]).map((m) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => setChannelMode(m)}
                      className={cn(
                        'px-2.5 py-1 rounded-lg text-[10px] font-bold uppercase tracking-wider transition-colors',
                        channelMode === m
                          ? 'bg-indigo-500 text-white'
                          : 'text-white/50 hover:text-white'
                      )}
                    >
                      {m === 'comment' ? 'Public' : m === 'dm' ? 'Private DM' : 'Both'}
                    </button>
                  ))}
                </div>

                <select
                  value={tone}
                  onChange={(e) => setTone(e.target.value as ReplyTone)}
                  className="bg-white/5 border border-white/10 rounded-xl px-2.5 py-1 text-[11px] text-white outline-none"
                >
                  {TONE_OPTIONS.map((t) => (
                    <option key={t.id} value={t.id} className="bg-slate-900">
                      Tone: {t.label}
                    </option>
                  ))}
                </select>
              </div>

              {/* 3 AI Draft Chips */}
              {suggestions.length > 0 && (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[10px] font-bold uppercase tracking-wider text-indigo-300">
                      AI Drafts {aiProvider ? `(${aiProvider})` : ''} — click to insert
                    </span>
                  </div>
                  {aiFallbackReason && (
                    <p className="text-[10px] text-amber-300/80 leading-snug">
                      Live AI fallback: {aiFallbackReason}
                    </p>
                  )}
                  <div className="space-y-1.5">
                    {suggestions.map((sug, idx) => (
                      <button
                        key={idx}
                        type="button"
                        onClick={() => setReplyText(sug.text)}
                        className="w-full text-left p-2.5 rounded-xl bg-indigo-500/10 hover:bg-indigo-500/20 border border-indigo-500/20 transition-colors"
                      >
                        <span className="block text-[9px] font-black uppercase tracking-wider text-indigo-300 mb-0.5">
                          {sug.label}
                        </span>
                        <span className="block text-xs text-white/85 leading-snug">{sug.text}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <textarea
                value={replyText}
                onChange={(e) => setReplyText(e.target.value)}
                placeholder={
                  channelMode === 'dm'
                    ? `Write a private DM to @${comment.username}...`
                    : `Write a reply to @${comment.username}...`
                }
                className="w-full bg-white/5 rounded-xl p-3 text-sm outline-none text-white border border-white/10 resize-none h-24 focus:border-indigo-400/50 transition-colors"
              />

              <div className="flex items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={handleGenerateAi}
                  disabled={isGenerating}
                  className="text-[11px] bg-indigo-500/20 text-indigo-200 hover:bg-indigo-500/30 border border-indigo-500/30 px-3.5 py-2 rounded-xl font-bold flex items-center gap-1.5 transition-colors disabled:opacity-50"
                >
                  <Sparkles className={cn('w-3.5 h-3.5', isGenerating && 'animate-spin')} />
                  {isGenerating ? 'Drafting...' : 'AI Suggest (3 Drafts)'}
                </button>

                <button
                  type="button"
                  onClick={handleSend}
                  disabled={isSending || !replyText.trim()}
                  className="flex items-center gap-1.5 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white px-4 py-2 rounded-xl text-xs font-bold transition-all shadow-lg shadow-indigo-500/20"
                >
                  <Send className="w-3.5 h-3.5" />
                  {isSending ? 'Sending...' : 'Send'}
                </button>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </motion.div>
  );
});

export default function EngagementGrid() {
  const {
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
  } = useEngagementInbox();

  const [activeFilter, setActiveFilter] = useState<EngagementFilter>('all');
  const [selectedPostId, setSelectedPostId] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [showBrandVoice, setShowBrandVoice] = useState(false);
  const [voiceDraft, setVoiceDraft] = useState<BrandVoiceConfig>({
    businessName: '',
    brandDescription: '',
    defaultTone: 'friendly'
  });
  const [savingVoice, setSavingVoice] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    if (data?.brandVoice) {
      setVoiceDraft(data.brandVoice);
    }
  }, [data?.brandVoice]);

  const showFeedback = useCallback((type: 'success' | 'error', message: string) => {
    setFeedback({ type, message });
    window.setTimeout(() => {
      setFeedback((curr) => (curr?.message === message ? null : curr));
    }, 4500);
  }, []);

  const items = data?.items || [];
  const posts = data?.posts || [];
  const brandVoice = data?.brandVoice || voiceDraft;

  // Single-pass memoized counts across all inbox tabs
  const tabCounts = useMemo<Record<EngagementFilter, number>>(() => {
    const counts: Record<EngagementFilter, number> = {
      all: items.length,
      unreplied: 0,
      priority: 0,
      replied: 0,
      auto_replied: 0,
      resolved: 0,
      hidden: 0
    };
    for (const item of items) {
      if (item.hidden) counts.hidden += 1;
      if (item.resolved) counts.resolved += 1;
      if (item.status === 'unreplied' && !item.resolved) counts.unreplied += 1;
      if ((item.intent === 'lead' || item.intent === 'question' || item.intent === 'support') && !item.resolved) {
        counts.priority += 1;
      }
      if (item.status === 'replied') counts.replied += 1;
      if (item.status === 'auto_replied') counts.auto_replied += 1;
    }
    return counts;
  }, [items]);

  // Memoized filtering by tab, post, and search query
  const filteredComments = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return items.filter((item) => {
      if (selectedPostId !== 'all' && item.mediaId !== selectedPostId) return false;
      if (activeFilter === 'unreplied' && (item.status !== 'unreplied' || item.resolved)) return false;
      if (
        activeFilter === 'priority' &&
        (item.resolved || !['lead', 'question', 'support'].includes(item.intent))
      ) {
        return false;
      }
      if (activeFilter === 'replied' && item.status !== 'replied') return false;
      if (activeFilter === 'auto_replied' && item.status !== 'auto_replied') return false;
      if (activeFilter === 'resolved' && !item.resolved) return false;
      if (activeFilter === 'hidden' && !item.hidden) return false;
      if (!q) return true;
      return (
        item.username.toLowerCase().includes(q) ||
        item.text.toLowerCase().includes(q) ||
        item.postCaption.toLowerCase().includes(q)
      );
    });
  }, [items, activeFilter, selectedPostId, searchQuery]);

  const handleSaveBrandVoice = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingVoice(true);
    try {
      await updateBrandVoice(voiceDraft);
      setShowBrandVoice(false);
      showFeedback('success', 'Brand Voice saved for AI Copilot');
    } catch (err: any) {
      showFeedback('error', err.message || 'Failed to save Brand Voice');
    } finally {
      setSavingVoice(false);
    }
  };

  if (isInitialLoading) {
    return (
      <div className="space-y-6 pb-12">
        <header className="space-y-2">
          <h1 className="text-4xl font-bold text-white tracking-tight">Personalized Engagement</h1>
          <p className="text-white/40">Loading live audience comments for your connected Instagram account...</p>
        </header>
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
          {[1, 2, 3].map((n) => (
            <div key={n} className="glass rounded-3xl p-6 h-60 animate-pulse border border-white/5" />
          ))}
        </div>
      </div>
    );
  }

  if (error && !data) {
    return (
      <div className="space-y-6 pb-12">
        <header>
          <h1 className="text-4xl font-bold text-white tracking-tight">Personalized Engagement</h1>
          <p className="text-white/40 mt-1">Directly engage with your audience. Use AI for faster responses.</p>
        </header>
        <div className="p-8 glass-darker rounded-3xl border border-red-500/20 flex items-start gap-4">
          <div className="p-3 bg-red-500/10 rounded-xl text-red-400">
            <AlertCircle className="w-6 h-6" />
          </div>
          <div className="flex-1">
            <h3 className="text-lg font-bold text-white mb-1">Failed to Load Engagement Inbox</h3>
            <p className="text-sm text-white/60 mb-4">{error}</p>
            <button
              onClick={refresh}
              className="px-5 py-2.5 bg-indigo-600 hover:bg-indigo-500 text-white rounded-xl text-sm font-bold transition-colors"
            >
              Retry
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6 pb-16">
      {/* Header */}
      <header className="flex flex-col lg:flex-row lg:items-end justify-between gap-4">
        <div>
          <div className="flex items-center gap-3 flex-wrap">
            <h1 className="text-4xl font-bold text-white tracking-tight">Personalized Engagement</h1>
            {data?.account?.username && (
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-white/10 border border-white/10 text-xs font-bold text-white">
                <Instagram className="w-3.5 h-3.5 text-pink-400" />
                @{data.account.username}
              </span>
            )}
            {data?.account?.authProvider && (
              <span className="px-2.5 py-1 rounded-full bg-indigo-500/15 border border-indigo-500/30 text-[10px] font-bold uppercase tracking-wider text-indigo-300">
                {data.account.authProvider === 'instagram' ? 'Instagram Direct' : 'Facebook Page'}
              </span>
            )}
          </div>
          <p className="text-white/45 text-sm mt-1">
            Unified AI-powered audience inbox — reply publicly, follow up via DM, and moderate in real time.
          </p>
        </div>

        <div className="flex items-center gap-2.5 flex-wrap">
          <button
            onClick={() => setShowBrandVoice((v) => !v)}
            className={cn(
              'flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs font-semibold border transition-colors',
              showBrandVoice
                ? 'bg-indigo-500/20 border-indigo-400/40 text-indigo-200'
                : 'bg-white/5 hover:bg-white/10 border-white/10 text-white'
            )}
          >
            <Sliders className="w-3.5 h-3.5" />
            AI Brand Voice
          </button>
          <button
            onClick={refresh}
            disabled={isSyncing}
            className="flex items-center gap-2 px-3.5 py-2 bg-white/5 hover:bg-white/10 border border-white/10 text-white rounded-xl text-xs font-semibold transition-colors disabled:opacity-50"
          >
            <RefreshCw className={cn('w-3.5 h-3.5', isSyncing && 'animate-spin')} />
            {isSyncing ? 'Syncing...' : 'Refresh'}
          </button>
        </div>
      </header>

      {/* API / Permission Warning Banner (e.g. Instagram Direct comments restricted) */}
      {data?.warning && (
        <div className="p-4 rounded-2xl border bg-amber-500/10 border-amber-500/30 text-amber-200 flex items-start gap-3 text-xs sm:text-sm">
          <AlertCircle className="w-5 h-5 text-amber-400 flex-shrink-0 mt-0.5" />
          <div className="space-y-1">
            <p className="font-semibold text-amber-100">Instagram Comment Sync Notice</p>
            <p className="text-amber-200/85 leading-relaxed">{data.warning}</p>
          </div>
        </div>
      )}

      {/* Glassmorphic Toast Banner */}
      <AnimatePresence>
        {feedback && (
          <motion.div
            initial={{ opacity: 0, y: -8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -8 }}
            className={cn(
              'p-4 rounded-2xl border flex items-center justify-between gap-3 text-sm font-medium',
              feedback.type === 'success'
                ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-200'
                : 'bg-rose-500/15 border-rose-500/30 text-rose-200'
            )}
          >
            <span>{feedback.message}</span>
            <button onClick={() => setFeedback(null)} className="text-white/50 hover:text-white">
              <X className="w-4 h-4" />
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Collapsible Brand Voice Settings */}
      <AnimatePresence>
        {showBrandVoice && (
          <motion.form
            onSubmit={handleSaveBrandVoice}
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0 }}
            className="glass rounded-3xl p-6 border border-indigo-500/30 space-y-4 overflow-hidden"
          >
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-base font-bold text-white flex items-center gap-2">
                  <Sparkles className="w-4 h-4 text-indigo-400" />
                  Enterprise AI Brand Voice
                </h2>
                <p className="text-xs text-white/45 mt-0.5">
                  Saved per connected Instagram account so AI drafts sound like your actual business.
                </p>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label className="block text-[11px] font-bold uppercase tracking-wider text-white/50 mb-1.5">
                  Business / Brand Name
                </label>
                <input
                  type="text"
                  value={voiceDraft.businessName}
                  onChange={(e) => setVoiceDraft((v) => ({ ...v, businessName: e.target.value }))}
                  placeholder="e.g. Acme Studio"
                  className="w-full px-3.5 py-2.5 bg-white/5 border border-white/10 rounded-xl text-sm text-white outline-none focus:border-indigo-400/50"
                />
              </div>
              <div>
                <label className="block text-[11px] font-bold uppercase tracking-wider text-white/50 mb-1.5">
                  Default Reply Tone
                </label>
                <select
                  value={voiceDraft.defaultTone}
                  onChange={(e) => setVoiceDraft((v) => ({ ...v, defaultTone: e.target.value as ReplyTone }))}
                  className="w-full px-3.5 py-2.5 bg-white/5 border border-white/10 rounded-xl text-sm text-white outline-none"
                >
                  {TONE_OPTIONS.map((t) => (
                    <option key={t.id} value={t.id} className="bg-slate-900">
                      {t.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div>
              <label className="block text-[11px] font-bold uppercase tracking-wider text-white/50 mb-1.5">
                Business Context (Products, Pricing Policy, Call-to-Action)
              </label>
              <textarea
                value={voiceDraft.brandDescription}
                onChange={(e) => setVoiceDraft((v) => ({ ...v, brandDescription: e.target.value }))}
                placeholder="e.g. We sell custom sneakers starting at $99 with worldwide shipping. Direct pricing questions to DM or link in bio."
                className="w-full px-3.5 py-2.5 bg-white/5 border border-white/10 rounded-xl text-sm text-white outline-none resize-none h-20 focus:border-indigo-400/50"
              />
            </div>

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowBrandVoice(false)}
                className="px-4 py-2 rounded-xl text-xs font-semibold text-white/60 hover:text-white bg-white/5"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={savingVoice}
                className="px-5 py-2 rounded-xl text-xs font-bold bg-indigo-600 hover:bg-indigo-500 text-white disabled:opacity-50"
              >
                {savingVoice ? 'Saving...' : 'Save Brand Voice'}
              </button>
            </div>
          </motion.form>
        )}
      </AnimatePresence>

      {/* Filters + Post Selector + Search */}
      <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3 p-3 glass rounded-2xl border border-white/10">
        <div className="flex items-center gap-1.5 overflow-x-auto pb-1 xl:pb-0">
          {FILTER_TABS.map((tab) => {
            const active = activeFilter === tab.id;
            return (
              <button
                key={tab.id}
                onClick={() => setActiveFilter(tab.id)}
                className={cn(
                  'px-3 py-1.5 rounded-xl text-xs font-semibold whitespace-nowrap transition-all flex items-center gap-1.5',
                  active
                    ? 'bg-indigo-500 text-white shadow-md shadow-indigo-500/25'
                    : 'text-white/55 hover:text-white hover:bg-white/5'
                )}
              >
                <span>{tab.label}</span>
                <span
                  className={cn(
                    'px-1.5 py-0.5 rounded-md text-[10px] font-bold tabular-nums',
                    active ? 'bg-white/20 text-white' : 'bg-white/5 text-white/40'
                  )}
                >
                  {tabCounts[tab.id]}
                </span>
              </button>
            );
          })}
        </div>

        <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
          <select
            value={selectedPostId}
            onChange={(e) => setSelectedPostId(e.target.value)}
            className="bg-white/5 border border-white/10 rounded-xl px-3 py-1.5 text-xs text-white outline-none max-w-[220px]"
          >
            <option value="all" className="bg-slate-900">
              All Posts ({posts.length})
            </option>
            {posts.map((p) => (
              <option key={p.id} value={p.id} className="bg-slate-900">
                {(p.caption || 'Instagram Post').slice(0, 34)} ({p.commentsCount})
              </option>
            ))}
          </select>

          <div className="relative sm:w-56">
            <Search className="w-3.5 h-3.5 text-white/35 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search @user or comment..."
              className="w-full pl-8 pr-3 py-1.5 bg-white/5 border border-white/10 rounded-xl text-xs text-white placeholder:text-white/30 outline-none focus:border-indigo-400/50"
            />
          </div>
        </div>
      </div>

      {/* Comments Grid */}
      {filteredComments.length === 0 ? (
        <div className="p-12 glass rounded-3xl border border-white/10 text-center space-y-3">
          <div className="w-14 h-14 mx-auto rounded-2xl bg-white/5 flex items-center justify-center text-white/30">
            <Inbox className="w-7 h-7" />
          </div>
          <h3 className="text-lg font-bold text-white">
            {items.length === 0 ? 'No Audience Comments Yet' : 'No Comments Match Your Filters'}
          </h3>
          <p className="text-sm text-white/45 max-w-md mx-auto">
            {items.length === 0
              ? `Live comments from @${data?.account?.username || 'your account'}'s posts will appear here automatically so you can reply with AI or follow up in DM.`
              : 'Try switching the status tab, post filter, or clearing your search query.'}
          </p>
          {items.length > 0 && (
            <button
              onClick={() => {
                setActiveFilter('all');
                setSelectedPostId('all');
                setSearchQuery('');
              }}
              className="mt-2 px-4 py-2 bg-white/10 hover:bg-white/15 text-white rounded-xl text-xs font-semibold transition-colors"
            >
              Reset Filters
            </button>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-6 items-start">
          {filteredComments.map((comment) => (
            <EngagementCommentCard
              key={comment.id}
              comment={comment}
              brandVoice={brandVoice}
              nowMs={nowMs}
              onReply={replyToComment}
              onToggleHide={toggleHide}
              onDelete={deleteComment}
              onToggleResolve={toggleResolve}
              onFeedback={showFeedback}
            />
          ))}
        </div>
      )}
    </div>
  );
}
