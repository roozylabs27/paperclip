import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  resolveCredentialEmail,
  runAntigravityAcpTurn,
  startAntigravityOAuthLogin,
  validateAntigravityOAuthUrl,
} from "./acp-client.js";
import type { AntigravityVaultCredentialPayload } from "../types.js";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })),
  );
});

async function writeFakeAcpCommand(body: string): Promise<{ command: string; extraArgs: string[]; dir: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fake-acp-"));
  tempDirs.push(dir);
  const scriptPath = path.join(dir, "fake-agy.mjs");
  await fs.writeFile(scriptPath, body, "utf8");
  return { command: process.execPath, extraArgs: [scriptPath], dir };
}

describe("validateAntigravityOAuthUrl", () => {
  it("accepts Google OAuth URL printed by agy acp --login", () => {
    const url =
      "https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com&code_challenge=abc123&code_challenge_method=S256&prompt=consent&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&scope=openid&state=xyz";
    expect(validateAntigravityOAuthUrl(url)).toBe(url);
  });

  it("rejects non-Google origins", () => {
    expect(() => validateAntigravityOAuthUrl("https://evil.example.com/auth?response_type=code")).toThrow();
  });
});

describe("runAntigravityAcpTurn", () => {
  it("materializes isolated tokenFiles, sets model/effort, streams output, and removes temp dir", async () => {
    const fake = await writeFakeAcpCommand(`
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const args = process.argv.slice(2);
const gemIdx = args.indexOf("--gemini-dir");
const gemDir = gemIdx >= 0 ? args[gemIdx + 1] : "";
const tokenPath = path.join(gemDir, "antigravity-cli", "acp_token.json");
const tokenText = fs.existsSync(tokenPath) ? fs.readFileSync(tokenPath, "utf8") : "";

fs.writeFileSync(path.join(path.dirname(gemDir), "seen-env.json"), JSON.stringify({
  ssh: process.env.SSH_CONNECTION,
  forceFile: process.env.AGY_ACP_FORCE_FILE_STORAGE,
  vaultLeaked: Object.keys(process.env).filter(k => k.startsWith("ANTIGRAVITY_VAULT_")),
  tokenText,
}));

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }));
  } else if (msg.method === "session/new") {
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "sess-1",
        models: { currentModelId: "gemini-3.8-flash-medium", availableModels: [{ modelId: "gemini-4-argon-high" }] },
        configOptions: [{ id: "reasoning_effort", category: "thought_level", currentValue: "medium" }],
      },
    }));
  } else if (msg.method === "session/set_model" || msg.method === "session/set_config_option") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
  } else if (msg.method === "session/prompt") {
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-1",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello from isolated OAuth!" } },
      },
    }));
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { stopReason: "end_turn", _meta: { usage: { inputTokens: 12, outputTokens: 5 } } },
    }));
  }
});
`);

    const credential: AntigravityVaultCredentialPayload = {
      version: 1,
      authType: "oauth-personal",
      email: "userA@example.com",
      tokenFiles: {
        "antigravity-cli/acp_token.json": JSON.stringify({ refresh_token: "rt-account-a" }),
      },
    };

    const logs: Array<{ stream: string; chunk: string }> = [];
    const seenRootCapture: string[] = [];

    const result = await runAntigravityAcpTurn({
      command: fake.command,
      acpSubcommandArgs: [fake.extraArgs[0]!],
      cwd: fake.dir,
      env: { ANTIGRAVITY_VAULT_A: "secret-should-not-leak", SAFE_VAR: "keep-me" },
      credential,
      model: "gemini-4-argon-high",
      effort: "high",
      dangerouslySkipPermissions: true,
      extraArgs: [],
      prompt: "Ping",
      timeoutSec: 15,
      graceSec: 2,
      onLog: async (stream, chunk) => {
        logs.push({ stream, chunk });
      },
      onTempRootCreated: (tempRoot) => {
        seenRootCapture.push(tempRoot);
      },
    });

    expect(result.exitCode).toBe(0);
    expect(result.output).toBe("Hello from isolated OAuth!");
    expect(result.inputTokens).toBe(12);
    expect(result.outputTokens).toBe(5);
    expect(logs.some((l) => l.stream === "stdout" && l.chunk.includes("Hello from isolated OAuth!"))).toBe(true);
    expect(seenRootCapture).toHaveLength(1);
    await expect(fs.access(seenRootCapture[0]!)).rejects.toThrow();
  });

  it("propagates JSON-RPC quota error on session/prompt with non-zero exitCode", async () => {
    const fake = await writeFakeAcpCommand(`
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }));
  else if (msg.method === "session/new") console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s1" } }));
  else if (msg.method === "session/prompt") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: 429, message: "RESOURCE_EXHAUSTED: Model quota exhausted. Retry after 45s." } }));
  } else {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } }));
  }
});
`);

    const result = await runAntigravityAcpTurn({
      command: fake.command,
      acpSubcommandArgs: [fake.extraArgs[0]!],
      cwd: fake.dir,
      env: {},
      credential: {
        version: 1,
        authType: "oauth-personal",
        tokenFiles: { "antigravity-cli/acp_token.json": "{}" },
      },
      model: "gemini-3.8-flash-medium",
      dangerouslySkipPermissions: true,
      extraArgs: [],
      prompt: "Ping",
      timeoutSec: 15,
      graceSec: 2,
      onLog: async () => {},
    });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("RESOURCE_EXHAUSTED");
  });
});

describe("startAntigravityOAuthLogin", () => {
  it("captures authorizationUrl, submits pasted code, snapshots tokenFiles, and cleans up", async () => {
    const fake = await writeFakeAcpCommand(`
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const args = process.argv.slice(2);
const gemIdx = args.indexOf("--gemini-dir");
const gemDir = gemIdx >= 0 ? args[gemIdx + 1] : "";

console.log("Open this link in a browser to log in with Google:\\n");
console.log("  https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com&code_challenge=test&code_challenge_method=S256&prompt=consent&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&scope=openid&state=s1");
console.log("\\nThen paste the authorization code, or the full URL of the page you land on, and press Enter:");

const rl = readline.createInterface({ input: process.stdin });
rl.once("line", (code) => {
  const dir = path.join(gemDir, "antigravity-cli");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "oauth_token.json"), JSON.stringify({ refresh_token: "rt-new", code: code.trim(), email: "oauth-user@example.com" }));
  process.exit(0);
});
`);

    let capturedRoot = "";
    const attempt = startAntigravityOAuthLogin({
      command: fake.command,
      loginSubcommandArgs: [fake.extraArgs[0]!],
      timeoutMs: 10_000,
      onTempRootCreated: (r) => { capturedRoot = r; },
    });

    await expect.poll(() => attempt.getState().status, { timeout: 5000 }).toBe("awaiting_code");
    expect(attempt.getState().authorizationUrl).toContain("https://accounts.google.com/o/oauth2/auth");

    await attempt.submitCode("https://antigravity.google/oauth-callback?code=auth-code-123");
    await expect.poll(() => attempt.getState().status, { timeout: 5000 }).toBe("completed");

    const completed = attempt.getCompletedCredential();
    expect(completed?.email).toBe("oauth-user@example.com");
    expect(completed?.tokenFiles["antigravity-cli/oauth_token.json"]).toContain("rt-new");
    await expect(fs.access(capturedRoot)).rejects.toThrow();
  });
});

describe("resolveCredentialEmail", () => {
  it("extracts email from nested JSON or binary-encoded JWT tokenFiles", async () => {
    const nested = await resolveCredentialEmail({
      "antigravity-cli/state.json": JSON.stringify({ auth: { profile: { account_email: "nested@gmail.com" } } }),
    });
    expect(nested).toBe("nested@gmail.com");

    const jwtPayload = Buffer.from(JSON.stringify({ email: "jwt-user@gmail.com" })).toString("base64url");
    const fakeJwt = `eyJhbGciOiJSUzI1NiJ9.${jwtPayload}.c2lnbmF0dXJl`;
    const binaryPb = Buffer.concat([Buffer.from([0x0a, 0x20]), Buffer.from(fakeJwt, "utf8"), Buffer.from([0x12, 0x04])]);
    const fromBinary = await resolveCredentialEmail({
      "antigravity-cli/creds.pb": `base64:${binaryPb.toString("base64")}`,
    });
    expect(fromBinary).toBe("jwt-user@gmail.com");
  });
});
