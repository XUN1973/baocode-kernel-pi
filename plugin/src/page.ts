import type { KernelHostContext, PluginActionResult, PluginActionSpec, PluginStatusCard, PluginStatusRow } from "@baocode/kernel-sdk";
import { type Entry, MAIN, modelRef, readEntries, readStore, secretKey, type StoredModel, updateModels, writeStore } from "./providers.ts";
import { LEVELS, PROTOCOLS, type Protocol, readBaseUrl, readModels, sayIn } from "./settings.ts";
import { readCache } from "./cache.ts";
import { askLevels, auxiliaryPrompt, getStatus, installPi, levelsOf, listModels } from "./status.ts";
import { fetchModels, guessProtocol } from "./upstream.ts";
import { type ModelRow, showModels } from "./window.ts";

/** What the last test of a model came to, by its ref. */
const tested = new Map<string, { failed: boolean; seconds: string }>();

const protocols = Object.keys(PROTOCOLS) as Protocol[];
const nextProtocol = (protocol: Protocol) => protocols[(protocols.indexOf(protocol) + 1) % protocols.length]!;

export const addRow = (count: number): PluginStatusRow => ({
  label: { en: "Model providers", zh: "模型供应商" },
  value: { en: `${count} ready`, zh: `${count} 个可用` },
  action: { id: "add", label: { en: "Add provider", zh: "添加供应商" }, icon: "add", style: "primary" },
});

export const providerCards = (entries: Entry[], ready: boolean) => entries.flatMap((entry) => [providerCard(entry, ready), ...enabledCard(entry)]);

function providerCard(entry: Entry, ready: boolean): PluginStatusCard {
  const { id, connection } = entry;
  const main = id === MAIN;
  const total = entry.catalogue.length;
  const enabled = entry.catalogue.filter((m) => m.enabled).length;
  const edit = (what: string): Partial<PluginStatusRow> =>
    main ? {} : { action: { id: `${what}:${id}`, label: { en: "Edit", zh: "修改" } } };
  const rows: PluginStatusRow[] = [
    ...(main ? [] : [{ label: { en: "Name", zh: "名称" }, value: entry.name, ...edit("name") }]),
    {
      label: { en: "Protocol", zh: "协议" },
      value: PROTOCOLS[entry.protocol]?.label ?? entry.protocol,
      ...(main ? {} : { action: { id: `protocol:${id}`, label: { en: "Switch", zh: "切换" } } }),
    },
    { label: "Base URL", value: entry.baseUrl || PROTOCOLS[entry.protocol]?.official || "", monospace: true, ...edit("url") },
    { label: "API Key", value: entry.hasKey ? "••••••••" : { en: "Not set", zh: "未填写" }, ...edit("key") },
    {
      label: { en: "Models", zh: "模型列表" },
      value: total === 0 ? { en: "None yet", zh: "还没有模型" } : { en: `${enabled} of ${total} enabled`, zh: `已启用 ${enabled} 个，共 ${total} 个` },
      ...(total === 0 ? {} : { action: { id: `models:${id}`, label: { en: "Manage", zh: "管理" }, busyLabel: { en: "Open", zh: "已打开" } } }),
    },
  ];
  const actions: PluginActionSpec[] = [];
  if (connection) {
    if (entry.provider && ready) {
      actions.push({ id: main ? "test" : `test:${id}`, label: { en: "Test connection", zh: "测试连接" }, icon: "plug" });
      if (entry.provider.models.length > 1) actions.push({ id: `testall:${id}`, label: { en: "Test all enabled", zh: "批量测试" }, icon: "pulse" });
    }
    actions.push(
      { id: `manual:${id}`, label: { en: "Add by hand", zh: "手动添加" }, icon: "add" },
      { id: `fetch:${id}`, label: { en: "Fetch from upstream", zh: "从上游获取" }, icon: "cloud-download", style: "primary" },
    );
  }
  if (!main) {
    actions.push({
      id: `delete:${id}`,
      label: { en: "Delete", zh: "删除" },
      icon: "trash",
      style: "danger",
      confirm: { en: `Delete ${entry.name} with its key?`, zh: `删除供应商“${entry.name}”和它的密钥？` },
    });
  }
  return {
    id: `provider-${id}`,
    title: entry.name,
    ...(main ? { subtitle: { en: "Its connection is edited under Configuration below.", zh: "连接信息在下方“配置 → 主供应商”里修改。" } } : {}),
    badge: entry.provider ? { label: { en: "Ready", zh: "可用" }, tone: "success" } : { label: { en: "Not ready", zh: "未就绪" }, tone: "warning" },
    ...(entry.error ? { banner: { tone: "warning" as const, message: entry.error } } : {}),
    rows,
    actions,
  };
}

/**
 * The enabled models, below the provider's buttons: a card has its buttons last.
 * Left out while all of them are named in the settings form, which shows them.
 */
function enabledCard({ id, catalogue }: Entry): PluginStatusCard[] {
  const enabled = catalogue.filter((m) => m.enabled);
  if (enabled.every((m) => m.fixed)) return [];
  return [
    {
      id: `enabled-${id}`,
      title: { en: "Enabled models", zh: "已启用的模型" },
      rows: enabled.map((model): PluginStatusRow => {
        const test = tested.get(modelRef(id, model.id));
        return {
          label: model.id,
          value: [test?.seconds, model.efforts?.join(" / "), model.contextWindow ? size(model.contextWindow) : ""].filter(Boolean).join(" · "),
          ...(test?.failed ? { badge: { label: { en: "Test failed", zh: "测试失败" }, tone: "error" as const } } : {}),
          // One named in the settings form is taken out there.
          ...(model.fixed ? {} : { action: { id: `off:${id}:${model.id}`, label: { en: "Disable", zh: "停用" } } }),
        };
      }),
    },
  ];
}

function windowRow(id: string, model: Entry["catalogue"][number], locale: string): ModelRow {
  const say = sayIn(locale);
  const test = tested.get(modelRef(id, model.id));
  return {
    id: model.id,
    enabled: model.enabled ?? false,
    detail: [
      model.fixed ? say("named in Configuration", "在配置里填写") : "",
      test ? (test.failed ? say("test failed", "测试失败") : test.seconds) : "",
      model.contextWindow ? size(model.contextWindow) : "",
    ].filter(Boolean).join(" · "),
    ...(test?.failed ? { failed: true } : {}),
    ...(model.fixed ? { fixed: true } : {}),
  };
}

const size = (tokens: number) => (tokens >= 1_000_000 ? `${+(tokens / 1_000_000).toFixed(1)}M` : `${Math.round(tokens / 1000)}K`);

export async function runAction(ctx: KernelHostContext, actionId: string, signal: AbortSignal): Promise<PluginActionResult> {
  if (actionId === "install") return installPi(ctx, signal);
  const [what, id = MAIN, ...rest] = actionId.split(":");
  const model = rest.join(":"); // Its ID may have colons.
  const say = sayIn(ctx.locale);
  try {
    const result = await act(ctx, what!, id, model, signal);
    if (result.changed) await publishModels(ctx);
    const outcome = { ok: result.ok ?? true, ...(result.message ? { message: result.message } : {}) };
    if (what === "test" || what === "testall") return { ...outcome, refreshStatus: true };
    ctx.reportStatusUpdated(await getStatus(ctx, true));
    return outcome;
  } catch (error) {
    signal.throwIfAborted();
    return { ok: false, message: error instanceof Error ? error.message : say("Something went wrong.", "出错了。") };
  }
}

interface Outcome {
  ok?: boolean;
  message?: string;
  /** Whether BaoCode's list of models is no longer right. */
  changed?: boolean;
}

async function act(ctx: KernelHostContext, what: string, id: string, model: string, signal: AbortSignal): Promise<Outcome> {
  const say = sayIn(ctx.locale);
  if (what === "add") return addProvider(ctx, signal);
  const entry = (await readEntries(ctx)).find((e) => e.id === id);
  if (!entry) throw new Error(say("This provider is gone.", "这个供应商已不存在。"));
  const store = readStore(ctx);
  const stored = store.providers.find((p) => p.id === id);
  switch (what) {
    case "off":
      updateModels(ctx, id, (models) => models.map((m) => (m.id === model ? { ...m, enabled: false } : m)));
      return { changed: true };
    case "models":
      await manageModels(ctx, entry, signal);
      return {};
    case "manual": {
      const text = await ctx.promptInput({
        title: { en: "Add models", zh: "手动添加模型" },
        message: { en: "Model IDs, separated by commas. =tokens sets the context size, also of a model already listed.", zh: "模型 ID，多个用逗号分隔。用“=数字”指定上下文大小，对已有的模型也有效。" },
        placeholder: "my-model=200000",
      });
      const added: StoredModel[] = readModels(text ?? "").map((m) => ({ ...m, enabled: true }));
      if (added.length === 0) return {};
      updateModels(ctx, id, (models) => [
        ...models.map((m) => ({ ...m, ...added.find((a) => a.id === m.id) })),
        ...added.filter((a) => !models.some((m) => m.id === a.id)),
      ]);
      return { changed: true };
    }
    case "fetch":
      return fetchInto(ctx, entry, signal);
    case "test":
    case "testall":
      return testModels(ctx, entry, what === "testall", signal);
    case "name":
    case "url": {
      const text = await ctx.promptInput(
        what === "name"
          ? { title: { en: "Name", zh: "名称" }, defaultValue: stored!.name ?? "" }
          : { title: "Base URL", defaultValue: stored!.baseUrl, placeholder: "https://api.example.com/v1" },
      );
      if (text === null) return {};
      if (what === "name") stored!.name = text.trim();
      else stored!.baseUrl = checkedUrl(ctx, stored!.protocol, text);
      writeStore(ctx, store);
      return { changed: true };
    }
    case "protocol":
      stored!.protocol = nextProtocol(stored!.protocol);
      writeStore(ctx, store);
      return { changed: true };
    case "key": {
      const key = await askKey(ctx);
      if (key) await ctx.setSecret(secretKey(id), key);
      return { changed: true };
    }
    case "delete":
      writeStore(ctx, { ...store, providers: store.providers.filter((p) => p.id !== id) });
      await ctx.deleteSecret(secretKey(id));
      return { changed: true };
    default:
      throw new Error(`Unknown action ${what}`);
  }
}

const askKey = async (ctx: KernelHostContext) =>
  (await ctx.promptInput({ title: "API Key", message: { en: "Kept in the system's keychain.", zh: "保存在系统密钥链中。" }, placeholder: "sk-...", secret: true }))?.trim();

function checkedUrl(ctx: KernelHostContext, protocol: Protocol, text: string): string {
  if (!readBaseUrl(protocol, text.trim())) {
    throw new Error(sayIn(ctx.locale)("The API Base URL must start with http:// or https://.", "接口地址必须以 http:// 或 https:// 开头。"));
  }
  return text.trim();
}

async function addProvider(ctx: KernelHostContext, signal: AbortSignal): Promise<Outcome> {
  const say = sayIn(ctx.locale);
  const address = await ctx.promptInput({
    title: { en: "Add provider (1/2)", zh: "添加供应商（1/2）" },
    message: { en: "The API Base URL, with or without /v1.", zh: "接口地址 (Base URL)，带不带 /v1 都可以。" },
    placeholder: "https://api.example.com/v1",
    confirmLabel: { en: "Next", zh: "下一步" },
  });
  if (!address?.trim()) return {};
  const protocol = guessProtocol(address.trim());
  const baseUrl = checkedUrl(ctx, protocol, address);
  const key = await askKey(ctx);
  if (!key) return {};
  const store = readStore(ctx);
  const id = `p${crypto.randomUUID().slice(0, 8)}`;
  await ctx.setSecret(secretKey(id), key);
  writeStore(ctx, { ...store, providers: [...store.providers, { id, protocol, baseUrl, models: [] }] });
  const entry = (await readEntries(ctx)).find((e) => e.id === id)!;
  try {
    return await fetchInto(ctx, entry, signal);
  } catch (error) {
    const why = (error as Error).message;
    return { ok: false, message: say(`Added, but its models could not be fetched: ${why} Switch the protocol, or add models by hand.`, `已添加，但获取模型失败：${why}。可以改协议后重试，或手动添加模型。`) };
  }
}

/** Until the window is closed: BaoCode ends a plugin that has nothing to do. */
async function manageModels(ctx: KernelHostContext, entry: Entry, signal: AbortSignal): Promise<void> {
  const { id, name } = entry;
  ctx.reportActionProgress(`models:${id}`, null, { en: "Choose models in the window; close it when done.", zh: "请在弹出的窗口里选择模型，完成后关闭窗口。" });
  const rows = async () => {
    const entry = (await readEntries(ctx)).find((e) => e.id === id);
    const { levels: known } = readCache(ctx);
    return (entry?.catalogue ?? []).map((m) => ({
      ...windowRow(id, m, ctx.locale),
      ...(m.enabled && !m.fixed ? { levels: levelsOf({ protocol: entry!.protocol, thinking: ctx.config.thinking !== false }, m, known) ?? [], custom: Boolean(m.efforts) } : {}),
    }));
  };
  const change = async (model: string, what: Partial<StoredModel>) => {
    updateModels(ctx, id, (models) => models.map((m) => (m.id === model ? { ...m, ...what } : m)));
    await publishModels(ctx);
    ctx.reportStatusUpdated(await getStatus(ctx, true));
  };
  const closed = new AbortController();
  void addNewModels(ctx, entry, AbortSignal.any([signal, closed.signal])).catch((error) => {
    if (!closed.signal.aborted && !signal.aborted) ctx.log("warn", `Upstream models: ${error}`);
  });
  await showModels(
    ctx,
    {
      title: name,
      rows,
      async toggle(model, enabled) {
        if (enabled) tested.delete(modelRef(id, model));
        await change(model, { enabled });
      },
      async setLevels(model, levels) {
        const efforts = levels && LEVELS.filter((level) => levels.includes(level));
        await change(model, { efforts: efforts?.length ? efforts : undefined });
      },
      watch: (refresh) => (refreshWindow = refresh),
    },
    signal,
  ).finally(() => closed.abort());
}

/** Shows what upstream has come to list since. Takes nothing away: that is for "Fetch from upstream". */
async function addNewModels(ctx: KernelHostContext, entry: Entry, signal: AbortSignal): Promise<void> {
  if (!entry.connection) return;
  const listed = await fetchModels(entry.connection, ctx.env, signal);
  signal.throwIfAborted();
  let added = false;
  updateModels(ctx, entry.id, (models) => {
    const fresh = listed.filter((l) => !models.some((m) => m.id === l.id));
    added = fresh.length > 0;
    return [...models, ...fresh];
  });
  if (added) refreshWindow?.();
}

async function fetchInto(ctx: KernelHostContext, entry: Entry, signal: AbortSignal): Promise<Outcome> {
  const say = sayIn(ctx.locale);
  const listed = await fetchModels(entry.connection!, ctx.env, signal);
  if (listed.length === 0) throw new Error(say("The provider lists no models.", "上游没有返回任何模型。"));
  updateModels(ctx, entry.id, (models) => [
    ...listed.map((l) => ({ ...l, ...models.find((m) => m.id === l.id && m.enabled) })),
    // One that is in use stays, listed or not.
    ...models.filter((m) => m.enabled && !listed.some((l) => l.id === m.id)),
  ]);
  return { changed: true, message: say(`${listed.length} models fetched: click Manage to enable the ones you want.`, `获取到 ${listed.length} 个模型，点“管理”选用。`) };
}

async function testModels(ctx: KernelHostContext, entry: Entry, all: boolean, signal: AbortSignal): Promise<Outcome> {
  const say = sayIn(ctx.locale);
  if (!entry.provider) throw new Error(entry.error);
  const models = all ? [...entry.provider.models] : entry.provider.models.slice(0, 1);
  const failures: string[] = [];
  const queue = [...models];
  const work = async () => {
    for (let model = queue.shift(); model; model = queue.shift()) {
      const ref = modelRef(entry.id, model.id);
      const started = Date.now();
      try {
        await auxiliaryPrompt(ctx, { prompt: "Reply with OK.", model: ref }, AbortSignal.any([signal, AbortSignal.timeout(60_000)]));
        tested.set(ref, { failed: false, seconds: `${((Date.now() - started) / 1000).toFixed(1)} s` });
      } catch (error) {
        signal.throwIfAborted();
        tested.set(ref, { failed: true, seconds: "" });
        failures.push(`${model.id}: ${(error as Error).message}`);
      }
    }
  };
  await Promise.all([work(), work(), work()]);
  if (failures.length > 0) return { ok: false, message: failures.join("\n") };
  return { message: all ? say(`All ${models.length} models answered.`, `${models.length} 个模型都正常。`) : say(`${models[0]!.id} answered.`, `${models[0]!.id} 已正常回复。`) };
}

let publishing: ReturnType<typeof setTimeout> | undefined;
/** Set while a window of models is open: shows it what has changed. */
let refreshWindow: (() => void) | undefined;

/** Tells BaoCode the models at once, and again when pi has said the efforts of new ones. */
async function publishModels(ctx: KernelHostContext): Promise<void> {
  const { complete, ...result } = await listModels(ctx);
  ctx.reportModelsUpdated(result);
  clearTimeout(publishing);
  if (complete) return;
  // Once the clicking has stopped: pi is started for it.
  publishing = setTimeout(async () => {
    try {
      await askLevels(ctx);
      const { complete: _, ...asked } = await listModels(ctx);
      ctx.reportModelsUpdated(asked);
      refreshWindow?.();
    } catch (error) {
      ctx.log("warn", `Models: ${error}`);
    }
  }, 300);
}
