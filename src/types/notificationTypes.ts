export type ActivityCategory =
  | 'auto_reply'
  | 'comment'
  | 'scheduler'
  | 'growth'
  | 'system'
  | 'alert';

export type ActivityFilter = 'all' | 'unread' | ActivityCategory;

export interface ActivityLogMeta {
  status?: string;
  keyword?: string;
  mediaType?: string;
  channel?: string;
  delta?: number;
}

export interface ActivityLogEntry {
  id: string;
  category: ActivityCategory;
  title: string;
  detail: string;
  actor: string | null;
  timestamp: string;
  unread: boolean;
  meta?: ActivityLogMeta;
}

export interface ActivityLogAccount {
  instagramUserId: string;
  username: string;
  authProvider: 'instagram' | 'facebook';
}

export interface ActivityLogResponse {
  success: boolean;
  account: ActivityLogAccount;
  unreadCount: number;
  fingerprint: string;
  syncedAt: string;
  items: ActivityLogEntry[];
}
