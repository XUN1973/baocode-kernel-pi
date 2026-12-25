import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSessionEmitter, type KernelSessionContext } from "@baocode/kernel-sdk";
import { createPiSession } from "../plugin/src/session.ts";

export const KEY = "!echo $HOME-sek$$ret";

export interface Step {
  text?: string;
  thinking?: string;
  tool?: string;
  args?: unknown;
  /** Several calls at once. */
  tools?: { tool: string; args: unknown }[];
  /** Stream slowly, or never answer. */
  slow?: boolean;
  hang?: boolean;
  status?: number;
  /** The tokens the prompt is said to have. */
  prompt?: number;
}

/** An OpenAI-compatible model that answers from `steps`. */
export function fakeModel(answer?: (body: any) => Step | undefined) {
  const steps: Step[] = [];
  const requests: { body: any; auth: string | null }[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 60,
    async fetch(request) {
      const body: any = await request.json();
      requests.push({ body, auth: request.headers.get("authorization") });
      const step = answer?.(body) ?? steps.shift() ?? { text: "ok" };
      if (step.status) return Response.json({ error: { message: `fake ${step.status}` } }, { status: step.status });
      const encoder = new TextEncoder();
      const event = (data: object) => encoder.encode(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: body.model, ...data })}\n\n`);
      const chunk = (delta: object, finish: string | null = null) => event({ choices: [{ index: 0, delta, finish_reason: finish }] });
      return new Response(
        new ReadableStream({
          async start(out) {
            if (step.hang) return;
            try {
              if (step.slow) {
                for (let i = 0; i < 200; i++) {
                  out.enqueue(chunk({ role: "assistant", content: "s" }));
                  await Bun.sleep(50);
                }
              }
              if (step.thinking) out.enqueue(chunk({ role: "assistant", reasoning_content: step.thinking }));
              const calls = step.tools ?? (step.tool ? [{ tool: step.tool, args: step.args }] : []);
              if (calls.length > 0) {
                out.enqueue(chunk({ role: "assistant", tool_calls: calls.map((call, index) => ({ index, id: `call_${requests.length}_${index}`, type: "function", function: { name: call.tool, arguments: JSON.stringify(call.args) } })) }));
                out.enqueue(chunk({}, "tool_calls"));
              } else {
                out.enqueue(chunk({ role: "assistant", content: step.text ?? "ok" }));
                out.enqueue(chunk({}, "stop"));
              }
              out.enqueue(event({ choices: [], usage: { prompt_tokens: step.prompt ?? 50, completion_tokens: 5, total_tokens: (step.prompt ?? 50) + 5 } }));
              out.enqueue(encoder.encode("data: [DONE]\n\n"));
              out.close();
            } catch {
              // pi hung up.
            }
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  return { steps, requests, url: `http://127.0.0.1:${server.port}/v1`, stop: () => server.stop(true) };
}

export function fakeMcp() {
  const calls: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const message: any = await request.json();
      if (message.id === undefined) return new Response(null, { status: 202 });
      if (message.method === "tools/call") calls.push(message.params.arguments.t);
      const results: Record<string, unknown> = {
        initialize: { protocolVersion: message.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "b", version: "1" } },
        "tools/list": { tools: [{ name: "echo", description: "echo", inputSchema: { type: "object", properties: { t: { type: "string" } } } }] },
        "tools/call": { content: [{ type: "text", text: `ECHO-${message.params?.arguments?.t}` }] },
      };
      return Response.json({ jsonrpc: "2.0", id: message.id, result: results[message.method] ?? {} });
    },
  });
  return { calls, config: { name: "baocode", type: "http" as const, url: `http://127.0.0.1:${server.port}/mcp` }, stop: () => server.stop(true) };
}

/** What the user would fill in in the plugin's settings. */
export function fill(box: ReturnType<typeof sandbox>, config: Record<string, unknown>, key = KEY) {
  box.host.config = { protocol: "openaiChat", models: "org/m1=100000, m2=50000", images: true, ...config };
  box.host.secrets = { apiKey: key };
}

export function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "bao pi & (数) "));
  const cwd = join(root, "work");
  const data = join(root, "data");
  mkdirSync(cwd);
  mkdirSync(data);
  const env: Record<string, string | undefined> = { ...process.env, HTTP_PROXY: "", HTTPS_PROXY: "", ALL_PROXY: "" };
  return {
    root,
    cwd,
    data,
    env,
    host: { readStoreChain: async () => ({ chain: [] }), env, pluginDataDir: data, dataDir: data, config: {}, secrets: {}, locale: "en", log: () => {}, reportActionProgress: () => {} } as any,
    remove: () => rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }),
  };
}

export function filesUnder(dir: string): { path: string; text: string }[] {
  return (readdirSync(dir, { recursive: true }) as string[])
    .map((name) => join(dir, name))
    .filter((path) => statSync(path).isFile())
    .map((path) => ({ path, text: readFileSync(path, "utf8") }));
}

export function session(box: ReturnType<typeof sandbox>, overrides: Partial<KernelSessionContext> = {}) {
  const events: any[] = [];
  const states: any[] = [];
  const emit = createSessionEmitter((e) => events.push(e), (s) => states.push(s));
  const ctx = {
    instanceId: "i",
    cwd: box.cwd,
    settings: {},
    mcpServers: [],
    sdkServers: [],
    host: box.host,
    emit,
    beforeEdit: async () => {},
    afterEdit: async () => {},
    ...overrides,
  } as KernelSessionContext;
  const kernel = createPiSession(ctx);
  let turns = 0;
  /** Runs one turn and returns its events. */
  async function send(text: string, extra: object = {}) {
    const from = events.length;
    await kernel.send({ id: `t${++turns}`, text, ...extra }, emit);
    const mine = events.slice(from);
    const items = new Map<string, any>();
    for (const e of mine) if ((e.type === "itemUpserted" || e.type === "itemCompleted") && e.item) items.set(e.id, e.item);
    const all = [...items.values()];
    return {
      events: mine,
      items: all,
      text: all.filter((i) => i.t === "text").map((i) => i.text).join(""),
      notices: all.filter((i) => i.t === "notice"),
      tools: all.filter((i) => i.t === "tool" || i.t === "terminal"),
      end: mine.find((e) => e.type === "turnEnded"),
    };
  }
  return { kernel, kernelEmit: emit, events, states, send, sessionId: () => states.find((s) => s.sessionId).sessionId as string };
}

export async function until(check: () => boolean, ms = 15_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await Bun.sleep(20);
  }
}
