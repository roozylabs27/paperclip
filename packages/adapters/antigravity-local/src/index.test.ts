import { describe, it, expect } from "vitest";
import { type, label, models, resolveAntigravityModel } from "./index.js";

describe("antigravity-local adapter", () => {
  it("exports correct metadata", () => {
    expect(type).toBe("antigravity_local");
    expect(label).toBe("Google Antigravity CLI");
    expect(models.length).toBeGreaterThan(0);
    const ids = models.map((m) => m.id);
    expect(ids).toContain("gemini-3.8-flash-medium");
    expect(ids).toContain("gemini-4-hydrogen-high");
    expect(ids).toContain("gemini-4-hydrogen-xhigh");
    expect(ids).toContain("gemini-4-hydrogen-medium");
    expect(ids).toContain("gemini-4-hydrogen-low");
    expect(ids).toContain("gemini-pro-orchestrator-g1-pro");
    expect(ids).toContain("claude-opus-5-5-high");
    expect(ids).toContain("claude-opus-5-5-low");
    expect(ids).toContain("claude-sonnet-5-5-high");
    expect(ids).toContain("claude-sonnet-5-5-low");
  });

  it("resolves default model when unspecified", () => {
    expect(resolveAntigravityModel("")).toBe("gemini-3.8-flash-medium");
    expect(resolveAntigravityModel(undefined)).toBe("gemini-3.8-flash-medium");
    expect(resolveAntigravityModel("gemini-3.8-flash-high")).toBe("gemini-3.8-flash-high");
    expect(resolveAntigravityModel("gemini-2.5-pro")).toBe("gemini-3.8-flash-medium");
    expect(resolveAntigravityModel("gemini-3.8-flash")).toBe("gemini-3.8-flash-medium");
    expect(resolveAntigravityModel("gemini-4-hydrogen")).toBe("gemini-4-hydrogen-high");
    expect(resolveAntigravityModel("claude-opus-5-5")).toBe("claude-opus-5-5-medium");
    expect(resolveAntigravityModel("claude-sonnet-5-5")).toBe("claude-sonnet-5-5-medium");
  });
});
