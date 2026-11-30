import { auth } from '../lib/firebase';
import { ActivityLogResponse } from '../types/notificationTypes';

async function getAuthHeaders(): Promise<Record<string, string>> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('User not authenticated');
  }
  const token = await user.getIdToken();
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json'
  };
}

export async function fetchActivityLogs(
  limit = 60,
  signal?: AbortSignal
): Promise<ActivityLogResponse> {
  const headers = await getAuthHeaders();
  const response = await fetch(`/api/notifications?limit=${limit}`, {
    method: 'GET',
    headers,
    signal
  });

  if (!response.ok) {
    const err = await response.json().catch(() => ({}));
    throw new Error(err.error || err.details || 'Failed to load activity logs');
  }

  return response.json();
}

export async function markActivityLogsRead(payload: {
  markAll?: boolean;
  ids?: string[];
}): Promise<{ success: boolean }> {
  const headers = await getAuthHeaders();
  const response = await fetch('/api/notifications/mark-read', {
    method: 'POST',
    headers,
    body: JSON.stringify(payload)
  });

  if (!response.ok) {
    const err = await response.json().catch(() => ({}));
    throw new Error(err.error || err.details || 'Failed to update read status');
  }

  return response.json();
}
