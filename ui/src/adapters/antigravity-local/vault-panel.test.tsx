// @vitest-environment jsdom

import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { queryKeys } from "@/lib/queryKeys";
import { AntigravityVaultPanel } from "./vault-panel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { antigravityVaultApi } from "./vault-api";
import type { AntigravityVaultAccount } from "@paperclipai/adapter-antigravity-local";

vi.mock("./vault-api", () => ({
  antigravityVaultApi: {
    startLogin: vi.fn(),
    completeLogin: vi.fn(),
    getLoginStatus: vi.fn(),
    abortLogin: vi.fn(),
    getStatus: vi.fn(),
    clearCooldown: vi.fn(),
    resolveEmail: vi.fn(),
    getCompanyAccounts: vi.fn(),
  },
}));

describe("AntigravityVaultPanel", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    container = document.createElement("div");
    document.body.appendChild(container);
    vi.mocked(antigravityVaultApi.getStatus).mockResolvedValue({ cooldowns: [] });
    vi.mocked(antigravityVaultApi.getCompanyAccounts).mockResolvedValue({ accounts: [] });
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    container.remove();
  });

  function renderPanel(initialConfig: Record<string, unknown> = {}) {
    const latestConfig: Record<string, unknown> = { ...initialConfig };
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    const refetchSpy = vi.spyOn(queryClient, "refetchQueries");

    function Harness() {
      const [draft, setDraft] = useState<Record<string, unknown>>(initialConfig);
      return (
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <AntigravityVaultPanel
              companyId="company-1"
              isCreate={false}
              config={draft}
              eff={(_group, field, original) =>
                (Object.prototype.hasOwnProperty.call(draft, field) ? draft[field] : original) as typeof original
              }
              mark={(_group, field, value) => {
                if (value === undefined) {
                  delete latestConfig[field];
                  setDraft((prev) => {
                    const next = { ...prev };
                    delete next[field];
                    return next;
                  });
                } else {
                  latestConfig[field] = value;
                  setDraft((prev) => ({ ...prev, [field]: value }));
                }
              }}
            />
          </TooltipProvider>
        </QueryClientProvider>
      );
    }

    return { latestConfig, invalidateSpy, refetchSpy, Harness };
  }

  it("enrolls a Google OAuth account and binds its secret_ref into adapterConfig.env", async () => {
    vi.mocked(antigravityVaultApi.startLogin).mockResolvedValue({
      sessionId: "sess-1",
      status: "awaiting_code",
      authorizationUrl: "https://accounts.google.com/o/oauth2/auth?response_type=code",
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
    });
    vi.mocked(antigravityVaultApi.completeLogin).mockResolvedValue({
      sessionId: "sess-1",
      status: "completed",
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
      account: {
        secretId: "sec-111",
        secretName: "antigravity-oauth-alice",
        email: "alice@example.com",
        envKey: "ANTIGRAVITY_VAULT_ALICE_123",
      },
    });

    const { latestConfig, invalidateSpy, refetchSpy, Harness } = renderPanel({});
    root = createRoot(container);
    await act(async () => {
      root!.render(<Harness />);
    });

    const addBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Add Google OAuth Account"),
    );
    expect(addBtn).toBeDefined();

    await act(async () => {
      addBtn!.click();
    });

    const input = container.querySelector<HTMLInputElement>('input[data-testid="antigravity-oauth-code-input"]');
    expect(input).not.toBeNull();

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, "https://antigravity.google/oauth-callback?code=xyz");
      input!.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const completeBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Complete Sign-In"),
    );
    expect(completeBtn).toBeDefined();

    await act(async () => {
      completeBtn!.click();
    });

    expect(vi.mocked(antigravityVaultApi.completeLogin)).toHaveBeenCalledWith(
      "company-1",
      "sess-1",
      { codeOrUrl: "https://antigravity.google/oauth-callback?code=xyz" },
    );
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.secrets.list("company-1") });
    expect(refetchSpy).toHaveBeenCalledWith({ queryKey: queryKeys.secrets.list("company-1") });

    const accounts = latestConfig.vaultAccounts as AntigravityVaultAccount[];
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({
      email: "alice@example.com",
      secretId: "sec-111",
      envKey: "ANTIGRAVITY_VAULT_ALICE_123",
      priority: 1,
      enabled: true,
    });
    expect(latestConfig.env).toEqual({
      ANTIGRAVITY_VAULT_ALICE_123: {
        type: "secret_ref",
        secretId: "sec-111",
        version: "latest",
      },
    });
  });

  it("reorders priority and removes account secret_ref cleanly", async () => {
    const initialAccounts: AntigravityVaultAccount[] = [
      {
        id: "acc-1",
        label: "a@example.com",
        email: "a@example.com",
        envKey: "ANTIGRAVITY_VAULT_A",
        secretId: "sec-a",
        priority: 1,
        enabled: true,
      },
      {
        id: "acc-2",
        label: "b@example.com",
        email: "b@example.com",
        envKey: "ANTIGRAVITY_VAULT_B",
        secretId: "sec-b",
        priority: 2,
        enabled: true,
      },
    ];
    const { latestConfig, Harness } = renderPanel({
      vaultAccounts: initialAccounts,
      env: {
        ANTIGRAVITY_VAULT_A: { type: "secret_ref", secretId: "sec-a", version: "latest" },
        ANTIGRAVITY_VAULT_B: { type: "secret_ref", secretId: "sec-b", version: "latest" },
        KEEP_OTHER: "hello",
      },
    });

    root = createRoot(container);
    await act(async () => {
      root!.render(<Harness />);
    });

    const downBtn = container.querySelector<HTMLButtonElement>('button[data-testid="vault-move-down-acc-1"]');
    expect(downBtn).not.toBeNull();
    await act(async () => {
      downBtn!.click();
    });

    const reordered = latestConfig.vaultAccounts as AntigravityVaultAccount[];
    expect(reordered.map((a) => `${a.id}:${a.priority}`)).toEqual(["acc-2:1", "acc-1:2"]);

    const removeBtn = container.querySelector<HTMLButtonElement>('button[data-testid="vault-remove-acc-1"]');
    expect(removeBtn).not.toBeNull();
    await act(async () => {
      removeBtn!.click();
    });

    expect((latestConfig.vaultAccounts as AntigravityVaultAccount[]).map((a) => a.id)).toEqual(["acc-2"]);
    expect(latestConfig.env).toEqual({
      ANTIGRAVITY_VAULT_B: { type: "secret_ref", secretId: "sec-b", version: "latest" },
      KEEP_OTHER: "hello",
    });
  });

  it("detects missing email for an already saved account via resolveEmail", async () => {
    vi.mocked(antigravityVaultApi.resolveEmail).mockResolvedValue({
      email: "roozy.real@gmail.com",
    });

    const { latestConfig, Harness } = renderPanel({
      vaultAccounts: [
        {
          id: "acc-legacy",
          label: "antigravity-oauth-google-oauth-abc",
          envKey: "ANTIGRAVITY_VAULT_LEGACY",
          secretId: "sec-legacy",
          priority: 1,
          enabled: true,
        },
      ],
    });

    root = createRoot(container);
    await act(async () => {
      root!.render(<Harness />);
    });

    const detectBtn = container.querySelector<HTMLButtonElement>('button[data-testid="vault-detect-email-acc-legacy"]');
    expect(detectBtn).not.toBeNull();
    await act(async () => {
      detectBtn!.click();
    });

    expect(vi.mocked(antigravityVaultApi.resolveEmail)).toHaveBeenCalledWith("company-1", "sec-legacy");
    const updated = latestConfig.vaultAccounts as AntigravityVaultAccount[];
    expect(updated[0]!.email).toBe("roozy.real@gmail.com");
    expect(updated[0]!.label).toBe("roozy.real@gmail.com");
  });

  it("reuses an existing Google OAuth account from the company vault without re-authenticating", async () => {
    vi.mocked(antigravityVaultApi.getCompanyAccounts).mockResolvedValue({
      accounts: [
        {
          secretId: "sec-shared-99",
          secretName: "antigravity-oauth-team-example-com",
          label: "team@example.com",
          email: "team@example.com",
        },
      ],
    });

    const { latestConfig, invalidateSpy, refetchSpy, Harness } = renderPanel({});
    root = createRoot(container);
    await act(async () => {
      root!.render(<Harness />);
    });

    const toggleBtn = container.querySelector<HTMLButtonElement>('button[data-testid="toggle-company-vault-picker"]');
    expect(toggleBtn).not.toBeNull();
    expect(toggleBtn!.textContent).toContain("Use Account from Company Vault (1)");

    await act(async () => {
      toggleBtn!.click();
    });

    const bindBtn = container.querySelector<HTMLButtonElement>('button[data-testid="bind-company-account-sec-shared-99"]');
    expect(bindBtn).not.toBeNull();

    await act(async () => {
      bindBtn!.click();
    });

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.secrets.list("company-1") });
    expect(refetchSpy).toHaveBeenCalledWith({ queryKey: queryKeys.secrets.list("company-1") });

    const accounts = latestConfig.vaultAccounts as AntigravityVaultAccount[];
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({
      email: "team@example.com",
      secretId: "sec-shared-99",
      priority: 1,
      enabled: true,
    });
    expect(accounts[0]!.envKey).toMatch(/^ANTIGRAVITY_VAULT_/);
    const envKey = accounts[0]!.envKey;
    expect((latestConfig.env as any)[envKey]).toEqual({
      type: "secret_ref",
      secretId: "sec-shared-99",
      version: "latest",
    });
  });
});
