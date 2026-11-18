import { api } from "@/api/client";
import type { AntigravityLoginAttemptView } from "@paperclipai/adapter-antigravity-local";

export interface AntigravityVaultCooldownItem {
  secretId: string;
  scopeKey: string;
  cooldownUntilMs: number;
  reason: string;
}

export interface AntigravityCompanyVaultAccountItem {
  secretId: string;
  secretName: string;
  label: string;
  email?: string;
  createdAt?: string;
}

export const antigravityVaultApi = {
  startLogin: (companyId: string, body: { label?: string; command?: string } = {}) =>
    api.post<AntigravityLoginAttemptView>(
      `/companies/${encodeURIComponent(companyId)}/antigravity-vault/login/start`,
      body,
    ),
  completeLogin: (
    companyId: string,
    sessionId: string,
    body: { codeOrUrl: string; label?: string },
  ) =>
    api.post<AntigravityLoginAttemptView>(
      `/companies/${encodeURIComponent(companyId)}/antigravity-vault/login/${encodeURIComponent(sessionId)}/complete`,
      body,
    ),
  getLoginStatus: (companyId: string, sessionId: string) =>
    api.get<AntigravityLoginAttemptView>(
      `/companies/${encodeURIComponent(companyId)}/antigravity-vault/login/${encodeURIComponent(sessionId)}`,
    ),
  abortLogin: (companyId: string, sessionId: string) =>
    api.post<{ ok: boolean }>(
      `/companies/${encodeURIComponent(companyId)}/antigravity-vault/login/${encodeURIComponent(sessionId)}/abort`,
      {},
    ),
  getStatus: (companyId: string) =>
    api.get<{ cooldowns: AntigravityVaultCooldownItem[] }>(
      `/companies/${encodeURIComponent(companyId)}/antigravity-vault/status`,
    ),
  clearCooldown: (companyId: string, secretId: string, scopeKey?: string) =>
    api.post<{ ok: boolean }>(
      `/companies/${encodeURIComponent(companyId)}/antigravity-vault/cooldown/clear`,
      { secretId, ...(scopeKey ? { scopeKey } : {}) },
    ),
  resolveEmail: (companyId: string, secretId: string) =>
    api.post<{ email: string | null }>(
      `/companies/${encodeURIComponent(companyId)}/antigravity-vault/resolve-email`,
      { secretId },
    ),
  getCompanyAccounts: (companyId: string) =>
    api.get<{ accounts: AntigravityCompanyVaultAccountItem[] }>(
      `/companies/${encodeURIComponent(companyId)}/antigravity-vault/accounts`,
    ),
};
