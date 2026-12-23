import { rmSync } from "node:fs";
import { findExecutable, resolveSpawnCommand, type AuxiliaryPromptParams, type HealthCheckResult, type KernelHostContext, type KernelOption, type ModelListResult, type PluginActionResult, type PluginActionSpec, type PluginStatusCard, type PluginStatusPanel } from "@baocode/kernel-sdk";
import { applyModel, INSTALL_COMMAND, launchPi, sessionFiles } from "./launch.ts";
import { addUsage } from "./map.ts";
import { findPi } from "./rpc.ts";
import { findModel, modelRef, PROTOCOLS, readProvider, readProviders } from "./settings.ts";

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
  const executable = findPi(ctx.env, ctx.config.binaryPath);
  if (!executable) return { status: "failed", message: "pi was not found", installCommand: INSTALL_COMMAND };
  try {
    const text = await output(ctx, executable, ["--version"], AbortSignal.timeout(20_000));
    return { status: "ready", version: /\d+\.\d+\.\d+\S*/.exec(text)?.[0], detail: executable };
  } catch (error) {
    return { status: "failed", message: "pi could not be run", detail: String(error), installCommand: INSTALL_COMMAND };
  }
}

let latest: { version: string; at: number } | null = null;

/** pi's newest version, asked of npm at most every ten minutes; null when it cannot be told. */
async function latestVersion(ctx: KernelHostContext): Promise<string | null> {
  if (latest && Date.now() - latest.at < 600_000) return latest.version;
  const npm = findExecutable("npm", { env: ctx.env });
  if (!npm) return null;
  try {
    const text = await output(ctx, npm, ["view", "@earendil-works/pi-coding-agent", "version"], AbortSignal.timeout(6000));
    const version = /\d+\.\d+\.\d+\S*/.exec(text)?.[0];
    if (version) latest = { version, at: Date.now() };
    return version ?? null;
  } catch {
    return null;
  }
}

function installAction(installed: string | undefined, newest: string | null): PluginActionSpec {
  if (!installed) return { id: "install", label: { en: "Install", zh: "安装" }, style: "primary" };
  if (newest === installed) return { id: "install", label: { en: "Reinstall", zh: "重新安装" } };
  if (!newest) return { id: "install", label: { en: "Update", zh: "更新" } };
  return { id: "install", label: { en: `Update to ${newest}`, zh: `更新到 ${newest}` }, style: "primary" };
}

export async function getStatus(ctx: KernelHostContext): Promise<PluginStatusPanel> {
  const [health, newest] = await Promise.all([checkHealth(ctx), latestVersion(ctx)]);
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
            ]
          : [{ label: { en: "Problem", zh: "问题" }, value: health.message ?? "" }],
        actions: [installAction(ready ? (health.version ?? "?") : undefined, newest)],
      },
      ...readProviders(ctx).map((entry) => providerCard(entry, ready)),
    ],
  };
}

function providerCard({ slot, provider, error }: ReturnType<typeof readProviders>[number], ready: boolean): PluginStatusCard {
  const card = {
    id: `provider-${slot}`,
    title: provider ? provider.name : { en: `Model provider ${slot}`, zh: `模型供应商 ${slot}` },
  };
  if (!provider) {
    return {
      ...card,
      badge: { label: { en: "Not set up", zh: "未配置" }, tone: "warning" },
      banner: { tone: "warning", message: error! },
    };
  }
  return {
    ...card,
    badge: { label: { en: "Configured", zh: "已配置" }, tone: "success" },
    rows: [
      { label: { en: "Protocol", zh: "协议" }, value: PROTOCOLS[provider.protocol].label },
      { label: { en: "Address", zh: "地址" }, value: provider.baseUrl, monospace: true },
      { label: { en: "Models", zh: "模型" }, value: provider.models.map((m) => m.id).join(", "), monospace: true },
    ],
    actions: ready ? [{ id: slot === 1 ? "test" : `test-${slot}`, label: { en: "Test connection", zh: "测试连接" } }] : [],
  };
}

/** The models of the settings, each with the efforts pi has for it. */
export async function getModels(ctx: KernelHostContext): Promise<ModelListResult> {
  const all = readProviders(ctx).flatMap(({ slot, provider }) => (provider ? [{ slot, provider }] : []));
  if (all.length === 0) return { models: [] }; // Not set up yet: the status and a turn say so.
  const models: KernelOption[] = all.flatMap(({ slot, provider }) =>
    provider.models.map(({ id }) => ({
      id: modelRef(slot, id),
      label: id,
      ...(all.length > 1 ? { group: { id: String(slot), label: provider.name } } : {}),
    })),
  );
  if (!findPi(ctx.env, ctx.config.binaryPath)) return { models };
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
    const effortsByModel: Record<string, KernelOption[]> = {};
    const sent = {};
    for (const { slot, provider } of all) {
      for (const { id } of provider.models) {
        const { levels } = await applyModel(pi, provider, id, undefined, sent);
        effortsByModel[modelRef(slot, id)] = levels.map((level) => ({ id: level, label: level }));
      }
    }
    return { models, effortsByModel };
  } finally {
    await pi.close();
  }
}

async function testConnection(ctx: KernelHostContext, slot: number, signal: AbortSignal): Promise<PluginActionResult> {
  try {
    const model = readProvider(ctx, slot).models[0]!.id;
    await auxiliaryPrompt(ctx, { prompt: "Reply with OK.", model: modelRef(slot, model) }, AbortSignal.any([signal, AbortSignal.timeout(60_000)]));
    return { ok: true, message: { en: `${model} answered.`, zh: `${model} 已正常回复。` }, refreshModels: true };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

export async function runAction(ctx: KernelHostContext, actionId: string, signal: AbortSignal): Promise<PluginActionResult> {
  const test = /^test(?:-(\d+))?$/.exec(actionId);
  if (test) return testConnection(ctx, Number(test[1] ?? 1), signal);
  if (actionId !== "install") return { ok: false, message: `Unknown action ${actionId}` };
  const npm = findExecutable("npm", { env: ctx.env });
  if (!npm) return { ok: false, message: { en: "npm was not found: install Node.js first.", zh: "未找到 npm：请先安装 Node.js。" } };
  ctx.reportActionProgress(actionId, null);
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
  const chosen = findModel(ctx, params.model);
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
