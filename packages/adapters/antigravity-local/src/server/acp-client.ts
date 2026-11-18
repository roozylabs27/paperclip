import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type {
  AntigravityLoginAttemptView,
  AntigravityVaultCredentialPayload,
} from "../types.js";

const APP_DATA_SUBDIR = "antigravity-cli";
const MAX_SNAPSHOT_FILE_BYTES = 128 * 1024;
const SKIP_SNAPSHOT_DIRS = new Set([
  "builtin",
  "conversations",
  "crashes",
  "implicit",
  "brain",
  "updater",
  "cache",
]);
const SKIP_SNAPSHOT_EXTS = new Set([".db", ".db-shm", ".db-wal", ".log", ".lock", ".timestamp"]);
const ANTIGRAVITY_OAUTH_CLIENT_ID =
  "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com";
const STRIP_AMBIENT_AUTH_KEYS = [
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_ACCESS_TOKEN",
  "PAPERCLIP_ACPX_ANTIGRAVITY_AUTH_JSON_SECRET",
];

export type AdapterLogFn = (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
export type AdapterSpawnFn = (meta: {
  pid: number;
  processGroupId: number | null;
  startedAt: string;
}) => Promise<void>;

/** Validate that an OAuth authorization URL originates from Google OAuth PKCE endpoints. */
export function validateAntigravityOAuthUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 16_384 || /[\x00-\x20\x7f]/.test(trimmed)) {
    throw new Error("Invalid Google authorization URL");
  }
  const url = new URL(trimmed);
  if (
    url.origin !== "https://accounts.google.com" ||
    (url.pathname !== "/o/oauth2/auth" && url.pathname !== "/o/oauth2/v2/auth") ||
    url.searchParams.get("response_type") !== "code"
  ) {
    throw new Error("Unexpected OAuth authorization URL origin or flow");
  }
  return url.href;
}

/** Remove ambient provider keys and all ANTIGRAVITY_VAULT_* secrets before spawning child processes. */
export function buildIsolatedAgyEnvironment(baseEnv: Record<string, string>): Record<string, string> {
  const next: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (key.startsWith("ANTIGRAVITY_VAULT_")) continue;
    if (STRIP_AMBIENT_AUTH_KEYS.includes(key)) continue;
    next[key] = value;
  }
  return next;
}

function resolveSafeGeminiFile(geminiDir: string, relPath: string): string {
  const normalized = path.posix.normalize(relPath.replaceAll("\\", "/"));
  if (!normalized || normalized.startsWith("..") || path.isAbsolute(normalized) || normalized.includes("\0")) {
    throw new Error(`Invalid vault credential file path: ${relPath}`);
  }
  const target = path.resolve(geminiDir, ...normalized.split("/"));
  const rootPrefix = geminiDir.endsWith(path.sep) ? geminiDir : `${geminiDir}${path.sep}`;
  if (!target.startsWith(rootPrefix)) {
    throw new Error(`Vault path escapes isolated directory: ${relPath}`);
  }
  return target;
}

async function materializeTokenFiles(
  geminiDir: string,
  tokenFiles: Record<string, string>,
): Promise<void> {
  await fs.mkdir(geminiDir, { recursive: true });
  for (const [relPath, encoded] of Object.entries(tokenFiles)) {
    const target = resolveSafeGeminiFile(geminiDir, relPath);
    await fs.mkdir(path.dirname(target), { recursive: true });
    if (encoded.startsWith("base64:")) {
      const buf = Buffer.from(encoded.slice("base64:".length), "base64");
      await fs.writeFile(target, buf, { mode: 0o600 });
    } else {
      await fs.writeFile(target, encoded, { encoding: "utf8", mode: 0o600 });
    }
  }
}

async function collectCredentialFiles(
  rootDir: string,
  currentDir: string,
  out: Record<string, string>,
): Promise<void> {
  const entries = await fs.readdir(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(currentDir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (SKIP_SNAPSHOT_DIRS.has(entry.name)) continue;
      await collectCredentialFiles(rootDir, full, out);
      continue;
    }
    if (!entry.isFile()) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (SKIP_SNAPSHOT_EXTS.has(ext) || entry.name.includes(".db")) continue;
    const stat = await fs.stat(full);
    if (stat.size === 0 || stat.size > MAX_SNAPSHOT_FILE_BYTES) continue;

    const raw = await fs.readFile(full);
    const asUtf8 = raw.toString("utf8");
    const rel = path.relative(rootDir, full).replaceAll("\\", "/");
    out[rel] = Buffer.from(asUtf8, "utf8").equals(raw)
      ? asUtf8
      : `base64:${raw.toString("base64")}`;
  }
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function decodeTokenFileText(content: string): string {
  if (!content.startsWith("base64:")) return content;
  return Buffer.from(content.slice("base64:".length), "base64").toString("latin1");
}

function tryExtractJwtEmail(token: string): string | undefined {
  const parts = token.split(".");
  if (parts.length < 2) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as Record<string, unknown>;
    if (typeof payload.email === "string" && EMAIL_RE.test(payload.email.trim())) {
      return payload.email.trim();
    }
  } catch {
    // Ignore malformed JWT segment.
  }
  return undefined;
}

function collectTokenHintsFromValue(
  value: unknown,
  out: {
    emails: string[];
    accessTokens: string[];
    refreshCreds: Array<{ refreshToken: string; clientId: string; clientSecret?: string; tokenUri: string }>;
  },
  depth = 0,
): void {
  if (depth > 6 || !value) return;
  if (Array.isArray(value)) {
    for (const item of value) collectTokenHintsFromValue(item, out, depth + 1);
    return;
  }
  if (typeof value !== "object") return;
  const obj = value as Record<string, unknown>;

  for (const key of ["email", "accountEmail", "userEmail", "user_email", "account_email"]) {
    const raw = obj[key];
    if (typeof raw === "string" && EMAIL_RE.test(raw.trim())) {
      out.emails.push(raw.trim());
    }
  }
  for (const key of ["id_token", "idToken"]) {
    const raw = obj[key];
    if (typeof raw === "string") {
      const email = tryExtractJwtEmail(raw.trim());
      if (email) out.emails.push(email);
    }
  }
  for (const key of ["access_token", "accessToken"]) {
    const raw = obj[key];
    if (typeof raw === "string" && raw.trim()) {
      out.accessTokens.push(raw.trim());
    }
  }
  const refreshRaw = obj.refresh_token ?? obj.refreshToken;
  if (typeof refreshRaw === "string" && refreshRaw.trim()) {
    const clientId =
      typeof (obj.client_id ?? obj.clientId) === "string" && String(obj.client_id ?? obj.clientId).trim()
        ? String(obj.client_id ?? obj.clientId).trim()
        : ANTIGRAVITY_OAUTH_CLIENT_ID;
    const clientSecret =
      typeof (obj.client_secret ?? obj.clientSecret) === "string" &&
      String(obj.client_secret ?? obj.clientSecret).trim()
        ? String(obj.client_secret ?? obj.clientSecret).trim()
        : undefined;
    const tokenUri =
      typeof (obj.token_uri ?? obj.tokenUri) === "string" && String(obj.token_uri ?? obj.tokenUri).trim()
        ? String(obj.token_uri ?? obj.tokenUri).trim()
        : "https://oauth2.googleapis.com/token";
    out.refreshCreds.push({
      refreshToken: refreshRaw.trim(),
      clientId,
      ...(clientSecret ? { clientSecret } : {}),
      tokenUri,
    });
  }

  for (const nested of Object.values(obj)) {
    if (nested && typeof nested === "object") {
      collectTokenHintsFromValue(nested, out, depth + 1);
    }
  }
}

export function extractEmailFromTokenFiles(tokenFiles: Record<string, string>): string | undefined {
  const hints = {
    emails: [] as string[],
    accessTokens: [] as string[],
    refreshCreds: [] as Array<{ refreshToken: string; clientId: string; clientSecret?: string; tokenUri: string }>,
  };

  for (const content of Object.values(tokenFiles)) {
    const text = decodeTokenFileText(content);
    if (!content.startsWith("base64:")) {
      try {
        collectTokenHintsFromValue(JSON.parse(text), hints);
      } catch {
        // Non-JSON content falls through to regex scanning below.
      }
    }
    for (const match of text.matchAll(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g)) {
      const email = tryExtractJwtEmail(match[0]);
      if (email) hints.emails.push(email);
    }
    for (const match of text.matchAll(/([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/g)) {
      const candidate = match[1]!;
      if (!/gserviceaccount\.com$/i.test(candidate) && EMAIL_RE.test(candidate)) {
        hints.emails.push(candidate);
      }
    }
  }
  return hints.emails[0];
}

export async function resolveCredentialEmail(tokenFiles: Record<string, string>): Promise<string | undefined> {
  const direct = extractEmailFromTokenFiles(tokenFiles);
  if (direct) return direct;

  const hints = {
    emails: [] as string[],
    accessTokens: [] as string[],
    refreshCreds: [] as Array<{ refreshToken: string; clientId: string; clientSecret?: string; tokenUri: string }>,
  };

  for (const content of Object.values(tokenFiles)) {
    const text = decodeTokenFileText(content);
    if (!content.startsWith("base64:")) {
      try {
        collectTokenHintsFromValue(JSON.parse(text), hints);
      } catch {
        // Ignore non-JSON text
      }
    }
    for (const match of text.matchAll(/ya29\.[A-Za-z0-9._-]{20,}/g)) {
      hints.accessTokens.push(match[0]);
    }
  }

  for (const cred of hints.refreshCreds) {
    try {
      const params = new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: cred.refreshToken,
        client_id: cred.clientId,
      });
      if (cred.clientSecret) params.set("client_secret", cred.clientSecret);
      const tokenResp = await fetch(cred.tokenUri, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        signal: AbortSignal.timeout(8_000),
        body: params,
      });
      if (tokenResp.ok) {
        const refreshed = (await tokenResp.json()) as Record<string, unknown>;
        if (typeof refreshed.id_token === "string") {
          const email = tryExtractJwtEmail(refreshed.id_token);
          if (email) return email;
        }
        if (typeof refreshed.access_token === "string") {
          hints.accessTokens.unshift(refreshed.access_token);
        }
      }
    } catch {
      // Best-effort discovery only.
    }
  }

  for (const accessToken of hints.accessTokens) {
    try {
      const userResp = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(8_000),
      });
      if (userResp.ok) {
        const user = (await userResp.json()) as Record<string, unknown>;
        if (typeof user.email === "string" && EMAIL_RE.test(user.email.trim())) {
          return user.email.trim();
        }
      }
    } catch {
      // Best-effort discovery only.
    }
  }

  return undefined;
}

async function terminateChild(child: ChildProcessWithoutNullStreams, graceMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.stdin.end();
  } catch {
    // Ignore already closed stdin.
  }
  const waitExit = new Promise<void>((resolve) => {
    child.once("close", () => resolve());
  });
  child.kill("SIGTERM");
  await Promise.race([
    waitExit,
    new Promise<void>((resolve) => setTimeout(resolve, Math.max(250, graceMs))),
  ]);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await Promise.race([waitExit, new Promise<void>((resolve) => setTimeout(resolve, 1_000))]);
  }
}

export interface AcpTurnInput {
  command: string;
  /** Override subcommand args for tests; defaults to `["acp", "--stdio"]`. */
  acpSubcommandArgs?: string[];
  cwd: string;
  env: Record<string, string>;
  credential: AntigravityVaultCredentialPayload;
  model: string;
  effort?: string;
  dangerouslySkipPermissions: boolean;
  extraArgs: string[];
  prompt: string;
  timeoutSec: number;
  graceSec: number;
  onLog: AdapterLogFn;
  onSpawn?: AdapterSpawnFn;
  /** Test seam to observe the ephemeral root before cleanup. */
  onTempRootCreated?: (tempRoot: string) => void;
}

export interface AcpTurnOutput {
  exitCode: number;
  signal: string | null;
  timedOut: boolean;
  output: string;
  stderr: string;
  inputTokens: number;
  outputTokens: number;
  updatedCredential?: AntigravityVaultCredentialPayload;
}

/** Run a single Antigravity prompt turn via `agy acp --stdio` inside an isolated `--gemini-dir`. */
export async function runAntigravityAcpTurn(input: AcpTurnInput): Promise<AcpTurnOutput> {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-agy-run-"));
  input.onTempRootCreated?.(tempRoot);
  const geminiDir = path.join(tempRoot, ".gemini");
  const baseEnv = buildIsolatedAgyEnvironment(input.env);
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...baseEnv,
    GEMINI_HOME: tempRoot,
    AGY_ACP_FORCE_FILE_STORAGE: "1",
    SSH_CONNECTION: "127.0.0.1 12345 127.0.0.1 22",
    NO_COLOR: "1",
  };
  for (const key of STRIP_AMBIENT_AUTH_KEYS) delete childEnv[key];
  for (const key of Object.keys(childEnv)) {
    if (key.startsWith("ANTIGRAVITY_VAULT_")) delete childEnv[key];
  }

  let child: ChildProcessWithoutNullStreams | undefined;
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;

  try {
    await materializeTokenFiles(geminiDir, input.credential.tokenFiles);
    const subArgs = input.acpSubcommandArgs ?? ["acp", "--stdio"];
    const args = [
      ...subArgs,
      "--gemini-dir",
      geminiDir,
      "--app-data-dir",
      APP_DATA_SUBDIR,
      ...(input.dangerouslySkipPermissions ? ["--dangerously-skip-permissions"] : []),
      ...input.extraArgs,
    ];

    child = spawn(input.command, args, {
      cwd: input.cwd,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    if (child.pid !== undefined) {
      await input.onSpawn?.({
        pid: child.pid,
        processGroupId: null,
        startedAt: new Date().toISOString(),
      });
    }

    const peer = child;
    const outputChunks: string[] = [];
    const stderrChunks: string[] = [];
    let inputTokens = 0;
    let outputTokens = 0;
    let nextId = 1;
    let stdoutBuf = "";
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");

    const pending = new Map<
      number,
      { resolve: (res: Record<string, unknown>) => void; reject: (err: Error) => void }
    >();

    const sendRequest = (method: string, params: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        peer.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });

    const handleServerRequest = (msg: Record<string, unknown>) => {
      const id = msg.id;
      const method = msg.method;
      if (id === undefined || typeof method !== "string") return;
      if (method === "session/request_permission" && input.dangerouslySkipPermissions) {
        const params = (msg.params ?? {}) as Record<string, unknown>;
        const options = Array.isArray(params.options) ? (params.options as Array<Record<string, unknown>>) : [];
        const preferred =
          options.find((opt) => opt.kind === "allow_always") ??
          options.find((opt) => opt.kind === "allow_once") ??
          options[0];
        if (preferred?.optionId) {
          peer.stdin.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id,
              result: { outcome: { outcome: "selected", optionId: preferred.optionId } },
            })}\n`,
          );
          return;
        }
      }
      peer.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Unsupported client request: ${method}` },
        })}\n`,
      );
    };

    const handleNotification = async (msg: Record<string, unknown>) => {
      if (msg.method !== "session/update") return;
      const params = (msg.params ?? {}) as Record<string, unknown>;
      const update = (params.update ?? params) as Record<string, unknown>;
      const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";
      if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
        const content = update.content as Record<string, unknown> | undefined;
        const text = typeof content?.text === "string" ? content.text : "";
        if (text && kind === "agent_message_chunk") {
          outputChunks.push(text);
          await input.onLog("stdout", text);
        }
      }
    };

    const rejectAllPending = (err: Error) => {
      for (const entry of pending.values()) entry.reject(err);
      pending.clear();
    };

    if (input.timeoutSec > 0) {
      timeoutHandle = setTimeout(() => {
        timedOut = true;
        rejectAllPending(new Error(`Antigravity ACP execution timed out after ${input.timeoutSec}s`));
        void terminateChild(peer, input.graceSec * 1_000);
      }, input.timeoutSec * 1_000);
    }

    const lineQueue: string[] = [];
    let processingLines = false;
    const drainLines = async () => {
      if (processingLines) return;
      processingLines = true;
      try {
        while (lineQueue.length > 0) {
          const line = lineQueue.shift()!;
          if (!line.trim()) continue;
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(line) as Record<string, unknown>;
          } catch {
            continue;
          }
          if (typeof msg.method === "string" && msg.id !== undefined) {
            handleServerRequest(msg);
          } else if (typeof msg.method === "string") {
            await handleNotification(msg);
          } else if (typeof msg.id === "number" && pending.has(msg.id)) {
            const waiter = pending.get(msg.id)!;
            pending.delete(msg.id);
            if (msg.error && typeof msg.error === "object") {
              const errObj = msg.error as Record<string, unknown>;
              const code = errObj.code !== undefined ? String(errObj.code) : "";
              const message = typeof errObj.message === "string" ? errObj.message : "ACP RPC error";
              waiter.reject(new Error(code ? `[${code}] ${message}` : message));
            } else {
              waiter.resolve((msg.result ?? {}) as Record<string, unknown>);
            }
          }
        }
      } finally {
        processingLines = false;
      }
    };

    peer.stdout.on("data", (chunk: Buffer) => {
      stdoutBuf += stdoutDecoder.write(chunk);
      while (stdoutBuf.includes("\n")) {
        const idx = stdoutBuf.indexOf("\n");
        const line = stdoutBuf.slice(0, idx);
        stdoutBuf = stdoutBuf.slice(idx + 1);
        lineQueue.push(line);
      }
      void drainLines();
    });

    peer.stderr.on("data", (chunk: Buffer) => {
      const text = stderrDecoder.write(chunk);
      if (text) {
        stderrChunks.push(text);
        void input.onLog("stderr", text);
      }
    });

    const closePromise = new Promise<{ exitCode: number | null; signal: string | null }>((resolve) => {
      peer.once("error", (err) => {
        stderrChunks.push(err.message);
        rejectAllPending(err);
        resolve({ exitCode: 1, signal: null });
      });
      peer.once("close", (code, signal) => {
        rejectAllPending(new Error(`Antigravity ACP closed unexpectedly (exit=${code ?? "null"})`));
        resolve({ exitCode: code, signal });
      });
    });

    try {
      await sendRequest("initialize", {
        protocolVersion: 1,
        clientInfo: { name: "paperclip", version: "1.0.0" },
        clientCapabilities: {},
      });

      const sessionRes = await sendRequest("session/new", {
        cwd: input.cwd,
        mcpServers: [],
      });
      const sessionId = typeof sessionRes.sessionId === "string" ? sessionRes.sessionId : "";
      if (!sessionId) throw new Error("Antigravity ACP session/new did not return sessionId");

      if (input.model) {
        try {
          await sendRequest("session/set_model", { sessionId, modelId: input.model });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!msg.includes("-32601")) throw err;
        }
      }

      if (input.effort && Array.isArray(sessionRes.configOptions)) {
        const effortOption = (sessionRes.configOptions as Array<Record<string, unknown>>).find(
          (opt) =>
            typeof opt.id === "string" &&
            /effort|thought|reasoning/i.test(`${opt.id} ${String(opt.category ?? "")}`),
        );
        if (effortOption && typeof effortOption.id === "string") {
          try {
            await sendRequest("session/set_config_option", {
              sessionId,
              configId: effortOption.id,
              value: input.effort,
            });
          } catch {
            // Optional effort config option; ignore unsupported value silently.
          }
        }
      }

      const promptRes = await sendRequest("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: input.prompt }],
      });

      const meta = (promptRes._meta ?? {}) as Record<string, unknown>;
      const usage = (meta.usage ?? promptRes.usage) as Record<string, unknown> | undefined;
      if (usage) {
        if (typeof usage.inputTokens === "number") inputTokens = usage.inputTokens;
        if (typeof usage.outputTokens === "number") outputTokens = usage.outputTokens;
      }

      await terminateChild(peer, input.graceSec * 1_000);
      await closePromise;

      const latestFiles: Record<string, string> = {};
      await collectCredentialFiles(geminiDir, geminiDir, latestFiles);
      const changed =
        JSON.stringify(latestFiles) !== JSON.stringify(input.credential.tokenFiles) &&
        Object.keys(latestFiles).length > 0;

      return {
        exitCode: timedOut ? 1 : 0,
        signal: null,
        timedOut,
        output: outputChunks.join(""),
        stderr: stderrChunks.join(""),
        inputTokens,
        outputTokens,
        ...(changed
          ? {
              updatedCredential: {
                ...input.credential,
                tokenFiles: latestFiles,
              },
            }
          : {}),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      stderrChunks.push(msg);
      await input.onLog("stderr", `${msg}\n`);
      await terminateChild(peer, input.graceSec * 1_000);
      const closed = await closePromise;
      return {
        exitCode: closed.exitCode && closed.exitCode !== 0 ? closed.exitCode : 1,
        signal: closed.signal,
        timedOut,
        output: outputChunks.join(""),
        stderr: stderrChunks.join("\n"),
        inputTokens,
        outputTokens,
      };
    }
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
    await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

export interface AntigravityOAuthLoginController {
  sessionId: string;
  getState: () => AntigravityLoginAttemptView;
  submitCode: (codeOrUrl: string) => Promise<void>;
  abort: () => Promise<void>;
  getCompletedCredential: () => AntigravityVaultCredentialPayload | undefined;
  setAccountSaved: (account: AntigravityLoginAttemptView["account"]) => void;
}

/**
 * Run interactive `agy acp --login` in an isolated temporary directory with file-based token storage.
 * Captures the Google PKCE URL for the user and accepts the pasted redirect URL/code via stdin.
 */
export function startAntigravityOAuthLogin(options: {
  command?: string;
  loginSubcommandArgs?: string[];
  timeoutMs?: number;
  onTempRootCreated?: (tempRoot: string) => void;
} = {}): AntigravityOAuthLoginController {
  const sessionId = randomUUID();
  const timeoutMs = options.timeoutMs ?? 6 * 60_000;
  const expiresAt = new Date(Date.now() + timeoutMs).toISOString();
  const state: AntigravityLoginAttemptView = {
    sessionId,
    status: "starting",
    expiresAt,
  };

  let completedCredential: AntigravityVaultCredentialPayload | undefined;
  let child: ChildProcessWithoutNullStreams | undefined;
  let tempRoot = "";
  let cleanedUp = false;
  let aborted = false;
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

  const cleanup = async () => {
    if (timeoutHandle) clearTimeout(timeoutHandle);
    if (child) await terminateChild(child, 1_000);
    if (!cleanedUp && tempRoot) {
      cleanedUp = true;
      await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  };

  const finishedPromise = (async () => {
    try {
      tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-agy-login-"));
      options.onTempRootCreated?.(tempRoot);
      const geminiDir = path.join(tempRoot, ".gemini");
      await fs.mkdir(geminiDir, { recursive: true });

      const subArgs = options.loginSubcommandArgs ?? ["acp", "--login"];
      const args = [...subArgs, "--gemini-dir", geminiDir, "--app-data-dir", APP_DATA_SUBDIR];
      const loginEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: tempRoot,
        USERPROFILE: tempRoot,
        GEMINI_HOME: tempRoot,
        APPDATA: tempRoot,
        LOCALAPPDATA: tempRoot,
        AGY_ACP_FORCE_FILE_STORAGE: "1",
        SSH_CONNECTION: "127.0.0.1 12345 127.0.0.1 22",
        NO_COLOR: "1",
      };
      for (const key of STRIP_AMBIENT_AUTH_KEYS) delete loginEnv[key];

      child = spawn(options.command ?? "agy", args, {
        cwd: tempRoot,
        env: loginEnv,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });

      const peer = child;
      const outputDecoder = new StringDecoder("utf8");
      const errorDecoder = new StringDecoder("utf8");
      let combinedOutput = "";

      const inspectForUrl = (chunkText: string) => {
        combinedOutput += chunkText;
        if (state.authorizationUrl) return;
        const match = combinedOutput.match(/https:\/\/accounts\.google\.com\/o\/oauth2\/(?:v2\/)?auth\S+/);
        if (!match) return;
        try {
          state.authorizationUrl = validateAntigravityOAuthUrl(match[0]);
          if (state.status === "starting") {
            state.status = "awaiting_code";
          }
        } catch (err) {
          state.status = "failed";
          state.error = err instanceof Error ? err.message : String(err);
        }
      };

      peer.stdout.on("data", (d: Buffer) => inspectForUrl(outputDecoder.write(d)));
      peer.stderr.on("data", (d: Buffer) => inspectForUrl(errorDecoder.write(d)));

      const exitResult = await new Promise<{ code: number | null }>((resolve) => {
        timeoutHandle = setTimeout(() => {
          state.status = "failed";
          state.error = "Google sign-in timed out. Start a new login attempt.";
          void terminateChild(peer, 500);
        }, timeoutMs);
        peer.once("error", (err) => {
          state.status = "failed";
          state.error = err.message;
          resolve({ code: 1 });
        });
        peer.once("close", (code) => resolve({ code }));
      });

      if (aborted) {
        state.status = "aborted";
        return;
      }
      if (state.status === "failed") return;
      if (exitResult.code !== 0) {
        state.status = "failed";
        state.error = `Google sign-in exited with code ${exitResult.code ?? "null"}.`;
        return;
      }

      const tokenFiles: Record<string, string> = {};
      await collectCredentialFiles(geminiDir, geminiDir, tokenFiles);
      if (Object.keys(tokenFiles).length === 0) {
        state.status = "failed";
        state.error = "Google sign-in finished, but no credential files were written.";
        return;
      }

      const email = await resolveCredentialEmail(tokenFiles);

      completedCredential = {
        version: 1,
        authType: "oauth-personal",
        ...(email ? { email } : {}),
        tokenFiles,
      };
      state.status = "completed";
    } catch (err) {
      if (!aborted) {
        state.status = "failed";
        state.error = err instanceof Error ? err.message : String(err);
      }
    } finally {
      await cleanup();
    }
  })();

  return {
    sessionId,
    getState: () => ({ ...state }),
    submitCode: async (codeOrUrl: string) => {
      const trimmed = codeOrUrl.trim();
      if (!trimmed) throw new Error("Authorization code or redirect URL is required");
      if (!child || aborted || state.status === "completed" || state.status === "failed") {
        throw new Error("OAuth login session is not active");
      }
      state.status = "completing";
      child.stdin.write(`${trimmed}\n`);
      child.stdin.end();
      await finishedPromise;
    },
    abort: async () => {
      aborted = true;
      state.status = "aborted";
      await cleanup();
      await finishedPromise.catch(() => undefined);
    },
    getCompletedCredential: () => completedCredential,
    setAccountSaved: (account) => {
      state.account = account;
    },
  };
}
