import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type {
  AntigravityQuotaClassification,
  AntigravityVaultAccount,
  AntigravityVaultCooldownEntry,
  AntigravityVaultCredentialPayload,
  AntigravityVaultStateFile,
} from "../types.js";

const DEFAULT_COOLDOWN_MS = 5 * 60_000;
const MIN_COOLDOWN_MS = 5_000;
const MAX_COOLDOWN_MS = 24 * 60 * 60_000;

const inProcessQueues = new Map<string, Promise<unknown>>();

function withPathLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = inProcessQueues.get(key) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  inProcessQueues.set(key, next);
  return next.finally(() => {
    if (inProcessQueues.get(key) === next) {
      inProcessQueues.delete(key);
    }
  });
}

/** Resolve the persistent cooldown state path shared across all agents using the vault. */
export function resolveDefaultVaultStatePath(): string {
  const paperclipHome = process.env.PAPERCLIP_HOME?.trim();
  const baseDir = paperclipHome || path.join(os.homedir(), ".paperclip");
  return path.join(baseDir, "antigravity-vault-state.json");
}

/** Parse and sanitize `adapterConfig.vaultAccounts` metadata without ever trusting unknown fields. */
export function parseVaultAccounts(raw: unknown): AntigravityVaultAccount[] {
  if (!Array.isArray(raw)) return [];
  const accounts: AntigravityVaultAccount[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    const label = typeof item.label === "string" ? item.label.trim() : "";
    const envKey = typeof item.envKey === "string" ? item.envKey.trim() : "";
    const secretId = typeof item.secretId === "string" ? item.secretId.trim() : "";
    if (!id || !envKey || !secretId) continue;
    const email = typeof item.email === "string" && item.email.trim() ? item.email.trim() : undefined;
    const priority = typeof item.priority === "number" && Number.isFinite(item.priority)
      ? item.priority
      : accounts.length + 1;
    const enabled = item.enabled !== false;
    accounts.push({
      id,
      label: label || email || id,
      ...(email ? { email } : {}),
      envKey,
      secretId,
      priority,
      enabled,
    });
  }
  return accounts;
}

/** Parse a resolved vault credential JSON string from `ctx.config.env[envKey]`. */
export function parseVaultCredentialPayload(raw: unknown): AntigravityVaultCredentialPayload | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    if (parsed.version !== 1 || parsed.authType !== "oauth-personal") return null;
    if (!parsed.tokenFiles || typeof parsed.tokenFiles !== "object" || Array.isArray(parsed.tokenFiles)) {
      return null;
    }
    const tokenFiles: Record<string, string> = {};
    for (const [relPath, content] of Object.entries(parsed.tokenFiles as Record<string, unknown>)) {
      if (typeof content !== "string") continue;
      if (!relPath || path.isAbsolute(relPath) || relPath.includes("\0")) continue;
      const normalized = path.posix.normalize(relPath.replaceAll("\\", "/"));
      if (normalized.startsWith("..") || normalized === ".") continue;
      tokenFiles[normalized] = content;
    }
    if (Object.keys(tokenFiles).length === 0) return null;
    const email = typeof parsed.email === "string" && parsed.email.trim() ? parsed.email.trim() : undefined;
    return {
      version: 1,
      authType: "oauth-personal",
      ...(email ? { email } : {}),
      tokenFiles,
    };
  } catch {
    return null;
  }
}

function parseRetryDelayMs(text: string): number | undefined {
  const durationMatch = text.match(/(?:retry|try\s+again|reset)\s+(?:after|in)\s+(\d+)\s*(ms|s|sec|seconds|m|min|minutes|h|hr|hours)\b/i);
  if (durationMatch) {
    const amount = Number(durationMatch[1]);
    const unit = durationMatch[2]!.toLowerCase();
    const factor = unit === "ms"
      ? 1
      : unit.startsWith("s")
        ? 1_000
        : unit.startsWith("m")
          ? 60_000
          : 3_600_000;
    const ms = amount * factor;
    if (Number.isFinite(ms) && ms > 0) {
      return Math.min(MAX_COOLDOWN_MS, Math.max(MIN_COOLDOWN_MS, ms));
    }
  }
  const isoMatch = text.match(/\b(20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\b/);
  if (isoMatch) {
    const target = Date.parse(isoMatch[1]!);
    if (Number.isFinite(target) && target > Date.now()) {
      return Math.min(MAX_COOLDOWN_MS, Math.max(MIN_COOLDOWN_MS, target - Date.now()));
    }
  }
  return undefined;
}

/** Classify whether an Antigravity CLI/ACP failure indicates quota exhaustion vs auth vs ordinary error. */
export function classifyAntigravityQuotaError(input: {
  exitCode?: number | null;
  stdout?: string;
  stderr?: string;
  errorMessage?: string;
}): AntigravityQuotaClassification {
  if (input.exitCode === 0 && !input.errorMessage) {
    return { isQuotaError: false, isAuthError: false };
  }
  const combined = [input.errorMessage, input.stderr, input.stdout].filter(Boolean).join("\n");
  if (!combined.trim()) {
    return { isQuotaError: false, isAuthError: false };
  }

  const quotaPattern =
    /\b429\b|RESOURCE_EXHAUSTED|quota\s+(?:exceeded|exhausted|reached|limit)|rate\s+limit(?:\s+exceeded)?|usage\s+limit|too\s+many\s+requests|exhausted\s+your\s+capacity|model\s+capacity\s+exhausted/i;
  if (quotaPattern.test(combined)) {
    const retryAfterMs = parseRetryDelayMs(combined) ?? DEFAULT_COOLDOWN_MS;
    return {
      isQuotaError: true,
      isAuthError: false,
      reason: combined.trim().slice(0, 500),
      retryAfterMs,
      retryAtIso: new Date(Date.now() + retryAfterMs).toISOString(),
    };
  }

  const authPattern =
    /Authentication required|invalid_grant|token\s+expired|not\s+logged\s+into\s+Antigravity|error\s+getting\s+token\s+source/i;
  if (authPattern.test(combined)) {
    return {
      isQuotaError: false,
      isAuthError: true,
      reason: combined.trim().slice(0, 500),
    };
  }

  return { isQuotaError: false, isAuthError: false };
}

function emptyState(): AntigravityVaultStateFile {
  return { version: 1, cooldowns: [] };
}

function pruneExpired(state: AntigravityVaultStateFile, nowMs: number): AntigravityVaultStateFile {
  return {
    version: 1,
    cooldowns: state.cooldowns.filter((entry) => entry.cooldownUntilMs > nowMs),
  };
}

export function createVaultStateStore(filePath = resolveDefaultVaultStatePath()) {
  const normalizedPath = path.resolve(filePath);

  async function readUnlocked(nowMs = Date.now()): Promise<AntigravityVaultStateFile> {
    try {
      const raw = await fs.readFile(normalizedPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<AntigravityVaultStateFile>;
      if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.cooldowns)) {
        return emptyState();
      }
      const valid: AntigravityVaultCooldownEntry[] = parsed.cooldowns.filter(
        (entry): entry is AntigravityVaultCooldownEntry =>
          Boolean(
            entry &&
              typeof entry.companyId === "string" &&
              typeof entry.secretId === "string" &&
              typeof entry.scopeKey === "string" &&
              typeof entry.cooldownUntilMs === "number" &&
              Number.isFinite(entry.cooldownUntilMs),
          ),
      );
      return pruneExpired({ version: 1, cooldowns: valid }, nowMs);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return emptyState();
      }
      return emptyState();
    }
  }

  async function writeUnlocked(state: AntigravityVaultStateFile): Promise<void> {
    await fs.mkdir(path.dirname(normalizedPath), { recursive: true });
    const tempPath = `${normalizedPath}.${randomUUID()}.tmp`;
    await fs.writeFile(tempPath, JSON.stringify(state, null, 2), { encoding: "utf8", mode: 0o600 });
    await fs.rename(tempPath, normalizedPath);
  }

  return {
    filePath: normalizedPath,
    read(nowMs = Date.now()): Promise<AntigravityVaultStateFile> {
      return withPathLock(normalizedPath, () => readUnlocked(nowMs));
    },
    markCooldown(input: {
      companyId: string;
      secretId: string;
      scopeKey: string;
      cooldownUntilMs: number;
      reason: string;
      nowMs?: number;
    }): Promise<AntigravityVaultStateFile> {
      return withPathLock(normalizedPath, async () => {
        const now = input.nowMs ?? Date.now();
        const current = await readUnlocked(now);
        const filtered = current.cooldowns.filter(
          (entry) =>
            !(
              entry.companyId === input.companyId &&
              entry.secretId === input.secretId &&
              entry.scopeKey === input.scopeKey
            ),
        );
        filtered.push({
          companyId: input.companyId,
          secretId: input.secretId,
          scopeKey: input.scopeKey,
          cooldownUntilMs: input.cooldownUntilMs,
          reason: input.reason,
          updatedAtMs: now,
        });
        const next: AntigravityVaultStateFile = { version: 1, cooldowns: filtered };
        await writeUnlocked(next);
        return next;
      });
    },
    clearCooldown(input: {
      companyId: string;
      secretId: string;
      scopeKey?: string;
      nowMs?: number;
    }): Promise<AntigravityVaultStateFile> {
      return withPathLock(normalizedPath, async () => {
        const now = input.nowMs ?? Date.now();
        const current = await readUnlocked(now);
        const next: AntigravityVaultStateFile = {
          version: 1,
          cooldowns: current.cooldowns.filter(
            (entry) =>
              !(
                entry.companyId === input.companyId &&
                entry.secretId === input.secretId &&
                (input.scopeKey === undefined || entry.scopeKey === input.scopeKey)
              ),
          ),
        };
        await writeUnlocked(next);
        return next;
      });
    },
  };
}

/** Select enabled accounts ordered by priority, separating ready vs cooling-down accounts. */
export function selectVaultCandidates(input: {
  companyId: string;
  accounts: AntigravityVaultAccount[];
  state: AntigravityVaultStateFile;
  scopeKey: string;
  nowMs?: number;
}): {
  candidates: AntigravityVaultAccount[];
  coolingDown: Array<{ account: AntigravityVaultAccount; cooldownUntilMs: number; reason: string }>;
  earliestRetryAtIso?: string;
} {
  const now = input.nowMs ?? Date.now();
  const ordered = [...input.accounts]
    .filter((account) => account.enabled)
    .sort((a, b) => a.priority - b.priority);

  const candidates: AntigravityVaultAccount[] = [];
  const coolingDown: Array<{ account: AntigravityVaultAccount; cooldownUntilMs: number; reason: string }> = [];

  for (const account of ordered) {
    const activeCooldowns = input.state.cooldowns.filter(
      (entry) =>
        entry.companyId === input.companyId &&
        entry.secretId === account.secretId &&
        (entry.scopeKey === input.scopeKey || entry.scopeKey === "*") &&
        entry.cooldownUntilMs > now,
    );
    if (activeCooldowns.length === 0) {
      candidates.push(account);
      continue;
    }
    const maxCooldown = activeCooldowns.reduce((acc, cur) =>
      cur.cooldownUntilMs > acc.cooldownUntilMs ? cur : acc,
    );
    coolingDown.push({
      account,
      cooldownUntilMs: maxCooldown.cooldownUntilMs,
      reason: maxCooldown.reason,
    });
  }

  const earliestMs = coolingDown.reduce<number | undefined>(
    (min, entry) => (min === undefined || entry.cooldownUntilMs < min ? entry.cooldownUntilMs : min),
    undefined,
  );

  return {
    candidates,
    coolingDown,
    ...(earliestMs !== undefined ? { earliestRetryAtIso: new Date(earliestMs).toISOString() } : {}),
  };
}
