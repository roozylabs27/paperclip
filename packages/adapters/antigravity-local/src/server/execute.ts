import fs from "node:fs/promises";
import path from "node:path";
import {
  runChildProcess,
  buildPaperclipEnv,
  asString,
  asNumber,
  asBoolean,
  asStringArray,
  renderTemplate,
  joinPromptSections,
  selectPaperclipPromptSections,
  DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
  DEFAULT_PAPERCLIP_CONVERSATION_PROMPT_TEMPLATE,
} from "@paperclipai/adapter-utils/server-utils";
import type { AdapterExecutionContext, AdapterExecutionResult } from "@paperclipai/adapter-utils";
import { resolveAntigravityModel } from "../index.js";
import type { AntigravityVaultAccount } from "../types.js";
import { runAntigravityAcpTurn } from "./acp-client.js";
import { parseAntigravityOutput } from "./parse.js";
import {
  classifyAntigravityQuotaError,
  createVaultStateStore,
  parseVaultAccounts,
  parseVaultCredentialPayload,
  resolveDefaultVaultStatePath,
  selectVaultCandidates,
} from "./vault.js";

function extractStringEnv(rawEnv: unknown): Record<string, string> {
  if (!rawEnv || typeof rawEnv !== "object" || Array.isArray(rawEnv)) return {};
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawEnv as Record<string, unknown>)) {
    if (typeof value === "string") {
      result[key] = value;
    }
  }
  return result;
}

function stripVaultEnvKeys(env: Record<string, string>): Record<string, string> {
  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (key.startsWith("ANTIGRAVITY_VAULT_")) continue;
    sanitized[key] = value;
  }
  return sanitized;
}

async function executeWithVaultFailover(input: {
  ctx: AdapterExecutionContext;
  command: string;
  cwd: string;
  model: string;
  effort: string;
  dangerouslySkipPermissions: boolean;
  extraArgs: string[];
  prompt: string;
  timeoutSec: number;
  graceSec: number;
  childEnv: Record<string, string>;
  vaultSecretEnv: Record<string, string>;
  vaultAccounts: AntigravityVaultAccount[];
}): Promise<AdapterExecutionResult> {
  const onLog = input.ctx.onLog ?? (async () => {});
  const store = createVaultStateStore(resolveDefaultVaultStatePath());
  const now = Date.now();
  const state = await store.read(now);
  const { candidates, earliestRetryAtIso } = selectVaultCandidates({
    companyId: input.ctx.agent.companyId,
    accounts: input.vaultAccounts,
    state,
    scopeKey: input.model,
    nowMs: now,
  });

  if (candidates.length === 0) {
    const enabledCount = input.vaultAccounts.filter((a) => a.enabled).length;
    if (enabledCount === 0) {
      return {
        exitCode: 1,
        signal: null,
        timedOut: false,
        model: input.model,
        errorCode: "antigravity_vault_no_enabled_accounts",
        errorFamily: "configuration",
        errorMessage: "No enabled Antigravity OAuth accounts are configured in the vault.",
      };
    }
    return {
      exitCode: 1,
      signal: null,
      timedOut: false,
      model: input.model,
      errorCode: "antigravity_vault_exhausted",
      errorFamily: "provider_quota",
      errorMessage:
        "All configured Antigravity OAuth accounts are cooling down after hitting usage limits.",
      retryNotBefore: earliestRetryAtIso ?? new Date(now + 5 * 60_000).toISOString(),
    };
  }

  let nextEarliestRetryMs = earliestRetryAtIso ? Date.parse(earliestRetryAtIso) : undefined;

  for (let i = 0; i < candidates.length; i += 1) {
    const account = candidates[i]!;
    const credential = parseVaultCredentialPayload(input.vaultSecretEnv[account.envKey]);
    if (!credential) {
      await onLog(
        "stderr",
        `[paperclip] Antigravity vault: skipping "${account.email ?? account.label}" because its secret binding (${account.envKey}) is missing or invalid.\n`,
      );
      continue;
    }

    const accountLabel = account.email ?? account.label;
    await onLog(
      "stderr",
      `[paperclip] Antigravity vault: running ${input.model} with "${accountLabel}" (#${account.priority}).\n`,
    );

    const turn = await runAntigravityAcpTurn({
      command: input.command,
      cwd: input.cwd,
      env: input.childEnv,
      credential,
      model: input.model,
      ...(input.effort ? { effort: input.effort } : {}),
      dangerouslySkipPermissions: input.dangerouslySkipPermissions,
      extraArgs: input.extraArgs,
      prompt: input.prompt,
      timeoutSec: input.timeoutSec,
      graceSec: input.graceSec,
      onLog,
      onSpawn: input.ctx.onSpawn,
    });

    if (turn.exitCode === 0 && !turn.timedOut) {
      return {
        exitCode: 0,
        signal: turn.signal,
        timedOut: false,
        model: input.model,
        summary: turn.output,
        resultJson: {
          output: turn.output,
          accountId: account.id,
          accountEmail: account.email ?? account.label,
        },
        usage: {
          inputTokens: turn.inputTokens,
          outputTokens: turn.outputTokens,
        },
      };
    }

    const classification = classifyAntigravityQuotaError({
      exitCode: turn.exitCode,
      stdout: turn.output,
      stderr: turn.stderr,
    });

    if (classification.isQuotaError) {
      const cooldownUntilMs = Date.now() + (classification.retryAfterMs ?? 5 * 60_000);
      nextEarliestRetryMs =
        nextEarliestRetryMs === undefined
          ? cooldownUntilMs
          : Math.min(nextEarliestRetryMs, cooldownUntilMs);
      await store.markCooldown({
        companyId: input.ctx.agent.companyId,
        secretId: account.secretId,
        scopeKey: input.model,
        cooldownUntilMs,
        reason: classification.reason ?? "Quota or rate limit exceeded",
      });
      if (i + 1 < candidates.length) {
        await onLog(
          "stderr",
          `[paperclip] Antigravity vault: account "${accountLabel}" hit quota limit for ${input.model}; switching to next account.\n`,
        );
        continue;
      }
      return {
        exitCode: turn.exitCode || 1,
        signal: turn.signal,
        timedOut: turn.timedOut,
        model: input.model,
        summary: turn.output,
        errorCode: "antigravity_vault_exhausted",
        errorFamily: "provider_quota",
        errorMessage:
          "All configured Antigravity OAuth accounts hit quota/rate limits for this model.",
        retryNotBefore: new Date(nextEarliestRetryMs).toISOString(),
        usage: {
          inputTokens: turn.inputTokens,
          outputTokens: turn.outputTokens,
        },
      };
    }

    return {
      exitCode: turn.exitCode,
      signal: turn.signal,
      timedOut: turn.timedOut,
      model: input.model,
      summary: turn.output,
      ...(classification.isAuthError
        ? {
            errorCode: "antigravity_vault_auth_failed",
            errorMessage: `OAuth credential for "${accountLabel}" needs reconnection.`,
          }
        : {}),
      resultJson: {
        output: turn.output,
        accountId: account.id,
      },
      usage: {
        inputTokens: turn.inputTokens,
        outputTokens: turn.outputTokens,
      },
    };
  }

  return {
    exitCode: 1,
    signal: null,
    timedOut: false,
    model: input.model,
    errorCode: "antigravity_vault_exhausted",
    errorFamily: "provider_quota",
    errorMessage:
      "No valid Antigravity OAuth accounts were available to execute this run.",
    ...(nextEarliestRetryMs !== undefined
      ? { retryNotBefore: new Date(nextEarliestRetryMs).toISOString() }
      : {}),
  };
}

export async function execute(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
  const agent = ctx.agent;
  const config = (
    ctx.config && Object.keys(ctx.config).length > 0
      ? ctx.config
      : agent?.adapterConfig || {}
  ) as Record<string, unknown>;
  const command = asString(config.command, "agy");
  const model = resolveAntigravityModel(config.model);

  const context = (ctx.context || {}) as Record<string, unknown>;
  const templateData = {
    agentId: agent.id,
    companyId: agent.companyId,
    runId: ctx.runId,
    company: { id: agent.companyId },
    agent,
    run: { id: ctx.runId, source: "on_demand" },
    context,
  };

  const configuredPromptTemplate = asString(
    config.promptTemplate,
    context.conversationMode === true
      ? DEFAULT_PAPERCLIP_CONVERSATION_PROMPT_TEMPLATE
      : DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
  );

  const { taskContextNote, wakePrompt } = selectPaperclipPromptSections(context, {
    resumedSession: false,
    includeCommunicationGuidance: false,
  });

  const renderedPrompt = renderTemplate(configuredPromptTemplate, templateData);
  const sessionHandoffNote = asString(context.paperclipSessionHandoffMarkdown, "").trim();

  const cwd = (ctx as { workspaceDir?: string }).workspaceDir || asString(config.cwd, "") || process.cwd();

  const instructionsFilePath = asString(config.instructionsFilePath, "").trim();
  let instructionsPrefix = "";
  if (instructionsFilePath) {
    const resolvedInstructionsPath = path.resolve(cwd, instructionsFilePath);
    try {
      const instructionsContent = await fs.readFile(resolvedInstructionsPath, "utf-8");
      instructionsPrefix =
        `${instructionsContent}\n\n` +
        `The above agent instructions were loaded from ${resolvedInstructionsPath}. ` +
        `Follow them for this run.`;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      await (ctx.onLog ?? (async () => {}))(
        "stderr",
        `[paperclip] Warning: could not read agent instructions file "${resolvedInstructionsPath}": ${reason}\n`,
      );
    }
  }

  const promptSections = [
    instructionsPrefix,
    wakePrompt,
    taskContextNote,
    sessionHandoffNote,
    renderedPrompt,
  ].filter(Boolean);

  const prompt = promptSections.length > 0
    ? joinPromptSections(promptSections)
    : asString(config.promptTemplate, "Execute current tasks.");

  const configuredEnv = extractStringEnv(config.env);
  const mergedEnv = {
    ...buildPaperclipEnv(agent),
    ...configuredEnv,
  };
  if (ctx.runId) {
    mergedEnv.PAPERCLIP_RUN_ID = ctx.runId;
  }
  const childEnv = stripVaultEnvKeys(mergedEnv);

  const extraArgs = (() => {
    const fromExtraArgs = asStringArray(config.extraArgs);
    if (fromExtraArgs.length > 0) return fromExtraArgs;
    return asStringArray(config.args);
  })();

  const dangerouslySkipPermissions = asBoolean(config.dangerouslySkipPermissions, true);
  const effort = asString(config.effort, "").trim();
  const timeoutSec = config.timeoutSec === undefined ? 3600 : asNumber(config.timeoutSec, 0);
  const graceSec = asNumber(config.graceSec, 10);

  const vaultAccounts = parseVaultAccounts(config.vaultAccounts);
  if (vaultAccounts.length > 0) {
    return executeWithVaultFailover({
      ctx,
      command,
      cwd,
      model,
      effort,
      dangerouslySkipPermissions,
      extraArgs,
      prompt,
      timeoutSec,
      graceSec,
      childEnv,
      vaultSecretEnv: configuredEnv,
      vaultAccounts,
    });
  }

  const args: string[] = ["--model", model];
  if (effort) {
    args.push("--effort", effort);
  }
  if (dangerouslySkipPermissions) {
    args.push("--dangerously-skip-permissions");
  }
  if (extraArgs.length > 0) {
    args.push(...extraArgs);
  }

  const hasPromptInArgs = args.some((arg) => arg === "-p" || arg === "--print" || arg === "--prompt");

  const result = await runChildProcess(ctx.runId ?? `agy-${Date.now()}`, command, args, {
    cwd,
    env: childEnv,
    timeoutSec,
    graceSec,
    onLog: ctx.onLog ?? (async () => {}),
    onSpawn: ctx.onSpawn,
    stdin: hasPromptInArgs ? undefined : prompt,
  });

  const parsed = parseAntigravityOutput(result.stdout);

  return {
    exitCode: result.exitCode ?? 0,
    signal: result.signal ?? null,
    timedOut: result.timedOut ?? false,
    model,
    summary: parsed.output,
    resultJson: {
      output: parsed.output,
    },
    usage: {
      inputTokens: parsed.inputTokens,
      outputTokens: parsed.outputTokens,
    },
  };
}
