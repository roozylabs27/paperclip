import { beforeEach, describe, expect, it, vi } from "vitest";

const fetchMock = vi.hoisted(() => vi.fn(async () => new Response(null, { status: 202 })));
vi.mock("../adapters/http/remote-fetch.js", () => ({ guardedHttpAdapterFetch: fetchMock }));

const { execute } = await import("../adapters/http/execute.js");

function ctx(config: Record<string, unknown>) {
  return {
    config: { url: "https://93.184.216.34/hook", ...config },
    runId: "run-1",
    agent: { id: "agent-1" },
    context: {},
  } as unknown as Parameters<typeof execute>[0];
}

describe("HTTP adapter response timeout", () => {
  beforeEach(() => fetchMock.mockClear());

  it("gives the endpoint the agent's timeoutMs to answer, not the 30 s transport default", async () => {
    await execute(ctx({ timeoutMs: 120_000 }));
    expect(fetchMock).toHaveBeenCalledWith(
      "https://93.184.216.34/hook",
      expect.anything(),
      { responseTimeoutMs: 120_000 },
    );
  });

  it("keeps the transport default when the agent sets no timeout", async () => {
    await execute(ctx({}));
    expect(fetchMock).toHaveBeenCalledWith("https://93.184.216.34/hook", expect.anything(), {});
  });
});
