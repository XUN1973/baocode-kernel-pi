import { randomUUID } from "node:crypto";
import { formatForeignBriefBody, type KernelSession, type KernelSessionContext, type KernelTurn, type SessionEmitter } from "@baocode/kernel-sdk";
import { expandCommand, menu } from "./commands.ts";
import { historyNote } from "./history.ts";
import { anotherId, applyModel, command, conversationFiles, forkSession, launchPi, savedContext, sessionFiles, type Applied, type Launch } from "./launch.ts";
import { addUsage, contextOf, piTools, requestMeter } from "./map.ts";
import { runOnce } from "./once.ts";
import type { PiProcess, PiRecord } from "./rpc.ts";
import { findModel } from "./providers.ts";
import { contextOptions, contextTokens, type Provider } from "./settings.ts";
import { type Bash, chosenBash } from "./shell.ts";
import { TurnView } from "./turn.ts";

/** A message sent while a turn runs, on its way into that turn. */
interface Joining {
  input: KernelTurn;
  emit: SessionEmitter;
  message: string;
  type: "steer" | "follow_up";
}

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
  /** What it runs on: a message sent after another was picked does not join it. */
  model?: string;
  effort?: string;
  context?: string;
  provider?: Provider;
  /** Whether pi takes messages into the turn. */
  open: boolean;
  /** Given to pi and not read by the model yet, in order. */
  joining: Joining[];
  /** The user's messages pi has read, by when: marked in its tree after the turn. */
  read: { turn: string; timestamp: number }[];
  /** Ends the turn's agents. */
  stop: AbortController;
  /** Tells what each of its requests took. */
  meter: (event: PiRecord) => void;
}

const imagesOf = (input: KernelTurn) =>
  input.images?.length ? { images: input.images.map((i) => ({ type: "image", data: i.data, mimeType: i.mediaType })) } : {};

const withNotes = (notes: string[], text: string) => notes.map((note) => `<system-reminder>\n${note}\n</system-reminder>\n`).join("") + text;

const BUILTIN_COMMANDS = [{ name: "compact", description: "Compact the conversation", argumentHint: "[instructions]" }];

export function createPiSession(ctx: KernelSessionContext): KernelSession {
  const env = ctx.host.env;
  // Some proxies hold a long answer back until it is whole, and pi itself gives up on a dead connection after 5 minutes.
  const stallMs = Number(env.BAOCODE_PI_STALL_MS) || 900_000;
  const asked = ctx.resume?.id ?? ctx.sessionId;
  const named = asked && /^[A-Za-z0-9][\w.-]*[A-Za-z0-9]$/.test(asked) ? asked : randomUUID();
  // Not resumed, yet pi has files of it: the conversation was rewound, and they hold what was taken back.
  const id = !ctx.resume && conversationFiles(ctx.host.pluginDataDir, named).length > 0 ? anotherId(named) : named;
  const cwd = ctx.cwd ?? ctx.workspace?.folders[0] ?? process.cwd();

  let model = ctx.model;
  let effort = ctx.effort;
  let context: string | undefined = ctx.settings.context;
  let title: string | undefined;
  let pi: PiProcess | null = null;
  /** What `pi` was started with. */
  let bash: Bash | null = null;
  let starting: Promise<PiProcess> | null = null;
  let sent: { provider?: string } = {};
  let active: Active | null = null;
  let queue: Promise<void> = Promise.resolve();
  /** Changes to what pi has queued, one after another. */
  let joins: Promise<unknown> = Promise.resolve();
  let disposed = false;
  /** The process already told the history its file does not have. */
  let told: PiProcess | null = null;
  /** What the model held at its last answer, as far as known. */
  let used: number | null = null;

  ctx.emit.state({ sessionId: id, commands: menu(BUILTIN_COMMANDS, ctx.brief) });

  function launchOptions(): Omit<Launch, "session"> {
    const tools = piTools(ctx.workspace?.tools);
    return {
      bash,
      pluginDataDir: ctx.host.pluginDataDir,
      env,
      binaryPath: ctx.host.config.binaryPath,
      cwd,
      tools,
      agents: !tools || tools.includes("agent"),
      prompt: ctx.brief ? (formatForeignBriefBody(ctx.brief) ?? "") : "",
      mcp: ctx.mcpServers,
    };
  }

  function start(): Promise<PiProcess> {
    if (pi?.alive) return Promise.resolve(pi);
    starting ??= (async () => {
      bash = chosenBash(ctx.host.dataDir);
      const next = await launchPi({ ...launchOptions(), session: { id, file: sessionFiles(ctx.host.pluginDataDir, id)[0] } });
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
        commands: menu(
          [
            ...BUILTIN_COMMANDS,
            ...commands
              .filter((c: any) => !c.name.startsWith("baocode-"))
              .map((c: any) => ({ name: c.name, description: c.description })),
          ],
          ctx.brief,
        ),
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
    if (record.type === "message_start" && message?.role === "user") onRead(turn, message);
    turn.view.handle(record);
    if (record.type === "compaction_end" && record.result?.usage && turn.applied) {
      turn.view.usage = addUsage(turn.view.usage, record.result.usage, turn.applied.model.id);
    }
    turn.meter({ ...record, model: turn.applied?.model.id });
    const held = record.type === "compaction_end" ? record.result?.estimatedTokensAfter : record.type === "message_end" ? contextOf(message) : null;
    if (typeof held === "number" && turn.applied) tellContext(turn.applied.model.contextWindow, held);
    if (record.type === "agent_settled") turn.settle?.();
  }

  /** The model is about to read a message of the user's: the turn's own, or one that joined it. */
  function onRead(turn: Active, message: any): void {
    if (turn.read.length === 0) return void turn.read.push({ turn: turn.view.turnId, timestamp: message.timestamp });
    const text = typeof message.content === "string" ? message.content : message.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("");
    const at = turn.joining.findIndex((j) => j.message === text);
    if (at < 0) return;
    const [joined] = turn.joining.splice(at, 1);
    turn.read.push({ turn: joined!.input.id, timestamp: message.timestamp });
    joined!.emit.userMessage(joined!.input.id, joined!.input);
  }

  /** Has pi take a message into the running turn; false when it is to have a turn of its own. */
  async function join(input: KernelTurn, emit: SessionEmitter): Promise<boolean> {
    const turn = active;
    const process = pi;
    if (!turn?.open || turn.cancelled || turn.failure || !process) return false;
    // Commands are for a turn of their own, and so is what another model was picked for.
    if (input.text.trimStart().startsWith("/") || model !== turn.model || effort !== turn.effort || contextTokens(context) !== contextTokens(turn.context)) return false;
    if (input.images?.length && !turn.applied!.model.input.includes("image")) return false;
    const joining: Joining = { input, emit, message: withNotes(input.notes ?? [], input.text), type: input.now ? "steer" : "follow_up" };
    turn.joining.push(joining);
    try {
      await process.request({ type: joining.type, message: joining.message, ...imagesOf(input) });
    } catch {
      const at = turn.joining.indexOf(joining);
      if (at < 0) return true; // Read all the same.
      turn.joining.splice(at, 1);
      return false;
    }
    return true;
  }

  /** Takes back what pi has not read, and tells the host, which sends it again as turns. */
  async function giveBack(turn: Active, process: PiProcess | null): Promise<void> {
    turn.open = false;
    await (joins = joins.then(async () => {
      if (turn.joining.length === 0) return;
      await process?.request({ type: "clear_queue" }).catch(() => {});
      for (const { input, emit } of turn.joining.splice(0)) emit.itemRemoved(input.id);
    }));
  }

  /** Runs the agent a call asks for, in a pi of its own that has the same tools but no agents. */
  async function runAgent(from: PiProcess, record: PiRecord): Promise<void> {
    const reply = (body: object) => from.write({ type: "extension_ui_response", id: record.id, ...body });
    const turn = active;
    if (!turn?.provider || turn.cancelled) return reply({ cancelled: true });
    const { callId, prompt, description } = JSON.parse(record.placeholder);
    const options = launchOptions();
    const running = new Set<string>();
    let hooks = 0;
    let toolUses = 0;
    let tokens = 0;
    let last = Date.now();
    let watch: ReturnType<typeof setInterval> | undefined;
    const limit = new Promise<Error>((resolve) => {
      watch = setInterval(() => {
        if (running.size > 0 || hooks > 0) last = Date.now();
        else if (Date.now() - last > stallMs) resolve(new Error(`The agent stopped responding for ${Math.round(stallMs / 1000)} s.`));
      }, Math.min(1000, stallMs / 4));
    });
    turn.view.agent(callId, { model: turn.applied!.model.id });
    const meter = requestMeter(
      (request) => ctx.emit.stats({ request }),
      () => ({ effort: turn.applied!.effort, agent: { id: callId, task: description } }),
    );
    try {
      const { text } = await runOnce({
        launch: { ...options, agents: false, tools: options.tools?.filter((name) => name !== "agent") ?? null },
        provider: turn.provider,
        modelId: turn.applied!.model.id,
        effort: turn.applied!.effort,
        prompt: prompt.startsWith("/") ? ` ${prompt}` : prompt,
        signal: turn.stop.signal,
        limit,
        onRecord(child, event) {
          last = Date.now();
          meter({ ...event, model: turn.applied!.model.id });
          if (event.type === "extension_ui_request") {
            hooks++;
            void onDialog(child, event).finally(() => hooks--);
          } else if (event.type === "tool_execution_start") {
            running.add(event.toolCallId);
            turn.view.agent(callId, { toolUses: ++toolUses, lastTool: event.toolName });
          } else if (event.type === "tool_execution_end") {
            running.delete(event.toolCallId);
          } else if (event.type === "message_end" && event.message?.role === "assistant") {
            turn.view.usage = addUsage(turn.view.usage, event.message.usage, turn.applied!.model.id);
            turn.view.agent(callId, { tokens: (tokens += event.message.usage?.totalTokens ?? 0) });
          }
        },
      });
      reply({ value: JSON.stringify({ text }) });
    } catch (error) {
      reply(turn.cancelled ? { cancelled: true } : { value: JSON.stringify({ error: error instanceof Error ? error.message : String(error) }) });
    } finally {
      clearInterval(watch);
    }
  }

  async function onDialog(from: PiProcess, record: PiRecord): Promise<void> {
    if (!["input", "select", "confirm", "editor"].includes(record.method)) return;
    if (record.method === "input" && record.title === "baocode:agent") return runAgent(from, record);
    const reply = (body: object) => from.write({ type: "extension_ui_response", id: record.id, ...body });
    if (record.method !== "input" || record.title !== "baocode:edit") return reply({ cancelled: true });
    const turn = active;
    if (turn) turn.hooks++;
    try {
      const { phase, path, callId, patch } = JSON.parse(record.placeholder);
      if (patch) turn?.view.patched(callId, path, patch);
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
  async function prompt(process: PiProcess, turn: Active, message: string, input: KernelTurn): Promise<void> {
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
        ...imagesOf(input),
      }, stallMs + 30_000);
      if (response?.disposition === "handled") return;
      turn.open = true;
      await settled;
    } finally {
      clearInterval(watch);
    }
  }

  function tellContext(window: number, held: number): void {
    used = held;
    ctx.emit.state({ contextWindow: window });
    ctx.emit.usage({ window, used });
  }

  function reportContext(stats: any, after?: number): void {
    const usage = stats?.contextUsage;
    const held = usage?.tokens ?? after;
    if (usage?.contextWindow && typeof held === "number") tellContext(usage.contextWindow, held);
  }

  async function run(input: KernelTurn, emit: SessionEmitter): Promise<void> {
    const startedAt = Date.now();
    const turn: Active = { view: new TurnView(input.id, emit, env.BAOCODE_DIFF_ENDS_EDIT === "1"), cancelled: false, lastRecord: startedAt, hooks: 0, model, effort, context, open: false, joining: [], read: [], stop: new AbortController(),
      meter: requestMeter((request) => ctx.emit.stats({ request }), () => ({ effort: turn.applied?.effort })) };
    active = turn;
    emit.turnStarted(input.id);
    emit.userMessage(input.id, input);
    try {
      // The host believes pi has a conversation it has no file of.
      const lost = ctx.resume !== undefined && sessionFiles(ctx.host.pluginDataDir, id).length === 0;
      // Read for each turn: what is saved in the settings holds from the next one.
      const chosen = await findModel(ctx.host, turn.model);
      const contextWindow = contextTokens(turn.context);
      const provider: Provider = contextWindow
        ? { ...chosen.provider, models: chosen.provider.models.map((m) => (m.id === chosen.id ? { ...m, contextWindow } : m)) }
        : chosen.provider;
      turn.provider = provider;
      // pi reads its shell only as it starts: another was picked, or this one was updated.
      if (pi?.alive && chosenBash(ctx.host.dataDir)?.path !== bash?.path) await stop();
      const process = await start();
      const applied = await applyModel(process, provider, chosen.id, turn.effort, sent);
      turn.applied = applied;
      if (applied.warning) turn.view.notice("warning", applied.warning);
      ctx.emit.state({
        effort: { options: applied.levels.map((level) => ({ id: level, label: level })), selected: applied.effort },
        contextSize: { options: contextOptions(ctx.host.locale), selected: contextWindow ? String(contextWindow) : "default" },
        contextWindow: applied.model.contextWindow,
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
      const said = expandCommand(input.text, ctx.brief, id) ?? input.text;
      const text = said.startsWith("/baocode-") ? ` ${said}` : said;
      const history =
        lost && told !== process
          ? historyNote((await ctx.host.readStoreChain(ctx.instanceId)).chain, applied.model.contextWindow * 2)
          : null;
      told = process;
      await prompt(process, turn, withNotes([...(history ? [history] : []), ...(input.notes ?? [])], text), input);
      await giveBack(turn, process);
      if (process.alive) for (const read of turn.read) await command(process, "baocode-turn", read);
      if (process.alive) reportContext(await process.request({ type: "get_session_stats" }));
    } catch (error) {
      if (!turn.cancelled) turn.failure ??= error instanceof Error ? error.message : String(error);
    } finally {
      turn.stop.abort();
      await giveBack(turn, pi);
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
    if (active) {
      active.cancelled = true;
      active.stop.abort();
    }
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
    async send(input, emit) {
      if (active) {
        const joined = (joins = joins.then(() => join(input, emit)));
        // The host sends it again once the turn is over.
        if (!(await joined)) emit.itemRemoved(input.id);
        return;
      }
      return (queue = queue.then(() => run(input, emit)));
    },
    async cancel() {
      const turn = active;
      if (!turn || turn.cancelled) return;
      turn.cancelled = true;
      turn.stop.abort();
      const process = pi;
      if (!process) return;
      // A pi that does not stop for this is stopped by force.
      const force = setTimeout(() => active === turn && process.kill(), 10_000);
      force.unref?.();
      // Else pi goes on with what is queued.
      await giveBack(turn, process);
      await process.request({ type: "abort" }).catch(() => {});
    },
    /** pi only gives back all of its queue: the others are queued again. */
    cancelQueued(turnId) {
      const taken = joins.then(async () => {
        const turn = active;
        const process = pi;
        if (!turn || !process || !turn.joining.some((j) => j.input.id === turnId)) return false;
        await process.request({ type: "clear_queue" });
        const at = turn.joining.findIndex((j) => j.input.id === turnId);
        if (at >= 0) turn.joining.splice(at, 1);
        for (const { type, message, input } of [...turn.joining]) await process.request({ type, message, ...imagesOf(input) });
        return at >= 0;
      });
      joins = taken.catch(() => {});
      return taken;
    },
    async fork({ before, title }) {
      const file = sessionFiles(ctx.host.pluginDataDir, id)[0];
      if (active || !file) return null;
      const copy = await forkSession({ ...launchOptions(), mcp: [], session: { id, file } }, before, title);
      return copy ? { id: copy, title, updatedAt: Date.now(), cwd, path: sessionFiles(ctx.host.pluginDataDir, copy)[0] } : null;
    },
    select(kind, value) {
      if (kind === "model") model = value;
      else if (kind === "effort") effort = value;
      else if (kind === "context") context = value;
    },
    async rename(name) {
      title = name;
      if (pi?.alive) await pi.request({ type: "set_session_name", name });
    },
    async contextUsage() {
      // pi knows no window before a turn has given it its model, and no count right after a compaction.
      const usage = pi?.alive ? (await pi.request({ type: "get_session_stats" })).contextUsage : null;
      const held = (active ? used : null) ?? usage?.tokens ?? used ?? savedContext(sessionFiles(ctx.host.pluginDataDir, id)[0]);
      const window =
        active?.applied?.model.contextWindow ??
        contextTokens(context) ??
        (await findModel(ctx.host, model).then((m) => m.provider.models.find((x) => x.id === m.id)?.contextWindow, () => undefined)) ??
        usage?.contextWindow;
      return window && held !== null ? { maxTokens: window, totalTokens: held, categories: [] } : null;
    },
    release: close,
    restart: close,
    async dispose() {
      disposed = true;
      await close();
    },
  };
}
