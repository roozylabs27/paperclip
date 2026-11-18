import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AntigravityLoginAttemptView, AntigravityVaultCredentialPayload } from "@paperclipai/adapter-antigravity-local/server";

const mockLoginControllers = vi.hoisted(() => ({
  startAntigravityOAuthLogin: vi.fn(),
  createVaultStateStore: vi.fn(),
  resolveDefaultVaultStatePath: vi.fn(() => "/tmp/test-vault-state.json"),
}));

const mockSecrets = vi.hoisted(() => ({
  create: vi.fn(),
  list: vi.fn(),
}));

const mockLogActivity = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock("@paperclipai/adapter-antigravity-local/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@paperclipai/adapter-antigravity-local/server")>();
  return {
    ...actual,
    startAntigravityOAuthLogin: mockLoginControllers.startAntigravityOAuthLogin,
    createVaultStateStore: mockLoginControllers.createVaultStateStore,
    resolveDefaultVaultStatePath: mockLoginControllers.resolveDefaultVaultStatePath,
  };
});

vi.mock("../services/secrets.js", () => ({
  secretService: () => mockSecrets,
}));

vi.mock("../services/activity-log.js", () => ({
  logActivity: mockLogActivity,
}));

import { antigravityOAuthVaultRoutes } from "../routes/antigravity-oauth-vault.js";
import { errorHandler } from "../middleware/index.js";

function createTestApp(actor: Express.Request["actor"]) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use("/api", antigravityOAuthVaultRoutes({} as any));
  app.use(errorHandler);
  return app;
}

describe("antigravityOAuthVaultRoutes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLoginControllers.createVaultStateStore.mockReturnValue({
      read: vi.fn(async () => ({ version: 1, cooldowns: [] })),
    });
  });

  it("rejects non-board actors and unauthorized company access", async () => {
    const agentApp = createTestApp({
      type: "agent",
      agentId: "agent-1",
      companyId: "c1",
      source: "agent_key",
    });
    const resAgent = await request(agentApp).post("/api/companies/c1/antigravity-vault/login/start");
    expect(resAgent.status).toBe(403);

    const otherUserApp = createTestApp({
      type: "board",
      userId: "user-1",
      companyIds: ["other-company"],
      source: "session",
      isInstanceAdmin: false,
    });
    const resForbidden = await request(otherUserApp).post("/api/companies/c1/antigravity-vault/login/start");
    expect(resForbidden.status).toBe(403);
  });

  it("completes OAuth login, stores encrypted companySecret, logs activity, and never returns raw tokens", async () => {
    const state: AntigravityLoginAttemptView = {
      sessionId: "login-sess-1",
      status: "awaiting_code",
      authorizationUrl: "https://accounts.google.com/o/oauth2/auth?response_type=code",
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
    };
    const credential: AntigravityVaultCredentialPayload = {
      version: 1,
      authType: "oauth-personal",
      email: "roozy@example.com",
      tokenFiles: {
        "antigravity-cli/acp_token.json": JSON.stringify({ refresh_token: "super-secret-rt" }),
      },
    };
    const controller = {
      sessionId: "login-sess-1",
      getState: vi.fn(() => ({ ...state })),
      submitCode: vi.fn(async () => {
        state.status = "completed";
      }),
      abort: vi.fn(async () => {
        state.status = "aborted";
      }),
      getCompletedCredential: vi.fn(() => credential),
      setAccountSaved: vi.fn((account) => {
        state.account = account;
      }),
    };
    mockLoginControllers.startAntigravityOAuthLogin.mockReturnValue(controller);
    mockSecrets.create.mockResolvedValue({
      id: "11111111-1111-4111-8111-111111111111",
      name: "antigravity-oauth-roozy-example-com",
    });

    const app = createTestApp({
      type: "board",
      userId: "user-1",
      companyIds: ["c1"],
      source: "session",
      isInstanceAdmin: false,
    });

    const startRes = await request(app).post("/api/companies/c1/antigravity-vault/login/start").send({});
    expect(startRes.status).toBe(201);
    expect(startRes.body).toMatchObject({
      sessionId: "login-sess-1",
      status: "awaiting_code",
      authorizationUrl: "https://accounts.google.com/o/oauth2/auth?response_type=code",
    });

    const completeRes = await request(app)
      .post("/api/companies/c1/antigravity-vault/login/login-sess-1/complete")
      .send({ codeOrUrl: "https://antigravity.google/oauth-callback?code=abc123" });

    expect(completeRes.status).toBe(200);
    expect(completeRes.body.status).toBe("completed");
    expect(completeRes.body.account).toMatchObject({
      secretId: "11111111-1111-4111-8111-111111111111",
      email: "roozy@example.com",
    });
    expect(completeRes.body.account.envKey).toMatch(/^ANTIGRAVITY_VAULT_[A-Z0-9_]+$/);
    expect(JSON.stringify(completeRes.body)).not.toContain("super-secret-rt");
    expect(JSON.stringify(completeRes.body)).not.toContain("tokenFiles");

    expect(mockSecrets.create).toHaveBeenCalledTimes(1);
    expect(mockSecrets.create.mock.calls[0]![1]).toMatchObject({
      provider: "local_encrypted",
      value: JSON.stringify(credential),
    });
    expect(mockLogActivity).toHaveBeenCalledTimes(1);

    // Polling GET after completion stays idempotent and does not duplicate secret creation
    const pollRes = await request(app).get("/api/companies/c1/antigravity-vault/login/login-sess-1");
    expect(pollRes.status).toBe(200);
    expect(mockSecrets.create).toHaveBeenCalledTimes(1);
  });

  it("returns company-scoped cooldown status without leaking other companies", async () => {
    mockLoginControllers.createVaultStateStore.mockReturnValue({
      read: vi.fn(async () => ({
        version: 1,
        cooldowns: [
          {
            companyId: "c1",
            secretId: "sec-a",
            scopeKey: "gemini-4-argon-high",
            cooldownUntilMs: Date.now() + 60_000,
            reason: "429 quota",
            updatedAtMs: Date.now(),
          },
          {
            companyId: "c2",
            secretId: "sec-other",
            scopeKey: "gemini-4-argon-high",
            cooldownUntilMs: Date.now() + 60_000,
            reason: "should stay hidden",
            updatedAtMs: Date.now(),
          },
        ],
      })),
    });

    const app = createTestApp({
      type: "board",
      userId: "user-1",
      companyIds: ["c1"],
      source: "session",
      isInstanceAdmin: false,
    });

    const res = await request(app).get("/api/companies/c1/antigravity-vault/status");
    expect(res.status).toBe(200);
    expect(res.body.cooldowns).toHaveLength(1);
    expect(res.body.cooldowns[0].secretId).toBe("sec-a");
  });

  it("lists company vault accounts for reuse across agents", async () => {
    mockSecrets.list.mockResolvedValue([
      {
        id: "sec-1",
        name: "antigravity-oauth-roozy-example-com",
        description: "Antigravity Google OAuth credential (roozy@example.com)",
        status: "active",
        createdAt: new Date().toISOString(),
      },
      {
        id: "sec-other-secret",
        name: "some-regular-secret",
        description: "Not an antigravity oauth secret",
        status: "active",
      },
      {
        id: "sec-archived",
        name: "antigravity-oauth-old-account",
        description: "Antigravity Google OAuth credential (old@example.com)",
        status: "archived",
      },
    ]);

    const app = createTestApp({
      type: "board",
      userId: "user-1",
      companyIds: ["c1"],
      source: "session",
      isInstanceAdmin: false,
    });

    const res = await request(app).get("/api/companies/c1/antigravity-vault/accounts");
    expect(res.status).toBe(200);
    expect(res.body.accounts).toHaveLength(1);
    expect(res.body.accounts[0]).toMatchObject({
      secretId: "sec-1",
      secretName: "antigravity-oauth-roozy-example-com",
      label: "roozy@example.com",
      email: "roozy@example.com",
    });
  });
});
