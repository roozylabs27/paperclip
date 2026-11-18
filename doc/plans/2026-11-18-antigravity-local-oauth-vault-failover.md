# Antigravity Local Multi-Auth OAuth Vault & Auto-Failover Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Enable multi-account Google OAuth authentication ("Auth Vault") and automatic quota/rate-limit account switching for `antigravity_local` on Windows/local hosts while keeping `upstream/master` sync conflicts near zero.

**Architecture:** Store each Google OAuth account credential in Paperclip's existing encrypted `companySecrets` vault and reference them via `secret_ref` entries in `adapterConfig.env` (`ANTIGRAVITY_VAULT_ACCT_*`), which Paperclip's core `run-preparation.ts` resolves automatically into `ctx.config.env`. Inside the fork-owned `packages/adapters/antigravity-local` package, execute turns over isolated `agy acp --stdio` sessions (`GEMINI_HOME` + `AGY_ACP_FORCE_FILE_STORAGE="1"`), track per-account/per-model cooldown state on disk, and automatically failover to the next non-cooldown account when quota or rate-limit errors occur—leaving `packages/db`, `heartbeat.ts`, `ai-connections.ts`, `ai-connection-router.ts`, and `AgentConfigForm.tsx` completely untouched.

**Tech Stack:** TypeScript, Node.js (`node:child_process`, `node:fs/promises`, `node:crypto`), Express (`server/src/routes`), React + Vite + `@paperclipai/adapter-utils` (`DESIGN.md` token system), Vitest.

## Global Constraints

1. **Upstream Sync Isolation (Zero-Conflict Boundary):**
   - **DO NOT** modify `packages/db/src/schema/**` or add DB migrations.
   - **DO NOT** modify `packages/shared/src/ai-connections.ts`, `packages/shared/src/ai-connection-router.ts`, `server/src/services/ai-connections.ts`, `server/src/services/ai-connection-router.ts`, `server/src/services/ai-connection-runtime.ts`, `server/src/services/heartbeat.ts`, `server/src/routes/agents.ts`, or `ui/src/components/AgentConfigForm.tsx`.
   - Core repo touch outside fork-owned `antigravity-local` directories is strictly limited to **2 lines** in `server/src/app.ts` (importing and mounting `antigravityOAuthVaultRoutes`).
2. **OAuth Only (No API Keys Required):** Authentication uses `agy acp` `oauth-personal` PKCE browser flow with `AGY_ACP_FORCE_FILE_STORAGE="1"` and isolated `GEMINI_HOME`.
3. **Secret Hygiene:** Raw OAuth refresh/token JSON must NEVER be sent to the browser UI, written to logs, persisted in plain `agent.adapterConfig`, or leaked into the child `agy.EXE` `process.env` (`ANTIGRAVITY_VAULT_*` keys must be stripped from child env before spawning).
4. **Windows & Cross-Platform Safety:** `agy.EXE acp` requires relative `--gemini-dir` (e.g. `.gemini`) and `--app-data-dir` (e.g. `acp-profile`) combined with an absolute `GEMINI_HOME`; never pass an absolute Windows path like `C:\...` to `--app-data-dir`. Do not enforce POSIX-only `process.getuid()` or `0o700` bitmask assertions on Windows (`win32`).
5. **Backward Compatibility:** When an agent has no `vaultAccounts` configured, `execute()` preserves its existing `agy` `-p`/stdin execution path.
6. **UI Token Rule (`DESIGN.md`):** Any UI components under `ui/src/adapters/antigravity-local/` must use design tokens only and pass `pnpm check:token-gates` with zero violations in touched files.

---

## File Structure Map

| File | Action | Owner / Upstream Risk | Responsibility |
| --- | --- | --- | --- |
| `packages/adapters/antigravity-local/src/types.ts` | Create | Fork-only (No upstream conflict) | Shared types for vault account metadata, cooldown entries, OAuth login session state |
| `packages/adapters/antigravity-local/src/server/vault.ts` | Create | Fork-only (No upstream conflict) | Cooldown state store (`antigravity-vault-state.json`), file lock, quota error classifier, next-account selector |
| `packages/adapters/antigravity-local/src/server/acp-client.ts` | Create | Fork-only (No upstream conflict) | Isolated `agy acp --stdio` JSON-RPC client (prompt turn + interactive PKCE OAuth login capture) |
| `packages/adapters/antigravity-local/src/server/execute.ts` | Modify | Fork-only (No upstream conflict) | Read `ctx.config`, strip vault env vars, run multi-account failover loop via `acp-client.ts`, fallback to legacy `-p` when vault is empty |
| `packages/adapters/antigravity-local/src/server/index.ts` | Modify | Fork-only (No upstream conflict) | Export vault login & execution helpers for server route usage |
| `packages/adapters/antigravity-local/src/server/vault.test.ts` | Create | Fork-only | Unit tests for quota detection, cooldown persistence, round-robin/priority selection, exhausted `retryNotBefore` |
| `packages/adapters/antigravity-local/src/server/acp-client.test.ts` | Create | Fork-only | Mock ACP stdio process tests for isolated `GEMINI_HOME`, model/effort RPC, quota error extraction, temp dir cleanup |
| `packages/adapters/antigravity-local/src/server/execute.test.ts` | Modify | Fork-only | Failover tests (Account A quota -> switches to Account B seamlessly; all cooldown -> returns `provider_quota`; env stripping verification) |
| `packages/adapters/antigravity-local/src/ui/build-config.ts` | Modify | Fork-only | Preserve `vaultAccounts` / `vaultRotationMode` cleanly if needed during create/edit |
| `server/src/routes/antigravity-oauth-vault.ts` | Create | Fork-only file | Board-guarded routes (`start`, `status`, `abort`) running `agy acp` PKCE login and storing verified token in `companySecrets` |
| `server/src/__tests__/antigravity-oauth-vault.test.ts` | Create | Fork-only file | Authz (`assertBoard`, `assertCompanyAccess`), secret creation without leaking token to response, login abort cleanup |
| `server/src/app.ts` | Modify (2 lines) | Low-risk additive hook | Import and mount `antigravityOAuthVaultRoutes(db)` |
| `ui/src/adapters/antigravity-local/vault-api.ts` | Create | Fork-only | Typed API calls to `/api/companies/:companyId/antigravity-vault/login/*` |
| `ui/src/adapters/antigravity-local/vault-panel.tsx` | Create | Fork-only | Vault account list, priority/enable toggles, "+ Connect Google OAuth Account" modal/flow, cooldown/status display |
| `ui/src/adapters/antigravity-local/config-fields.tsx` | Modify | Fork-only | Render `AntigravityVaultPanel` inside `AntigravityLocalConfigFields` |

---

### Task 1: Verification Spike — Confirm Windows `agy.EXE acp` Token Storage & Prompt RPC Shapes

**Files:**
- Inspect only (no production edits yet; record observed shapes into Task 2 & Task 3 implementations before finalizing if `agy.EXE` differs)

**Purpose:** Already confirmed that `agy.EXE acp --stdio --gemini-dir .gemini --app-data-dir acp-profile` with `GEMINI_HOME=<tempDir>` and `AGY_ACP_FORCE_FILE_STORAGE=1` starts cleanly with zero stderr errors and advertises `authMethods: ["oauth-personal", ...]`. This task verifies the exact filename written upon `authenticate`, the `session/new` + model + `session/prompt` JSON-RPC methods, and quota error payload on Windows v1.5.4.

- [ ] **Step 1: Probe `authenticate` PKCE URL output & storage path**

Run a one-off PowerShell script that starts `agy.EXE acp --stdio --gemini-dir .gemini --app-data-dir acp-profile` with `GEMINI_HOME=$tmp` and `AGY_ACP_FORCE_FILE_STORAGE="1"`, sends `initialize` then `{"jsonrpc":"2.0","id":2,"method":"authenticate","params":{"methodId":"oauth-personal"}}`, and logs the exact stderr/stdout PKCE URL line, then aborts and removes `$tmp`. Complete one manual browser OAuth test in `$tmp` and inspect the exact directory/filenames created under `$tmp` (never print or commit file contents/tokens—list filenames only).

- [ ] **Step 2: Probe `session/new` & `session/prompt` response schema**

In the temporary test directory, send `initialize` -> `session/new` (`{ cwd, mcpServers: [] }`) and inspect `result.models` / `result.configOptions` / `result.modes` returned by `Antigravity ACP Server 1.5.4`, so Task 3 uses the exact model/effort field names supported by `agy acp`. Clean up `$tmp` afterward.

---

### Task 2: Vault Types, Cooldown State Store & Quota Error Classifier

**Files:**
- Create: `c:/me/roozylabs/projects/paperclip/packages/adapters/antigravity-local/src/types.ts`
- Create: `c:/me/roozylabs/projects/paperclip/packages/adapters/antigravity-local/src/server/vault.ts`
- Test: `c:/me/roozylabs/projects/paperclip/packages/adapters/antigravity-local/src/server/vault.test.ts`

**Interfaces:**
- Consumes: `@paperclipai/adapter-utils`
- Produces:
  - `AntigravityVaultAccount`: `{ id: string; label: string; email?: string; envKey: string; secretId: string; priority: number; enabled: boolean }`
  - `AntigravityVaultCredentialPayload`: `{ version: 1; authType: "oauth-personal"; email?: string; tokenFiles: Record<string, string> }` (serialized JSON stored in `companySecrets`, where `tokenFiles` maps relative path under `GEMINI_HOME` -> file contents, allowing full round-trip materialization regardless of whether `agy` writes 1 token file or `acp_token.json` + companion metadata)
  - `AntigravityQuotaClassification`: `{ isQuotaError: boolean; reason?: string; retryAfterMs?: number; retryAtIso?: string }`
  - `classifyAntigravityQuotaError(input: { exitCode?: number | null; stdout?: string; stderr?: string; errorMessage?: string }): AntigravityQuotaClassification`
  - `AntigravityVaultStateStore`: `load(statePath)`, `selectCandidates(accounts, state, scopeKey, nowMs)`, `markCooldown(statePath, input)`, `clearCooldown(statePath, input)`, `earliestRetryAt(accounts, state, scopeKey, nowMs)`

- [ ] **Step 1: Write failing tests for quota classification, cooldown selection, and state persistence**

Create `packages/adapters/antigravity-local/src/server/vault.test.ts`:

```ts
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  classifyAntigravityQuotaError,
  createVaultStateStore,
  resolveDefaultVaultStatePath,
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
  it("detects 429 / RESOURCE_EXHAUSTED / quota messages with reset hint", () => {
    const res = classifyAntigravityQuotaError({
      exitCode: 1,
      stderr: "Error 429 RESOURCE_EXHAUSTED: Model quota exhausted. Retry after 120s.",
    });
    expect(res.isQuotaError).toBe(true);
    expect(res.retryAfterMs).toBe(120_000);
  });

  it("does not misclassify ordinary syntax or command-not-found errors as quota", () => {
    const res = classifyAntigravityQuotaError({
      exitCode: 1,
      stderr: "TypeError: Cannot read properties of undefined",
    });
    expect(res.isQuotaError).toBe(false);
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
    });

    const state = await store.read();
    const result = selectVaultCandidates({
      companyId: "c1",
      accounts: [account("a", 1), account("b", 2), account("c", 3, false)],
      state,
      scopeKey: "gemini-4-hydrogen-high",
      nowMs: now,
    });

    expect(result.candidates.map((a) => a.id)).toEqual(["b"]);
    expect(result.earliestRetryAtIso).toBe(new Date(now + 300_000).toISOString());
  });

  it("isolates cooldown per model scope so Account A works on another model if only one model hit quota", async () => {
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
    });

    const state = await store.read();
    const otherModel = selectVaultCandidates({
      companyId: "c1",
      accounts: [account("a", 1), account("b", 2)],
      state,
      scopeKey: "gemini-3.8-flash-medium",
      nowMs: now,
    });

    expect(otherModel.candidates.map((a) => a.id)).toEqual(["a", "b"]);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @paperclipai/adapter-antigravity-local exec vitest run src/server/vault.test.ts`
Expected: FAIL because `./vault.js` and `../types.js` do not exist yet.

- [ ] **Step 3: Implement `src/types.ts` and `src/server/vault.ts`**

Create `packages/adapters/antigravity-local/src/types.ts` defining `AntigravityVaultAccount`, `AntigravityVaultCredentialPayload`, `AntigravityVaultCooldownEntry`, `AntigravityVaultStateFile`, and `AntigravityQuotaClassification`.

Create `packages/adapters/antigravity-local/src/server/vault.ts`:
- `resolveDefaultVaultStatePath()`: uses `process.env.PAPERCLIP_HOME` (or `path.join(os.homedir(), ".paperclip")`) -> `antigravity-vault-state.json`.
- `classifyAntigravityQuotaError(...)`: matches HTTP `429`, `RESOURCE_EXHAUSTED`, `quota exhausted`, `rate limit exceeded`, `usage limit`, `too many requests`, `capacity` / `credit` / `exhausted`; parses `retry after <N>s`, ISO timestamp, or defaults backoff (`5 * 60 * 1000` ms) when no explicit reset timestamp is provided.
- `createVaultStateStore(filePath)`: atomic write (`temp + rename`) serialized via an in-process mutex + lockfile retry to prevent concurrent agent runs from clobbering cooldown entries, automatically pruning expired cooldown entries (`cooldownUntilMs <= nowMs`).
- `selectVaultCandidates(...)`: sorts enabled accounts by `priority` ascending (breaking ties with stable order / optional round-robin cursor), partitions into `candidates` (no active cooldown for `companyId:secretId:scopeKey` or `companyId:secretId:*`) and `coolingDown`, and returns `earliestRetryAtIso`.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @paperclipai/adapter-antigravity-local exec vitest run src/server/vault.test.ts`
Expected: PASS (all tests in `vault.test.ts`).

- [ ] **Step 5: Commit**

```bash
git add packages/adapters/antigravity-local/src/types.ts packages/adapters/antigravity-local/src/server/vault.ts packages/adapters/antigravity-local/src/server/vault.test.ts
git commit -m "feat(adapter-antigravity-local): add vault account types, quota classifier, and cooldown store"
```

---

### Task 3: Isolated ACP Client & Ephemeral OAuth Materializer

**Files:**
- Create: `c:/me/roozylabs/projects/paperclip/packages/adapters/antigravity-local/src/server/acp-client.ts`
- Test: `c:/me/roozylabs/projects/paperclip/packages/adapters/antigravity-local/src/server/acp-client.test.ts`

**Interfaces:**
- Consumes: `AntigravityVaultCredentialPayload` (`src/types.ts`)
- Produces:
  - `runAntigravityAcpTurn(input: { command: string; cwd: string; env: Record<string, string>; credential: AntigravityVaultCredentialPayload; model: string; effort?: string; dangerouslySkipPermissions: boolean; extraArgs: string[]; prompt: string; timeoutSec: number; graceSec: number; onLog: AdapterLogFn; onSpawn?: AdapterSpawnFn }): Promise<{ exitCode: number; signal: string | null; timedOut: boolean; output: string; stderr: string; inputTokens: number; outputTokens: number; updatedCredential?: AntigravityVaultCredentialPayload }>`
  - `startAntigravityOAuthLogin(input: { command?: string; timeoutMs?: number }): { sessionId: string; getState: () => AntigravityLoginAttemptState; abort: () => Promise<void> }`

- [ ] **Step 1: Write failing tests for isolated `GEMINI_HOME`, ACP handshake, quota error capture, and cleanup**

Create `packages/adapters/antigravity-local/src/server/acp-client.test.ts`:
- Spawn a tiny Node fake ACP script (`node <script>`) as `command` so tests run deterministically on Windows without touching real Google credentials.
- Test 1 (`runAntigravityAcpTurn`): verifies `AGY_ACP_FORCE_FILE_STORAGE === "1"`, `GEMINI_HOME` points to a fresh temp directory containing the materialized `tokenFiles`, sends `initialize` -> `session/new` -> sets model/effort per Task 1 schema -> sends `session/prompt`, collects streamed assistant chunks into `output` + usage counts, and deletes the temporary `GEMINI_HOME` directory after completion.
- Test 2 (`runAntigravityAcpTurn` quota error): fake ACP returns JSON-RPC error `{ code: 429, message: "RESOURCE_EXHAUSTED: quota exceeded" }` -> verifies `exitCode !== 0` and `stderr` carries the structured error text for `classifyAntigravityQuotaError`.
- Test 3 (`startAntigravityOAuthLogin`): fake ACP prints `Open the following link to authenticate the ACP server: https://accounts.google.com/o/oauth2/v2/auth?...` on stderr and writes a token file inside `$GEMINI_HOME/.gemini/...` before resolving `authenticate` -> verifies `authorizationUrl` is validated (`https://accounts.google.com/o/oauth2/v2/auth`), `tokenFiles` are captured into an `AntigravityVaultCredentialPayload`, and temp dir is removed afterward.

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @paperclipai/adapter-antigravity-local exec vitest run src/server/acp-client.test.ts`
Expected: FAIL because `./acp-client.js` does not exist.

- [ ] **Step 3: Implement `packages/adapters/antigravity-local/src/server/acp-client.ts`**

Implementation rules:
- Materialize `credential.tokenFiles` into an ephemeral temp `geminiHome` validating every relative path stays inside `geminiHome` (no `..` path traversal).
- Spawn `<command> acp --stdio --gemini-dir .gemini --app-data-dir acp-profile` (+ `--dangerously-skip-permissions` when enabled + `extraArgs`) with `env` overriding `GEMINI_HOME: geminiHome` and `AGY_ACP_FORCE_FILE_STORAGE: "1"`, and **never inheriting ambient `GOOGLE_API_KEY` / `GEMINI_API_KEY` / `GOOGLE_APPLICATION_CREDENTIALS` / `ANTIGRAVITY_VAULT_*`**.
- Re-snapshot `tokenFiles` inside `finally` before deleting `geminiHome`; if any token file changed (e.g., refreshed `refresh_token`), return `updatedCredential` so the caller can optionally persist or track it.
- Implement `startAntigravityOAuthLogin`: validate Google PKCE URL strictly (`https://accounts.google.com/o/oauth2/v2/auth`, valid `client_id` + `response_type=code` + loopback `redirect_uri`), wait for `authenticate({ methodId: "oauth-personal" })` completion or abort/timeout (`360_000` ms), verify email via Google `userinfo` endpoint using refreshed `access_token` if available, snapshot `tokenFiles`, and clean up temp directory unconditionally.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @paperclipai/adapter-antigravity-local exec vitest run src/server/acp-client.test.ts`
Expected: PASS (all tests in `acp-client.test.ts`).

- [ ] **Step 5: Commit**

```bash
git add packages/adapters/antigravity-local/src/server/acp-client.ts packages/adapters/antigravity-local/src/server/acp-client.test.ts
git commit -m "feat(adapter-antigravity-local): add isolated ACP client and PKCE OAuth capture"
```

---

### Task 4: Multi-Account Failover Loop in `execute.ts`

**Files:**
- Modify: `c:/me/roozylabs/projects/paperclip/packages/adapters/antigravity-local/src/server/execute.ts`
- Modify: `c:/me/roozylabs/projects/paperclip/packages/adapters/antigravity-local/src/server/index.ts`
- Modify: `c:/me/roozylabs/projects/paperclip/packages/adapters/antigravity-local/src/server/execute.test.ts`

**Interfaces:**
- Consumes: `ctx.config` (`vaultAccounts`, `env`), `vault.ts`, `acp-client.ts`
- Produces: `execute(ctx): Promise<AdapterExecutionResult>` supporting automatic failover across vault accounts + structured `errorFamily: "provider_quota"` when all accounts are exhausted.

- [ ] **Step 1: Add failing failover & secret-stripping tests in `execute.test.ts`**

Add tests in `packages/adapters/antigravity-local/src/server/execute.test.ts`:
- Test A (Auto-switch on quota): Configure `ctx.config.vaultAccounts` with Account A (`priority: 1`, `envKey: "ANTIGRAVITY_VAULT_A"`) and Account B (`priority: 2`, `envKey: "ANTIGRAVITY_VAULT_B"`), with resolved serialized payloads in `ctx.config.env`. Fake `agy` command returns 429 `RESOURCE_EXHAUSTED` when `GEMINI_HOME` contains Account A's token and returns `"ok from B"` when `GEMINI_HOME` contains Account B's token. Assert:
  - `result.exitCode === 0`
  - `result.summary === "ok from B"`
  - `onLog` received a notice switching from Account A to Account B
  - Cooldown state file recorded cooldown for `secret-a`
  - Neither `ANTIGRAVITY_VAULT_A` nor `ANTIGRAVITY_VAULT_B` was present in child process `env`!
- Test B (All accounts exhausted): Both Account A and Account B return quota error. Assert:
  - `result.errorFamily === "provider_quota"`
  - `result.errorCode === "antigravity_vault_exhausted"`
  - `result.retryNotBefore` is a valid future ISO timestamp
- Test C (Legacy compatibility): When `vaultAccounts` is unset/empty, `execute()` runs legacy CLI (`--model`, `--effort`, stdin prompt) unchanged.

- [ ] **Step 2: Run tests to verify new cases fail**

Run: `pnpm --filter @paperclipai/adapter-antigravity-local exec vitest run src/server/execute.test.ts`
Expected: FAIL on the new vault failover tests.

- [ ] **Step 3: Update `packages/adapters/antigravity-local/src/server/execute.ts` and `src/server/index.ts`**

Key edits to `execute.ts`:
- Read config from `const config = (ctx.config && Object.keys(ctx.config).length > 0 ? ctx.config : agent?.adapterConfig || {}) as Record<string, unknown>;`.
- Merge non-secret plain env vars from `config.env` into `childEnv`, **explicitly deleting any key starting with `ANTIGRAVITY_VAULT_`** before passing `childEnv` to `runChildProcess` or `runAntigravityAcpTurn`.
- Parse `config.vaultAccounts` via `AntigravityVaultAccount[]`. If empty, keep existing legacy `runChildProcess` path intact.
- If `vaultAccounts.length > 0`:
  - Resolve each enabled account's JSON payload from `resolvedEnv[account.envKey]` (skipping any missing/invalid entry with a `stderr` warning).
  - Read `AntigravityVaultStateStore` and call `selectVaultCandidates({ companyId: agent.companyId, accounts, state, scopeKey: model, nowMs: Date.now() })`.
  - Iterate through `candidates`:
    - Log `[paperclip] Antigravity vault: running with "${account.email ?? account.label}".\n` via `ctx.onLog("stderr", ...)`.
    - Call `runAntigravityAcpTurn(...)`.
    - If `exitCode === 0 && !timedOut`, return success `AdapterExecutionResult` (with `resultJson: { output, accountId: account.id, accountEmail: account.email }`).
    - Classify error with `classifyAntigravityQuotaError(...)`. If `isQuotaError`:
      - Compute `cooldownUntilMs = Date.now() + (classification.retryAfterMs ?? 5 * 60_000)` and `await store.markCooldown(...)`.
      - If more candidates remain, log `[paperclip] Antigravity vault: account "${account.email ?? account.label}" hit quota limit; switching to next account.\n` and `continue`.
    - Otherwise (non-quota error), return the failure result immediately without masking real task/tool errors.
  - If all candidates were exhausted or already cooling down, return:
    `{ exitCode: 1, signal: null, timedOut: false, model, errorCode: "antigravity_vault_exhausted", errorFamily: "provider_quota", errorMessage: "All configured Antigravity OAuth accounts are cooling down after hitting usage limits.", retryNotBefore: earliestRetryAtIso }`.

Export `startAntigravityOAuthLogin` and vault types/helpers from `packages/adapters/antigravity-local/src/server/index.ts`.

- [ ] **Step 5: Run full package tests, typecheck, and build**

Run: `pnpm --filter @paperclipai/adapter-antigravity-local test; if ($LASTEXITCODE -eq 0) { pnpm --filter @paperclipai/adapter-antigravity-local typecheck }; if ($LASTEXITCODE -eq 0) { pnpm --filter @paperclipai/adapter-antigravity-local build }`
Expected: PASS (exit code 0 across `test`, `typecheck`, `build`).

- [ ] **Step 6: Commit**

```bash
git add packages/adapters/antigravity-local/src/
git commit -m "feat(adapter-antigravity-local): support multi-account OAuth vault failover in execute"
```

---

### Task 5: Dedicated Server OAuth Enrollment Route (`server/src/routes/antigravity-oauth-vault.ts`)

**Files:**
- Create: `c:/me/roozylabs/projects/paperclip/server/src/routes/antigravity-oauth-vault.ts`
- Modify: `c:/me/roozylabs/projects/paperclip/server/src/app.ts` (2 lines: import + `api.use(antigravityOAuthVaultRoutes(db))`)
- Test: `c:/me/roozylabs/projects/paperclip/server/src/__tests__/antigravity-oauth-vault.test.ts`

**Interfaces:**
- Consumes: `@paperclipai/adapter-antigravity-local/server` (`startAntigravityOAuthLogin`), `secretService(db)`, `assertBoard`, `assertCompanyAccess`, `logActivity`
- Produces:
  - `POST /api/companies/:companyId/antigravity-vault/login/start` -> `{ sessionId, authorizationUrl, status, expiresAt }`
  - `GET /api/companies/:companyId/antigravity-vault/login/:sessionId` -> `{ sessionId, status: "pending" | "completed" | "failed" | "aborted", authorizationUrl?, account?: { secretId, secretName, email, envKey }, error? }`
  - `POST /api/companies/:companyId/antigravity-vault/login/:sessionId/abort` -> `{ ok: true }`

- [ ] **Step 1: Write failing route authorization & persistence tests**

Create `server/src/__tests__/antigravity-oauth-vault.test.ts`:
- Test non-board actors and unauthorized company users receive `403`.
- Test `/login/start` returns `authorizationUrl` (`https://accounts.google.com/...`) without returning credentials.
- Test polling `/login/:sessionId` once login succeeds creates a `companySecrets` entry via `secretService(db).create(...)` containing serialized `AntigravityVaultCredentialPayload`, records an activity log entry (`antigravity_vault.account_connected`), and returns ONLY `{ secretId, secretName, email, envKey }` (asserting raw `refresh_token` / `tokenFiles` never appears in JSON response body!).

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @paperclipai/server exec vitest run src/__tests__/antigravity-oauth-vault.test.ts`
Expected: FAIL because `routes/antigravity-oauth-vault.ts` does not exist.

- [ ] **Step 3: Implement `server/src/routes/antigravity-oauth-vault.ts` and mount in `server/src/app.ts`**

Implement bounded in-memory login session registry (scoped by `companyId` + `actorId`, TTL 6 minutes, cleanup on abort/completion, idempotent secret creation per `sessionId` so polling GET twice does not create duplicate secrets).
Add the 2 additive lines to `server/src/app.ts` right beside `aiConnectionRoutes(db, ...)`.

- [ ] **Step 4: Run test & server typecheck to verify they pass**

Run: `pnpm --filter @paperclipai/server exec vitest run src/__tests__/antigravity-oauth-vault.test.ts; if ($LASTEXITCODE -eq 0) { pnpm --filter @paperclipai/server typecheck }`
Expected: PASS (exit code 0).

- [ ] **Step 5: Commit**

```bash
git add server/src/routes/antigravity-oauth-vault.ts server/src/__tests__/antigravity-oauth-vault.test.ts server/src/app.ts
git commit -m "feat(server): add dedicated Antigravity OAuth vault enrollment routes"
```

---

### Task 6: UI Vault Manager in `ui/src/adapters/antigravity-local/`

**Files:**
- Create: `c:/me/roozylabs/projects/paperclip/ui/src/adapters/antigravity-local/vault-api.ts`
- Create: `c:/me/roozylabs/projects/paperclip/ui/src/adapters/antigravity-local/vault-panel.tsx`
- Modify: `c:/me/roozylabs/projects/paperclip/ui/src/adapters/antigravity-local/config-fields.tsx`
- Modify: `c:/me/roozylabs/projects/paperclip/packages/adapters/antigravity-local/src/ui/build-config.ts`
- Modify: `c:/me/roozylabs/projects/paperclip/ui/src/adapters/registry.test.ts`

**Interfaces:**
- Consumes: `antigravity-oauth-vault` API routes + `companyId`, `isCreate`, `config`, `eff`, `mark`, `values`, `set` from `AdapterConfigFieldsProps` (`ui/src/adapters/types.ts`)
- Produces: UI controls inside the Antigravity configuration card (`section === "configuration"` or all sections) to add OAuth accounts, reorder priority (`Move Up` / `Move Down`), toggle active/disabled, remove account bindings, and keep `adapterConfig.env[account.envKey] = { type: "secret_ref", secretId: account.secretId, version: "latest" }` synchronized with `adapterConfig.vaultAccounts` (`mark("adapterConfig", ...)` in edit mode; stored via `envBindings` in create mode when `isCreate` is true, or clearly scoped to saved/company-bound agents if `companyId` is unavailable).

- [ ] **Step 1: Add UI test case in `ui/src/adapters/registry.test.ts` / dedicated `vault-panel.test.tsx`**

Verify that adding/enabling vault accounts produces:
- `adapterConfig.vaultAccounts` array without raw tokens
- matching `{ type: "secret_ref", secretId, version: "latest" }` entries in `adapterConfig.env`
- priority reordering updates `priority` cleanly and marks form dirty (`mark("adapterConfig", ...)`)

- [ ] **Step 2: Run UI test to verify failure**

Run: `pnpm --filter @paperclipai/ui exec vitest run src/adapters/registry.test.ts`
Expected: FAIL on new vault tests.

- [ ] **Step 3: Implement `vault-api.ts`, `vault-panel.tsx`, and wire into `config-fields.tsx`**

Follow `DESIGN.md` token-only rules strictly (use Tailwind theme tokens like `border-border`, `bg-card`, `text-foreground`, `text-muted-foreground`, `Button`, `Field`, `ToggleField`—zero hex colors, zero arbitrary bracket px sizes, zero raw `fontSize`).
In `vault-panel.tsx`:
- Button **"+ Add Google OAuth Account"**: calls `POST /api/companies/:companyId/antigravity-vault/login/start`, opens `authorizationUrl` in a new tab (with clickable fallback link), polls `GET .../login/:sessionId` every 1.5s until `completed`, then appends `{ id, label: email, email, envKey, secretId, priority, enabled: true }` to `vaultAccounts` AND writes `{ type: "secret_ref", secretId, version: "latest" }` into `adapterConfig.env[envKey]`.
- Account list rows: show priority `#1`, `#2`, email/label, Up/Down reorder buttons, Enable toggle, Remove button (removing both metadata entry and `ANTIGRAVITY_VAULT_*` binding from `env` unless shared).
- Note clear UX hint when `vaultAccounts` is non-empty: *"If Account #1 hits model quota or rate limits, Paperclip automatically switches to Account #2 during execution."*

- [ ] **Step 4: Run UI tests, TypeScript check, and token gates**

Run: `pnpm --filter @paperclipai/ui exec vitest run src/adapters/registry.test.ts src/components/AgentConfigForm.render.test.tsx; if ($LASTEXITCODE -eq 0) { pnpm --filter @paperclipai/ui exec tsc --noEmit }`
Run: `node scripts/check-token-gates.mjs` and confirm **0 violations** in `ui/src/adapters/antigravity-local/*`.

- [ ] **Step 5: Commit**

```bash
git add ui/src/adapters/antigravity-local/ packages/adapters/antigravity-local/src/ui/ ui/src/adapters/registry.test.ts
git commit -m "feat(ui): add Antigravity OAuth Vault account manager and failover binding"
```

---

### Task 7: End-to-End Verification & Upstream Sync Safety Check

**Files:**
- Verify only (no new feature code)

- [ ] **Step 1: Verify git diff surface against `upstream/master`**

Run: `git diff --name-only master..HEAD` and confirm **no unintended edits** to `packages/db`, `packages/shared/src/ai-connections*`, `server/src/services/ai-*`, `server/src/services/heartbeat.ts`, `server/src/routes/agents.ts`, or `ui/src/components/AgentConfigForm.tsx` for this feature.

- [ ] **Step 2: Run affected package verification suites**

- `pnpm --filter @paperclipai/adapter-antigravity-local test` & `typecheck` & `build`
- `pnpm --filter @paperclipai/server exec vitest run src/__tests__/antigravity-oauth-vault.test.ts` & `pnpm --filter @paperclipai/server typecheck`
- `pnpm --filter @paperclipai/ui exec vitest run src/adapters/registry.test.ts src/components/AgentConfigForm.render.test.tsx` & `tsc --noEmit`

- [ ] **Step 3: Live manual acceptance test on Windows (`http://localhost:3100`)**

1. Start `pnpm dev` and open Agent Runtime (`/ROOA/agents/roozy/runtime`).
2. Enroll **Google Account A** and **Google Account B** via **"+ Add Google OAuth Account"**; click **Save changes**.
3. Verify in database / API inspection that `adapterConfig.env` contains `secret_ref`s only (no plaintext tokens).
4. Run a task with Account A, verify completion; temporarily mark Account A in cooldown (or reproduce quota limit) and run another task -> confirm log shows automatic failover to Account B and task succeeds.
