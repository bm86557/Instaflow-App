import React, { useState, useEffect, useMemo, useCallback } from 'react';
import {
  User,
  Sparkles,
  Zap,
  Bell,
  Database,
  Instagram,
  Save,
  Download,
  Unlink,
  Moon,
  Sun,
  CheckCircle2,
  AlertCircle,
  ShieldCheck,
  RefreshCw,
  X
} from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { updateProfile } from 'firebase/auth';
import { auth } from '../lib/firebase';
import { useTheme } from './ThemeProvider';
import { cn } from '../lib/utils';
import {
  SettingsSectionId,
  SettingsUpdatePayload,
  WorkspaceSettingsResponse
} from '../types/settingsTypes';
import {
  fetchWorkspaceSettings,
  saveWorkspaceSettings,
  exportConnectedAccountData
} from '../services/settingsService';

interface SettingsCenterProps {
  onDisconnect?: () => void;
}

const SECTIONS: Array<{ id: SettingsSectionId; label: string; desc: string; icon: React.ComponentType<{ className?: string }> }> = [
  { id: 'account', label: 'Account & Profile', desc: 'Connected IG & owner', icon: User },
  { id: 'ai', label: 'AI & Brand Voice', desc: 'Tone & model engine', icon: Sparkles },
  { id: 'automation', label: 'Automation & Scheduler', desc: 'Default workflows', icon: Zap },
  { id: 'notifications', label: 'Notifications & Theme', desc: 'Alerts & appearance', icon: Bell },
  { id: 'data', label: 'Data & Export', desc: 'Backups & cache', icon: Database }
];

const COMMON_TIMEZONES = [
  'UTC',
  'Asia/Karachi',
  'Asia/Dubai',
  'Asia/Kolkata',
  'Europe/London',
  'Europe/Berlin',
  'America/New_York',
  'America/Chicago',
  'America/Los_Angeles',
  'Asia/Singapore',
  'Australia/Sydney'
];

// Module-level cache keyed by Firebase UID (prevents loading flash on tab switches)
const settingsCache = new Map<string, WorkspaceSettingsResponse>();

function toEditablePayload(res: WorkspaceSettingsResponse): SettingsUpdatePayload {
  const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  return {
    profile: {
      displayName: res.profile.displayName || '',
      timezone: res.profile.timezone && res.profile.timezone !== 'UTC' ? res.profile.timezone : browserTz
    },
    brandVoice: { ...res.brandVoice },
    ai: { ...res.ai },
    automation: { ...res.automation },
    notifications: { ...res.notifications }
  };
}

export default function SettingsCenter({ onDisconnect }: SettingsCenterProps) {
  const { theme, toggleTheme } = useTheme();
  const uid = auth.currentUser?.uid || 'anonymous';
  const cached = settingsCache.get(uid) || null;

  const [serverData, setServerData] = useState<WorkspaceSettingsResponse | null>(cached);
  const [draft, setDraft] = useState<SettingsUpdatePayload | null>(cached ? toEditablePayload(cached) : null);
  const [baselineJson, setBaselineJson] = useState<string>(cached ? JSON.stringify(toEditablePayload(cached)) : '');

  const [activeSection, setActiveSection] = useState<SettingsSectionId>('account');
  const [loading, setLoading] = useState<boolean>(!cached);
  const [saving, setSaving] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [showDisconnectModal, setShowDisconnectModal] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  const showToast = useCallback((type: 'success' | 'error', message: string) => {
    setFeedback({ type, message });
    window.setTimeout(() => {
      setFeedback((curr) => (curr?.message === message ? null : curr));
    }, 4500);
  }, []);

  const loadSettings = useCallback(async (silent = false) => {
    const currentUid = auth.currentUser?.uid;
    if (!currentUid) return;
    try {
      if (!silent && !settingsCache.has(currentUid)) setLoading(true);
      const data = await fetchWorkspaceSettings();
      settingsCache.set(currentUid, data);
      setServerData(data);
      const editable = toEditablePayload(data);
      setDraft(editable);
      setBaselineJson(JSON.stringify(editable));
    } catch (err: any) {
      if (!settingsCache.has(currentUid)) {
        showToast('error', err.message || 'Failed to load settings');
      }
    } finally {
      setLoading(false);
    }
  }, [showToast]);

  useEffect(() => {
    loadSettings(Boolean(cached));
  }, [loadSettings]);

  const hasUnsavedChanges = useMemo(() => {
    if (!draft || !baselineJson) return false;
    return JSON.stringify(draft) !== baselineJson;
  }, [draft, baselineJson]);

  const timezoneOptions = useMemo(() => {
    const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    const set = new Set<string>([browserTz, ...COMMON_TIMEZONES]);
    if (draft?.profile.timezone) set.add(draft.profile.timezone);
    return Array.from(set);
  }, [draft?.profile.timezone]);

  const handleSave = async () => {
    if (!draft || saving) return;
    setSaving(true);
    try {
      await saveWorkspaceSettings(draft);
      if (auth.currentUser && draft.profile.displayName.trim()) {
        await updateProfile(auth.currentUser, { displayName: draft.profile.displayName.trim() }).catch(() => {});
      }
      setBaselineJson(JSON.stringify(draft));
      await loadSettings(true);
      showToast('success', `Settings saved for @${serverData?.account.username || 'your account'}.`);
    } catch (err: any) {
      showToast('error', err.message || 'Failed to save settings');
    } finally {
      setSaving(false);
    }
  };

  const handleExport = async () => {
    setExporting(true);
    try {
      const payload = await exportConnectedAccountData();
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      const slug = (serverData?.account.username || 'account').replace(/[^a-z0-9_-]/gi, '');
      a.download = `instaflow-${slug}-export-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      showToast('success', 'Connected account backup exported (tokens excluded for safety).');
    } catch (err: any) {
      showToast('error', err.message || 'Failed to export data');
    } finally {
      setExporting(false);
    }
  };

  const handleConfirmDisconnect = async () => {
    const user = auth.currentUser;
    if (!user) return;
    setDisconnecting(true);
    try {
      const idToken = await user.getIdToken();
      const res = await fetch('/api/user/disconnect', {
        method: 'POST',
        headers: { Authorization: `Bearer ${idToken}` }
      });
      if (!res.ok) throw new Error('Disconnect request failed');
      settingsCache.delete(user.uid);
      setShowDisconnectModal(false);
      onDisconnect?.();
      window.location.reload();
    } catch (err: any) {
      showToast('error', err.message || 'Failed to disconnect Instagram');
      setDisconnecting(false);
    }
  };

  const handleClearLocalCache = () => {
    settingsCache.clear();
    showToast('success', 'Local workspace cache cleared. Syncing fresh data...');
    loadSettings(false);
  };

  if (loading || !draft || !serverData) {
    return (
      <div className="max-w-5xl mx-auto space-y-6 pb-20">
        <header>
          <h1 className="text-4xl font-bold text-white tracking-tight">Settings</h1>
          <p className="text-white/40 mt-1">Loading workspace & connected account preferences...</p>
        </header>
        <div className="grid grid-cols-1 lg:grid-cols-4 gap-6">
          <div className="h-72 glass rounded-3xl animate-pulse" />
          <div className="lg:col-span-3 h-96 glass rounded-3xl animate-pulse" />
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-5xl mx-auto space-y-6 pb-24">
      {/* Header */}
      <header className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <div className="flex items-center gap-3 flex-wrap">
            <h1 className="text-4xl font-bold text-white tracking-tight">Settings</h1>
            {serverData.account.username && (
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-white/10 border border-white/10 text-xs font-bold text-white">
                <Instagram className="w-3.5 h-3.5 text-pink-400" />
                @{serverData.account.username}
              </span>
            )}
            <span className="px-2.5 py-1 rounded-full bg-indigo-500/15 border border-indigo-500/30 text-[10px] font-bold uppercase tracking-wider text-indigo-300">
              {serverData.account.authProvider === 'instagram' ? 'Instagram Direct' : 'Facebook Page'}
            </span>
          </div>
          <p className="text-white/45 text-sm mt-1">
            Account-scoped preferences — switching Instagram accounts loads each account&apos;s own settings.
          </p>
        </div>

        <button
          onClick={handleSave}
          disabled={!hasUnsavedChanges || saving}
          className={cn(
            'flex items-center gap-2 px-5 py-2.5 rounded-xl text-xs font-bold uppercase tracking-wider transition-all w-fit',
            hasUnsavedChanges
              ? 'bg-indigo-600 hover:bg-indigo-500 text-white shadow-lg shadow-indigo-500/25'
              : 'bg-white/5 text-white/35 border border-white/10 cursor-not-allowed'
          )}
        >
          <Save className="w-4 h-4" />
          {saving ? 'Saving...' : hasUnsavedChanges ? 'Save Changes' : 'All Saved'}
        </button>
      </header>

      {/* Glassmorphic Toast */}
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
            <span className="flex items-center gap-2">
              {feedback.type === 'success' ? <CheckCircle2 className="w-4 h-4" /> : <AlertCircle className="w-4 h-4" />}
              {feedback.message}
            </span>
            <button onClick={() => setFeedback(null)} className="text-white/50 hover:text-white">
              <X className="w-4 h-4" />
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Main Grid: Sub-nav + Content */}
      <div className="grid grid-cols-1 lg:grid-cols-4 gap-6 items-start">
        <nav className="glass rounded-3xl p-3 border border-white/10 space-y-1.5">
          {SECTIONS.map((sec) => {
            const active = activeSection === sec.id;
            return (
              <button
                key={sec.id}
                onClick={() => setActiveSection(sec.id)}
                className={cn(
                  'w-full flex items-center gap-3 px-3.5 py-3 rounded-2xl text-left transition-all',
                  active
                    ? 'bg-indigo-500/20 text-white border border-indigo-400/30'
                    : 'text-white/60 hover:bg-white/5 hover:text-white border border-transparent'
                )}
              >
                <sec.icon className={cn('w-4 h-4 flex-shrink-0', active ? 'text-indigo-300' : 'text-white/40')} />
                <div className="min-w-0">
                  <p className="text-xs font-bold truncate">{sec.label}</p>
                  <p className="text-[10px] text-white/35 truncate">{sec.desc}</p>
                </div>
              </button>
            );
          })}
        </nav>

        <div className="lg:col-span-3 space-y-6">
          {/* 1. Account & Profile */}
          {activeSection === 'account' && (
            <div className="space-y-6">
              <section className="glass rounded-3xl p-7 border border-white/10 space-y-5">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                  <div className="flex items-center gap-4">
                    {serverData.account.profilePictureUrl ? (
                      <img
                        src={serverData.account.profilePictureUrl}
                        alt={serverData.account.username}
                        className="w-14 h-14 rounded-2xl object-cover border border-white/20"
                      />
                    ) : (
                      <div className="w-14 h-14 rounded-2xl bg-gradient-to-tr from-pink-500 to-indigo-500 flex items-center justify-center">
                        <Instagram className="w-7 h-7 text-white" />
                      </div>
                    )}
                    <div>
                      <p className="text-lg font-bold text-white">@{serverData.account.username || 'Not Connected'}</p>
                      <div className="flex items-center gap-2 flex-wrap mt-1">
                        <span className="text-[10px] font-bold uppercase px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300">
                          Connected
                        </span>
                        {serverData.account.tokenEncrypted && (
                          <span className="inline-flex items-center gap-1 text-[10px] font-bold uppercase px-2 py-0.5 rounded-full bg-indigo-500/15 text-indigo-300">
                            <ShieldCheck className="w-3 h-3" /> AES-256 Vault
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => setShowDisconnectModal(true)}
                    className="flex items-center gap-2 px-4 py-2.5 rounded-xl bg-red-500/10 hover:bg-red-500/20 text-red-300 border border-red-500/25 text-xs font-bold w-fit transition-colors"
                  >
                    <Unlink className="w-3.5 h-3.5" />
                    Switch / Disconnect Account
                  </button>
                </div>
              </section>

              <section className="glass rounded-3xl p-7 border border-white/10 space-y-5">
                <h2 className="text-lg font-bold text-white">Workspace Owner Profile</h2>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-[11px] font-bold uppercase tracking-wider text-white/50 mb-1.5">
                      Display Name
                    </label>
                    <input
                      type="text"
                      value={draft.profile.displayName}
                      onChange={(e) =>
                        setDraft((d) => (d ? { ...d, profile: { ...d.profile, displayName: e.target.value } } : d))
                      }
                      placeholder="Your name"
                      className="w-full px-3.5 py-2.5 bg-white/5 border border-white/10 rounded-xl text-sm text-white outline-none focus:border-indigo-400/50"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-bold uppercase tracking-wider text-white/50 mb-1.5">
                      Account Email
                    </label>
                    <input
                      type="email"
                      value={serverData.profile.email}
                      disabled
                      className="w-full px-3.5 py-2.5 bg-white/[0.03] border border-white/10 rounded-xl text-sm text-white/50 cursor-not-allowed"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-[11px] font-bold uppercase tracking-wider text-white/50 mb-1.5">
                    Workspace Timezone
                  </label>
                  <select
                    value={draft.profile.timezone}
                    onChange={(e) =>
                      setDraft((d) => (d ? { ...d, profile: { ...d.profile, timezone: e.target.value } } : d))
                    }
                    className="w-full sm:w-80 px-3.5 py-2.5 bg-white/5 border border-white/10 rounded-xl text-sm text-white outline-none"
                  >
                    {timezoneOptions.map((tz) => (
                      <option key={tz} value={tz} className="bg-slate-900">
                        {tz}
                      </option>
                    ))}
                  </select>
                </div>
              </section>
            </div>
          )}

          {/* 2. AI & Brand Voice */}
          {activeSection === 'ai' && (
            <section className="glass rounded-3xl p-7 border border-white/10 space-y-6">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <h2 className="text-lg font-bold text-white">AI Engine & Brand Voice</h2>
                  <p className="text-xs text-white/45 mt-0.5">
                    Synced with Personalized Engagement for @{serverData.account.username}.
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <span className={cn('px-2.5 py-1 rounded-full text-[10px] font-bold uppercase', serverData.capabilities.geminiConfigured ? 'bg-emerald-500/15 text-emerald-300' : 'bg-white/5 text-white/40')}>
                    Gemini: {serverData.capabilities.geminiConfigured ? 'Ready' : 'Not Set'}
                  </span>
                  <span className={cn('px-2.5 py-1 rounded-full text-[10px] font-bold uppercase', serverData.capabilities.openaiConfigured ? 'bg-emerald-500/15 text-emerald-300' : 'bg-white/5 text-white/40')}>
                    OpenAI: {serverData.capabilities.openaiConfigured ? 'Ready' : 'Not Set'}
                  </span>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-[11px] font-bold uppercase tracking-wider text-white/50 mb-1.5">
                    Business / Brand Name
                  </label>
                  <input
                    type="text"
                    value={draft.brandVoice.businessName}
                    onChange={(e) =>
                      setDraft((d) => (d ? { ...d, brandVoice: { ...d.brandVoice, businessName: e.target.value } } : d))
                    }
                    placeholder="e.g. Acme Studio"
                    className="w-full px-3.5 py-2.5 bg-white/5 border border-white/10 rounded-xl text-sm text-white outline-none focus:border-indigo-400/50"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-bold uppercase tracking-wider text-white/50 mb-1.5">
                    Default AI Reply Tone
                  </label>
                  <select
                    value={draft.brandVoice.defaultTone}
                    onChange={(e) =>
                      setDraft((d) =>
                        d ? { ...d, brandVoice: { ...d.brandVoice, defaultTone: e.target.value as any } } : d
                      )
                    }
                    className="w-full px-3.5 py-2.5 bg-white/5 border border-white/10 rounded-xl text-sm text-white outline-none"
                  >
                    <option value="friendly" className="bg-slate-900">Friendly</option>
                    <option value="professional" className="bg-slate-900">Professional</option>
                    <option value="sales" className="bg-slate-900">Sales / CTA</option>
                    <option value="supportive" className="bg-slate-900">Supportive</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-[11px] font-bold uppercase tracking-wider text-white/50 mb-1.5">
                  Brand Context & Knowledge Base
                </label>
                <textarea
                  value={draft.brandVoice.brandDescription}
                  onChange={(e) =>
                    setDraft((d) =>
                      d ? { ...d, brandVoice: { ...d.brandVoice, brandDescription: e.target.value } } : d
                    )
                  }
                  placeholder="Describe your products, pricing policy, shipping info, or call-to-action for AI Copilot..."
                  className="w-full px-3.5 py-2.5 bg-white/5 border border-white/10 rounded-xl text-sm text-white outline-none resize-none h-24 focus:border-indigo-400/50"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2 border-t border-white/10">
                <div>
                  <label className="block text-[11px] font-bold uppercase tracking-wider text-white/50 mb-1.5">
                    Preferred AI Provider
                  </label>
                  <select
                    value={draft.ai.preferredProvider}
                    onChange={(e) =>
                      setDraft((d) => (d ? { ...d, ai: { ...d.ai, preferredProvider: e.target.value as any } } : d))
                    }
                    className="w-full px-3.5 py-2.5 bg-white/5 border border-white/10 rounded-xl text-sm text-white outline-none"
                  >
                    <option value="auto" className="bg-slate-900">Auto (Gemini 3.8 Flash → OpenAI fallback)</option>
                    <option value="gemini" className="bg-slate-900">Gemini 3.8 Flash</option>
                    <option value="openai" className="bg-slate-900">OpenAI gpt-4o-mini</option>
                  </select>
                </div>

                <label className="flex items-center justify-between p-4 rounded-2xl bg-white/5 border border-white/10 cursor-pointer">
                  <div>
                    <p className="text-xs font-bold text-white">Semantic Intent Matching</p>
                    <p className="text-[11px] text-white/45">Match similar meanings (e.g. &quot;cost&quot; → &quot;price&quot;)</p>
                  </div>
                  <input
                    type="checkbox"
                    checked={draft.ai.semanticMatchingEnabled}
                    onChange={(e) =>
                      setDraft((d) =>
                        d ? { ...d, ai: { ...d.ai, semanticMatchingEnabled: e.target.checked } } : d
                      )
                    }
                    className="w-5 h-5 accent-indigo-500"
                  />
                </label>
              </div>
            </section>
          )}

          {/* 3. Automation & Scheduler */}
          {activeSection === 'automation' && (
            <section className="glass rounded-3xl p-7 border border-white/10 space-y-5">
              <div>
                <h2 className="text-lg font-bold text-white">Automation & Scheduler Defaults</h2>
                <p className="text-xs text-white/45 mt-0.5">
                  Default settings applied to @{serverData.account.username}&apos;s new rules and scheduled posts.
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-[11px] font-bold uppercase tracking-wider text-white/50 mb-1.5">
                    Default Auto-Reply Channel
                  </label>
                  <select
                    value={draft.automation.defaultReplyMode}
                    onChange={(e) =>
                      setDraft((d) =>
                        d ? { ...d, automation: { ...d.automation, defaultReplyMode: e.target.value as any } } : d
                      )
                    }
                    className="w-full px-3.5 py-2.5 bg-white/5 border border-white/10 rounded-xl text-sm text-white outline-none"
                  >
                    <option value="COMMENT" className="bg-slate-900">Public Comment Reply</option>
                    <option value="MESSAGE" className="bg-slate-900">Direct Message (DM)</option>
                    <option value="ALL" className="bg-slate-900">Both Comment + Private DM</option>
                  </select>
                </div>

                <div>
                  <label className="block text-[11px] font-bold uppercase tracking-wider text-white/50 mb-1.5">
                    Default Daily Rule Cap (0 = Unlimited)
                  </label>
                  <input
                    type="number"
                    min={0}
                    max={1000}
                    value={draft.automation.defaultDailyLimit}
                    onChange={(e) =>
                      setDraft((d) =>
                        d ? { ...d, automation: { ...d.automation, defaultDailyLimit: Number(e.target.value) || 0 } } : d
                      )
                    }
                    className="w-full px-3.5 py-2.5 bg-white/5 border border-white/10 rounded-xl text-sm text-white outline-none"
                  />
                </div>
              </div>

              <label className="flex items-center justify-between p-4 rounded-2xl bg-white/5 border border-white/10 cursor-pointer">
                <div>
                  <p className="text-sm font-bold text-white">Enable Auto-Publish by Default</p>
                  <p className="text-xs text-white/45">Automatically publish scheduled posts at their exact launch time.</p>
                </div>
                <input
                  type="checkbox"
                  checked={draft.automation.defaultAutoPublish}
                  onChange={(e) =>
                    setDraft((d) =>
                      d ? { ...d, automation: { ...d.automation, defaultAutoPublish: e.target.checked } } : d
                    )
                  }
                  className="w-5 h-5 accent-indigo-500"
                />
              </label>

              <div>
                <label className="block text-[11px] font-bold uppercase tracking-wider text-white/50 mb-1.5">
                  Default Caption Signature / Hashtags
                </label>
                <textarea
                  value={draft.automation.defaultCaptionFooter}
                  onChange={(e) =>
                    setDraft((d) =>
                      d ? { ...d, automation: { ...d.automation, defaultCaptionFooter: e.target.value } } : d
                    )
                  }
                  placeholder="e.g. #instaflow #brand"
                  className="w-full px-3.5 py-2.5 bg-white/5 border border-white/10 rounded-xl text-sm text-white outline-none resize-none h-20 focus:border-indigo-400/50"
                />
              </div>
            </section>
          )}

          {/* 4. Notifications & Theme */}
          {activeSection === 'notifications' && (
            <div className="space-y-6">
              <section className="glass rounded-3xl p-7 border border-white/10 space-y-4">
                <h2 className="text-lg font-bold text-white">Activity & Notification Preferences</h2>
                {[
                  { key: 'notifyAutoReplies', title: 'Auto-Reply Executions', desc: 'Log every comment and DM auto-reply sent.' },
                  { key: 'notifyComments', title: 'Incoming Audience Comments', desc: 'Surface new comments on connected posts.' },
                  { key: 'notifyFailures', title: 'Failure & Rate-Limit Alerts', desc: 'Highlight failed publishes or rate-limited rules.' },
                  { key: 'notifyGrowth', title: 'Organic Follower Growth', desc: 'Track daily follower deltas from analytics snapshots.' }
                ].map((item) => (
                  <label
                    key={item.key}
                    className="flex items-center justify-between p-4 rounded-2xl bg-white/5 border border-white/10 cursor-pointer"
                  >
                    <div>
                      <p className="text-sm font-bold text-white">{item.title}</p>
                      <p className="text-xs text-white/45">{item.desc}</p>
                    </div>
                    <input
                      type="checkbox"
                      checked={(draft.notifications as any)[item.key]}
                      onChange={(e) =>
                        setDraft((d) =>
                          d
                            ? { ...d, notifications: { ...d.notifications, [item.key]: e.target.checked } }
                            : d
                        )
                      }
                      className="w-5 h-5 accent-indigo-500"
                    />
                  </label>
                ))}

                <div className="pt-2">
                  <label className="block text-[11px] font-bold uppercase tracking-wider text-white/50 mb-1.5">
                    Real-Time Feed Sync Interval
                  </label>
                  <select
                    value={draft.notifications.syncIntervalSeconds}
                    onChange={(e) =>
                      setDraft((d) =>
                        d
                          ? { ...d, notifications: { ...d.notifications, syncIntervalSeconds: Number(e.target.value) as 15 | 30 | 60 } }
                          : d
                      )
                    }
                    className="w-full sm:w-64 px-3.5 py-2.5 bg-white/5 border border-white/10 rounded-xl text-sm text-white outline-none"
                  >
                    <option value={15} className="bg-slate-900">Every 15 seconds (Fastest)</option>
                    <option value={30} className="bg-slate-900">Every 30 seconds (Balanced)</option>
                    <option value={60} className="bg-slate-900">Every 60 seconds (Low Bandwidth)</option>
                  </select>
                </div>
              </section>

              <section className="glass rounded-3xl p-7 border border-white/10 flex items-center justify-between gap-4">
                <div>
                  <h2 className="text-lg font-bold text-white">Interface Theme</h2>
                  <p className="text-xs text-white/45 mt-0.5">
                    Currently using <span className="text-white font-semibold capitalize">{theme}</span> mode.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={toggleTheme}
                  className="flex items-center gap-2 px-4 py-2.5 rounded-xl bg-white/10 hover:bg-white/15 text-white text-xs font-bold border border-white/10"
                >
                  {theme === 'light' ? <Moon className="w-4 h-4" /> : <Sun className="w-4 h-4" />}
                  Switch to {theme === 'light' ? 'Dark' : 'Light'} Mode
                </button>
              </section>
            </div>
          )}

          {/* 5. Data & Export */}
          {activeSection === 'data' && (
            <section className="glass rounded-3xl p-7 border border-white/10 space-y-5">
              <div>
                <h2 className="text-lg font-bold text-white">Account Data & Cache</h2>
                <p className="text-xs text-white/45 mt-0.5">
                  Export a clean JSON backup strictly scoped to @{serverData.account.username} (access tokens are never exported).
                </p>
              </div>

              <div className="flex flex-wrap gap-3">
                <button
                  type="button"
                  onClick={handleExport}
                  disabled={exporting}
                  className="flex items-center gap-2 px-5 py-2.5 bg-indigo-600 hover:bg-indigo-500 text-white rounded-xl text-xs font-bold disabled:opacity-50"
                >
                  <Download className="w-4 h-4" />
                  {exporting ? 'Exporting...' : 'Export Account Data (JSON)'}
                </button>

                <button
                  type="button"
                  onClick={handleClearLocalCache}
                  className="flex items-center gap-2 px-5 py-2.5 bg-white/10 hover:bg-white/15 text-white rounded-xl text-xs font-bold border border-white/10"
                >
                  <RefreshCw className="w-4 h-4" />
                  Clear Local Cache & Resync
                </button>
              </div>
            </section>
          )}
        </div>
      </div>

      {/* Disconnect Confirmation Modal */}
      <AnimatePresence>
        {showDisconnectModal && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 bg-black/70 backdrop-blur-md flex items-center justify-center p-4"
          >
            <motion.div
              initial={{ scale: 0.95, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              exit={{ scale: 0.95, opacity: 0 }}
              className="max-w-md w-full glass-darker border border-white/15 rounded-3xl p-7 space-y-5 shadow-2xl"
            >
              <h4 className="text-lg font-bold text-white">Disconnect @{serverData.account.username}?</h4>
              <p className="text-sm text-white/60 leading-relaxed">
                Your saved settings, rules, and history remain safely stored for this account. You&apos;ll be returned to Onboarding so you can connect another Instagram account.
              </p>
              <div className="flex justify-end gap-3">
                <button
                  type="button"
                  onClick={() => setShowDisconnectModal(false)}
                  disabled={disconnecting}
                  className="px-4 py-2.5 bg-white/5 hover:bg-white/10 text-white/70 rounded-xl text-xs font-bold"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleConfirmDisconnect}
                  disabled={disconnecting}
                  className="px-5 py-2.5 bg-red-600 hover:bg-red-500 text-white rounded-xl text-xs font-bold disabled:opacity-50"
                >
                  {disconnecting ? 'Disconnecting...' : 'Disconnect'}
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
