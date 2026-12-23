import type { Connection, Model, Protocol } from "./settings.ts";

/** What an address most likely speaks; the user can change it. */
export function guessProtocol(baseUrl: string): Protocol {
  if (/anthropic|\/messages\/?$/i.test(baseUrl)) return "anthropic";
  if (/generativelanguage|\/v1beta(\/|$)|gemini/i.test(baseUrl)) return "gemini";
  return /\/responses\/?$/i.test(baseUrl) ? "openaiResponses" : "openaiChat";
}

/** The models the provider lists, with the context size where it says one. */
export async function fetchModels(connection: Connection, env: Record<string, string | undefined>, signal: AbortSignal): Promise<Model[]> {
  const { protocol, baseUrl, key, bearer } = connection;
  const [url, headers]: [string, Record<string, string>] =
    protocol === "anthropic"
      ? [`${baseUrl}/v1/models?limit=1000`, { "x-api-key": key, "anthropic-version": "2023-06-01", ...(bearer ? { authorization: `Bearer ${key}` } : {}) }]
      : protocol === "gemini"
        ? [`${baseUrl}/models?pageSize=1000`, { "x-goog-api-key": key }]
        : [`${baseUrl}/models`, { authorization: `Bearer ${key}` }];
  const proxy = proxyFor(new URL(url), env);
  const response = await fetch(url, { headers, signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]), ...(proxy ? { proxy } : {}) });
  const text = await response.text();
  if (!response.ok) throw new Error(`HTTP ${response.status} ${text.replaceAll(key, "***").slice(0, 200)}`.trim());
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`${url} did not answer with a list of models.`);
  }
  const list: any[] = [body?.data, body?.models, body].find(Array.isArray) ?? [];
  const models = new Map<string, Model>();
  for (const item of list) {
    const methods = item?.supportedGenerationMethods;
    if (Array.isArray(methods) && !methods.includes("generateContent")) continue;
    const id = String((protocol === "gemini" ? item?.name?.replace(/^models\//, "") : item?.id) ?? "");
    const size = Number(item?.context_length ?? item?.context_window ?? item?.max_model_len ?? item?.max_input_tokens ?? item?.inputTokenLimit);
    if (id) models.set(id, { id, ...(size > 0 ? { contextWindow: size } : {}) });
  }
  return [...models.values()];
}

/** The proxy for `url`; none for this machine's own addresses. */
export function proxyFor(url: URL, env: Record<string, string | undefined>): string | undefined {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host === "::1" || host.startsWith("127.")) return undefined;
  const bypass = (env.NO_PROXY ?? env.no_proxy ?? "").split(",").map((name) => name.trim().replace(/^\*?\./, "")).filter(Boolean);
  if (bypass.some((name) => name === "*" || host === name || host.endsWith(`.${name}`))) return undefined;
  return (url.protocol === "https:" ? (env.HTTPS_PROXY ?? env.https_proxy) : (env.HTTP_PROXY ?? env.http_proxy)) || undefined;
}
