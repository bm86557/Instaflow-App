// Automation Rules Types

export interface AutomationRule {
  // Rule Identity
  ruleId: string;
  userId: string;
  
  // Rule Configuration
  keyword: string;
  replyMessage: string;
  dmMessage?: string | null;
  narration?: string | null;
  type: 'COMMENT' | 'MESSAGE' | 'ALL';
  targetMediaId?: string | null;
  targetMediaCaption?: string | null;
  targetMediaUrl?: string | null;
  
  // Status & Control
  enabled: boolean;
  priority: number;
  
  // Performance Metrics
  triggerCount: number;
  successCount: number;
  failureCount: number;
  lastTriggeredAt: string | null;
  
  // Rate Limiting
  dailyLimit: number;
  dailyUsage: number;
  lastResetAt: string;
  
  // Timestamps
  createdAt: string;
  updatedAt: string;
}

export interface CreateRuleRequest {
  keyword: string;
  replyMessage: string;
  dmMessage?: string | null;
  narration?: string | null;
  type: 'COMMENT' | 'MESSAGE' | 'ALL';
  targetMediaId?: string | null;
  targetMediaCaption?: string | null;
  targetMediaUrl?: string | null;
  enabled?: boolean;
  priority?: number;
  dailyLimit?: number;
}

export interface InstagramPost {
  id: string;
  caption?: string;
  media_type?: 'IMAGE' | 'VIDEO' | 'CAROUSEL_ALBUM' | string;
  media_url?: string;
  thumbnail_url?: string;
  permalink?: string;
  timestamp?: string;
  like_count?: number;
  comments_count?: number;
}

export interface UpdateRuleRequest {
  keyword?: string;
  replyMessage?: string;
  dmMessage?: string | null;
  narration?: string | null;
  type?: 'COMMENT' | 'MESSAGE' | 'ALL';
  targetMediaId?: string | null;
  targetMediaCaption?: string | null;
  targetMediaUrl?: string | null;
  enabled?: boolean;
  priority?: number;
  dailyLimit?: number;
}

export type AutomationTone = 'friendly' | 'professional' | 'sales' | 'supportive';

export interface AutomationAISuggestRequest {
  keyword: string;
  narration?: string | null;
  type: 'COMMENT' | 'MESSAGE' | 'ALL';
  mode?: 'all' | 'narration' | 'messages';
  tone?: AutomationTone;
  postCaption?: string | null;
}

export interface AutomationAISuggestResponse {
  narration: string;
  exampleTriggers: string[];
  commentReplies: string[];
  dmMessages: string[];
  provider: 'gemini' | 'openai' | 'fallback';
  model?: string;
}

export interface SemanticTestRequest {
  sampleText: string;
  keyword: string;
  narration?: string | null;
}

export interface SemanticTestResponse {
  matched: boolean;
  matchType: 'exact' | 'semantic' | 'none';
  confidence: number;
  reason: string;
  provider: 'exact' | 'gemini' | 'openai' | 'fallback' | 'none';
  model?: string;
}
