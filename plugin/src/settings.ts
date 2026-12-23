import { createHash } from "node:crypto";
import type { KernelHostContext } from "@baocode/kernel-sdk";

/** The model provider the user filled in in the plugin's settings. */
export interface Provider {
  protocol: Protocol;
  baseUrl: string;
  key: string;
  bearer: boolean;
  thinking: boolean;
  images: boolean;
  models: Model[];
}

export interface Model {
  id: string;
  contextWindow?: number;
}

export type Protocol = "openaiChat" | "openaiResponses" | "anthropic" | "gemini";

export const PROTOCOLS: Record<Protocol, { label: string; api: string; official: string }> = {
  openaiChat: { label: "OpenAI Chat Completions", api: "openai-completions", official: "https://api.openai.com" },
  openaiResponses: { label: "OpenAI Responses", api: "openai-responses", official: "https://api.openai.com" },
  anthropic: { label: "Anthropic Messages", api: "anthropic-messages", official: "https://api.anthropic.com" },
  gemini: { label: "Google Gemini", api: "google-generative-ai", official: "https://generativelanguage.googleapis.com" },
};

type Settings = Pick<KernelHostContext, "config" | "secrets" | "locale">;

/** Throws, in the user's language, with what is missing or wrong. */
export function readProvider({ config, secrets, locale }: Settings): Provider {
  const say = (en: string, zh: string) => new Error(locale?.startsWith("zh") ? zh : en);
  const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
  const protocol = (text(config.protocol) || "openaiChat") as Protocol;
  if (!PROTOCOLS[protocol]) throw say(`Unknown API protocol "${protocol}".`, `未知的接口协议“${protocol}”。`);
  const key = text(secrets.apiKey);
  if (!key) throw say("Fill in the API key in the pi plugin's settings.", "请在 pi 插件设置里填写 API 密钥。");
  const models = readModels(text(config.models));
  if (models.length === 0) throw say("Fill in a model ID in the pi plugin's settings.", "请在 pi 插件设置里填写模型 ID。");
  const baseUrl = readBaseUrl(protocol, text(config.baseUrl) || PROTOCOLS[protocol].official);
  if (!baseUrl) throw say("The API Base URL must start with http:// or https://.", "接口地址必须以 http:// 或 https:// 开头。");
  return {
    protocol,
    baseUrl,
    key,
    bearer: config.bearer === true,
    thinking: config.thinking !== false,
    images: config.images === true,
    models,
  };
}

/** `a, b=200000`: IDs, with a context size where one is given. */
export function readModels(text: string): Model[] {
  const models = new Map<string, Model>();
  for (const part of text.split(/[,，;；\s]+/)) {
    const [, id, size] = /^(.+?)(?:=(\d+))?$/.exec(part) ?? [];
    if (id && !models.has(id)) models.set(id, { id, ...(Number(size) ? { contextWindow: Number(size) } : {}) });
  }
  return [...models.values()];
}

/** The base as pi's client of the protocol wants it, from any form people paste; null when it is no URL. */
export function readBaseUrl(protocol: Protocol, text: string): string | null {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (!/^https?:$/.test(url.protocol)) return null;
  let path = url.pathname.replace(/\/+$/, "");
  if (protocol === "anthropic") {
    path = path.replace(/\/messages$/, "").replace(/\/v1$/, "");
  } else if (protocol === "gemini") {
    path = path.replace(/\/models(\/.*)?$/, "") || "/v1beta";
  } else {
    path = path.replace(/\/(chat\/completions|responses)$/, "");
    if (!/\/v\d/.test(path)) path += "/v1";
  }
  return url.origin + path;
}

export function pickModel(provider: Provider, chosen: string | undefined): Model {
  if (!chosen) return provider.models[0]!;
  const model = provider.models.find((m) => m.id === chosen);
  if (!model) throw new Error(`Model ${chosen} is not in the pi plugin's settings.`);
  return model;
}

/** The payload of `/baocode-provider`. Another endpoint is another provider to pi, never one of its own. */
export function providerSetup(provider: Provider) {
  const { protocol, baseUrl, key, bearer, thinking, images, models } = provider;
  return {
    id: `baocode-${createHash("sha256").update(`${protocol} ${baseUrl}`).digest("hex").slice(0, 8)}`,
    key,
    config: { name: "BaoCode", baseUrl, api: PROTOCOLS[protocol].api, authHeader: protocol === "anthropic" && bearer },
    models: models.map((model) => ({ ...model, thinking, images })),
  };
}
