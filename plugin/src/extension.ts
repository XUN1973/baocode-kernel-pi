import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * BaoCode's hand inside pi. Everything secret or per session reaches it over
 * pi's stdin, as the two commands below: never argv, the environment or a file.
 */
const SOURCE = String.raw`// Written by the BaoCode pi plugin: changes are lost.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import * as sdk from "@earendil-works/pi-coding-agent";

export default function (pi: any) {
  let prompt = "";
  let replace = false;
  let tools: string[] | null = null;
  let provider: string | undefined;

  // pi reads $NAME and a leading ! in a key or header as a variable and a command.
  const literal = (text: string) => text.replace(/\$/g, "$$$$").replace(/^!/, "$!");

  // Whose entry of a model says what the model itself takes; others describe their own gateway.
  const MAKERS = ["anthropic", "openai", "google", "deepseek", "xai", "moonshotai", "zai", "minimax", "mistral"];
  // Of the model, not of its maker's endpoint: a gateway may lack the rest.
  const MODEL_COMPAT = ["forceAdaptiveThinking", "supportsTemperature", "thinkingFormat", "requiresReasoningContentOnAssistantMessages", "maxTokensField"];

  /** The catalogue's entry of a model, or of its nearest relative (claude-opus-5-9 is taken for a claude-opus-5-5). */
  const known = (all: any[], id: string) => {
    const makers = all.filter((m) => MAKERS.includes(m.provider));
    // Without what a gateway puts around it: vendor/, global:, :free.
    const name = id.slice(id.lastIndexOf("/") + 1).toLowerCase().split(":").sort((a, b) => b.length - a.length)[0];
    const exact = makers.find((m) => m.id.toLowerCase() === name);
    if (exact) return exact;
    // One its maker's list lacks: a reseller's entry tells its levels and input, not what an endpoint takes.
    const resold = (alike: string) => {
      const entries = all.filter((m) => !m.provider.startsWith("baocode-") && m.id.toLowerCase().split("/").pop() === alike);
      const entry = entries.find((m) => m.provider === "openrouter") ?? entries[0];
      return entry && { reasoning: entry.reasoning, thinkingLevelMap: entry.thinkingLevelMap, input: entry.input };
    };
    const same = resold(name);
    if (same) return same;
    for (let stem = name.replace(/-[^-]*$/, ""); /\d/.test(stem) && stem.includes("-"); stem = stem.replace(/-[^-]*$/, "")) {
      const relatives = makers.filter((m) => m.id.toLowerCase() === stem || m.id.toLowerCase().startsWith(stem + "-"));
      if (relatives.length > 0) return relatives.sort((a, b) => (a.id < b.id ? 1 : -1))[0];
      const other = resold(stem);
      if (other) return other;
    }
    return undefined;
  };

  // The user's choice of levels: null hides one, and xhigh and max are there only when named.
  const levelMap = (chosen: string[], map: any) =>
    Object.fromEntries(
      ["off", "minimal", "low", "medium", "high", "xhigh", "max"].flatMap((level) => {
        if (!chosen.includes(level)) return [[level, null]];
        const value = map?.[level] ?? (level === "xhigh" || level === "max" ? level : undefined);
        return value === undefined ? [] : [[level, value]];
      }),
    );

  const complete = (all: any[], api: string, model: any) => {
    const entry = known(all, model.id);
    const contextWindow = model.contextWindow ?? entry?.contextWindow ?? 128000;
    const compat = Object.fromEntries(
      Object.entries(entry?.api === api ? (entry.compat ?? {}) : {}).filter(([key]) => MODEL_COMPAT.includes(key)),
    );
    return {
      id: model.id,
      name: model.id,
      reasoning: model.thinking && (model.efforts ? true : (entry?.reasoning ?? true)),
      ...(model.efforts
        ? { thinkingLevelMap: levelMap(model.efforts, entry?.thinkingLevelMap) }
        : entry?.thinkingLevelMap
          ? { thinkingLevelMap: entry.thinkingLevelMap }
          : {}),
      ...(Object.keys(compat).length > 0 ? { compat } : {}),
      input: entry?.input ?? (model.images ? ["text", "image"] : ["text"]),
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow,
      maxTokens: Math.min(entry?.maxTokens ?? 16384, contextWindow),
    };
  };

  pi.registerCommand("baocode-setup", {
    description: "BaoCode internal",
    handler: async (args: string) => {
      const setup = JSON.parse(args);
      prompt = setup.prompt;
      replace = setup.replace === true;
      tools = setup.tools;
      for (const { name, ...server } of setup.mcp) {
        pi.registerMcpServer(name, { ...server, exposure: "direct" });
      }
      if (setup.agents) pi.registerTool(agent);
    },
  });

  // Marks in pi's tree which entry is the user's message of a turn of BaoCode's.
  pi.registerCommand("baocode-turn", {
    description: "BaoCode internal",
    handler: async (args: string, ctx: any) => {
      const { turn, timestamp } = JSON.parse(args);
      const entry = ctx.sessionManager
        .getBranch()
        .findLast((e: any) => e.type === "message" && e.message.role === "user" && e.message.timestamp === timestamp);
      if (entry) pi.appendEntry("baocode-turn", { turn, entry: entry.id });
    },
  });

  // Run by the plugin, in a pi of its own: only it has the provider's key.
  const agent = {
    name: "agent",
    label: "Agent",
    description:
      "Hand a self-contained task to an agent with a context of its own and the same tools, and get its final answer. " +
      "It sees nothing of this conversation: put all it needs in the prompt. Call it several times at once for independent tasks.",
    parameters: {
      type: "object",
      properties: {
        description: { type: "string", description: "The task in 3-5 words" },
        prompt: { type: "string", description: "The whole task" },
      },
      required: ["description", "prompt"],
    },
    execute: async (callId: string, params: any, signal: any, _update: any, ctx: any) => {
      const answer = await ctx.ui.input("baocode:agent", JSON.stringify({ callId, description: params.description, prompt: params.prompt }), { signal });
      if (answer === undefined) throw new Error("The agent was stopped.");
      const { text, error } = JSON.parse(answer);
      if (error) throw new Error(error);
      return { content: [{ type: "text", text: text || "(No answer.)" }], details: {} };
    },
  };

  pi.registerCommand("baocode-provider", {
    description: "BaoCode internal",
    handler: async (args: string, ctx: any) => {
      const { id, key, config, models } = JSON.parse(args);
      if (provider) pi.unregisterProvider(provider);
      provider = id;
      const all = ctx.modelRegistry.getAll();
      pi.registerProvider(id, {
        ...config,
        apiKey: literal(key),
        models: models.map((model: any) => complete(all, config.api, model)),
      });
    },
  });

  pi.on("before_agent_start", async (event: any) => {
    const options = event.systemPromptOptions;
    options?.contextFiles?.splice(0);
    options?.skills?.splice(0);
    if (!prompt) return undefined;
    return { systemPrompt: replace ? prompt : event.systemPrompt + "\n\n" + prompt };
  });

  // The path as pi's write and edit resolve it.
  const target = (path: string, cwd: string) =>
    resolve(cwd, path.replace(/^@/, "").replace(/^~(?=$|[\/\\])/, homedir()));

  const host = (ctx: any, phase: string, path: string, rest: object = {}) =>
    ctx.ui.input("baocode:edit", JSON.stringify({ phase, path, ...rest }));

  // What the files being written had before, by call: pi tells a patch of its edits only.
  const before = new Map<string, string>();

  const patchOf = (event: any, path: string): string | undefined => {
    const old = before.get(event.toolCallId);
    before.delete(event.toolCallId);
    if (event.isError) return undefined;
    if (event.toolName === "edit") return event.details?.patch;
    const text = event.input.content;
    // Comparing more than this could take seconds.
    if (old === undefined || typeof text !== "string" || (old && old.split("\n").length + text.split("\n").length > 6000)) return undefined;
    return (sdk as any).generateUnifiedPatch?.(path, old, text);
  };

  const edits = (event: any) =>
    (event.toolName === "write" || event.toolName === "edit") && typeof event.input?.path === "string";

  pi.on("tool_call", async (event: any, ctx: any) => {
    const name = String(event.toolName);
    if (tools && !name.startsWith("mcp__") && !tools.includes(name)) {
      return { block: true, reason: name + " is not available in this conversation." };
    }
    if (!edits(event)) return undefined;
    const path = target(event.input.path, ctx.cwd);
    const answer = await host(ctx, "before", path);
    if (answer !== "ok") return { block: true, reason: "BaoCode refused the edit." };
    if (name === "write") {
      try {
        before.set(event.toolCallId, existsSync(path) ? readFileSync(path, "utf8") : "");
      } catch {
        // pi says what is wrong with it.
      }
    }
    return undefined;
  });

  pi.on("tool_result", async (event: any, ctx: any) => {
    if (!edits(event)) return;
    const path = target(event.input.path, ctx.cwd);
    await host(ctx, "after", path, { callId: event.toolCallId, patch: patchOf(event, path) });
  });
}
`;

/** Writes the extension under `dir` and returns its path. */
export function writeExtension(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "baocode.ts");
  let current = "";
  try {
    current = readFileSync(path, "utf8");
  } catch {
    // Not written yet.
  }
  if (current !== SOURCE) writeFileSync(path, SOURCE);
  return path;
}
