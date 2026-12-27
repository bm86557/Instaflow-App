export type CommentIntent = 'lead' | 'question' | 'support' | 'positive' | 'general';
export type ReplyTone = 'friendly' | 'professional' | 'sales' | 'supportive';
export type ReplyChannelMode = 'comment' | 'dm' | 'both';
export type EngagementFilter = 'all' | 'unreplied' | 'priority' | 'replied' | 'auto_replied' | 'resolved' | 'hidden';

export interface CommentReplyItem {
  id: string;
  username: string;
  text: string;
  timestamp: string;
}

export interface EngagementComment {
  id: string;
  mediaId: string;
  postCaption: string;
  postImageUrl: string | null;
  postPermalink: string | null;
  username: string;
  text: string;
  timestamp: string;
  likeCount: number;
  hidden: boolean;
  resolved: boolean;
  status: 'unreplied' | 'auto_replied' | 'replied';
  dmSent: boolean;
  intent: CommentIntent;
  replies: CommentReplyItem[];
}

export interface EngagementPostSummary {
  id: string;
  caption: string;
  imageUrl: string | null;
  commentsCount: number;
  timestamp: string | null;
}

export interface BrandVoiceConfig {
  businessName: string;
  brandDescription: string;
  defaultTone: ReplyTone;
}

export interface AiSuggestionOption {
  label: string;
  text: string;
}

export interface EngagementInboxResponse {
  success: boolean;
  account: {
    instagramUserId: string;
    username: string;
    authProvider: 'instagram' | 'facebook';
  };
  brandVoice: BrandVoiceConfig;
  posts: EngagementPostSummary[];
  items: EngagementComment[];
  warning?: string | null;
  fingerprint: string;
  syncedAt: string;
}
