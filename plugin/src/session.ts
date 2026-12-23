import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { formatForeignBriefBody, type KernelSession, type KernelSessionContext, type KernelTurn, type SessionEmitter } from "@baocode/kernel-sdk";
import { historyNote } from "./history.ts";
import { applyModel, launchPi, sessionFiles, type Applied } from "./launch.ts";
import { piTools } from "./map.ts";
import type { PiProcess, PiRecord } from "./rpc.ts";
import { findModel } from "./providers.ts";
import { type Bash, chosenBash } from "./shell.ts";
import { TurnView } from "./turn.ts";

interface Active {
  view: TurnView;
  cancelled: boolean;
  /** A reason that fails the turn whatever pi says. */
  failure?: string;
  applied?: Applied;
  lastRecord: number;
  /** Host edit hooks not answered yet. */
  hooks: number;
  settle?: (error?: Error) => void;
}

const BUILTIN_COMMANDS = [{ name: "compact", description: "Compact the conversation", argumentHint: "[instructions]" }];

export function createPiSession(ctx: KernelSessionContext): KernelSession {
  const env = ctx.host.env;
  const stallMs = Number(env.BAOCODE_PI_STALL_MS) || 180_000;
  const asked = ctx.resume?.id ?? ctx.sessionId;
  const id = asked && /^[A-Za-z0-9][\w.-]*[A-Za-z0-9]$/.test(asked) ? asked : randomUUID();
  const cwd = ctx.cwd ?? ctx.workspace?.folders[0] ?? process.cwd();

  let model = ctx.model;
  let effort = ctx.effort;
  let title: string | undefined;
  let pi: PiProcess | null = null;
  /** What `pi` was started with. */
  let bash: Bash | null = null;
  let starting: Promise<PiProcess> | null = null;
  let sent: { provider?: string } = {};
  let active: Active | null = null;
  let queue: Promise<void> = Promise.resolve();
  let disposed = false;
  /** The process already told the history its file does not have. */
  let told: PiProcess | null = null;

  ctx.emit.state({ sessionId: id, commands: BUILTIN_COMMANDS });

  function start(): Promise<PiProcess> {
    if (pi?.alive) return Promise.resolve(pi);
    starting ??= (async () => {
      const brief = ctx.brief ? formatForeignBriefBody(ctx.brief) : null;
      bash = chosenBash(ctx.host.dataDir);
      const next = await launchPi({
        bash,
        pluginDataDir: ctx.host.pluginDataDir,
        env,
        binaryPath: ctx.host.config.binaryPath,
        cwd,
        session: { id, file: sessionFiles(ctx.host.pluginDataDir, id)[0] },
        tools: piTools(ctx.workspace?.tools),
        prompt: brief ?? "",
        mcp: ctx.mcpServers,
        templates: (ctx.brief?.commands ?? []).filter((c) => !c.isSkill && existsSync(c.path)).map((c) => c.path),
      });
      next.onRecord = (record) => onRecord(next, record);
      if (disposed) {
        await next.close();
        throw new Error("The session was closed.");
      }
      pi = next;
      sent = {};
      if (title) await next.request({ type: "set_session_name", name: title });
      const { commands } = await next.request({ type: "get_commands" });
      ctx.emit.state({
        commands: [
          ...BUILTIN_COMMANDS,
          ...commands
            .filter((c: any) => !c.name.startsWith("baocode-"))
            .map((c: any) => ({ name: c.name, description: c.description })),
        ],
      });
      return next;
    })().finally(() => (starting = null));
    return starting;
  }

  function onRecord(from: PiProcess, record: PiRecord): void {
    if (active) active.lastRecord = Date.now();
    if (record.type === "extension_ui_request" && record.method === "notify") {
      if (record.notifyType === "warning" || record.notifyType === "error") {
        ctx.host.log("warn", `pi: ${record.message}`);
        active?.view.notice("warning", String(record.message));
      }
      return;
    }
    if (record.type === "extension_ui_request") return void onDialog(from, record);
    if (record.type === "extension_error") {
      ctx.host.log("warn", `pi extension error: ${record.error}`);
      return;
    }
    const turn = active;
    if (!turn) return;
    const message = record.message;
    if ((record.type === "message_start" || record.type === "message_end") && message?.role === "assistant" && turn.applied) {
      if (!turn.failure && (message.provider !== turn.applied.model.provider || message.model !== turn.applied.model.id)) {
        turn.failure = `pi switched to another model (${message.provider}/${message.model}); the turn was stopped.`;
        void from.request({ type: "abort" }).catch(() => {});
      }
      if (turn.failure) return;
    }
    if (turn.failure && record.type === "message_update") return;
    turn.view.handle(record);
    if (record.type === "agent_settled") turn.settle?.();
  }

  async function onDialog(from: PiProcess, record: PiRecord): Promise<void> {
    if (!["input", "select", "confirm", "editor"].includes(record.method)) return;
    const reply = (body: object) => from.write({ type: "extension_ui_response", id: record.id, ...body });
    if (record.method !== "input" || record.title !== "baocode:edit") return reply({ cancelled: true });
    const turn = active;
    if (turn) turn.hooks++;
    try {
      const { phase, path } = JSON.parse(record.placeholder);
      // A cancelled turn edits nothing more.
      if (phase === "before" && turn?.cancelled) return reply({ cancelled: true });
      await (phase === "before" ? ctx.beforeEdit(path) : ctx.afterEdit(path));
      if (phase === "before" && turn?.cancelled) return reply({ cancelled: true });
      reply({ value: "ok" });
    } catch (error) {
      ctx.host.log("warn", `BaoCode edit hook failed: ${error}`);
      reply({ cancelled: true });
    } finally {
      if (turn) {
        turn.hooks--;
        turn.lastRecord = Date.now();
      }
    }
  }

  /** Sends the prompt and waits until pi will not go on by itself. */
  async function prompt(process: PiProcess, turn: Active, message: string, images: KernelTurn["images"]): Promise<void> {
    const settled = new Promise<void>((resolve, reject) => {
      turn.settle = (error) => (error ? reject(error) : resolve());
    });
    settled.catch(() => {});
    void process.exited.then((error) => turn.settle?.(error));
    let stalled = 0;
    turn.lastRecord = Date.now();
    const watch = setInterval(() => {
      const now = Date.now();
      if (turn.view.running.size > 0 || turn.hooks > 0) return void (turn.lastRecord = now);
      if (stalled) {
        if (now - stalled > Math.min(stallMs, 10_000)) process.kill();
      } else if (now - turn.lastRecord > stallMs) {
        stalled = now;
        turn.failure = `pi stopped responding for ${Math.round(stallMs / 1000)} s; the turn was aborted.`;
        void process.request({ type: "abort" }).catch(() => {});
      }
    }, Math.min(1000, stallMs / 4));
    try {
      const response = await process.request({
        type: "prompt",
        message,
        ...(images?.length ? { images: images.map((i) => ({ type: "image", data: i.data, mimeType: i.mediaType })) } : {}),
      }, stallMs + 30_000);
      if (response?.disposition !== "handled") await settled;
    } finally {
      clearInterval(watch);
    }
  }

  function reportContext(stats: any, after?: number): void {
    const usage = stats?.contextUsage;
    const used = usage?.tokens ?? after;
    if (usage?.contextWindow && typeof used === "number") {
      ctx.emit.state({ contextWindow: usage.contextWindow });
      ctx.emit.usage({ window: usage.contextWindow, used });
    }
  }

  async function run(input: KernelTurn, emit: SessionEmitter): Promise<void> {
    const startedAt = Date.now();
    const turn: Active = { view: new TurnView(input.id, emit), cancelled: false, lastRecord: startedAt, hooks: 0 };
    active = turn;
    emit.turnStarted(input.id);
    emit.userMessage(input.id, input);
    try {
      // The host believes pi has a conversation it has no file of.
      const lost = ctx.resume !== undefined && sessionFiles(ctx.host.pluginDataDir, id).length === 0;
      // Read for each turn: what is saved in the settings holds from the next one.
      const chosen = await findModel(ctx.host, model);
      // pi reads its shell only as it starts: another was picked, or this one was updated.
      if (pi?.alive && chosenBash(ctx.host.dataDir)?.path !== bash?.path) await stop();
      const process = await start();
      const applied = await applyModel(process, chosen.provider, chosen.id, effort, sent);
      turn.applied = applied;
      if (applied.warning) turn.view.notice("warning", applied.warning);
      ctx.emit.state({
        effort: { options: applied.levels.map((level) => ({ id: level, label: level })), selected: applied.effort },
      });
      if (turn.cancelled) return;
      if (input.images?.length && !applied.model.input.includes("image")) {
        turn.view.notice("warning", `${applied.model.name} takes no images: they are not sent to it.`);
      }
      const compact = /^\/compact(?:\s+([\s\S]*))?$/.exec(input.text.trim());
      if (compact) {
        const result = await process.request({ type: "compact", ...(compact[1] ? { customInstructions: compact[1] } : {}) }, 600_000);
        reportContext(await process.request({ type: "get_session_stats" }), result?.estimatedTokensAfter);
        return;
      }
      // Never let the user's text run the extension's own commands.
      const text = input.text.startsWith("/baocode-") ? ` ${input.text}` : input.text;
      const history =
        lost && told !== process
          ? historyNote((await ctx.host.readStoreChain(ctx.instanceId)).chain, applied.model.contextWindow * 2)
          : null;
      told = process;
      const notes = [...(history ? [history] : []), ...(input.notes ?? [])].map((note) => `<system-reminder>\n${note}\n</system-reminder>\n`).join("");
      await prompt(process, turn, notes ? notes + text : text, input.images);
      if (process.alive) reportContext(await process.request({ type: "get_session_stats" }));
    } catch (error) {
      if (!turn.cancelled) turn.failure ??= error instanceof Error ? error.message : String(error);
    } finally {
      turn.view.close();
      const failure = turn.cancelled ? undefined : (turn.failure ?? turn.view.error);
      if (failure) turn.view.notice("error", failure);
      emit.activity(null);
      emit.turnEnded(input.id, {
        interrupted: turn.cancelled || failure !== undefined,
        workedMs: Date.now() - startedAt,
        finishedAt: Date.now(),
        ...(turn.view.usage.model ? { usage: turn.view.usage } : {}),
      });
      active = null;
    }
  }

  async function close(): Promise<void> {
    // A turn ended by closing is a stopped one, not a failed one.
    if (active) active.cancelled = true;
    await starting?.catch(() => {});
    await stop();
  }

  async function stop(): Promise<void> {
    const process = pi;
    pi = null;
    await process?.close();
  }

  return {
    async prepare() {
      await start();
    },
    send(input, emit) {
      return (queue = queue.then(() => run(input, emit)));
    },
    async cancel() {
      const turn = active;
      if (!turn || turn.cancelled) return;
      turn.cancelled = true;
      const process = pi;
      if (!process) return;
      // A pi that does not stop for this is stopped by force.
      const force = setTimeout(() => active === turn && process.kill(), 10_000);
      force.unref?.();
      await process.request({ type: "abort" }).catch(() => {});
    },
    select(kind, value) {
      if (kind === "model") model = value;
      else if (kind === "effort") effort = value;
    },
    async rename(name) {
      title = name;
      if (pi?.alive) await pi.request({ type: "set_session_name", name });
    },
    async contextUsage() {
      if (!pi?.alive) return null;
      const { contextUsage: usage } = await pi.request({ type: "get_session_stats" });
      return usage ? { window: usage.contextWindow, used: usage.tokens ?? 0 } : null;
    },
    release: close,
    restart: close,
    async dispose() {
      disposed = true;
      await close();
    },
  };
}
