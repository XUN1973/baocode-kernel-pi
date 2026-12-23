import { describe, expect, test } from "bun:test";
import { createSessionEmitter } from "@baocode/kernel-sdk";
import pkg from "../plugin/package.json";
import { addUsage, pickEffort, piEnv, piTools, toolArgs, toolKind, toolTarget } from "../plugin/src/map.ts";
import { TurnView } from "../plugin/src/turn.ts";
import { providerSetup, readBaseUrl, readModels, readProvider } from "../plugin/src/settings.ts";

describe("mapping", () => {
  test("manifest", () => {
    expect(pkg.baocode).toMatchObject({ apiVersion: 2, id: "pi", protocolMode: "events", legacyKernelIds: [], supportsRemote: false });
    for (const name of ["fork", "rewind"]) expect(pkg.baocode.capabilities).not.toContain(name);
    expect(pkg.baocode.configSchema.apiKey.secret).toBe(true);
  });

  test("settings", () => {
    const read = (config: object, apiKey = "k") => readProvider({ config: config as Record<string, unknown>, secrets: { apiKey }, locale: "zh_CN" });
    expect(read({ models: "a" })).toMatchObject({ protocol: "openaiChat", baseUrl: "https://api.openai.com/v1", thinking: true, bearer: false });
    expect(() => read({ models: "a" }, " ")).toThrow("API 密钥");
    expect(() => read({ models: " , " })).toThrow("模型 ID");
    expect(() => read({ models: "a", baseUrl: "api.example.com" })).toThrow("http://");
    expect(readModels("org/a:free, b=200000，c\nb")).toEqual([{ id: "org/a:free" }, { id: "b", contextWindow: 200000 }, { id: "c" }]);
    const { id, config } = providerSetup(read({ models: "a", protocol: "anthropic", bearer: true }));
    expect(config).toMatchObject({ api: "anthropic-messages", authHeader: true });
    expect(id).not.toBe(providerSetup(read({ models: "a", protocol: "anthropic", baseUrl: "https://x.example" })).id);
  });

  test("base URLs in every form people paste", () => {
    const h = "https://x.example";
    for (const [protocol, pasted, base] of [
      ["openaiChat", h, `${h}/v1`],
      ["openaiChat", `${h}/v1/`, `${h}/v1`],
      ["openaiChat", `${h}/api/paas/v4/chat/completions`, `${h}/api/paas/v4`],
      ["openaiResponses", `${h}/v1/responses`, `${h}/v1`],
      ["anthropic", `${h}/v1/messages`, h],
      ["anthropic", `${h}/claude/v1`, `${h}/claude`],
      ["gemini", h, `${h}/v1beta`],
      ["gemini", `${h}/v1beta/models/g:streamGenerateContent`, `${h}/v1beta`],
      ["anthropic", "file:///x", null],
    ] as const) expect([pasted, readBaseUrl(protocol, pasted)]).toEqual([pasted, base]);
    expect(pickEffort("max", ["off", "low", "high"])).toBe("high");
    expect(pickEffort("low", ["off", "low"])).toBe("low");
  });

  test("tools and environment", () => {
    expect(piTools(null)).toBeNull();
    expect(piTools(["Read", "Edit", "MultiEdit", "Glob", "WebSearch"])).toEqual(["read", "edit", "find"]);
    expect(toolArgs([])[0]).toBe("--exclude-tools");
    const env = piEnv({ OPENAI_API_KEY: "a", ANTHROPIC_AUTH_TOKEN: "b", PI_CODING_AGENT_DIR: "c", PATH: "p" });
    expect(Object.keys(env).sort()).toEqual(["NO_PROXY", "PATH", "PI_SKIP_VERSION_CHECK"]);
    expect([toolKind("bash"), toolKind("mcp__a__b"), toolKind("x")]).toEqual(["command", "mcp", "other"]);
    expect(toolTarget("read", { path: "a" })).toBe("a");
    expect(addUsage(addUsage({}, { input: 1, output: 2 }, "m"), { input: 3 }, "m")).toMatchObject({ inputTokens: 4, outputTokens: 2 });
  });

  test("automatic compaction and a failed one", () => {
    const events: any[] = [];
    const view = new TurnView("t", createSessionEmitter((e) => events.push(e), () => {}));
    view.handle({ type: "compaction_end", reason: "overflow", result: { tokensBefore: 9, estimatedTokensAfter: 3, summary: "s" } });
    view.handle({ type: "compaction_end", reason: "threshold", errorMessage: "boom" });
    const notices = events.filter((e) => e.type === "itemUpserted").map((e) => e.item);
    expect(notices).toMatchObject([{ kind: "compaction", compaction: { auto: true, tooLong: true, before: 9, after: 3 } }, { kind: "error", text: "boom" }]);
  });
});
