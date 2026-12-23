import { createHash } from "node:crypto";
import type { KernelHostContext } from "@baocode/kernel-sdk";

/** A model provider the user filled in in the plugin's settings. */
export interface Provider {
  name: string;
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

/** How many providers the settings have fields for. */
export const SLOTS = 5;

/** The first provider's keys carry no number: they are older than the others. */
const slotKey = (name: string, slot: number) => (slot === 1 ? name : `${name}${slot}`);

/** Provider `slot` of the settings. Throws, in the user's language, with what is missing or wrong. */
export function readProvider({ config, secrets, locale }: Settings, slot = 1): Provider {
  const own = (name: string) => config[slotKey(name, slot)];
  const say = (en: string, zh: string) => new Error(locale?.startsWith("zh") ? zh : en);
  const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
  const protocol = (text(own("protocol")) || "openaiChat") as Protocol;
  if (!PROTOCOLS[protocol]) throw say(`Unknown API protocol "${protocol}".`, `未知的接口协议“${protocol}”。`);
  const key = text(secrets[slotKey("apiKey", slot)]);
  if (!key) throw say("Fill in the API key in the pi plugin's settings.", "请在 pi 插件设置里填写 API 密钥。");
  const models = readModels(text(own("models")));
  if (models.length === 0) throw say("Fill in a model ID in the pi plugin's settings.", "请在 pi 插件设置里填写模型 ID。");
  const baseUrl = readBaseUrl(protocol, text(own("baseUrl")) || PROTOCOLS[protocol].official);
  if (!baseUrl) throw say("The API Base URL must start with http:// or https://.", "接口地址必须以 http:// 或 https:// 开头。");
  return {
    name: text(own("name")) || new URL(baseUrl).host,
    protocol,
    baseUrl,
    key,
    bearer: own("bearer") === true,
    thinking: config.thinking !== false,
    images: config.images === true,
    models,
  };
}

/** The providers with anything filled in, the first always among them; `error` says why one cannot be used. */
export function readProviders(settings: Settings): { slot: number; provider?: Provider; error?: string }[] {
  const { config, secrets } = settings;
  const slots = Array.from({ length: SLOTS }, (_, i) => i + 1);
  return slots
    .filter((slot) => slot === 1 || secrets[slotKey("apiKey", slot)] || config[slotKey("baseUrl", slot)] || config[slotKey("models", slot)])
    .map((slot) => {
      try {
        return { slot, provider: readProvider(settings, slot) };
      } catch (error) {
        return { slot, error: (error as Error).message };
      }
    })
    .filter(({ slot, error }, _, all) => !(slot === 1 && error && all.length > 1 && !secrets.apiKey && !config.baseUrl && !config.models));
}

/** A model as BaoCode names it: two providers may have one of the same ID. */
export const modelRef = (slot: number, id: string) => (slot === 1 ? id : `${slot}:${id}`);

/** The provider and pi's ID of the model BaoCode names, the first there is when it names none. */
export function findModel(settings: Settings, ref: string | undefined): { provider: Provider; id: string } {
  const all = readProviders(settings);
  if (!ref) {
    const provider = all.find((entry) => entry.provider)?.provider ?? readProvider(settings, all[0]!.slot);
    return { provider, id: provider.models[0]!.id };
  }
  for (const { slot, provider } of all) {
    const model = provider?.models.find((m) => modelRef(slot, m.id) === ref);
    if (model) return { provider: provider!, id: model.id };
  }
  const broken = all.find((entry) => entry.error);
  if (broken) throw new Error(broken.error);
  throw new Error(`Model ${ref} is not in the pi plugin's settings.`);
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
