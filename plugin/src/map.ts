import type { ImageAttachment, ToolKind, TurnUsage } from "@baocode/kernel-sdk";

/** `wanted` if pi has it, else the highest pi has. */
export function pickEffort(wanted: string, levels: string[]): string {
  return levels.includes(wanted) ? wanted : (levels[levels.length - 1] ?? "off");
}

const OWN_TOOLS: Record<string, string> = {
  Read: "read",
  Write: "write",
  Edit: "edit",
  MultiEdit: "edit",
  Bash: "bash",
  Glob: "find",
  Grep: "grep",
  LS: "ls",
  Agent: "agent",
  Task: "agent",
};

/** pi's names of the workspace's tools; null for no limit. */
export function piTools(names: string[] | null | undefined): string[] | null {
  if (!names) return null;
  const own = names.map((name) => OWN_TOOLS[name] ?? name.toLowerCase());
  const known = new Set([...Object.values(OWN_TOOLS), "codemode"]);
  return [...new Set(own.filter((name) => known.has(name)))];
}

/** A list of tools declares no MCP tool it does not match: `mcp` adds them all. */
export function toolArgs(tools: string[] | null, mcp = false): string[] {
  if (!tools) return ["--tools", "+codemode"];
  const allowed = mcp ? [...tools, "mcp__*"] : tools;
  if (allowed.length > 0) return ["--tools", allowed.join(",")];
  return ["--exclude-tools", "read,bash,edit,write,grep,find,ls,codemode,tool_search,agent"];
}

/** The environment of pi: no credential that would give it another provider. */
export function piEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (/(API_KEY|AUTH_TOKEN|OAUTH_TOKEN)$|^COPILOT_GITHUB_TOKEN$|^AWS_BEARER|^PI_/i.test(name)) continue;
    out[name] = value;
  }
  const noProxy = out.NO_PROXY ?? out.no_proxy;
  out.NO_PROXY = [noProxy, "127.0.0.1", "localhost"].filter(Boolean).join(",");
  delete out.no_proxy;
  out.PI_SKIP_VERSION_CHECK = "1";
  return out;
}

export function toolKind(name: string): ToolKind {
  if (name.startsWith("mcp__")) return "mcp";
  const kinds: Record<string, ToolKind> = {
    read: "read",
    write: "edit",
    edit: "edit",
    bash: "command",
    grep: "grep",
    find: "search",
    ls: "listDir",
  };
  return kinds[name] ?? "other";
}

export function toolTarget(name: string, args: Record<string, unknown>): string {
  const value = args.path ?? args.command ?? args.pattern ?? args.code;
  return typeof value === "string" ? value : name;
}

/** The text and images of a tool's (partial) result. */
export function toolOutput(result: any): { text: string; images: ImageAttachment[] } {
  const blocks: any[] = Array.isArray(result?.content) ? result.content : [];
  return {
    text: blocks.filter((b) => b.type === "text").map((b) => b.text).join("\n"),
    images: blocks
      .filter((b) => b.type === "image")
      .map((b) => ({ data: b.data, mediaType: b.mimeType })),
  };
}

/** Adds one assistant message's usage to the turn's. */
export function addUsage(total: TurnUsage, usage: any, model: string): TurnUsage {
  const add = (a: number | undefined, b: unknown) => (a ?? 0) + (typeof b === "number" ? b : 0);
  return {
    model,
    inputTokens: add(total.inputTokens, usage?.input),
    outputTokens: add(total.outputTokens, usage?.output),
    cacheReadTokens: add(total.cacheReadTokens, usage?.cacheRead),
    cacheCreationTokens: add(total.cacheCreationTokens, usage?.cacheWrite),
    reasoningTokens: add(total.reasoningTokens, usage?.reasoning),
    totalTokens: add(total.totalTokens, usage?.totalTokens),
    costUsd: add(total.costUsd, usage?.cost?.total),
  };
}
