import { useCallback, useEffect, useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type {
  AntigravityLoginAttemptView,
  AntigravityVaultAccount,
} from "@paperclipai/adapter-antigravity-local";
import { Button } from "@/components/ui/button";
import { queryKeys } from "@/lib/queryKeys";
import { Field } from "../../components/agent-config-primitives";
import {
  antigravityVaultApi,
  type AntigravityCompanyVaultAccountItem,
  type AntigravityVaultCooldownItem,
} from "./vault-api";

interface AntigravityVaultPanelProps {
  companyId?: string;
  isCreate: boolean;
  config: Record<string, unknown>;
  eff: <T>(group: "adapterConfig", field: string, original: T) => T;
  mark: (group: "adapterConfig", field: string, value: unknown) => void;
}

const inputClass =
  "w-full rounded-md border border-border px-2.5 py-1.5 bg-transparent outline-none text-sm font-mono placeholder:text-muted-foreground/40";

function normalizeAccounts(raw: unknown): AntigravityVaultAccount[] {
  if (!Array.isArray(raw)) return [];
  const items: AntigravityVaultAccount[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    const envKey = typeof item.envKey === "string" ? item.envKey.trim() : "";
    const secretId = typeof item.secretId === "string" ? item.secretId.trim() : "";
    if (!id || !envKey || !secretId) continue;
    const email = typeof item.email === "string" && item.email.trim() ? item.email.trim() : undefined;
    const label = typeof item.label === "string" && item.label.trim() ? item.label.trim() : email || id;
    const priority = typeof item.priority === "number" && Number.isFinite(item.priority)
      ? item.priority
      : items.length + 1;
    items.push({
      id,
      label,
      ...(email ? { email } : {}),
      envKey,
      secretId,
      priority,
      enabled: item.enabled !== false,
    });
  }
  return items.sort((a, b) => a.priority - b.priority);
}

function normalizeEnvRecord(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return { ...(raw as Record<string, unknown>) };
}

function reindexPriorities(list: AntigravityVaultAccount[]): AntigravityVaultAccount[] {
  return list.map((item, idx) => ({ ...item, priority: idx + 1 }));
}

function createAccountId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `agy-acc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function buildVaultEnvKey(emailOrLabel: string): string {
  const token = emailOrLabel
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 24);
  const suffix = Math.random().toString(36).slice(2, 8).toUpperCase();
  return `ANTIGRAVITY_VAULT_${token || "ACCT"}_${suffix}`;
}

function formatAccountHeading(acc: AntigravityVaultAccount): string {
  if (acc.email && acc.label && acc.label !== acc.email && !acc.label.startsWith("antigravity-oauth-")) {
    return `${acc.label} (${acc.email})`;
  }
  return acc.email || acc.label;
}

export function AntigravityVaultPanel({
  companyId,
  isCreate,
  config,
  eff,
  mark,
}: AntigravityVaultPanelProps) {
  const effectiveAccounts = useMemo(
    () => normalizeAccounts(eff("adapterConfig", "vaultAccounts", config.vaultAccounts)),
    [eff, config.vaultAccounts],
  );
  const effectiveEnv = useMemo(
    () => normalizeEnvRecord(eff("adapterConfig", "env", config.env)),
    [eff, config.env],
  );
  const effectiveCommand = String(eff("adapterConfig", "command", config.command ?? "") || "").trim();
  const effectiveModel = String(eff("adapterConfig", "model", config.model ?? "") || "").trim();
  const queryClient = useQueryClient();

  const [loginAttempt, setLoginAttempt] = useState<AntigravityLoginAttemptView | null>(null);
  const [accountLabelInput, setAccountLabelInput] = useState("");
  const [codeInput, setCodeInput] = useState("");
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState("");
  const [detectingId, setDetectingId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cooldowns, setCooldowns] = useState<AntigravityVaultCooldownItem[]>([]);
  const [companyVaultAccounts, setCompanyVaultAccounts] = useState<AntigravityCompanyVaultAccountItem[]>([]);
  const [showExistingPicker, setShowExistingPicker] = useState(false);

  const refreshCooldowns = useCallback(async () => {
    if (!companyId || isCreate) return;
    try {
      const res = await antigravityVaultApi.getStatus(companyId);
      setCooldowns(res.cooldowns ?? []);
    } catch {
      // Non-blocking status fetch
    }
  }, [companyId, isCreate]);

  const refreshCompanyAccounts = useCallback(async () => {
    if (!companyId || isCreate) return;
    try {
      const res = await antigravityVaultApi.getCompanyAccounts(companyId);
      setCompanyVaultAccounts(res.accounts ?? []);
    } catch {
      // Non-blocking fetch
    }
  }, [companyId, isCreate]);

  useEffect(() => {
    void refreshCooldowns();
  }, [refreshCooldowns]);

  useEffect(() => {
    void refreshCompanyAccounts();
  }, [refreshCompanyAccounts]);

  const boundSecretIds = useMemo(
    () => new Set(effectiveAccounts.map((a) => a.secretId)),
    [effectiveAccounts],
  );

  const unaddedCompanyAccounts = useMemo(
    () => companyVaultAccounts.filter((a) => !boundSecretIds.has(a.secretId)),
    [companyVaultAccounts, boundSecretIds],
  );

  useEffect(() => {
    if (!companyId || !loginAttempt || loginAttempt.status !== "starting") return;
    let active = true;
    const timer = window.setInterval(async () => {
      try {
        const next = await antigravityVaultApi.getLoginStatus(companyId, loginAttempt.sessionId);
        if (!active) return;
        setLoginAttempt(next);
        if (next.status === "failed" && next.error) setError(next.error);
      } catch {
        // Retry on next interval
      }
    }, 1_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [companyId, loginAttempt]);

  const commitVaultUpdate = (nextAccounts: AntigravityVaultAccount[], nextEnv: Record<string, unknown>) => {
    const normalizedAccounts = reindexPriorities(nextAccounts);
    mark("adapterConfig", "vaultAccounts", normalizedAccounts.length > 0 ? normalizedAccounts : undefined);
    mark("adapterConfig", "env", Object.keys(nextEnv).length > 0 ? nextEnv : undefined);
  };

  const handleStartLogin = async () => {
    if (!companyId) return;
    setError(null);
    setBusy(true);
    setAccountLabelInput("");
    setCodeInput("");
    setCopiedUrl(false);
    try {
      const attempt = await antigravityVaultApi.startLogin(companyId, {
        ...(effectiveCommand ? { command: effectiveCommand } : {}),
      });
      setLoginAttempt(attempt);
      if (attempt.status === "failed" && attempt.error) {
        setError(attempt.error);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to start Google OAuth login.");
    } finally {
      setBusy(false);
    }
  };

  const handleCompleteLogin = async () => {
    if (!companyId || !loginAttempt || !codeInput.trim()) return;
    setError(null);
    setBusy(true);
    const trimmedLabel = accountLabelInput.trim();
    try {
      const res = await antigravityVaultApi.completeLogin(companyId, loginAttempt.sessionId, {
        codeOrUrl: codeInput.trim(),
        ...(trimmedLabel ? { label: trimmedLabel } : {}),
      });
      setLoginAttempt(res);
      if (res.status === "completed" && res.account) {
        const { secretId, secretName, email, envKey } = res.account;
        // Refresh the company secrets query before binding secret_ref into env
        // so EnvironmentVariablesEditor resolves the new secret without showing "Missing secret".
        await queryClient.invalidateQueries({ queryKey: queryKeys.secrets.list(companyId) });
        await queryClient.refetchQueries({ queryKey: queryKeys.secrets.list(companyId) });
        const nextAccounts: AntigravityVaultAccount[] = [
          ...effectiveAccounts,
          {
            id: createAccountId(),
            label: trimmedLabel || email || secretName,
            ...(email ? { email } : {}),
            envKey,
            secretId,
            priority: effectiveAccounts.length + 1,
            enabled: true,
          },
        ];
        const nextEnv: Record<string, unknown> = {
          ...effectiveEnv,
          [envKey]: {
            type: "secret_ref",
            secretId,
            version: "latest",
          },
        };
        commitVaultUpdate(nextAccounts, nextEnv);
        void refreshCompanyAccounts();
        setLoginAttempt(null);
        setAccountLabelInput("");
        setCodeInput("");
      } else if (res.error) {
        setError(res.error);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to complete Google OAuth sign-in.");
    } finally {
      setBusy(false);
    }
  };

  const handleAddExisting = async (acc: AntigravityCompanyVaultAccountItem) => {
    if (!companyId) return;
    setError(null);
    try {
      await queryClient.invalidateQueries({ queryKey: queryKeys.secrets.list(companyId) });
      await queryClient.refetchQueries({ queryKey: queryKeys.secrets.list(companyId) });
      const envKey = buildVaultEnvKey(acc.email || acc.label);
      const nextAccounts: AntigravityVaultAccount[] = [
        ...effectiveAccounts,
        {
          id: createAccountId(),
          label: acc.label || acc.email || acc.secretName,
          ...(acc.email ? { email: acc.email } : {}),
          envKey,
          secretId: acc.secretId,
          priority: effectiveAccounts.length + 1,
          enabled: true,
        },
      ];
      const nextEnv: Record<string, unknown> = {
        ...effectiveEnv,
        [envKey]: {
          type: "secret_ref",
          secretId: acc.secretId,
          version: "latest",
        },
      };
      commitVaultUpdate(nextAccounts, nextEnv);
      setShowExistingPicker(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to bind existing account.");
    }
  };

  const handleAbortLogin = async () => {
    if (!companyId || !loginAttempt) {
      setLoginAttempt(null);
      return;
    }
    try {
      await antigravityVaultApi.abortLogin(companyId, loginAttempt.sessionId);
    } catch {
      // Ignore abort errors on cleanup
    } finally {
      setLoginAttempt(null);
      setAccountLabelInput("");
      setCodeInput("");
      setError(null);
    }
  };

  const handleCopyAuthUrl = async (url: string) => {
    try {
      await navigator.clipboard?.writeText(url);
      setCopiedUrl(true);
      window.setTimeout(() => setCopiedUrl(false), 2_000);
    } catch {
      setError("Could not copy URL automatically; please use Open Google Sign-In.");
    }
  };

  const handleMove = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= effectiveAccounts.length) return;
    const next = [...effectiveAccounts];
    const [item] = next.splice(index, 1);
    next.splice(target, 0, item!);
    commitVaultUpdate(next, effectiveEnv);
  };

  const handleToggleEnabled = (index: number) => {
    const next = effectiveAccounts.map((acc, idx) =>
      idx === index ? { ...acc, enabled: !acc.enabled } : acc,
    );
    commitVaultUpdate(next, effectiveEnv);
  };

  const handleRemove = (index: number) => {
    const removed = effectiveAccounts[index];
    const nextAccounts = effectiveAccounts.filter((_, idx) => idx !== index);
    const nextEnv = { ...effectiveEnv };
    if (removed) {
      delete nextEnv[removed.envKey];
    }
    commitVaultUpdate(nextAccounts, nextEnv);
  };

  const handleSaveLabel = (accId: string) => {
    const trimmed = editingText.trim();
    if (!trimmed) {
      setEditingId(null);
      return;
    }
    const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed);
    const nextAccounts = effectiveAccounts.map((acc) =>
      acc.id === accId
        ? {
            ...acc,
            label: trimmed,
            ...(isEmail ? { email: trimmed } : {}),
          }
        : acc,
    );
    commitVaultUpdate(nextAccounts, effectiveEnv);
    setEditingId(null);
    setEditingText("");
  };

  const handleDetectEmail = async (acc: AntigravityVaultAccount) => {
    if (!companyId) return;
    setError(null);
    setDetectingId(acc.id);
    try {
      const res = await antigravityVaultApi.resolveEmail(companyId, acc.secretId);
      if (res.email) {
        const nextAccounts = effectiveAccounts.map((item) =>
          item.id === acc.id
            ? {
                ...item,
                email: res.email!,
                label: item.label.startsWith("antigravity-oauth-") ? res.email! : item.label,
              }
            : item,
        );
        commitVaultUpdate(nextAccounts, effectiveEnv);
      } else {
        setError(
          `Could not auto-detect Google email for "${acc.label}". Click Edit label to set the email name manually.`,
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to detect email.");
    } finally {
      setDetectingId(null);
    }
  };

  const handleClearCooldown = async (secretId: string) => {
    if (!companyId) return;
    try {
      await antigravityVaultApi.clearCooldown(companyId, secretId);
      await refreshCooldowns();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to clear cooldown.");
    }
  };

  if (isCreate || !companyId) {
    return (
      <Field
        label="OAuth Auth Vault"
        hint="Multi-account Google OAuth failover stores encrypted credentials per company. Save or create the agent first to connect Google OAuth accounts."
      >
        <div className="rounded-md border border-border px-3 py-2 text-xs text-muted-foreground">
          Create the agent first, then add multiple Google OAuth accounts under Runtime configuration.
        </div>
      </Field>
    );
  }

  return (
    <Field
      label="OAuth Auth Vault (Auto-Failover)"
      hint="Connect multiple Google OAuth accounts without using API keys. If account #1 hits a model quota or rate limit, execution automatically fails over to account #2."
    >
      <div className="space-y-2.5">
        {effectiveAccounts.length === 0 ? (
          <div className="rounded-md border border-border px-3 py-2 text-xs text-muted-foreground">
            No vault accounts connected yet. Currently using the host CLI default authentication.
          </div>
        ) : (
          <div className="space-y-2">
            {effectiveAccounts.map((acc, index) => {
              const activeCooldown = cooldowns.find(
                (cd) =>
                  cd.secretId === acc.secretId &&
                  (cd.scopeKey === effectiveModel || cd.scopeKey === "*" || !effectiveModel) &&
                  cd.cooldownUntilMs > Date.now(),
              );
              const isEditing = editingId === acc.id;
              return (
                <div
                  key={acc.id}
                  className="flex flex-col gap-2 rounded-md border border-border bg-muted/20 p-2.5"
                >
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5 text-xs font-medium text-foreground">
                      <span className="font-mono text-muted-foreground">#{acc.priority}</span>
                      <span className="break-all" data-testid={`vault-account-heading-${acc.id}`}>
                        {formatAccountHeading(acc)}
                      </span>
                      {!acc.email && (
                        <span className="rounded border border-border px-1.5 py-0.5 text-xs text-muted-foreground">
                          Email not set
                        </span>
                      )}
                      {!acc.enabled && (
                        <span className="rounded border border-border px-1.5 py-0.5 text-xs text-muted-foreground">
                          Disabled
                        </span>
                      )}
                      {activeCooldown && (
                        <span className="rounded border border-destructive/40 px-1.5 py-0.5 text-xs text-destructive">
                          Cooldown until {new Date(activeCooldown.cooldownUntilMs).toLocaleTimeString()}
                        </span>
                      )}
                    </div>
                    <div className="break-all font-mono text-xs text-muted-foreground">
                      {acc.envKey}
                    </div>
                  </div>

                  {isEditing && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <input
                        type="text"
                        value={editingText}
                        onChange={(e) => setEditingText(e.target.value)}
                        onInput={(e) => setEditingText((e.target as HTMLInputElement).value)}
                        placeholder="user@gmail.com"
                        className={inputClass}
                      />
                      <Button type="button" size="sm" onClick={() => handleSaveLabel(acc.id)}>
                        Save label
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          setEditingId(null);
                          setEditingText("");
                        }}
                      >
                        Cancel
                      </Button>
                    </div>
                  )}

                  <div className="flex flex-wrap items-center gap-1.5">
                    {!acc.email && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={detectingId === acc.id}
                        data-testid={`vault-detect-email-${acc.id}`}
                        onClick={() => handleDetectEmail(acc)}
                      >
                        {detectingId === acc.id ? "Detecting..." : "Detect email"}
                      </Button>
                    )}
                    {!isEditing && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          setEditingId(acc.id);
                          setEditingText(acc.email ?? acc.label);
                        }}
                      >
                        Edit label
                      </Button>
                    )}
                    {activeCooldown && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => handleClearCooldown(acc.secretId)}
                      >
                        Reset cooldown
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={index === 0}
                      data-testid={`vault-move-up-${acc.id}`}
                      onClick={() => handleMove(index, -1)}
                    >
                      Up
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={index === effectiveAccounts.length - 1}
                      data-testid={`vault-move-down-${acc.id}`}
                      onClick={() => handleMove(index, 1)}
                    >
                      Down
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => handleToggleEnabled(index)}
                    >
                      {acc.enabled ? "Disable" : "Enable"}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      data-testid={`vault-remove-${acc.id}`}
                      onClick={() => handleRemove(index)}
                    >
                      Remove
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {loginAttempt && (
          <div className="space-y-2.5 rounded-md border border-border bg-card p-3">
            <div className="text-xs font-medium text-foreground">
              Connect Google OAuth Account
            </div>
            {loginAttempt.authorizationUrl ? (
              <div className="space-y-2">
                <div className="text-xs text-muted-foreground">
                  1. Open Google Sign-In, authorize the account, then paste the callback URL or authorization code below.
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <a
                    href={loginAttempt.authorizationUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center rounded-md border border-border px-2.5 py-1 text-xs font-medium text-foreground hover:bg-muted/40"
                  >
                    Open Google Sign-In
                  </a>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => handleCopyAuthUrl(loginAttempt.authorizationUrl!)}
                  >
                    {copiedUrl ? "Copied URL" : "Copy OAuth URL"}
                  </Button>
                </div>
                <input
                  type="text"
                  data-testid="antigravity-oauth-label-input"
                  value={accountLabelInput}
                  onChange={(e) => setAccountLabelInput(e.target.value)}
                  onInput={(e) => setAccountLabelInput((e.target as HTMLInputElement).value)}
                  placeholder="Email or label (optional)"
                  className={inputClass}
                />
                <input
                  type="text"
                  data-testid="antigravity-oauth-code-input"
                  value={codeInput}
                  onChange={(e) => setCodeInput(e.target.value)}
                  onInput={(e) => setCodeInput((e.target as HTMLInputElement).value)}
                  placeholder="Paste callback URL or code"
                  className={inputClass}
                />
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    disabled={busy || !codeInput.trim()}
                    onClick={handleCompleteLogin}
                  >
                    {busy ? "Completing..." : "Complete Sign-In"}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    onClick={handleAbortLogin}
                  >
                    Cancel
                  </Button>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                <span>Starting isolated Google OAuth flow...</span>
                <Button type="button" variant="outline" size="sm" onClick={handleAbortLogin}>
                  Cancel
                </Button>
              </div>
            )}
          </div>
        )}

        {error && (
          <div className="rounded-md border border-destructive/40 px-3 py-2 text-xs text-destructive">
            {error}
          </div>
        )}

        {!loginAttempt && (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={handleStartLogin}
            >
              {busy ? "Starting..." : "+ Add Google OAuth Account"}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy || isCreate || !companyId}
              data-testid="toggle-company-vault-picker"
              onClick={() => setShowExistingPicker((prev) => !prev)}
            >
              {showExistingPicker
                ? "Hide Company Accounts"
                : `Use Account from Company Vault${unaddedCompanyAccounts.length > 0 ? ` (${unaddedCompanyAccounts.length})` : ""}`}
            </Button>
          </div>
        )}

        {showExistingPicker && !loginAttempt && (
          <div
            className="space-y-2 rounded-md border border-border bg-card p-3"
            data-testid="company-vault-picker-panel"
          >
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-foreground">
                Reuse Account from Company Vault
              </span>
              <span className="text-xs text-muted-foreground">
                Organization encrypted pool
              </span>
            </div>
            {unaddedCompanyAccounts.length === 0 ? (
              <div className="text-xs text-muted-foreground py-1">
                {companyVaultAccounts.length === 0
                  ? "No Google OAuth accounts found in this company yet. Connect a new account using '+ Add Google OAuth Account'."
                  : "All existing company accounts are already bound to this agent."}
              </div>
            ) : (
              <div className="space-y-1.5">
                {unaddedCompanyAccounts.map((acc) => (
                  <div
                    key={acc.secretId}
                    className="flex flex-wrap items-center justify-between gap-2 rounded border border-border/70 bg-background/50 px-2.5 py-1.5 text-xs"
                  >
                    <div className="min-w-0">
                      <span className="font-medium text-foreground">{acc.email || acc.label}</span>
                      <span className="ml-2 font-mono text-[11px] text-muted-foreground">({acc.secretName})</span>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-7 text-xs"
                      data-testid={`bind-company-account-${acc.secretId}`}
                      onClick={() => handleAddExisting(acc)}
                    >
                      Add to Agent
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </Field>
  );
}
