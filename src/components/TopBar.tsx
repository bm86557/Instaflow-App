import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  Search,
  Moon,
  Sun,
  Instagram,
  Unlink,
  ChevronDown,
  Check,
  Plus,
  Loader2,
  Trash2,
  ArrowLeftRight
} from 'lucide-react';
import { useTheme } from './ThemeProvider';
import { MOCK_ACCOUNT } from '../constants';
import { auth } from '../lib/firebase';
import { onAuthStateChanged } from 'firebase/auth';

interface SavedAccount {
  accountKey: string;
  instagramUserId: string;
  username: string | null;
  profilePictureUrl: string | null;
  authProvider: 'facebook' | 'instagram';
  isActive: boolean;
  connectedAt: string | null;
  tokenExpiresAt: string | null;
}

interface UserStatus {
  connected: boolean;
  instagramUsername?: string | null;
  instagramUserId?: string | null;
  instagramProfilePictureUrl?: string | null;
  authProvider?: 'facebook' | 'instagram' | null;
  activeAccountKey?: string | null;
  accounts?: SavedAccount[];
}

interface TopBarProps {
  onDisconnect?: () => void;
  onAccountSwitch?: (nextAccountKey: string | null, stillConnected: boolean) => void;
}

export default function TopBar({ onDisconnect, onAccountSwitch }: TopBarProps) {
  const { theme, toggleTheme } = useTheme();
  const [userStatus, setUserStatus] = useState<UserStatus | null>(null);
  const [disconnecting, setDisconnecting] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [switchingKey, setSwitchingKey] = useState<string | null>(null);
  const [removingKey, setRemovingKey] = useState<string | null>(null);
  const [connectingMode, setConnectingMode] = useState<'instagram' | 'facebook' | null>(null);
  const [switcherError, setSwitcherError] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const loadUserStatus = useCallback(async (user = auth.currentUser) => {
    if (!user) {
      setUserStatus(null);
      return null;
    }
    try {
      const idToken = await user.getIdToken();
      const res = await fetch('/api/user/status', {
        headers: { Authorization: `Bearer ${idToken}` }
      });
      if (res.ok) {
        const data: UserStatus = await res.json();
        setUserStatus(data);
        return data;
      }
    } catch (err) {
      console.error('[TopBar] Error fetching user status:', err);
    }
    return null;
  }, []);

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, async (user) => {
      await loadUserStatus(user);
    });
    return () => unsubscribe();
  }, [loadUserStatus]);

  // Close dropdown on outside click or Escape
  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  // Listen for OAuth popup completion when adding another account from TopBar
  useEffect(() => {
    const handleMessage = async (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      if (event.data?.type === 'INSTAGRAM_AUTH_SUCCESS') {
        setConnectingMode(null);
        setSwitcherError(null);
        const updated = await loadUserStatus();
        setMenuOpen(false);
        if (updated) {
          onAccountSwitch?.(updated.activeAccountKey || updated.instagramUserId || null, Boolean(updated.connected));
        }
      } else if (event.data?.type === 'INSTAGRAM_AUTH_ERROR') {
        setConnectingMode(null);
        setSwitcherError(event.data.message || 'Authentication failed');
      }
    };
    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [loadUserStatus, onAccountSwitch]);

  const handleAddAccount = async (mode: 'instagram' | 'facebook') => {
    const user = auth.currentUser;
    if (!user) return;
    setConnectingMode(mode);
    setSwitcherError(null);
    try {
      const idToken = await user.getIdToken();
      const endpoint = mode === 'instagram' ? '/api/auth/instagram-direct/url' : '/api/auth/instagram/url';
      const response = await fetch(endpoint, {
        headers: { Authorization: `Bearer ${idToken}` }
      });
      if (!response.ok) {
        const errData = await response.json().catch(() => ({}));
        throw new Error(errData.error || 'Failed to start authentication');
      }
      const { url } = await response.json();
      const width = 600;
      const height = 750;
      const left = window.screenX + (window.outerWidth - width) / 2;
      const top = window.screenY + (window.outerHeight - height) / 2;
      const authWindow = window.open(
        url,
        'instagram_oauth',
        `width=${width},height=${height},left=${left},top=${top}`
      );
      if (!authWindow) {
        throw new Error('Popup blocked! Please allow popups to connect another account.');
      }
    } catch (err: any) {
      setSwitcherError(err?.message || 'Could not open login window');
      setConnectingMode(null);
    }
  };

  const handleSwitchAccount = async (accountKey: string) => {
    const user = auth.currentUser;
    if (!user || switchingKey || userStatus?.activeAccountKey === accountKey) {
      setMenuOpen(false);
      return;
    }
    setSwitchingKey(accountKey);
    setSwitcherError(null);
    try {
      const idToken = await user.getIdToken();
      const res = await fetch('/api/user/accounts/switch', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${idToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ accountKey })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Failed to switch account');
      }
      setUserStatus((prev) => ({
        ...(prev || { connected: true }),
        connected: true,
        instagramUserId: data.instagramUserId,
        instagramUsername: data.instagramUsername,
        instagramProfilePictureUrl: data.instagramProfilePictureUrl,
        authProvider: data.authProvider,
        activeAccountKey: data.activeAccountKey,
        accounts: data.accounts
      }));
      setMenuOpen(false);
      onAccountSwitch?.(data.activeAccountKey || data.instagramUserId || null, true);
    } catch (err: any) {
      setSwitcherError(err?.message || 'Failed to switch account');
    } finally {
      setSwitchingKey(null);
    }
  };

  const handleRemoveSavedAccount = async (e: React.MouseEvent, accountKey: string) => {
    e.stopPropagation();
    const user = auth.currentUser;
    if (!user || removingKey) return;
    setRemovingKey(accountKey);
    setSwitcherError(null);
    try {
      const idToken = await user.getIdToken();
      const res = await fetch(`/api/user/accounts/${encodeURIComponent(accountKey)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${idToken}` }
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Failed to remove account');
      }
      const updated = await loadUserStatus();
      const stillConnected = Boolean(data.connected && updated?.connected);
      if (!stillConnected) {
        setMenuOpen(false);
        onAccountSwitch?.(null, false);
        onDisconnect?.();
      } else if (userStatus?.activeAccountKey === accountKey) {
        setMenuOpen(false);
        onAccountSwitch?.(data.activeAccountKey || null, true);
      }
    } catch (err: any) {
      setSwitcherError(err?.message || 'Failed to remove account');
    } finally {
      setRemovingKey(null);
    }
  };

  const handleDisconnectInstagram = async () => {
    const user = auth.currentUser;
    if (!user) return;
    try {
      setDisconnecting(true);
      const idToken = await user.getIdToken();
      const res = await fetch('/api/user/disconnect', {
        method: 'POST',
        headers: { Authorization: `Bearer ${idToken}` }
      });
      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        if (data.connected && data.activeAccountKey) {
          await loadUserStatus();
          onAccountSwitch?.(data.activeAccountKey, true);
        } else {
          onDisconnect?.();
          window.location.reload();
        }
      } else {
        const text = await res.text();
        console.error('[TopBar] Disconnect failed:', res.status, text);
        alert(`Disconnect failed (${res.status}).`);
      }
    } catch (err: any) {
      console.error('[TopBar] Error disconnecting Instagram:', err);
      alert('Disconnect failed: ' + (err?.message || 'Unknown error'));
    } finally {
      setDisconnecting(false);
    }
  };

  const savedAccounts = userStatus?.accounts || [];
  const activeProviderLabel =
    userStatus?.authProvider === 'instagram' ? 'Instagram Direct' : 'Facebook Page';

  return (
    <header className="h-20 glass m-4 rounded-2xl px-8 flex items-center justify-between sticky top-4 z-40 transition-all duration-300">
      <div className="relative w-96 hidden md:block">
        <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-white/40" />
        <input
          type="text"
          placeholder="Search analytics, posts, or users..."
          className="w-full bg-white/5 border border-white/5 rounded-xl pl-10 pr-4 py-2 text-sm outline-none text-white/80 placeholder:text-white/20 focus:bg-white/10 transition-colors"
        />
      </div>

      <div className="flex items-center gap-4">
        <div className="hidden lg:flex items-center gap-2 px-4 py-1.5 glass rounded-full">
          <div className="w-2 h-2 rounded-full bg-green-400 animate-pulse"></div>
          <span className="text-[10px] font-bold text-white/80 uppercase tracking-widest">AI Engine: Online</span>
        </div>

        <button
          onClick={toggleTheme}
          className="p-2.5 hover:bg-white/10 rounded-xl transition-colors text-white/60"
        >
          {theme === 'light' ? <Moon className="w-5 h-5" /> : <Sun className="w-5 h-5" />}
        </button>

        <div className="h-6 w-[1px] bg-white/10 mx-1" />

        {/* Account Switcher Dropdown */}
        <div className="relative flex items-center gap-3" ref={menuRef}>
          <button
            type="button"
            onClick={() => {
              setMenuOpen((o) => !o);
              setSwitcherError(null);
            }}
            className="flex items-center gap-3 px-2.5 py-1.5 rounded-xl hover:bg-white/10 border border-transparent hover:border-white/10 transition-all text-left"
            title="Switch Instagram account"
          >
            <div className="text-right hidden sm:block">
              {userStatus?.connected && userStatus.instagramUsername ? (
                <>
                  <div className="flex items-center gap-1.5 justify-end">
                    <Instagram className="w-3.5 h-3.5 text-pink-400" />
                    <p className="text-sm font-bold text-white">@{userStatus.instagramUsername}</p>
                  </div>
                  <p className="text-[10px] text-green-400 font-bold uppercase tracking-widest leading-none mt-1">
                    {activeProviderLabel}
                    {savedAccounts.length > 1 ? ` · ${savedAccounts.length} saved` : ''}
                  </p>
                </>
              ) : (
                <>
                  <p className="text-sm font-bold text-white">@{MOCK_ACCOUNT.username}</p>
                  <p className="text-[10px] text-yellow-400 font-bold uppercase tracking-widest leading-none mt-1">
                    Not Connected
                  </p>
                </>
              )}
            </div>

            <div className="w-10 h-10 rounded-xl border-2 border-white/20 p-0.5 overflow-hidden flex-shrink-0">
              <img
                src={
                  userStatus?.connected && userStatus.instagramProfilePictureUrl
                    ? userStatus.instagramProfilePictureUrl
                    : MOCK_ACCOUNT.profilePictureUrl
                }
                className="w-full h-full object-cover rounded-[7px]"
                alt={userStatus?.instagramUsername ? `@${userStatus.instagramUsername}` : MOCK_ACCOUNT.username}
              />
            </div>

            <ChevronDown
              className={`w-4 h-4 text-white/60 transition-transform duration-200 ${menuOpen ? 'rotate-180' : ''}`}
            />
          </button>

          {menuOpen && (
            <div className="absolute right-0 top-[calc(100%+10px)] w-80 rounded-2xl bg-slate-950/95 backdrop-blur-2xl border border-white/15 shadow-2xl p-3 z-50">
              <div className="flex items-center justify-between px-2 py-1.5 mb-1">
                <span className="text-[11px] font-bold uppercase tracking-wider text-white/50 flex items-center gap-1.5">
                  <ArrowLeftRight className="w-3.5 h-3.5 text-indigo-400" />
                  Switch Account ({savedAccounts.length})
                </span>
                <span className="text-[10px] text-white/35">1 active at a time</span>
              </div>

              {switcherError && (
                <div className="mb-2 px-3 py-2 rounded-xl bg-rose-500/15 border border-rose-500/30 text-xs text-rose-200">
                  {switcherError}
                </div>
              )}

              <div className="space-y-1 max-h-64 overflow-y-auto pr-0.5">
                {savedAccounts.length === 0 ? (
                  <p className="text-xs text-white/45 px-2 py-3 text-center">No saved accounts yet.</p>
                ) : (
                  savedAccounts.map((acc) => {
                    const isSwitching = switchingKey === acc.accountKey;
                    const isRemoving = removingKey === acc.accountKey;
                    return (
                      <div
                        key={acc.accountKey}
                        onClick={() => handleSwitchAccount(acc.accountKey)}
                        role="button"
                        tabIndex={0}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') handleSwitchAccount(acc.accountKey);
                        }}
                        className={`w-full flex items-center gap-2.5 p-2 rounded-xl border transition-all cursor-pointer ${
                          acc.isActive
                            ? 'bg-indigo-500/20 border-indigo-400/40'
                            : 'bg-white/[0.03] hover:bg-white/10 border-white/5'
                        }`}
                      >
                        <div className="w-9 h-9 rounded-lg overflow-hidden border border-white/15 flex-shrink-0 bg-white/5">
                          <img
                            src={acc.profilePictureUrl || MOCK_ACCOUNT.profilePictureUrl}
                            alt={acc.username || acc.instagramUserId}
                            className="w-full h-full object-cover"
                          />
                        </div>

                        <div className="min-w-0 flex-1">
                          <p className="text-xs font-bold text-white truncate">
                            @{acc.username || acc.instagramUserId}
                          </p>
                          <div className="flex items-center gap-1.5 mt-0.5">
                            <span
                              className={`px-1.5 py-0.5 rounded text-[9px] font-bold uppercase tracking-wider ${
                                acc.authProvider === 'instagram'
                                  ? 'bg-pink-500/20 text-pink-200 border border-pink-500/30'
                                  : 'bg-blue-500/20 text-blue-200 border border-blue-500/30'
                              }`}
                            >
                              {acc.authProvider === 'instagram' ? 'Instagram Direct' : 'Facebook Page'}
                            </span>
                            {acc.isActive && (
                              <span className="text-[9px] font-bold uppercase text-emerald-400">Active</span>
                            )}
                          </div>
                        </div>

                        <div className="flex items-center gap-1 flex-shrink-0">
                          {isSwitching ? (
                            <Loader2 className="w-4 h-4 text-indigo-300 animate-spin" />
                          ) : acc.isActive ? (
                            <Check className="w-4 h-4 text-emerald-400" />
                          ) : null}

                          <button
                            type="button"
                            onClick={(e) => handleRemoveSavedAccount(e, acc.accountKey)}
                            disabled={isRemoving || Boolean(switchingKey)}
                            title="Remove saved account"
                            className="p-1.5 rounded-lg text-white/35 hover:text-rose-300 hover:bg-rose-500/15 transition-colors disabled:opacity-40"
                          >
                            {isRemoving ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <Trash2 className="w-3.5 h-3.5" />
                            )}
                          </button>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>

              <div className="mt-2.5 pt-2.5 border-t border-white/10 space-y-1.5">
                <button
                  type="button"
                  onClick={() => handleAddAccount('instagram')}
                  disabled={Boolean(connectingMode)}
                  className="w-full flex items-center justify-center gap-2 px-3 py-2 rounded-xl bg-gradient-to-r from-pink-500/20 to-indigo-500/20 hover:from-pink-500/30 hover:to-indigo-500/30 border border-pink-500/30 text-xs font-bold text-white transition-all disabled:opacity-50"
                >
                  {connectingMode === 'instagram' ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Plus className="w-3.5 h-3.5" />
                  )}
                  {connectingMode === 'instagram' ? 'Connecting...' : 'Add Instagram Direct Account'}
                </button>

                <button
                  type="button"
                  onClick={() => handleAddAccount('facebook')}
                  disabled={Boolean(connectingMode)}
                  className="w-full flex items-center justify-center gap-2 px-3 py-2 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-xs font-semibold text-white/85 transition-all disabled:opacity-50"
                >
                  {connectingMode === 'facebook' ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Plus className="w-3.5 h-3.5" />
                  )}
                  {connectingMode === 'facebook' ? 'Connecting...' : 'Add via Facebook Page'}
                </button>
              </div>
            </div>
          )}

          {userStatus?.connected && (
            <button
              onClick={handleDisconnectInstagram}
              disabled={disconnecting}
              title="Disconnect active Instagram account"
              className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-red-500/10 hover:bg-red-500/20 text-red-300 border border-red-500/20 text-xs font-semibold transition-colors disabled:opacity-50"
            >
              <Unlink className="w-3.5 h-3.5" />
              <span className="hidden md:inline">{disconnecting ? 'Disconnecting...' : 'Disconnect'}</span>
            </button>
          )}
        </div>
      </div>
    </header>
  );
}
