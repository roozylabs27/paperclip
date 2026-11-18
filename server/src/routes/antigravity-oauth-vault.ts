import { randomUUID } from "node:crypto";
import { Router } from "express";
import type { Db } from "@paperclipai/db";
import {
  createVaultStateStore,
  parseVaultCredentialPayload,
  resolveCredentialEmail,
  resolveDefaultVaultStatePath,
  startAntigravityOAuthLogin,
  type AntigravityLoginAttemptView,
  type AntigravityOAuthLoginController,
} from "@paperclipai/adapter-antigravity-local/server";
import { notFound, unprocessable } from "../errors.js";
import { logActivity } from "../services/activity-log.js";
import { secretService } from "../services/secrets.js";
import { assertBoard, assertCompanyAccess, getActorInfo } from "./authz.js";

interface ActiveLoginSession {
  companyId: string;
  label?: string;
  controller: AntigravityOAuthLoginController;
  persistPromise?: Promise<void>;
  createdAtMs: number;
}

const LOGIN_SESSION_TTL_MS = 10 * 60_000;

function sanitizeSlug(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "account";
}

function buildVaultEnvKey(emailOrLabel: string): string {
  const token = emailOrLabel
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 24);
  const suffix = randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase();
  return `ANTIGRAVITY_VAULT_${token || "ACCT"}_${suffix}`;
}

async function waitForAuthUrlBriefly(
  controller: AntigravityOAuthLoginController,
  maxWaitMs = 2_500,
): Promise<AntigravityLoginAttemptView> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    const state = controller.getState();
    if (state.authorizationUrl || state.status === "failed" || state.status === "aborted") {
      return state;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return controller.getState();
}

export function antigravityOAuthVaultRoutes(db: Db) {
  const router = Router();
  const secrets = secretService(db);
  const sessions = new Map<string, ActiveLoginSession>();

  function pruneStaleSessions() {
    const cutoff = Date.now() - LOGIN_SESSION_TTL_MS;
    for (const [id, entry] of sessions.entries()) {
      if (entry.createdAtMs < cutoff) {
        void entry.controller.abort().catch(() => undefined);
        sessions.delete(id);
      }
    }
  }

  async function ensurePersistedSecret(
    entry: ActiveLoginSession,
    actorId: string,
  ): Promise<AntigravityLoginAttemptView> {
    const state = entry.controller.getState();
    if (state.status !== "completed" || state.account) {
      return state;
    }
    if (!entry.persistPromise) {
      entry.persistPromise = (async () => {
        const credential = entry.controller.getCompletedCredential();
        if (!credential) {
          throw unprocessable("OAuth session completed without credential payload");
        }
        const identity = credential.email ?? entry.label ?? "google-oauth";
        const suffix = randomUUID().slice(0, 6);
        const secretName = `antigravity-oauth-${sanitizeSlug(identity)}-${suffix}`;
        const envKey = buildVaultEnvKey(identity);

        const created = await secrets.create(
          entry.companyId,
          {
            name: secretName,
            provider: "local_encrypted",
            value: JSON.stringify(credential),
            description: `Antigravity Google OAuth credential (${credential.email ?? entry.label ?? "OAuth account"})`,
          },
          { userId: actorId, agentId: null },
        );

        await logActivity(db, {
          companyId: entry.companyId,
          actorType: "user",
          actorId,
          action: "antigravity_vault.account_connected",
          entityType: "secret",
          entityId: created.id,
          details: {
            secretName: created.name,
            email: credential.email ?? null,
            envKey,
          },
        });

        entry.controller.setAccountSaved({
          secretId: created.id,
          secretName: created.name,
          ...(credential.email ? { email: credential.email } : {}),
          envKey,
        });
      })();
    }
    await entry.persistPromise;
    return entry.controller.getState();
  }

  router.post("/companies/:companyId/antigravity-vault/login/start", async (req, res) => {
    assertBoard(req);
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    pruneStaleSessions();

    const label = typeof req.body?.label === "string" ? req.body.label.trim() : undefined;
    const command = typeof req.body?.command === "string" && req.body.command.trim()
      ? req.body.command.trim()
      : undefined;

    const controller = startAntigravityOAuthLogin({ ...(command ? { command } : {}) });
    sessions.set(controller.sessionId, {
      companyId,
      ...(label ? { label } : {}),
      controller,
      createdAtMs: Date.now(),
    });

    const state = await waitForAuthUrlBriefly(controller);
    res.status(201).json(state);
  });

  router.post("/companies/:companyId/antigravity-vault/login/:sessionId/complete", async (req, res) => {
    assertBoard(req);
    const companyId = req.params.companyId as string;
    const sessionId = req.params.sessionId as string;
    assertCompanyAccess(req, companyId);

    const entry = sessions.get(sessionId);
    if (!entry || entry.companyId !== companyId) {
      throw notFound("Antigravity OAuth login session not found");
    }
    const codeOrUrl = typeof req.body?.codeOrUrl === "string" ? req.body.codeOrUrl.trim() : "";
    if (!codeOrUrl) {
      throw unprocessable("Authorization code or callback URL is required");
    }
    if (typeof req.body?.label === "string" && req.body.label.trim()) {
      entry.label = req.body.label.trim();
    }

    try {
      await entry.controller.submitCode(codeOrUrl);
    } catch (err) {
      throw unprocessable(err instanceof Error ? err.message : "Failed to submit authorization code");
    }

    const actor = getActorInfo(req);
    const nextState = await ensurePersistedSecret(entry, actor.actorId);
    res.json(nextState);
  });

  router.get("/companies/:companyId/antigravity-vault/login/:sessionId", async (req, res) => {
    assertBoard(req);
    const companyId = req.params.companyId as string;
    const sessionId = req.params.sessionId as string;
    assertCompanyAccess(req, companyId);

    const entry = sessions.get(sessionId);
    if (!entry || entry.companyId !== companyId) {
      throw notFound("Antigravity OAuth login session not found");
    }

    const actor = getActorInfo(req);
    const nextState = await ensurePersistedSecret(entry, actor.actorId);
    res.json(nextState);
  });

  router.post("/companies/:companyId/antigravity-vault/login/:sessionId/abort", async (req, res) => {
    assertBoard(req);
    const companyId = req.params.companyId as string;
    const sessionId = req.params.sessionId as string;
    assertCompanyAccess(req, companyId);

    const entry = sessions.get(sessionId);
    if (!entry || entry.companyId !== companyId) {
      res.json({ ok: true });
      return;
    }
    await entry.controller.abort();
    sessions.delete(sessionId);
    res.json({ ok: true });
  });

  router.get("/companies/:companyId/antigravity-vault/status", async (req, res) => {
    assertBoard(req);
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);

    const store = createVaultStateStore(resolveDefaultVaultStatePath());
    const state = await store.read();
    const cooldowns = state.cooldowns
      .filter((item) => item.companyId === companyId)
      .map((item) => ({
        secretId: item.secretId,
        scopeKey: item.scopeKey,
        cooldownUntilMs: item.cooldownUntilMs,
        reason: item.reason,
      }));
    res.json({ cooldowns });
  });

  router.get("/companies/:companyId/antigravity-vault/accounts", async (req, res) => {
    assertBoard(req);
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);

    const allSecrets = await secrets.list(companyId);
    const vaultSecrets = allSecrets.filter(
      (s) => s.name.startsWith("antigravity-oauth-") && s.status === "active",
    );

    const accounts = vaultSecrets.map((s) => {
      const match = s.description?.match(/credential \(([^)]+)\)/);
      const email = match && match[1]?.includes("@") ? match[1] : undefined;
      const label = match ? match[1] : s.name;
      return {
        secretId: s.id,
        secretName: s.name,
        label,
        email,
        createdAt: s.createdAt,
      };
    });

    res.json({ accounts });
  });

  router.post("/companies/:companyId/antigravity-vault/cooldown/clear", async (req, res) => {
    assertBoard(req);
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const secretId = typeof req.body?.secretId === "string" ? req.body.secretId.trim() : "";
    if (!secretId) {
      throw unprocessable("secretId is required");
    }
    const scopeKey = typeof req.body?.scopeKey === "string" && req.body.scopeKey.trim()
      ? req.body.scopeKey.trim()
      : undefined;

    const store = createVaultStateStore(resolveDefaultVaultStatePath());
    await store.clearCooldown({ companyId, secretId, ...(scopeKey ? { scopeKey } : {}) });
    res.json({ ok: true });
  });

  router.post("/companies/:companyId/antigravity-vault/resolve-email", async (req, res) => {
    assertBoard(req);
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const secretId = typeof req.body?.secretId === "string" ? req.body.secretId.trim() : "";
    if (!secretId) {
      throw unprocessable("secretId is required");
    }

    const resolved = await secrets.resolveAdapterConfigForRuntime(
      companyId,
      {
        env: {
          PAYLOAD: { type: "secret_ref", secretId, version: "latest" },
        },
      },
      undefined,
      { userSecretMediation: "owner_scoped" },
    );
    const env = (resolved.config.env ?? {}) as Record<string, unknown>;
    const payload = parseVaultCredentialPayload(env.PAYLOAD);
    if (!payload) {
      res.json({ email: null });
      return;
    }
    const email = payload.email ?? (await resolveCredentialEmail(payload.tokenFiles)) ?? null;
    res.json({ email });
  });

  return router;
}
