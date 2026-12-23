import { rmSync } from "node:fs";
import { findExecutable, resolveSpawnCommand, type AuxiliaryPromptParams, type HealthCheckResult, type KernelHostContext, type KernelOption, type ModelListResult, type PluginActionResult, type PluginActionSpec, type PluginStatusPanel, type PluginStatusRow } from "@baocode/kernel-sdk";
import { applyModel, INSTALL_COMMAND, launchPi, sessionFiles } from "./launch.ts";
import { addUsage } from "./map.ts";
import { findPi } from "./rpc.ts";
import { readCache, updateCache } from "./cache.ts";
import { addRow, providerCards } from "./page.ts";
import { findModel, modelRef, readEntries } from "./providers.ts";
import { chosenBash } from "./shell.ts";
import { LEVELS, type Model, type Provider } from "./settings.ts";

export { runAction } from "./page.ts";

async function output(ctx: KernelHostContext, executable: string, args: string[], signal?: AbortSignal) {
  const spawn = resolveSpawnCommand(executable, args, { env: ctx.env });
  const proc = Bun.spawn([spawn.command, ...spawn.args], {
    env: ctx.env,
    // Not the project's folder: its .npmrc must have no say.
    cwd: ctx.dataDir,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
    signal,
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(stderr.trim().slice(-500) || `exit code ${code}`);
  return `${stdout}\n${stderr}`;
}

export async function checkHealth(ctx: KernelHostContext): Promise<HealthCheckResult> {
  const health = await askHealth(ctx);
  updateCache(ctx, { health });
  return health;
}

async function askHealth(ctx: KernelHostContext): Promise<HealthCheckResult> {
  const executable = findPi(ctx.env, ctx.config.binaryPath);
  if (!executable) return { status: "failed", message: "pi was not found", installCommand: INSTALL_COMMAND };
  try {
    const text = await output(ctx, executable, ["--version"], AbortSignal.timeout(20_000));
    return { status: "ready", version: /\d+\.\d+\.\d+\S*/.exec(text)?.[0], detail: executable };
  } catch (error) {
    return { status: "failed", message: "pi could not be run", detail: String(error), installCommand: INSTALL_COMMAND };
  }
}

/** pi's newest version as npm has it; null when it cannot be told. */
async function askLatest(ctx: KernelHostContext): Promise<string | null> {
  const npm = findExecutable("npm", { env: ctx.env });
  if (!npm) return null;
  try {
    const text = await output(ctx, npm, ["view", "@earendil-works/pi-coding-agent", "version"], AbortSignal.timeout(6000));
    const version = /\d+\.\d+\.\d+\S*/.exec(text)?.[0];
    if (version) updateCache(ctx, { latest: { version, at: Date.now() } });
    return version ?? null;
  } catch {
    return null;
  }
}

/** The newest version last heard of; one older than ten minutes is asked again behind the page's back. */
async function latestVersion(ctx: KernelHostContext, quick: boolean): Promise<string | null> {
  const { latest } = readCache(ctx);
  if (!latest) return quick ? null : askLatest(ctx);
  if (!quick && Date.now() - latest.at > 600_000) {
    void askLatest(ctx).then(async (version) => {
      if (version && version !== latest.version) ctx.reportStatusUpdated(await getStatus(ctx, true));
    });
  }
  return latest.version;
}

function installAction(installed: string | undefined, newest: string | null): PluginActionSpec {
  if (!installed) return { id: "install", label: { en: "Install", zh: "安装" }, style: "primary" };
  if (newest === installed) return { id: "install", label: { en: "Reinstall", zh: "重新安装" } };
  if (!newest) return { id: "install", label: { en: "Update", zh: "更新" } };
  return { id: "install", label: { en: `Update to ${newest}`, zh: `更新到 ${newest}` }, style: "primary" };
}

/** Follows Settings → General → Command Line, on Windows. */
function shellRow(ctx: KernelHostContext): PluginStatusRow[] {
  if (process.platform !== "win32") return [];
  const bash = chosenBash(ctx.dataDir);
  const value = bash?.bao ? `BaoCode Bash ${bash.bao}` : (bash?.path ?? "Git Bash");
  return [{ label: { en: "Runs commands in", zh: "命令行" }, value }];
}

/** `quick` takes what was last found out of pi and npm: for a change on the page. */
export async function getStatus(ctx: KernelHostContext, quick = false): Promise<PluginStatusPanel> {
  const [health, newest, entries] = await Promise.all([(quick && readCache(ctx).health) || checkHealth(ctx), latestVersion(ctx, quick), readEntries(ctx)]);
  const ready = health.status === "ready";
  return {
    setupStage: ready ? "ready" : "needsInstall",
    version: health.version ?? null,
    latestVersion: newest,
    cards: [
      {
        id: "pi",
        title: "pi",
        badge: ready ? { label: { en: "Installed", zh: "已安装" }, tone: "success" } : { label: { en: "Not found", zh: "未找到" }, tone: "warning" },
        rows: ready
          ? [
              { label: { en: "Version", zh: "版本" }, value: health.version ?? "?", ...(newest && newest === health.version ? { badge: { label: { en: "Latest", zh: "已是最新" }, tone: "success" as const } } : {}) },
              { label: { en: "Path", zh: "路径" }, value: health.detail!, monospace: true },
              ...shellRow(ctx),
              addRow(entries.filter((e) => e.provider).length),
            ]
          : [{ label: { en: "Problem", zh: "问题" }, value: health.message ?? "" }, addRow(0)],
        actions: [installAction(ready ? (health.version ?? "?") : undefined, newest)],
      },
      ...providerCards(entries, ready),
    ],
  };
}

type Ready = { entry: string; provider: Provider }[];

const readyProviders = async (ctx: KernelHostContext): Promise<Ready> =>
  (await readEntries(ctx)).flatMap(({ id, provider }) => (provider ? [{ entry: id, provider }] : []));

const levelsKey = (provider: Provider, model: Model) => JSON.stringify([provider.protocol, model.id, provider.thinking]);

/** The efforts of a model: the user's choice, else what pi last said; undefined when it was not asked yet. */
export function levelsOf(provider: Pick<Provider, "protocol" | "thinking">, model: Model, known = {} as Record<string, string[]>): string[] | undefined {
  if (!provider.thinking) return ["off"];
  if (model.efforts) return LEVELS.filter((level) => model.efforts!.includes(level));
  return known[levelsKey(provider as Provider, model)];
}

/** The models that are enabled, each with the efforts that are known of. */
export async function listModels(ctx: KernelHostContext): Promise<ModelListResult & { complete: boolean }> {
  const all = await readyProviders(ctx);
  const { levels: known } = readCache(ctx);
  const effortsByModel: Record<string, KernelOption[]> = {};
  let complete = true;
  const models = all.flatMap(({ entry, provider }) =>
    provider.models.map((model): KernelOption => {
      const ref = modelRef(entry, model.id);
      const levels = levelsOf(provider, model, known);
      if (levels) effortsByModel[ref] = levels.map((level) => ({ id: level, label: level }));
      else complete = false;
      return { id: ref, label: model.id, ...(all.length > 1 ? { group: { id: entry, label: provider.name } } : {}) };
    }),
  );
  return { models, effortsByModel, complete };
}

/** Asks pi for the efforts of every model whose were not chosen by the user. */
export async function askLevels(ctx: KernelHostContext): Promise<void> {
  const all = (await readyProviders(ctx)).filter(({ provider }) => provider.thinking && provider.models.some((m) => !m.efforts));
  if (all.length === 0 || !findPi(ctx.env, ctx.config.binaryPath)) return;
  const pi = await launchPi({
    pluginDataDir: ctx.pluginDataDir,
    env: ctx.env,
    binaryPath: ctx.config.binaryPath,
    cwd: ctx.dataDir,
    session: null,
    tools: [],
    prompt: "",
    mcp: [],
  });
  try {
    const levels: Record<string, string[]> = {};
    const sent = {};
    for (const { provider } of all) {
      for (const model of provider.models) {
        if (!model.efforts) levels[levelsKey(provider, model)] = (await applyModel(pi, provider, model.id, undefined, sent)).levels;
      }
    }
    updateCache(ctx, { levels: { ...readCache(ctx).levels, ...levels } });
  } finally {
    await pi.close();
  }
}

export async function getModels(ctx: KernelHostContext): Promise<ModelListResult> {
  await askLevels(ctx);
  const { complete: _, ...result } = await listModels(ctx);
  return result.models.length > 0 ? result : { models: [] }; // Not set up yet: the status and a turn say so.
}

export async function installPi(ctx: KernelHostContext, signal: AbortSignal): Promise<PluginActionResult> {
  const npm = findExecutable("npm", { env: ctx.env });
  if (!npm) return { ok: false, message: { en: "npm was not found: install Node.js first.", zh: "未找到 npm：请先安装 Node.js。" } };
  ctx.reportActionProgress("install", null);
  try {
    await output(ctx, npm, INSTALL_COMMAND.split(" ").slice(1), signal);
  } catch (error) {
    return { ok: false, message: String(error), refreshStatus: true };
  }
  return { ok: true, refreshStatus: true };
}

export async function forgetSession(ctx: KernelHostContext, params: { sessionId: string; remoteSessionId?: string }) {
  for (const id of new Set([params.sessionId, params.remoteSessionId])) {
    if (!id || !/^[\w.-]+$/.test(id)) continue;
    for (const file of sessionFiles(ctx.pluginDataDir, id)) rmSync(file, { force: true, maxRetries: 10, retryDelay: 100 });
  }
}

/** One answer, with no tools and nothing saved. */
export async function auxiliaryPrompt(
  ctx: KernelHostContext,
  params: AuxiliaryPromptParams,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const chosen = await findModel(ctx, params.model);
  const pi = await launchPi({
    pluginDataDir: ctx.pluginDataDir,
    env: ctx.env,
    binaryPath: ctx.config.binaryPath,
    cwd: params.cwd ?? ctx.dataDir,
    session: null,
    tools: [],
    prompt: params.systemPrompt ?? "",
    replacePrompt: true,
    mcp: [],
  });
  const stop = () => pi.kill();
  signal.addEventListener("abort", stop);
  try {
    signal.throwIfAborted();
    const applied = await applyModel(pi, chosen.provider, chosen.id, params.effort, {});
    let usage = {};
    let failure: string | undefined;
    const settled = new Promise<void>((resolve) => {
      pi.onRecord = (record) => {
        const message = record.message;
        if (record.type === "message_end" && message?.role === "assistant") {
          usage = addUsage(usage, message.usage, message.model);
          failure = message.stopReason === "error" ? message.errorMessage : undefined;
          if (message.provider !== applied.model.provider || message.model !== applied.model.id) {
            failure = `pi answered with another model (${message.model}).`;
          }
        }
        if (record.type === "agent_settled") resolve();
      };
    });
    await pi.request({ type: "prompt", message: params.prompt });
    const exit = await Promise.race([settled, pi.exited, Bun.sleep(180_000).then(() => new Error("pi did not finish."))]);
    signal.throwIfAborted();
    if (exit) throw exit;
    if (failure) throw new Error(failure);
    const { text } = await pi.request({ type: "get_last_assistant_text" });
    return { text: String(text ?? ""), usage };
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    signal.removeEventListener("abort", stop);
    await pi.close();
  }
}
