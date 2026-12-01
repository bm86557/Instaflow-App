export type SettingsSectionId = 'account' | 'ai' | 'automation' | 'notifications' | 'data';

export interface WorkspaceSettingsResponse {
  success: boolean;
  account: {
    instagramUserId: string | null;
    username: string;
    profilePictureUrl: string | null;
    authProvider: 'instagram' | 'facebook';
    connected: boolean;
    connectedAt: string | null;
    tokenEncrypted: boolean;
  };
  profile: {
    displayName: string;
    email: string;
    emailVerified: boolean;
    timezone: string;
  };
  brandVoice: {
    businessName: string;
    brandDescription: string;
    defaultTone: 'friendly' | 'professional' | 'sales' | 'supportive';
  };
  ai: {
    preferredProvider: 'auto' | 'gemini' | 'openai';
    semanticMatchingEnabled: boolean;
  };
  automation: {
    defaultReplyMode: 'COMMENT' | 'MESSAGE' | 'ALL';
    defaultDailyLimit: number;
    defaultAutoPublish: boolean;
    defaultCaptionFooter: string;
  };
  notifications: {
    notifyAutoReplies: boolean;
    notifyComments: boolean;
    notifyFailures: boolean;
    notifyGrowth: boolean;
    syncIntervalSeconds: 15 | 30 | 60;
  };
  capabilities: {
    geminiConfigured: boolean;
    openaiConfigured: boolean;
  };
}

export interface SettingsUpdatePayload {
  profile: {
    displayName: string;
    timezone: string;
  };
  brandVoice: WorkspaceSettingsResponse['brandVoice'];
  ai: WorkspaceSettingsResponse['ai'];
  automation: WorkspaceSettingsResponse['automation'];
  notifications: WorkspaceSettingsResponse['notifications'];
}
