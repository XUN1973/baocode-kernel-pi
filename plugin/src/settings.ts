import { createHash } from "node:crypto";
import type { KernelHostContext, KernelOption } from "@baocode/kernel-sdk";

/** Where a model provider is and how to be let in. */
export interface Connection {
  name: string;
  protocol: Protocol;
  baseUrl: string;
  key: string;
  bearer: boolean;
}

/** A provider as pi is given it. */
export interface Provider extends Connection {
  thinking: boolean;
  images: boolean;
  models: Model[];
}

/** Every effort level pi knows, lowest first. */
export const LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/**
 * The context sizes to pick from, for every model: what a model really holds is
 * not always known. BaoCode takes the first where none was picked.
 */
export const contextOptions = (locale: string | undefined): KernelOption[] => {
  const say = sayIn(locale);
  return [
    { id: "default", label: say("Default", "默认"), description: say("The size set for the model, or pi's own", "模型设置的大小，没有时用 pi 的") },
    ...[200, 256, 300, 400, 500, 800, 1000].map((k) => ({
      id: `${k * 1000}`,
      label: k === 1000 ? "1M" : `${k}K`,
      description: say("When pi compacts; the model must hold as much", "决定 pi 何时压缩，以模型实际支持为准"),
    })),
  ];
};

/** The tokens of a picked size; undefined for the default. */
export const contextTokens = (picked: string | undefined) => (/^[1-9]\d*$/.test(picked ?? "") ? Number(picked) : undefined);

export interface Model {
  id: string;
  contextWindow?: number;
  /** The effort levels to offer; pi's own for the model when left out. */
  efforts?: string[];
}

export type Protocol = "openaiChat" | "openaiResponses" | "anthropic" | "gemini";

export const PROTOCOLS: Record<Protocol, { label: string; api: string; official: string }> = {
  openaiChat: { label: "OpenAI Chat Completions", api: "openai-completions", official: "https://api.openai.com" },
  openaiResponses: { label: "OpenAI Responses", api: "openai-responses", official: "https://api.openai.com" },
  anthropic: { label: "Anthropic Messages", api: "anthropic-messages", official: "https://api.anthropic.com" },
  gemini: { label: "Google Gemini", api: "google-generative-ai", official: "https://generativelanguage.googleapis.com" },
};

type Settings = Pick<KernelHostContext, "config" | "secrets" | "locale">;

export const sayIn = (locale: string | undefined) => (en: string, zh: string) => (locale?.startsWith("zh") ? zh : en);

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

/** Throws, in the user's language, with what is missing or wrong. */
export function readConnection(fields: Record<string, unknown>, locale: string | undefined): Connection {
  const say = sayIn(locale);
  const protocol = (text(fields.protocol) || "openaiChat") as Protocol;
  if (!PROTOCOLS[protocol]) throw new Error(say(`Unknown API protocol "${protocol}".`, `未知的接口协议“${protocol}”。`));
  const key = text(fields.key);
  if (!key) throw new Error(say("Fill in the API key in the pi plugin's settings.", "请在 pi 插件设置里填写 API 密钥。"));
  const baseUrl = readBaseUrl(protocol, text(fields.baseUrl) || PROTOCOLS[protocol].official);
  if (!baseUrl) throw new Error(say("The API Base URL must start with http:// or https://.", "接口地址必须以 http:// 或 https:// 开头。"));
  return { name: text(fields.name) || new URL(baseUrl).host, protocol, baseUrl, key, bearer: fields.bearer === true };
}

/** The provider of the settings form alone, with the models named there. */
export function readProvider({ config, secrets, locale }: Settings): Provider {
  const connection = readConnection({ ...config, key: secrets.apiKey }, locale);
  const models = readModels(text(config.models));
  if (models.length === 0) throw new Error(sayIn(locale)("Fill in a model ID in the pi plugin's settings.", "请在 pi 插件设置里填写模型 ID。"));
  return { ...connection, thinking: config.thinking !== false, images: config.images === true, models };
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
