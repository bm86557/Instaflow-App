import { auth } from '../lib/firebase';
import {
  AiSuggestionOption,
  BrandVoiceConfig,
  EngagementInboxResponse,
  ReplyChannelMode,
  ReplyTone
} from '../types/engagementTypes';

async function getAuthHeaders(): Promise<Record<string, string>> {
  const user = auth.currentUser;
  if (!user) throw new Error('User not authenticated');
  const token = await user.getIdToken();
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json'
  };
}

export async function fetchEngagementInbox(signal?: AbortSignal): Promise<EngagementInboxResponse> {
  const headers = await getAuthHeaders();
  const res = await fetch('/api/engagement/inbox', { method: 'GET', headers, signal });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || err.details || 'Failed to load engagement inbox');
  }
  return res.json();
}

export async function sendEngagementReply(payload: {
  commentId: string;
  mediaId: string;
  commenterUsername: string;
  originalComment: string;
  message: string;
  mode: ReplyChannelMode;
}): Promise<{ success: boolean; replyId?: string | null; dmSent?: boolean; dmError?: string | null }> {
  const headers = await getAuthHeaders();
  const res = await fetch('/api/engagement/reply', {
    method: 'POST',
    headers,
    body: JSON.stringify(payload)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || data.details || 'Failed to send reply');
  return data;
}

export async function fetchAiReplySuggestions(payload: {
  commentText: string;
  commenterUsername: string;
  postCaption: string;
  tone: ReplyTone;
  brandContext: string;
  businessName: string;
  mode: ReplyChannelMode;
}): Promise<{ success: boolean; provider: string; fallbackReason?: string; suggestions: AiSuggestionOption[] }> {
  const headers = await getAuthHeaders();
  const res = await fetch('/api/engagement/ai-suggest', {
    method: 'POST',
    headers,
    body: JSON.stringify(payload)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Failed to generate AI suggestions');
  return data;
}

export async function toggleCommentHidden(
  commentId: string,
  hide: boolean,
  commentSnapshot?: Record<string, any>
): Promise<{ success: boolean; hidden: boolean }> {
  const headers = await getAuthHeaders();
  const res = await fetch('/api/engagement/hide', {
    method: 'POST',
    headers,
    body: JSON.stringify({ commentId, hide, commentSnapshot })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Failed to update comment visibility');
  return data;
}

export async function deleteEngagementComment(commentId: string): Promise<{ success: boolean; deletedId: string }> {
  const headers = await getAuthHeaders();
  const res = await fetch(`/api/engagement/comments/${encodeURIComponent(commentId)}`, {
    method: 'DELETE',
    headers
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || data.details || 'Failed to delete comment on Instagram');
  return data;
}

export async function toggleCommentResolved(commentId: string, resolved: boolean): Promise<{ success: boolean; resolved: boolean }> {
  const headers = await getAuthHeaders();
  const res = await fetch('/api/engagement/resolve', {
    method: 'POST',
    headers,
    body: JSON.stringify({ commentId, resolved })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Failed to update resolved state');
  return data;
}

export async function saveBrandVoice(brandVoice: BrandVoiceConfig): Promise<{ success: boolean; brandVoice: BrandVoiceConfig }> {
  const headers = await getAuthHeaders();
  const res = await fetch('/api/engagement/brand-voice', {
    method: 'POST',
    headers,
    body: JSON.stringify(brandVoice)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Failed to save brand voice');
  return data;
}
