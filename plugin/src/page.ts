import type { KernelHostContext, PluginActionResult, PluginActionSpec, PluginStatusCard, PluginStatusRow } from "@baocode/kernel-sdk";
import { type Entry, MAIN, modelRef, readEntries, readStore, secretKey, type StoredModel, updateModels, writeStore } from "./providers.ts";
import { PROTOCOLS, type Protocol, readBaseUrl, readModels, sayIn } from "./settings.ts";
import { auxiliaryPrompt, getModels, getStatus, installPi } from "./status.ts";
import { fetchModels, guessProtocol } from "./upstream.ts";

/** Which lists of models are unfolded or searched, until BaoCode is closed. */
const views = new Map<string, { all?: boolean; query?: string }>();
/** What the last test of a model came to, by its ref. */
const tested = new Map<string, { failed: boolean; seconds: string }>();

/** Models a folded list shows, and the most an unfolded one does. */
const FOLDED_ROWS = 5;
const MAX_ROWS = 100;
const protocols = Object.keys(PROTOCOLS) as Protocol[];
const nextProtocol = (protocol: Protocol) => protocols[(protocols.indexOf(protocol) + 1) % protocols.length]!;

export const addRow = (count: number): PluginStatusRow => ({
  label: { en: "Model providers", zh: "模型供应商" },
  value: { en: `${count} ready`, zh: `${count} 个可用` },
  action: { id: "add", label: { en: "Add provider", zh: "添加供应商" }, icon: "add", style: "primary" },
});

export const providerCards = (entries: Entry[], ready: boolean) => entries.map((entry) => providerCard(entry, ready));

function providerCard(entry: Entry, ready: boolean): PluginStatusCard {
  const { id, connection } = entry;
  const main = id === MAIN;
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
    ...modelRows(entry),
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

/** The list of models: its count and search stay above it, so that they do not move when it unfolds. */
function modelRows({ id, catalogue }: Entry): PluginStatusRow[] {
  const total = catalogue.length;
  if (total === 0) return [];
  const { all, query } = views.get(id) ?? {};
  const enabled = catalogue.filter((m) => m.enabled);
  const folds = total > FOLDED_ROWS;
  const found = query
    ? catalogue.filter((m) => m.id.toLowerCase().includes(query.toLowerCase()))
    : all
      ? catalogue // As upstream has them: a row stays where it is when clicked.
      : [...enabled, ...catalogue.filter((m) => !m.enabled)];
  const shown = found.slice(0, query || all ? MAX_ROWS : FOLDED_ROWS);
  const fold = { id: `all:${id}`, label: all ? { en: "Collapse", zh: "收起" } : { en: "Show all", zh: "展开全部" } };
  const rows: PluginStatusRow[] = [
    {
      label: { en: "Models", zh: "模型列表" },
      value: { en: `${enabled.length} of ${total} enabled`, zh: `已启用 ${enabled.length} 个，共 ${total} 个` },
      ...(folds ? { action: { ...fold, disabled: Boolean(query) } } : {}),
    },
  ];
  if (folds) {
    rows.push({
      label: { en: "Search", zh: "搜索" },
      value: query ? { en: `"${query}": ${found.length} found`, zh: `“${query}”：找到 ${found.length} 个` } : { en: "By model ID", zh: "按模型 ID 查找" },
      action: { id: `search:${id}`, label: query ? { en: "Clear", zh: "清除" } : { en: "Search", zh: "搜索" } },
    });
  }
  rows.push(...shown.map((model) => modelRow(id, model)));
  const more = found.length - shown.length;
  if (more > 0 && (query || all)) rows.push({ label: "…", value: { en: `${more} more: search for them`, zh: `还有 ${more} 个，请用搜索查找` } });
  if (folds && all && !query) rows.push({ label: { en: "End of list", zh: "列表末尾" }, value: { en: `${shown.length} shown`, zh: `已显示 ${shown.length} 个` }, action: fold });
  return rows;
}

function modelRow(id: string, model: Entry["catalogue"][number]): PluginStatusRow {
  const test = tested.get(modelRef(id, model.id));
  const badge: PluginStatusRow["badge"] = test?.failed
    ? { label: { en: "Failed", zh: "测试失败" }, tone: "error" }
    : model.enabled
      ? { label: { en: "Enabled", zh: "已启用" }, tone: "success" }
      : undefined;
  return {
    label: model.id,
    value: [test && !test.failed ? test.seconds : "", model.contextWindow ? size(model.contextWindow) : ""].filter(Boolean).join(" · "),
    ...(badge ? { badge } : {}),
    // One named in the settings form is taken out there.
    ...(model.fixed
      ? {}
      : { action: model.enabled ? { id: `off:${id}:${model.id}`, label: { en: "Disable", zh: "停用" } } : { id: `on:${id}:${model.id}`, label: { en: "Enable", zh: "启用" } } }),
  };
}

const size = (tokens: number) => (tokens >= 1_000_000 ? `${+(tokens / 1_000_000).toFixed(1)}M` : `${Math.round(tokens / 1000)}K`);

export async function runAction(ctx: KernelHostContext, actionId: string, signal: AbortSignal): Promise<PluginActionResult> {
  if (actionId === "install") return installPi(ctx, signal);
  const [, what, id = MAIN, model = ""] = /^([^:]+)(?::([^:]+))?(?::([\s\S]+))?$/.exec(actionId) ?? [];
  const say = sayIn(ctx.locale);
  try {
    const result = await act(ctx, what!, id, model, signal);
    if (result.changed) publishModels(ctx);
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
  const view = views.get(id) ?? {};
  const store = readStore(ctx);
  const stored = store.providers.find((p) => p.id === id);
  switch (what) {
    case "on":
    case "off":
      tested.delete(modelRef(id, model));
      updateModels(ctx, id, (models) => models.map((m) => (m.id === model ? { ...m, enabled: what === "on" } : m)));
      return { changed: true };
    case "all":
      views.set(id, { all: !view.all });
      return {};
    case "search": {
      const query = view.query ? "" : await ctx.promptInput({ title: { en: "Search models", zh: "搜索模型" }, placeholder: "deepseek", confirmLabel: { en: "Search", zh: "搜索" } });
      views.set(id, { ...view, query: query?.trim() });
      return {};
    }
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

async function fetchInto(ctx: KernelHostContext, entry: Entry, signal: AbortSignal): Promise<Outcome> {
  const say = sayIn(ctx.locale);
  const listed = await fetchModels(entry.connection!, ctx.env, signal);
  if (listed.length === 0) throw new Error(say("The provider lists no models.", "上游没有返回任何模型。"));
  updateModels(ctx, entry.id, (models) => [
    // One that is in use stays, listed or not.
    ...models.filter((m) => m.enabled && !listed.some((l) => l.id === m.id)),
    ...listed.map((l) => ({ ...l, ...models.find((m) => m.id === l.id && m.enabled) })),
  ]);
  return { changed: true, message: say(`${listed.length} models fetched: enable the ones you want.`, `获取到 ${listed.length} 个模型，点“启用”选用。`) };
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

/** Tells BaoCode the models once the clicking has stopped: pi is started to ask for their efforts. */
function publishModels(ctx: KernelHostContext): void {
  clearTimeout(publishing);
  publishing = setTimeout(() => {
    getModels(ctx).then((models) => ctx.reportModelsUpdated(models)).catch((error) => ctx.log("warn", `Models: ${error}`));
  }, 800);
}
