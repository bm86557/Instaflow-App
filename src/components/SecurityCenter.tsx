import React, { useState, useEffect, useMemo, useCallback } from 'react';
import {
  Shield,
  Lock,
  ShieldCheck,
  Key,
  Smartphone,
  AlertTriangle,
  ChevronRight,
  CheckCircle2,
  XCircle,
  RefreshCw,
  Download,
  LogOut,
  X,
  Instagram,
  Sliders
} from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { sendEmailVerification } from 'firebase/auth';
import { auth, logoutUser, resetPassword } from '../lib/firebase';
import { cn } from '../lib/utils';
import {
  DiagnosticsResult,
  SafetyGuardrails,
  SecurityOverview
} from '../types/securityTypes';
import {
  fetchSecurityOverview,
  runSecurityDiagnostics,
  encryptVaultToken,
  refreshVaultToken,
  updateSafetyGuardrails,
  revokeAllSessions,
  executeZeroTrustPurge
} from '../services/securityService';

type ProtocolId = 'identity' | 'vault' | 'guardrails' | 'audit' | null;

// Module-level cache to avoid unnecessary loading flashes on tab switches
let cachedOverview: SecurityOverview | null = null;

export default function SecurityCenter() {
  const [overview, setOverview] = useState<SecurityOverview | null>(cachedOverview);
  const [loading, setLoading] = useState<boolean>(!cachedOverview);
  const [activeProtocol, setActiveProtocol] = useState<ProtocolId>(null);
  const [diagnostics, setDiagnostics] = useState<DiagnosticsResult | null>(null);
  const [runningDiag, setRunningDiag] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  // Guardrails form state
  const [guardrailsDraft, setGuardrailsDraft] = useState<SafetyGuardrails>({
    globalAutomationPaused: false,
    hourlyReplyLimit: 30,
    userCooldownMinutes: 15,
    autoPauseOnErrors: true
  });

  // Audit filter
  const [auditFilter, setAuditFilter] = useState<'all' | 'info' | 'warning' | 'critical'>('all');

  // Zero-Trust Purge modal state
  const [showPurgeModal, setShowPurgeModal] = useState(false);
  const [purgeConfirmText, setPurgeConfirmText] = useState('');
  const [purging, setPurging] = useState(false);

  const showToast = useCallback((type: 'success' | 'error', message: string) => {
    setFeedback({ type, message });
    window.setTimeout(() => {
      setFeedback((curr) => (curr?.message === message ? null : curr));
    }, 5000);
  }, []);

  const loadOverview = useCallback(async (silent = false) => {
    try {
      if (!silent && !cachedOverview) setLoading(true);
      const data = await fetchSecurityOverview();
      cachedOverview = data;
      setOverview(data);
      setGuardrailsDraft(data.guardrails);
    } catch (err: any) {
      if (!cachedOverview) showToast('error', err.message || 'Failed to load Security Sanctum');
    } finally {
      setLoading(false);
    }
  }, [showToast]);

  useEffect(() => {
    loadOverview(Boolean(cachedOverview));
  }, [loadOverview]);

  const filteredAuditLogs = useMemo(() => {
    const logs = overview?.auditLogs || [];
    if (auditFilter === 'all') return logs;
    return logs.filter((l) => l.severity === auditFilter);
  }, [overview?.auditLogs, auditFilter]);

  const handleRunDiagnostics = async () => {
    setRunningDiag(true);
    try {
      const res = await runSecurityDiagnostics();
      setDiagnostics(res);
      showToast(
        res.overallStatus === 'fail' ? 'error' : 'success',
        res.overallStatus === 'pass'
          ? `All security diagnostics passed (${res.latencyMs ?? 0}ms).`
          : 'Diagnostics finished — review items below.'
      );
      await loadOverview(true);
    } catch (err: any) {
      showToast('error', err.message || 'Diagnostics failed');
    } finally {
      setRunningDiag(false);
    }
  };

  const handleEncryptToken = async () => {
    setBusyAction('encrypt');
    try {
      await encryptVaultToken();
      showToast('success', 'Instagram access token encrypted with AES-256-GCM in Auth Vault.');
      await loadOverview(true);
    } catch (err: any) {
      showToast('error', err.message || 'Failed to encrypt token');
    } finally {
      setBusyAction(null);
    }
  };

  const handleRefreshToken = async () => {
    setBusyAction('refresh');
    try {
      const res = await refreshVaultToken();
      showToast('success', `Token refreshed! Extended for ${res.daysRemaining} days.`);
      await loadOverview(true);
    } catch (err: any) {
      showToast('error', err.message || 'Failed to refresh token');
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveGuardrails = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusyAction('guardrails');
    try {
      await updateSafetyGuardrails(guardrailsDraft);
      showToast('success', 'Safety Guardrails updated and logged to Audit Engine.');
      await loadOverview(true);
    } catch (err: any) {
      showToast('error', err.message || 'Failed to save guardrails');
    } finally {
      setBusyAction(null);
    }
  };

  const handleRevokeSessions = async () => {
    setBusyAction('revoke');
    try {
      await revokeAllSessions();
      showToast('success', 'All other browser & device sessions have been invalidated.');
      await loadOverview(true);
    } catch (err: any) {
      showToast('error', err.message || 'Failed to revoke sessions');
    } finally {
      setBusyAction(null);
    }
  };

  const handleSendVerification = async () => {
    if (!auth.currentUser) return;
    setBusyAction('verify');
    try {
      await sendEmailVerification(auth.currentUser);
      showToast('success', `Verification email sent to ${auth.currentUser.email}.`);
    } catch (err: any) {
      showToast('error', err.message || 'Could not send verification email');
    } finally {
      setBusyAction(null);
    }
  };

  const handleSendPasswordReset = async () => {
    const email = overview?.identity.email || auth.currentUser?.email;
    if (!email) return;
    setBusyAction('reset');
    try {
      const res = await resetPassword(email);
      if (res.success) showToast('success', `Password reset link sent to ${email}.`);
      else showToast('error', res.error || 'Could not send password reset email');
    } finally {
      setBusyAction(null);
    }
  };

  const handleExportAuditJson = () => {
    const payload = {
      exportedAt: new Date().toISOString(),
      account: overview?.account,
      securityScore: overview?.securityScore,
      auditLogs: overview?.auditLogs || []
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `instaflow-security-audit-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleZeroTrustPurge = async () => {
    if (purgeConfirmText.trim().toUpperCase() !== 'PURGE') return;
    setPurging(true);
    try {
      await executeZeroTrustPurge('PURGE');
      cachedOverview = null;
      await logoutUser();
      window.location.reload();
    } catch (err: any) {
      showToast('error', err.message || 'Zero-Trust Purge failed');
      setPurging(false);
    }
  };

  const protocolCards = useMemo(() => {
    const isEncrypted = Boolean(overview?.vault.tokenEncrypted);
    const isPaused = Boolean(overview?.guardrails.globalAutomationPaused);
    const verified = Boolean(overview?.identity.emailVerified);
    const auditCount = overview?.auditLogs?.length || 0;

    return [
      {
        id: 'identity' as const,
        title: 'Identity Shield',
        desc: 'Firebase Auth verification, password protection, and instant cross-device session revocation.',
        icon: Smartphone,
        status: verified ? 'VERIFIED' : 'ACTIVE',
        color: verified ? 'text-emerald-400' : 'text-amber-400'
      },
      {
        id: 'vault' as const,
        title: 'Auth Vault',
        desc: 'AES-256-GCM authenticated encryption at rest for your Instagram Graph API access tokens.',
        icon: Key,
        status: isEncrypted ? 'AES-256' : 'UNENCRYPTED',
        color: isEncrypted ? 'text-indigo-400' : 'text-amber-400'
      },
      {
        id: 'guardrails' as const,
        title: 'Safety Guardrails',
        desc: 'Meta-compliant rate limits, hourly auto-reply caps, per-user cooldowns, and global kill-switch.',
        icon: Sliders,
        status: isPaused ? 'PAUSED' : 'OPTIMAL',
        color: isPaused ? 'text-amber-400' : 'text-cyan-400'
      },
      {
        id: 'audit' as const,
        title: 'Audit Engine',
        desc: 'Tamper-evident security log of diagnostics, vault encryption, session revocations, and policy edits.',
        icon: Lock,
        status: `${auditCount} EVENTS`,
        color: 'text-purple-400'
      }
    ];
  }, [overview]);

  if (loading) {
    return (
      <div className="max-w-4xl mx-auto space-y-8 pb-20">
        <header>
          <h1 className="text-4xl font-bold text-white tracking-tight">Security Sanctum</h1>
          <p className="text-white/40 mt-1">Loading live defense protocols...</p>
        </header>
        <div className="h-28 glass rounded-3xl animate-pulse" />
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          {[1, 2, 3, 4].map((i) => (
            <div key={i} className="h-52 glass rounded-3xl animate-pulse" />
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-4xl mx-auto space-y-10 pb-20">
      {/* Header */}
      <header className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <div className="flex items-center gap-3 flex-wrap">
            <h1 className="text-4xl font-bold text-white tracking-tight">Security Sanctum</h1>
            {overview?.account.username && (
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-white/10 border border-white/10 text-xs font-bold text-white">
                <Instagram className="w-3.5 h-3.5 text-pink-400" />
                @{overview.account.username}
              </span>
            )}
          </div>
          <p className="text-white/40 mt-1">Multi-layered defense protocols for your digital assets.</p>
        </div>

        <div className="flex items-center gap-2.5 px-4 py-2 glass rounded-2xl border border-white/10 w-fit">
          <ShieldCheck className="w-5 h-5 text-emerald-400" />
          <div>
            <p className="text-[10px] font-bold uppercase tracking-widest text-white/40">Security Score</p>
            <p className="text-sm font-black text-white">{overview?.securityScore ?? 0}%</p>
          </div>
        </div>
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
            <span>{feedback.message}</span>
            <button onClick={() => setFeedback(null)} className="text-white/50 hover:text-white">
              <X className="w-4 h-4" />
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Token Integrity Check Banner */}
      <div className="glass-darker border border-indigo-500/30 p-6 rounded-3xl space-y-5 shadow-2xl relative overflow-hidden">
        <div className="flex flex-col sm:flex-row gap-5 sm:items-center">
          <div className="p-4 bg-indigo-500/20 text-indigo-400 rounded-2xl active-glow flex-shrink-0 w-fit">
            <Shield className="w-8 h-8" />
          </div>
          <div className="flex-1">
            <p className="text-sm font-bold text-white uppercase tracking-widest">Token Integrity Check</p>
            <p className="text-xs text-white/55 mt-1 leading-relaxed">
              {overview?.vault.hasToken ? (
                <>
                  Connected via{' '}
                  <span className="text-white font-semibold">
                    {overview.account.authProvider === 'instagram' ? 'Instagram Direct' : 'Facebook Page'}
                  </span>
                  {' • '}
                  Vault:{' '}
                  <span className={overview.vault.tokenEncrypted ? 'text-emerald-400 font-bold' : 'text-amber-300 font-bold'}>
                    {overview.vault.tokenEncrypted ? 'AES-256-GCM Encrypted' : 'Plaintext (Encrypt in Vault)'}
                  </span>
                  {overview.vault.daysRemaining !== null && (
                    <>
                      {' • '}Expires in{' '}
                      <span className="text-indigo-300 font-bold">{overview.vault.daysRemaining} days</span>
                    </>
                  )}
                </>
              ) : (
                'No Instagram token is currently connected.'
              )}
            </p>
          </div>
          <button
            onClick={handleRunDiagnostics}
            disabled={runningDiag}
            className="px-5 py-2.5 glass rounded-xl text-xs font-bold text-white hover:bg-white/10 transition-all border border-white/10 flex items-center gap-2 disabled:opacity-50 w-fit"
          >
            <RefreshCw className={cn('w-3.5 h-3.5', runningDiag && 'animate-spin')} />
            {runningDiag ? 'Scanning...' : 'Run Diagnostics'}
          </button>
        </div>

        {/* Live Diagnostics Results */}
        <AnimatePresence>
          {diagnostics && (
            <motion.div
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: 'auto' }}
              exit={{ opacity: 0, height: 0 }}
              className="pt-4 border-t border-white/10 grid grid-cols-1 sm:grid-cols-2 gap-3"
            >
              {diagnostics.checks.map((chk) => (
                <div
                  key={chk.id}
                  className="p-3.5 rounded-2xl bg-white/[0.04] border border-white/10 flex items-start gap-3"
                >
                  {chk.status === 'pass' ? (
                    <CheckCircle2 className="w-4 h-4 text-emerald-400 flex-shrink-0 mt-0.5" />
                  ) : chk.status === 'warn' ? (
                    <AlertTriangle className="w-4 h-4 text-amber-400 flex-shrink-0 mt-0.5" />
                  ) : (
                    <XCircle className="w-4 h-4 text-rose-400 flex-shrink-0 mt-0.5" />
                  )}
                  <div className="min-w-0">
                    <p className="text-xs font-bold text-white">{chk.label}</p>
                    <p className="text-[11px] text-white/55 mt-0.5 leading-snug">{chk.detail}</p>
                  </div>
                </div>
              ))}
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      {/* 4 Interactive Protocol Cards */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        {protocolCards.map((opt, i) => {
          const selected = activeProtocol === opt.id;
          return (
            <motion.div
              key={opt.id}
              initial={{ opacity: 0, y: 12 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: i * 0.06 }}
              onClick={() => setActiveProtocol(selected ? null : opt.id)}
              className={cn(
                'p-7 glass rounded-3xl group transition-all cursor-pointer border',
                selected
                  ? 'border-indigo-400/50 bg-indigo-500/10 active-glow'
                  : 'border-white/5 hover:border-white/20'
              )}
            >
              <div className="flex items-start justify-between mb-6">
                <div className={cn('p-3.5 rounded-2xl bg-white/5', opt.color)}>
                  <opt.icon className="w-6 h-6" />
                </div>
                <div className="flex items-center gap-2 px-3 py-1 bg-white/5 rounded-full border border-white/10">
                  <div className={cn('w-1.5 h-1.5 rounded-full bg-current', opt.color)} />
                  <span className="text-[10px] font-bold text-white/70 uppercase tracking-widest leading-none">
                    {opt.status}
                  </span>
                </div>
              </div>
              <h3 className="text-xl font-bold text-white mb-2">{opt.title}</h3>
              <p className="text-sm text-white/45 leading-relaxed">{opt.desc}</p>

              <div className="mt-6 flex items-center gap-2 text-[10px] font-bold uppercase tracking-widest text-indigo-400 group-hover:gap-3 transition-all">
                {selected ? 'Close Panel' : 'Config Protocol'} <ChevronRight className="w-4 h-4" />
              </div>
            </motion.div>
          );
        })}
      </div>

      {/* Active Protocol Configuration Panel */}
      <AnimatePresence mode="wait">
        {activeProtocol === 'identity' && (
          <motion.section
            key="identity"
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -10 }}
            className="glass rounded-3xl p-7 border border-indigo-500/30 space-y-5"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-lg font-bold text-white flex items-center gap-2">
                <Smartphone className="w-5 h-5 text-emerald-400" /> Identity Shield Configuration
              </h3>
              <button onClick={() => setActiveProtocol(null)} className="text-white/40 hover:text-white">
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-sm">
              <div className="p-4 rounded-2xl bg-white/5 border border-white/10">
                <p className="text-[10px] font-bold uppercase tracking-wider text-white/40">Account Email</p>
                <p className="text-white font-semibold mt-1">{overview?.identity.email || 'Unknown'}</p>
                <span
                  className={cn(
                    'inline-block mt-2 px-2 py-0.5 rounded-full text-[10px] font-bold uppercase',
                    overview?.identity.emailVerified
                      ? 'bg-emerald-500/15 text-emerald-300'
                      : 'bg-amber-500/15 text-amber-300'
                  )}
                >
                  {overview?.identity.emailVerified ? 'Verified' : 'Unverified'}
                </span>
              </div>
              <div className="p-4 rounded-2xl bg-white/5 border border-white/10">
                <p className="text-[10px] font-bold uppercase tracking-wider text-white/40">Last Sign-In</p>
                <p className="text-white font-semibold mt-1">
                  {overview?.identity.lastSignInTime
                    ? new Date(overview.identity.lastSignInTime).toLocaleString()
                    : 'Current session'}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap gap-3 pt-2">
              {!overview?.identity.emailVerified && (
                <button
                  onClick={handleSendVerification}
                  disabled={busyAction === 'verify'}
                  className="px-4 py-2.5 bg-emerald-600 hover:bg-emerald-500 text-white rounded-xl text-xs font-bold disabled:opacity-50"
                >
                  {busyAction === 'verify' ? 'Sending...' : 'Send Verification Email'}
                </button>
              )}
              <button
                onClick={handleSendPasswordReset}
                disabled={busyAction === 'reset'}
                className="px-4 py-2.5 bg-white/10 hover:bg-white/15 text-white rounded-xl text-xs font-bold disabled:opacity-50"
              >
                {busyAction === 'reset' ? 'Sending...' : 'Send Password Reset Email'}
              </button>
              <button
                onClick={handleRevokeSessions}
                disabled={busyAction === 'revoke'}
                className="px-4 py-2.5 bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 border border-amber-500/30 rounded-xl text-xs font-bold flex items-center gap-2 disabled:opacity-50"
              >
                <LogOut className="w-3.5 h-3.5" />
                {busyAction === 'revoke' ? 'Revoking...' : 'Revoke All Other Sessions'}
              </button>
            </div>
          </motion.section>
        )}

        {activeProtocol === 'vault' && (
          <motion.section
            key="vault"
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -10 }}
            className="glass rounded-3xl p-7 border border-indigo-500/30 space-y-5"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-lg font-bold text-white flex items-center gap-2">
                <Key className="w-5 h-5 text-indigo-400" /> Auth Vault (AES-256-GCM)
              </h3>
              <button onClick={() => setActiveProtocol(null)} className="text-white/40 hover:text-white">
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 text-sm">
              <div className="p-4 rounded-2xl bg-white/5 border border-white/10">
                <p className="text-[10px] font-bold uppercase tracking-wider text-white/40">Encryption at Rest</p>
                <p className={cn('font-bold mt-1', overview?.vault.tokenEncrypted ? 'text-emerald-400' : 'text-amber-300')}>
                  {overview?.vault.tokenEncrypted ? 'AES-256-GCM Active' : 'Plaintext (Upgrade)'}
                </p>
              </div>
              <div className="p-4 rounded-2xl bg-white/5 border border-white/10">
                <p className="text-[10px] font-bold uppercase tracking-wider text-white/40">Token Fingerprint</p>
                <p className="font-mono text-xs text-white mt-1.5">{overview?.vault.maskedToken || 'None'}</p>
              </div>
              <div className="p-4 rounded-2xl bg-white/5 border border-white/10">
                <p className="text-[10px] font-bold uppercase tracking-wider text-white/40">Expiry</p>
                <p className="text-white font-semibold mt-1">
                  {overview?.vault.daysRemaining !== null && overview?.vault.daysRemaining !== undefined
                    ? `${overview.vault.daysRemaining} days left`
                    : 'Long-lived'}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap gap-3">
              <button
                onClick={handleEncryptToken}
                disabled={busyAction === 'encrypt' || !overview?.vault.hasToken}
                className="px-5 py-2.5 bg-indigo-600 hover:bg-indigo-500 text-white rounded-xl text-xs font-bold disabled:opacity-50"
              >
                {busyAction === 'encrypt'
                  ? 'Encrypting...'
                  : overview?.vault.tokenEncrypted
                  ? 'Re-Key AES-256 IV Now'
                  : 'Encrypt Token Now (AES-256-GCM)'}
              </button>
              <button
                onClick={handleRefreshToken}
                disabled={busyAction === 'refresh' || !overview?.vault.hasToken}
                className="px-5 py-2.5 bg-white/10 hover:bg-white/15 text-white rounded-xl text-xs font-bold disabled:opacity-50"
              >
                {busyAction === 'refresh' ? 'Refreshing...' : 'Refresh Long-Lived Token (+60d)'}
              </button>
            </div>
          </motion.section>
        )}

        {activeProtocol === 'guardrails' && (
          <motion.form
            key="guardrails"
            onSubmit={handleSaveGuardrails}
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -10 }}
            className="glass rounded-3xl p-7 border border-cyan-500/30 space-y-5"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-lg font-bold text-white flex items-center gap-2">
                <Sliders className="w-5 h-5 text-cyan-400" /> Safety Guardrails & Rate-Limit Controls
              </h3>
              <button type="button" onClick={() => setActiveProtocol(null)} className="text-white/40 hover:text-white">
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="flex items-center justify-between p-4 rounded-2xl bg-white/5 border border-white/10">
              <div>
                <p className="text-sm font-bold text-white">Global Automation Master Pause</p>
                <p className="text-xs text-white/45">
                  Temporarily pause all automated replies without deleting your {overview?.stats.activeRulesCount ?? 0} active rule(s).
                </p>
              </div>
              <input
                type="checkbox"
                checked={guardrailsDraft.globalAutomationPaused}
                onChange={(e) =>
                  setGuardrailsDraft((g) => ({ ...g, globalAutomationPaused: e.target.checked }))
                }
                className="w-5 h-5 accent-amber-500 cursor-pointer"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="p-4 rounded-2xl bg-white/5 border border-white/10 space-y-2">
                <label className="text-xs font-bold text-white">
                  Hourly Auto-Reply Cap: <span className="text-cyan-300">{guardrailsDraft.hourlyReplyLimit}/hr</span>
                </label>
                <input
                  type="range"
                  min={5}
                  max={100}
                  step={5}
                  value={guardrailsDraft.hourlyReplyLimit}
                  onChange={(e) =>
                    setGuardrailsDraft((g) => ({ ...g, hourlyReplyLimit: Number(e.target.value) }))
                  }
                  className="w-full accent-cyan-400"
                />
              </div>

              <div className="p-4 rounded-2xl bg-white/5 border border-white/10 space-y-2">
                <label className="text-xs font-bold text-white">
                  Per-User Reply Cooldown: <span className="text-cyan-300">{guardrailsDraft.userCooldownMinutes} min</span>
                </label>
                <input
                  type="range"
                  min={1}
                  max={60}
                  step={1}
                  value={guardrailsDraft.userCooldownMinutes}
                  onChange={(e) =>
                    setGuardrailsDraft((g) => ({ ...g, userCooldownMinutes: Number(e.target.value) }))
                  }
                  className="w-full accent-cyan-400"
                />
              </div>
            </div>

            <label className="flex items-center justify-between p-4 rounded-2xl bg-white/5 border border-white/10 cursor-pointer">
              <div>
                <p className="text-sm font-bold text-white">Auto-Pause on Token / API Errors</p>
                <p className="text-xs text-white/45">
                  Automatically halt polling retries if Meta returns an invalid/expired token error (code 190).
                </p>
              </div>
              <input
                type="checkbox"
                checked={guardrailsDraft.autoPauseOnErrors}
                onChange={(e) =>
                  setGuardrailsDraft((g) => ({ ...g, autoPauseOnErrors: e.target.checked }))
                }
                className="w-5 h-5 accent-indigo-500"
              />
            </label>

            <div className="flex justify-end">
              <button
                type="submit"
                disabled={busyAction === 'guardrails'}
                className="px-6 py-2.5 bg-indigo-600 hover:bg-indigo-500 text-white rounded-xl text-xs font-bold disabled:opacity-50"
              >
                {busyAction === 'guardrails' ? 'Saving...' : 'Save Guardrails'}
              </button>
            </div>
          </motion.form>
        )}

        {activeProtocol === 'audit' && (
          <motion.section
            key="audit"
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -10 }}
            className="glass rounded-3xl p-7 border border-purple-500/30 space-y-5"
          >
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <h3 className="text-lg font-bold text-white flex items-center gap-2">
                <Lock className="w-5 h-5 text-purple-400" /> Security Audit Engine
              </h3>
              <div className="flex items-center gap-2">
                <button
                  onClick={handleExportAuditJson}
                  className="px-3.5 py-1.5 bg-white/10 hover:bg-white/15 text-white rounded-xl text-xs font-bold flex items-center gap-1.5"
                >
                  <Download className="w-3.5 h-3.5" /> Export JSON
                </button>
                <button onClick={() => setActiveProtocol(null)} className="text-white/40 hover:text-white">
                  <X className="w-5 h-5" />
                </button>
              </div>
            </div>

            <div className="flex items-center gap-1.5">
              {(['all', 'info', 'warning', 'critical'] as const).map((sev) => (
                <button
                  key={sev}
                  onClick={() => setAuditFilter(sev)}
                  className={cn(
                    'px-3 py-1 rounded-xl text-[11px] font-bold uppercase tracking-wider',
                    auditFilter === sev ? 'bg-purple-500 text-white' : 'bg-white/5 text-white/50 hover:text-white'
                  )}
                >
                  {sev}
                </button>
              ))}
            </div>

            {filteredAuditLogs.length === 0 ? (
              <p className="text-sm text-white/45 py-4 text-center">
                No security events recorded yet. Run Diagnostics or Encrypt Token to generate your first audit entry.
              </p>
            ) : (
              <div className="space-y-2.5 max-h-80 overflow-y-auto pr-1">
                {filteredAuditLogs.map((log) => (
                  <div
                    key={log.id}
                    className="p-3.5 rounded-2xl bg-white/[0.04] border border-white/10 flex items-start justify-between gap-3"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span
                          className={cn(
                            'px-2 py-0.5 rounded-full text-[9px] font-black uppercase',
                            log.severity === 'critical'
                              ? 'bg-rose-500/20 text-rose-300'
                              : log.severity === 'warning'
                              ? 'bg-amber-500/20 text-amber-300'
                              : 'bg-indigo-500/20 text-indigo-300'
                          )}
                        >
                          {log.severity}
                        </span>
                        <p className="text-xs font-bold text-white">{log.action}</p>
                      </div>
                      <p className="text-xs text-white/55 mt-1">{log.detail}</p>
                    </div>
                    <span className="text-[10px] text-white/35 whitespace-nowrap tabular-nums">
                      {new Date(log.timestamp).toLocaleString()}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </motion.section>
        )}
      </AnimatePresence>

      {/* Emergency Protocol */}
      <div className="p-8 glass bg-red-500/5 border border-red-500/20 rounded-3xl">
        <h3 className="text-lg font-bold text-red-500 flex items-center gap-3">
          <AlertTriangle className="w-6 h-6" /> Emergency Protocol
        </h3>
        <p className="text-sm text-white/60 mt-3 leading-relaxed max-w-2xl">
          Instantly purge all stored Instagram access tokens, disable all {overview?.stats.activeRulesCount ?? 0} active automation rule(s), pause {overview?.stats.pendingPostsCount ?? 0} pending scheduled post(s), and revoke every Firebase session across all devices.
        </p>
        <button
          onClick={() => {
            setPurgeConfirmText('');
            setShowPurgeModal(true);
          }}
          className="mt-6 px-8 py-3 bg-red-500/10 hover:bg-red-500 text-red-400 hover:text-white rounded-xl font-bold text-xs uppercase tracking-widest transition-all border border-red-500/30"
        >
          Activate Zero-Trust Purge
        </button>
      </div>

      {/* App-Styled Glassmorphic Zero-Trust Purge Confirmation Modal */}
      <AnimatePresence>
        {showPurgeModal && (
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
              className="max-w-md w-full glass-darker border border-red-500/40 rounded-3xl p-7 space-y-5 shadow-2xl"
            >
              <div className="flex items-center gap-3 text-red-400">
                <AlertTriangle className="w-6 h-6" />
                <h4 className="text-lg font-bold text-white">Confirm Zero-Trust Purge</h4>
              </div>
              <p className="text-sm text-white/65 leading-relaxed">
                This will immediately disconnect Instagram, disable all active auto-reply rules, pause scheduled posts, and sign out every session. Type <span className="font-mono font-bold text-red-400">PURGE</span> below to proceed.
              </p>
              <input
                type="text"
                value={purgeConfirmText}
                onChange={(e) => setPurgeConfirmText(e.target.value)}
                placeholder="Type PURGE to confirm"
                className="w-full px-4 py-3 bg-white/5 border border-red-500/30 rounded-xl text-sm text-white outline-none focus:border-red-400"
              />
              <div className="flex justify-end gap-3">
                <button
                  onClick={() => setShowPurgeModal(false)}
                  disabled={purging}
                  className="px-4 py-2.5 bg-white/5 hover:bg-white/10 text-white/70 rounded-xl text-xs font-bold"
                >
                  Cancel
                </button>
                <button
                  onClick={handleZeroTrustPurge}
                  disabled={purging || purgeConfirmText.trim().toUpperCase() !== 'PURGE'}
                  className="px-5 py-2.5 bg-red-600 hover:bg-red-500 disabled:opacity-40 text-white rounded-xl text-xs font-bold uppercase tracking-wider"
                >
                  {purging ? 'Purging...' : 'Execute Purge'}
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
