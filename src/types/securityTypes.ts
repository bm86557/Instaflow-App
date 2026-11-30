export interface SafetyGuardrails {
  globalAutomationPaused: boolean;
  hourlyReplyLimit: number;
  userCooldownMinutes: number;
  autoPauseOnErrors: boolean;
}

export interface SecurityAuditEntry {
  id: string;
  action: string;
  severity: 'info' | 'warning' | 'critical';
  detail: string;
  instagramUserId: string | null;
  timestamp: string;
}

export interface DiagnosticCheck {
  id: string;
  label: string;
  status: 'pass' | 'warn' | 'fail';
  detail: string;
}

export interface DiagnosticsResult {
  success: boolean;
  overallStatus: 'pass' | 'warn' | 'fail';
  latencyMs: number | null;
  checkedAt: string;
  checks: DiagnosticCheck[];
}

export interface SecurityOverview {
  success: boolean;
  securityScore: number;
  account: {
    instagramUserId: string | null;
    username: string;
    authProvider: 'instagram' | 'facebook';
    connected: boolean;
  };
  identity: {
    email: string;
    emailVerified: boolean;
    lastSignInTime: string | null;
    tokensValidAfterTime: string | null;
  };
  vault: {
    hasToken: boolean;
    tokenEncrypted: boolean;
    maskedToken: string | null;
    tokenType: string;
    expiresAt: string | null;
    daysRemaining: number | null;
    connectedAt: string | null;
  };
  guardrails: SafetyGuardrails;
  stats: {
    activeRulesCount: number;
    pendingPostsCount: number;
  };
  auditLogs: SecurityAuditEntry[];
}
