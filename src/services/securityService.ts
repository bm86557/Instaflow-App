import { auth } from '../lib/firebase';
import {
  DiagnosticsResult,
  SafetyGuardrails,
  SecurityOverview
} from '../types/securityTypes';

async function getAuthHeaders(): Promise<Record<string, string>> {
  const user = auth.currentUser;
  if (!user) throw new Error('User not authenticated');
  const token = await user.getIdToken();
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json'
  };
}

export async function fetchSecurityOverview(): Promise<SecurityOverview> {
  const headers = await getAuthHeaders();
  const res = await fetch('/api/security/overview', { method: 'GET', headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || data.details || 'Failed to load security overview');
  return data;
}

export async function runSecurityDiagnostics(): Promise<DiagnosticsResult> {
  const headers = await getAuthHeaders();
  const res = await fetch('/api/security/diagnostics', { method: 'POST', headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || data.details || 'Diagnostics failed');
  return data;
}

export async function encryptVaultToken(): Promise<{ success: boolean; tokenEncrypted: boolean; maskedToken: string | null }> {
  const headers = await getAuthHeaders();
  const res = await fetch('/api/security/vault/encrypt', { method: 'POST', headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || data.details || 'Failed to encrypt token');
  return data;
}

export async function refreshVaultToken(): Promise<{ success: boolean; expiresAt: string; daysRemaining: number }> {
  const headers = await getAuthHeaders();
  const res = await fetch('/api/security/vault/refresh', { method: 'POST', headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || data.details || 'Failed to refresh token');
  return data;
}

export async function updateSafetyGuardrails(guardrails: SafetyGuardrails): Promise<{ success: boolean; guardrails: SafetyGuardrails }> {
  const headers = await getAuthHeaders();
  const res = await fetch('/api/security/guardrails', {
    method: 'POST',
    headers,
    body: JSON.stringify(guardrails)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || data.details || 'Failed to save guardrails');
  return data;
}

export async function revokeAllSessions(): Promise<{ success: boolean; tokensValidAfterTime: string }> {
  const headers = await getAuthHeaders();
  const res = await fetch('/api/security/revoke-sessions', { method: 'POST', headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || data.details || 'Failed to revoke sessions');
  return data;
}

export async function executeZeroTrustPurge(confirmation: string): Promise<{ success: boolean; disabledRules: number; pausedPosts: number }> {
  const headers = await getAuthHeaders();
  const res = await fetch('/api/security/zero-trust-purge', {
    method: 'POST',
    headers,
    body: JSON.stringify({ confirmation })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || data.details || 'Zero-Trust Purge failed');
  return data;
}
