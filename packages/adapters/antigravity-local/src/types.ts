export interface AntigravityVaultAccount {
  id: string;
  label: string;
  email?: string;
  envKey: string;
  secretId: string;
  priority: number;
  enabled: boolean;
}

export interface AntigravityVaultCredentialPayload {
  version: 1;
  authType: "oauth-personal";
  email?: string;
  /** Relative paths under the isolated `.gemini` directory mapped to file contents. */
  tokenFiles: Record<string, string>;
}

export interface AntigravityVaultCooldownEntry {
  companyId: string;
  secretId: string;
  scopeKey: string;
  cooldownUntilMs: number;
  reason: string;
  updatedAtMs: number;
}

export interface AntigravityVaultStateFile {
  version: 1;
  cooldowns: AntigravityVaultCooldownEntry[];
}

export interface AntigravityQuotaClassification {
  isQuotaError: boolean;
  isAuthError?: boolean;
  reason?: string;
  retryAfterMs?: number;
  retryAtIso?: string;
}

export interface AntigravityLoginAttemptView {
  sessionId: string;
  status: "starting" | "awaiting_code" | "completing" | "completed" | "failed" | "aborted";
  authorizationUrl?: string;
  expiresAt: string;
  error?: string;
  account?: {
    secretId: string;
    secretName: string;
    email?: string;
    envKey: string;
  };
}
