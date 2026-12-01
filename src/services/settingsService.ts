import { auth } from '../lib/firebase';
import { SettingsUpdatePayload, WorkspaceSettingsResponse } from '../types/settingsTypes';

async function getAuthHeaders(): Promise<Record<string, string>> {
  const user = auth.currentUser;
  if (!user) throw new Error('User not authenticated');
  const token = await user.getIdToken();
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json'
  };
}

export async function fetchWorkspaceSettings(): Promise<WorkspaceSettingsResponse> {
  const headers = await getAuthHeaders();
  const res = await fetch('/api/settings', { method: 'GET', headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || data.details || 'Failed to load settings');
  return data;
}

export async function saveWorkspaceSettings(
  payload: SettingsUpdatePayload
): Promise<{ success: boolean; savedAt: string }> {
  const headers = await getAuthHeaders();
  const res = await fetch('/api/settings', {
    method: 'PUT',
    headers,
    body: JSON.stringify(payload)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || data.details || 'Failed to save settings');
  return data;
}

export async function exportConnectedAccountData(): Promise<any> {
  const headers = await getAuthHeaders();
  const res = await fetch('/api/settings/export', { method: 'GET', headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || data.details || 'Failed to export account data');
  return data;
}
