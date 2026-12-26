import React, { useState, useMemo, useCallback, useEffect } from 'react';
import {
  Bell,
  MessageCircle,
  MessageSquare,
  Calendar,
  UserPlus,
  Zap,
  AlertCircle,
  RefreshCw,
  Search,
  Instagram,
  CheckCheck,
  Inbox
} from 'lucide-react';
import { motion } from 'motion/react';
import { cn } from '../lib/utils';
import { useActivityLogs } from '../hooks/useActivityLogs';
import {
  ActivityCategory,
  ActivityFilter,
  ActivityLogEntry
} from '../types/notificationTypes';

const CATEGORY_META: Record<
  ActivityCategory,
  { icon: React.ComponentType<{ className?: string }>; label: string; accent: string }
> = {
  auto_reply: { icon: MessageCircle, label: 'Auto-Reply', accent: 'bg-indigo-500 text-white shadow-indigo-500/20' },
  comment: { icon: MessageSquare, label: 'Comments', accent: 'bg-pink-500 text-white shadow-pink-500/20' },
  scheduler: { icon: Calendar, label: 'Scheduler', accent: 'bg-cyan-500 text-white shadow-cyan-500/20' },
  growth: { icon: UserPlus, label: 'Growth', accent: 'bg-emerald-500 text-white shadow-emerald-500/20' },
  system: { icon: Zap, label: 'Rules', accent: 'bg-violet-500 text-white shadow-violet-500/20' },
  alert: { icon: AlertCircle, label: 'Alerts', accent: 'bg-rose-500 text-white shadow-rose-500/20' }
};

const FILTER_OPTIONS: Array<{ id: ActivityFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'unread', label: 'Unread' },
  { id: 'auto_reply', label: 'Auto-Reply' },
  { id: 'comment', label: 'Comments' },
  { id: 'scheduler', label: 'Scheduler' },
  { id: 'growth', label: 'Growth' },
  { id: 'alert', label: 'Alerts' }
];

function formatRelativeTime(isoTimestamp: string, nowMs: number): string {
  const ts = new Date(isoTimestamp).getTime();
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

function getDateGroupLabel(isoTimestamp: string, nowMs: number): 'Today' | 'Yesterday' | 'Earlier' {
  const d = new Date(isoTimestamp);
  if (Number.isNaN(d.getTime())) return 'Earlier';
  const today = new Date(nowMs);
  const startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
  const startOfYesterday = startOfToday - 24 * 60 * 60 * 1000;
  const itemMs = d.getTime();
  if (itemMs >= startOfToday) return 'Today';
  if (itemMs >= startOfYesterday) return 'Yesterday';
  return 'Earlier';
}

interface ActivityLogRowProps {
  item: ActivityLogEntry;
  nowMs: number;
  onMarkRead: (id: string) => void;
}

const ActivityLogRow = React.memo(function ActivityLogRow({
  item,
  nowMs,
  onMarkRead
}: ActivityLogRowProps) {
  const meta = CATEGORY_META[item.category] || CATEGORY_META.system;
  const Icon = meta.icon;
  const relativeTime = formatRelativeTime(item.timestamp, nowMs);

  return (
    <motion.div
      layout="position"
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.18 }}
      onClick={() => {
        if (item.unread) onMarkRead(item.id);
      }}
      role={item.unread ? 'button' : undefined}
      tabIndex={item.unread ? 0 : undefined}
      onKeyDown={(e) => {
        if (item.unread && (e.key === 'Enter' || e.key === ' ')) {
          e.preventDefault();
          onMarkRead(item.id);
        }
      }}
      className={cn(
        'p-5 sm:p-6 flex gap-4 sm:gap-5 glass rounded-3xl transition-all border border-white/5 group',
        item.unread && 'border-indigo-500/30 bg-indigo-500/5 active-glow cursor-pointer hover:bg-indigo-500/10'
      )}
    >
      <div
        className={cn(
          'p-3.5 sm:p-4 rounded-2xl flex-shrink-0 h-fit shadow-lg',
          item.unread ? meta.accent : 'bg-white/5 text-white/35 shadow-none'
        )}
      >
        <Icon className="w-5 h-5 sm:w-6 sm:h-6" />
      </div>

      <div className="flex-1 min-w-0">
        <div className="flex items-start justify-between gap-3 mb-1.5">
          <div className="flex items-center gap-2 flex-wrap min-w-0">
            <h3 className="text-base sm:text-lg font-bold text-white truncate">{item.title}</h3>
            {item.meta?.keyword && (
              <span className="px-2 py-0.5 rounded-full bg-white/10 text-[10px] font-bold text-white/70">
                #{item.meta.keyword}
              </span>
            )}
            {item.meta?.channel === 'DM' && (
              <span className="px-2 py-0.5 rounded-full bg-pink-500/15 text-[10px] font-bold text-pink-300 uppercase">
                DM
              </span>
            )}
          </div>
          <span className="text-[10px] font-black uppercase text-white/35 tracking-tight tabular-nums whitespace-nowrap flex-shrink-0">
            {relativeTime}
          </span>
        </div>

        <p className="text-sm text-white/60 leading-relaxed break-words">{item.detail}</p>

        {item.unread && (
          <div className="mt-3.5 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <div className="w-1.5 h-1.5 rounded-full bg-indigo-400 animate-pulse" />
              <span className="text-[10px] font-bold text-indigo-300 uppercase tracking-widest">
                New Sync
              </span>
            </div>
            <span className="text-[10px] font-semibold text-white/30 group-hover:text-indigo-300 transition-colors">
              Click to mark read
            </span>
          </div>
        )}
      </div>
    </motion.div>
  );
});

export default function NotificationsCenter() {
  const {
    data,
    isInitialLoading,
    isSyncing,
    error,
    refresh,
    markAllAsRead,
    markOneAsRead
  } = useActivityLogs(60);

  const [activeFilter, setActiveFilter] = useState<ActivityFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  // Lightweight 30s ticker to keep relative timestamps ("2m ago") accurate without refetching
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  const items = data?.items || [];

  // Single-pass memoized counts for every filter tab
  const filterCounts = useMemo<Record<ActivityFilter, number>>(() => {
    const counts: Record<ActivityFilter, number> = {
      all: items.length,
      unread: 0,
      auto_reply: 0,
      comment: 0,
      scheduler: 0,
      growth: 0,
      system: 0,
      alert: 0
    };
    for (const item of items) {
      if (item.unread) counts.unread += 1;
      counts[item.category] = (counts[item.category] || 0) + 1;
    }
    return counts;
  }, [items]);

  // Memoized filtering by category & search query
  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return items.filter((item) => {
      if (activeFilter === 'unread' && !item.unread) return false;
      if (activeFilter !== 'all' && activeFilter !== 'unread' && item.category !== activeFilter) {
        return false;
      }
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        item.detail.toLowerCase().includes(q) ||
        (item.actor && item.actor.toLowerCase().includes(q)) ||
        (item.meta?.keyword && item.meta.keyword.toLowerCase().includes(q))
      );
    });
  }, [items, activeFilter, searchQuery]);

  // Memoized date grouping (Today / Yesterday / Earlier)
  const groupedSections = useMemo(() => {
    const buckets: Record<'Today' | 'Yesterday' | 'Earlier', ActivityLogEntry[]> = {
      Today: [],
      Yesterday: [],
      Earlier: []
    };
    for (const item of filteredItems) {
      const label = getDateGroupLabel(item.timestamp, nowMs);
      buckets[label].push(item);
    }
    return (['Today', 'Yesterday', 'Earlier'] as const)
      .filter((label) => buckets[label].length > 0)
      .map((label) => ({ label, entries: buckets[label] }));
  }, [filteredItems, nowMs]);

  const handleFilterChange = useCallback((filter: ActivityFilter) => {
    setActiveFilter(filter);
  }, []);

  const handleRefresh = useCallback(() => {
    refresh();
  }, [refresh]);

  const handleMarkAllRead = useCallback(() => {
    markAllAsRead();
  }, [markAllAsRead]);

  const handleMarkOneRead = useCallback(
    (id: string) => {
      markOneAsRead(id);
    },
    [markOneAsRead]
  );

  // Cold-load skeleton (never flashes on tab revisit thanks to SWR cache)
  if (isInitialLoading) {
    return (
      <div className="max-w-4xl mx-auto space-y-6 pb-12">
        <header className="space-y-2">
          <h1 className="text-4xl font-bold text-white tracking-tight">Activity Log</h1>
          <p className="text-white/40">Syncing live activity for your connected Instagram account...</p>
        </header>
        <div className="space-y-4">
          {[1, 2, 3, 4].map((n) => (
            <div key={n} className="p-6 glass rounded-3xl border border-white/5 animate-pulse flex gap-5">
              <div className="w-14 h-14 rounded-2xl bg-white/10 flex-shrink-0" />
              <div className="flex-1 space-y-3">
                <div className="h-5 w-48 bg-white/10 rounded" />
                <div className="h-4 w-3/4 bg-white/10 rounded" />
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (error && !data) {
    return (
      <div className="max-w-4xl mx-auto space-y-8 pb-12">
        <header>
          <h1 className="text-4xl font-bold text-white tracking-tight">Activity Log</h1>
          <p className="text-white/40 mt-1">Real-time pulses from your automation fleet.</p>
        </header>
        <div className="p-8 glass-darker rounded-3xl border border-red-500/20 flex items-start gap-4">
          <div className="p-3 bg-red-500/10 rounded-xl text-red-400">
            <AlertCircle className="w-6 h-6" />
          </div>
          <div className="flex-1">
            <h3 className="text-lg font-bold text-white mb-1">Unable to Load Activity Log</h3>
            <p className="text-sm text-white/60 mb-4">{error}</p>
            <button
              onClick={handleRefresh}
              className="px-5 py-2.5 bg-indigo-600 hover:bg-indigo-500 text-white rounded-xl text-sm font-bold transition-colors"
            >
              Retry
            </button>
          </div>
        </div>
      </div>
    );
  }

  const unreadCount = data?.unreadCount || 0;

  return (
    <div className="max-w-4xl mx-auto space-y-6 pb-14">
      {/* Header */}
      <header className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <div className="flex items-center gap-3 flex-wrap">
            <h1 className="text-4xl font-bold text-white tracking-tight">Activity Log</h1>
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
          <div className="flex items-center gap-2.5 mt-1.5 text-xs text-white/45">
            <span className="inline-flex items-center gap-1.5">
              <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
              Real-time sync active
            </span>
            {data?.syncedAt && (
              <>
                <span>•</span>
                <span>Updated {formatRelativeTime(data.syncedAt, nowMs)}</span>
              </>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            onClick={handleRefresh}
            disabled={isSyncing}
            className="flex items-center gap-2 px-3.5 py-2 bg-white/5 hover:bg-white/10 border border-white/10 text-white rounded-xl text-xs font-semibold transition-colors disabled:opacity-50"
          >
            <RefreshCw className={cn('w-3.5 h-3.5', isSyncing && 'animate-spin')} />
            {isSyncing ? 'Syncing...' : 'Refresh'}
          </button>
          <button
            onClick={handleMarkAllRead}
            disabled={unreadCount === 0}
            className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-bold uppercase tracking-wider text-indigo-300 hover:text-white bg-indigo-500/10 hover:bg-indigo-500/20 border border-indigo-500/25 transition-colors disabled:opacity-35 disabled:cursor-not-allowed"
          >
            <CheckCheck className="w-3.5 h-3.5" />
            Mark all as read{unreadCount > 0 ? ` (${unreadCount})` : ''}
          </button>
        </div>
      </header>

      {/* Filter Pills + Search */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 p-3 glass rounded-2xl border border-white/10">
        <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar sm:flex-wrap sm:overflow-visible min-w-0">
          {FILTER_OPTIONS.map((opt) => {
            const count = filterCounts[opt.id] || 0;
            const active = activeFilter === opt.id;
            return (
              <button
                key={opt.id}
                onClick={() => handleFilterChange(opt.id)}
                className={cn(
                  'px-2.5 py-1.5 rounded-xl text-xs font-semibold whitespace-nowrap flex-shrink-0 transition-all flex items-center gap-1.5',
                  active
                    ? 'bg-indigo-500 text-white shadow-md shadow-indigo-500/25'
                    : 'text-white/55 hover:text-white hover:bg-white/5'
                )}
              >
                <span>{opt.label}</span>
                <span
                  className={cn(
                    'px-1.5 py-0.5 rounded-md text-[10px] font-bold tabular-nums',
                    active ? 'bg-white/20 text-white' : 'bg-white/5 text-white/40'
                  )}
                >
                  {count}
                </span>
              </button>
            );
          })}
        </div>

        <div className="relative w-full lg:w-52 flex-shrink-0">
          <Search className="w-3.5 h-3.5 text-white/35 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Filter logs or @user..."
            className="w-full pl-8 pr-3 py-1.5 bg-white/5 border border-white/10 rounded-xl text-xs text-white placeholder:text-white/30 outline-none focus:border-indigo-400/50 transition-colors"
          />
        </div>
      </div>

      {/* Grouped Activity Feed */}
      {groupedSections.length === 0 ? (
        <div className="p-12 glass rounded-3xl border border-white/10 text-center space-y-3">
          <div className="w-14 h-14 mx-auto rounded-2xl bg-white/5 flex items-center justify-center text-white/30">
            {items.length === 0 ? <Bell className="w-7 h-7" /> : <Inbox className="w-7 h-7" />}
          </div>
          <h3 className="text-lg font-bold text-white">
            {items.length === 0 ? 'No Activity Recorded Yet' : 'No Matching Activity'}
          </h3>
          <p className="text-sm text-white/45 max-w-md mx-auto">
            {items.length === 0
              ? `Real-time activity for @${data?.account?.username || 'this account'} will appear here automatically as auto-replies fire, comments arrive, or scheduled posts publish.`
              : 'Try switching the category filter or clearing your search query.'}
          </p>
          {items.length > 0 && (
            <button
              onClick={() => {
                setActiveFilter('all');
                setSearchQuery('');
              }}
              className="mt-2 px-4 py-2 bg-white/10 hover:bg-white/15 text-white rounded-xl text-xs font-semibold transition-colors"
            >
              Reset Filters
            </button>
          )}
        </div>
      ) : (
        <div className="space-y-8">
          {groupedSections.map((section) => (
            <section key={section.label} className="space-y-3.5">
              <div className="flex items-center gap-3 px-1">
                <h2 className="text-[11px] font-black uppercase tracking-widest text-white/35">
                  {section.label}
                </h2>
                <div className="h-px flex-1 bg-white/10" />
              </div>
              <div className="space-y-3.5">
                {section.entries.map((entry) => (
                  <ActivityLogRow
                    key={entry.id}
                    item={entry}
                    nowMs={nowMs}
                    onMarkRead={handleMarkOneRead}
                  />
                ))}
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
