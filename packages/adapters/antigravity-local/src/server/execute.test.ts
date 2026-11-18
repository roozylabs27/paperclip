import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

vi.mock("@paperclipai/adapter-utils/server-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@paperclipai/adapter-utils/server-utils")>();
  return {
    ...actual,
    runChildProcess: vi.fn(async () => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: "Antigravity task completed.",
      stderr: "",
    })),
  };
});

vi.mock("./acp-client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./acp-client.js")>();
  return {
    ...actual,
    runAntigravityAcpTurn: vi.fn(),
  };
});

import { execute } from "./execute.js";
import * as serverUtils from "@paperclipai/adapter-utils/server-utils";
import * as acpClient from "./acp-client.js";

describe("antigravity-local execute", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("forwards ctx.onSpawn to runChildProcess with resolved model and pipes prompt via stdin", async () => {
    const onSpawn = vi.fn(async () => undefined);
    const onLog = vi.fn(async () => undefined);

    const ctx = {
      runId: "agy-test-123",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "Antigravity Agent",
        adapterType: "antigravity_local",
        adapterConfig: {
          command: "agy",
          model: "gemini-2.5-pro",
          promptTemplate: "Do something",
        },
      },
      onSpawn,
      onLog,
    };

    const result = await execute(ctx as any);

    expect(result.exitCode).toBe(0);
    expect(result.summary).toBe("Antigravity task completed.");

    const mockedRun = vi.mocked(serverUtils.runChildProcess);
    expect(mockedRun).toHaveBeenCalledTimes(1);

    const callArgs = mockedRun.mock.calls[0];
    expect(callArgs[0]).toBe("agy-test-123");
    expect(callArgs[1]).toBe("agy");
    expect(callArgs[2]).toEqual([
      "--model",
      "gemini-3.8-flash-medium",
      "--dangerously-skip-permissions",
    ]);

    const opts = callArgs[3] as Record<string, unknown>;
    expect(opts.onSpawn).toBe(onSpawn);
    expect(opts.stdin).toBe("Do something");
  });

  it("appends extraArgs, pipes prompt via stdin, and respects custom model", async () => {
    const ctx = {
      runId: "agy-test-456",
      agent: {
        id: "agent-2",
        companyId: "company-1",
        name: "Antigravity Agent 2",
        adapterType: "antigravity_local",
        adapterConfig: {
          command: "agy",
          model: "gemini-4-argon-high",
          promptTemplate: "Analyze this",
          extraArgs: ["--effort", "high"],
        },
      },
    };

    const result = await execute(ctx as any);
    expect(result.exitCode).toBe(0);

    const mockedRun = vi.mocked(serverUtils.runChildProcess);
    const callArgs = mockedRun.mock.calls[0];
    expect(callArgs[2]).toEqual([
      "--model",
      "gemini-4-argon-high",
      "--dangerously-skip-permissions",
      "--effort",
      "high",
    ]);
    const opts = callArgs[3] as Record<string, unknown>;
    expect(opts.stdin).toBe("Analyze this");
    expect(result.model).toBe("gemini-4-argon-high");
  });

  it("passes --effort and prepends instructionsFilePath when configured", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-exec-"));
    const instructionsPath = path.join(tmpDir, "AGENTS.md");
    await fs.writeFile(instructionsPath, "# Role\nAct as CEO.", "utf8");

    try {
      const ctx = {
        runId: "agy-test-789",
        agent: {
          id: "agent-3",
          companyId: "company-1",
          name: "Antigravity Agent 3",
          adapterType: "antigravity_local",
          adapterConfig: {
            command: "agy",
            model: "gemini-4-hydrogen-high",
            effort: "xhigh",
            instructionsFilePath: instructionsPath,
            dangerouslySkipPermissions: false,
            promptTemplate: "Review roadmap",
          },
        },
      };

      const result = await execute(ctx as any);
      expect(result.exitCode).toBe(0);
      expect(result.model).toBe("gemini-4-hydrogen-high");

      const mockedRun = vi.mocked(serverUtils.runChildProcess);
      const callArgs = mockedRun.mock.calls[0];
      expect(callArgs[2]).toEqual([
        "--model",
        "gemini-4-hydrogen-high",
        "--effort",
        "xhigh",
      ]);
      const opts = callArgs[3] as Record<string, unknown>;
      expect(String(opts.stdin)).toContain("# Role\nAct as CEO.");
      expect(String(opts.stdin)).toContain("Review roadmap");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("antigravity-local execute vault failover", () => {
  const originalPaperclipHome = process.env.PAPERCLIP_HOME;
  const tempHomes: string[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(async () => {
    if (originalPaperclipHome === undefined) {
      delete process.env.PAPERCLIP_HOME;
    } else {
      process.env.PAPERCLIP_HOME = originalPaperclipHome;
    }
    await Promise.all(
      tempHomes.splice(0).map((d) => fs.rm(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })),
    );
  });

  function makeVaultPayload(email: string, token: string): string {
    return JSON.stringify({
      version: 1,
      authType: "oauth-personal",
      email,
      tokenFiles: {
        "antigravity-cli/acp_token.json": JSON.stringify({ refresh_token: token, email }),
      },
    });
  }

  it("auto-switches from Account A to Account B on quota exhaustion and strips vault secrets from child env", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "agy-exec-vault-"));
    tempHomes.push(home);
    process.env.PAPERCLIP_HOME = home;

    const acpMock = vi.mocked(acpClient.runAntigravityAcpTurn);
    acpMock
      .mockResolvedValueOnce({
        exitCode: 1,
        signal: null,
        timedOut: false,
        output: "",
        stderr: "Error 429 RESOURCE_EXHAUSTED: Quota exceeded. Retry after 90s.",
        inputTokens: 0,
        outputTokens: 0,
      })
      .mockResolvedValueOnce({
        exitCode: 0,
        signal: null,
        timedOut: false,
        output: "Success from Account B",
        stderr: "",
        inputTokens: 20,
        outputTokens: 10,
      });

    const logs: Array<{ stream: string; chunk: string }> = [];
    const ctx = {
      runId: "agy-vault-1",
      agent: {
        id: "agent-vault-1",
        companyId: "company-1",
        name: "Vault Agent",
        adapterType: "antigravity_local",
        adapterConfig: {},
      },
      config: {
        command: "agy",
        model: "gemini-4-argon-high",
        effort: "high",
        promptTemplate: "Build feature",
        vaultAccounts: [
          {
            id: "acc-a",
            label: "Account A",
            email: "a@example.com",
            envKey: "ANTIGRAVITY_VAULT_A",
            secretId: "sec-a",
            priority: 1,
            enabled: true,
          },
          {
            id: "acc-b",
            label: "Account B",
            email: "b@example.com",
            envKey: "ANTIGRAVITY_VAULT_B",
            secretId: "sec-b",
            priority: 2,
            enabled: true,
          },
        ],
        env: {
          ANTIGRAVITY_VAULT_A: makeVaultPayload("a@example.com", "tok-a"),
          ANTIGRAVITY_VAULT_B: makeVaultPayload("b@example.com", "tok-b"),
          CUSTOM_SAFE_ENV: "yes",
        },
      },
      onLog: async (stream: "stdout" | "stderr", chunk: string) => {
        logs.push({ stream, chunk });
      },
    };

    const result = await execute(ctx as any);

    expect(result.exitCode).toBe(0);
    expect(result.summary).toBe("Success from Account B");
    expect(result.usage).toEqual({ inputTokens: 20, outputTokens: 10 });
    expect(acpMock).toHaveBeenCalledTimes(2);
    expect(acpMock.mock.calls[0]![0].credential.email).toBe("a@example.com");
    expect(acpMock.mock.calls[1]![0].credential.email).toBe("b@example.com");

    for (const call of acpMock.mock.calls) {
      expect(call[0].env.ANTIGRAVITY_VAULT_A).toBeUndefined();
      expect(call[0].env.ANTIGRAVITY_VAULT_B).toBeUndefined();
      expect(call[0].env.CUSTOM_SAFE_ENV).toBe("yes");
    }

    expect(logs.some((l) => l.chunk.includes("switching to next account"))).toBe(true);

    // Subsequent run immediately skips Account A because cooldown was persisted
    acpMock.mockResolvedValueOnce({
      exitCode: 0,
      signal: null,
      timedOut: false,
      output: "Direct B on next run",
      stderr: "",
      inputTokens: 5,
      outputTokens: 3,
    });
    const secondRun = await execute(ctx as any);
    expect(secondRun.exitCode).toBe(0);
    expect(acpMock).toHaveBeenCalledTimes(3);
    expect(acpMock.mock.calls[2]![0].credential.email).toBe("b@example.com");
  });

  it("returns provider_quota with retryNotBefore when all vault accounts are exhausted", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "agy-exec-exhausted-"));
    tempHomes.push(home);
    process.env.PAPERCLIP_HOME = home;

    const acpMock = vi.mocked(acpClient.runAntigravityAcpTurn);
    acpMock.mockResolvedValue({
      exitCode: 1,
      signal: null,
      timedOut: false,
      output: "",
      stderr: "429 RESOURCE_EXHAUSTED: Retry after 120s",
      inputTokens: 0,
      outputTokens: 0,
    });

    const ctx = {
      runId: "agy-vault-2",
      agent: {
        id: "agent-vault-2",
        companyId: "company-1",
        name: "Vault Agent 2",
        adapterType: "antigravity_local",
        adapterConfig: {},
      },
      config: {
        command: "agy",
        model: "gemini-4-argon-high",
        promptTemplate: "Build feature",
        vaultAccounts: [
          {
            id: "acc-a",
            label: "Account A",
            email: "a@example.com",
            envKey: "ANTIGRAVITY_VAULT_A",
            secretId: "sec-a",
            priority: 1,
            enabled: true,
          },
        ],
        env: {
          ANTIGRAVITY_VAULT_A: makeVaultPayload("a@example.com", "tok-a"),
        },
      },
      onLog: async () => undefined,
    };

    const result = await execute(ctx as any);

    expect(result.exitCode).toBe(1);
    expect(result.errorFamily).toBe("provider_quota");
    expect(result.errorCode).toBe("antigravity_vault_exhausted");
    expect(result.retryNotBefore).toBeTruthy();
    expect(Date.parse(result.retryNotBefore!)).toBeGreaterThan(Date.now());
  });
});
