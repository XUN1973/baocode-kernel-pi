import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { KernelHostContext } from "@baocode/kernel-sdk";
import { type Connection, type Model, type Protocol, type Provider, readConnection, readModels, sayIn } from "./settings.ts";

/** The provider of the settings form: its connection is there, only what upstream lists of it is kept here. */
export const MAIN = "main";

export interface StoredModel extends Model {
  enabled?: boolean;
}

/** A provider added on the plugin's page. Its key is in the system's keychain. */
export interface StoredProvider {
  id: string;
  name?: string;
  protocol: Protocol;
  baseUrl: string;
  models: StoredModel[];
}

interface Store {
  version: 1;
  /** Of the settings form's provider. */
  main: StoredModel[];
  providers: StoredProvider[];
}

export interface Entry {
  id: string;
  /** What is known of it; `connection` is null while something is missing. */
  name: string;
  protocol: Protocol;
  baseUrl: string;
  hasKey: boolean;
  connection: Connection | null;
  /** Every model known of; `fixed` ones are named in the settings form. */
  catalogue: (StoredModel & { fixed?: boolean })[];
  /** Ready for pi, or why it is not. */
  provider?: Provider;
  error?: string;
}

const file = (ctx: KernelHostContext) => join(ctx.pluginDataDir, "providers.json");

export const secretKey = (id: string) => `provider:${id}`;

export function readStore(ctx: KernelHostContext): Store {
  let text: string;
  try {
    text = readFileSync(file(ctx), "utf8");
  } catch (error) {
    if ((error as { code?: string }).code !== "ENOENT") throw error;
    return { version: 1, main: [], providers: [] };
  }
  return JSON.parse(text) as Store;
}

export function writeStore(ctx: KernelHostContext, store: Store): void {
  mkdirSync(ctx.pluginDataDir, { recursive: true });
  writeFileSync(`${file(ctx)}.tmp`, `${JSON.stringify(store, null, 2)}\n`);
  renameSync(`${file(ctx)}.tmp`, file(ctx));
}

/** Changes what is stored of the models of provider `id`. */
export function updateModels(ctx: KernelHostContext, id: string, change: (models: StoredModel[]) => StoredModel[]): void {
  const store = readStore(ctx);
  if (id === MAIN) store.main = change(store.main);
  else for (const provider of store.providers) if (provider.id === id) provider.models = change(provider.models);
  writeStore(ctx, store);
}

/** Every provider: the settings form's first, unless it is blank and there are others. */
export async function readEntries(ctx: KernelHostContext): Promise<Entry[]> {
  const { config, secrets } = ctx;
  const store = readStore(ctx);
  const named = readModels(typeof config.models === "string" ? config.models : "").map((m) => ({ ...m, enabled: true, fixed: true }));
  const main = entry(ctx, MAIN, { ...config, key: secrets.apiKey }, [
    ...named.filter((n) => !store.main.some((m) => m.id === n.id)),
    ...store.main.map((m) => ({ ...m, ...named.find((n) => n.id === m.id) })),
  ]);
  const added = await Promise.all(
    store.providers.map(async (p) => entry(ctx, p.id, { ...p, key: (await ctx.getSecret(secretKey(p.id))) ?? "" }, p.models)),
  );
  const blank = !secrets.apiKey && !config.baseUrl && !config.models;
  return blank && added.length > 0 ? added : [main, ...added];
}

function entry(ctx: KernelHostContext, id: string, fields: Record<string, unknown>, catalogue: Entry["catalogue"]): Entry {
  const say = sayIn(ctx.locale);
  const known = {
    id,
    name: String(fields.name || fields.baseUrl || say("Model provider", "模型供应商")),
    protocol: (fields.protocol || "openaiChat") as Protocol,
    baseUrl: String(fields.baseUrl ?? ""),
    hasKey: Boolean(fields.key),
    catalogue,
  };
  let connection: Connection;
  try {
    connection = readConnection(fields, ctx.locale);
  } catch (error) {
    return { ...known, connection: null, error: (error as Error).message };
  }
  const models = catalogue.filter((m) => m.enabled).map(({ id: model, contextWindow, efforts }) => ({ id: model, ...(contextWindow ? { contextWindow } : {}), ...(efforts ? { efforts } : {}) }));
  const ready = { ...known, name: connection.name, baseUrl: connection.baseUrl, connection };
  if (models.length === 0) return { ...ready, error: say("Enable a model of this provider.", "请为这个供应商启用至少一个模型。") };
  return { ...ready, provider: { ...connection, thinking: ctx.config.thinking !== false, images: ctx.config.images === true, models } };
}

/** A model as BaoCode names it: two providers may have one of the same ID. */
export const modelRef = (entryId: string, model: string) => (entryId === MAIN ? model : `${entryId}:${model}`);

/** The provider and pi's ID of the model BaoCode names, the first there is when it names none. */
export async function findModel(ctx: KernelHostContext, ref: string | undefined): Promise<{ provider: Provider; id: string }> {
  const entries = await readEntries(ctx);
  for (const { id, provider } of entries) {
    const model = provider?.models.find((m) => !ref || modelRef(id, m.id) === ref);
    if (model) return { provider: provider!, id: model.id };
  }
  const owner = entries.find((e) => e.id !== MAIN && ref?.startsWith(`${e.id}:`)) ?? entries[0]!;
  if (owner.error) throw new Error(`${owner.name}: ${owner.error}`);
  throw new Error(sayIn(ctx.locale)(`Model ${ref} is not enabled in the pi plugin.`, `pi 插件里没有启用模型 ${ref}。`));
}
