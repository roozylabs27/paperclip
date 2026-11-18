import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  classifyAntigravityQuotaError,
  createVaultStateStore,
  parseVaultAccounts,
  selectVaultCandidates,
} from "./vault.js";
import type { AntigravityVaultAccount } from "../types.js";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

function account(id: string, priority: number, enabled = true): AntigravityVaultAccount {
  return {
    id,
    label: `Account ${id}`,
    email: `${id}@example.com`,
    envKey: `ANTIGRAVITY_VAULT_${id.toUpperCase()}`,
    secretId: `secret-${id}`,
    priority,
    enabled,
  };
}

describe("classifyAntigravityQuotaError", () => {
  it("detects 429 / RESOURCE_EXHAUSTED / quota messages with seconds retry hint", () => {
    const res = classifyAntigravityQuotaError({
      exitCode: 1,
      stderr: "Error 429 RESOURCE_EXHAUSTED: Model quota exhausted. Retry after 120s.",
    });
    expect(res.isQuotaError).toBe(true);
    expect(res.retryAfterMs).toBe(120_000);
  });

  it("detects quota exhausted in hours/minutes and returns fallback duration when missing", () => {
    const withMinutes = classifyAntigravityQuotaError({
      exitCode: 1,
      stderr: "Rate limit exceeded, please try again in 15m",
    });
    expect(withMinutes.isQuotaError).toBe(true);
    expect(withMinutes.retryAfterMs).toBe(900_000);

    const noHint = classifyAntigravityQuotaError({
      exitCode: 1,
      stderr: "You have exhausted your capacity on this model.",
    });
    expect(noHint.isQuotaError).toBe(true);
    expect(noHint.retryAfterMs).toBe(300_000);
  });

  it("flags authentication required separately from quota errors", () => {
    const res = classifyAntigravityQuotaError({
      exitCode: 1,
      stderr: "Authentication required. Error getting token source.",
    });
    expect(res.isQuotaError).toBe(false);
    expect(res.isAuthError).toBe(true);
  });

  it("does not misclassify ordinary syntax or runtime errors as quota", () => {
    const res = classifyAntigravityQuotaError({
      exitCode: 1,
      stderr: "TypeError: Cannot read properties of undefined",
    });
    expect(res.isQuotaError).toBe(false);
    expect(res.isAuthError).toBe(false);
  });
});

describe("vault state & candidate selection", () => {
  it("skips disabled or cooling-down accounts and picks next available by priority", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-vault-test-"));
    tempDirs.push(dir);
    const store = createVaultStateStore(path.join(dir, "vault-state.json"));
    const now = Date.UTC(2026, 10, 18, 12, 0, 0);

    await store.markCooldown({
      companyId: "c1",
      secretId: "secret-a",
      scopeKey: "gemini-4-hydrogen-high",
      cooldownUntilMs: now + 300_000,
      reason: "429 quota",
      nowMs: now,
    });

    const state = await store.read(now);
    const result = selectVaultCandidates({
      companyId: "c1",
      accounts: [account("b", 2), account("a", 1), account("c", 3, false)],
      state,
      scopeKey: "gemini-4-hydrogen-high",
      nowMs: now,
    });

    expect(result.candidates.map((a) => a.id)).toEqual(["b"]);
    expect(result.earliestRetryAtIso).toBe(new Date(now + 300_000).toISOString());
  });

  it("isolates cooldown per model scope so Account A still works on other models", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-vault-test-"));
    tempDirs.push(dir);
    const store = createVaultStateStore(path.join(dir, "vault-state.json"));
    const now = Date.UTC(2026, 10, 18, 12, 0, 0);

    await store.markCooldown({
      companyId: "c1",
      secretId: "secret-a",
      scopeKey: "claude-opus-5-5-high",
      cooldownUntilMs: now + 300_000,
      reason: "model quota reached",
      nowMs: now,
    });

    const state = await store.read(now);
    const otherModel = selectVaultCandidates({
      companyId: "c1",
      accounts: [account("a", 1), account("b", 2)],
      state,
      scopeKey: "gemini-3.8-flash-medium",
      nowMs: now,
    });

    expect(otherModel.candidates.map((a) => a.id)).toEqual(["a", "b"]);
  });

  it("validates vaultAccounts metadata cleanly", () => {
    const parsed = parseVaultAccounts([
      account("b", 2),
      { invalid: true },
      account("a", 1),
    ]);
    expect(parsed.map((item) => item.id)).toEqual(["b", "a"]);
  });
});
