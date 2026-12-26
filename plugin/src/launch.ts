import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { contextOf, pickEffort, piEnv, toolArgs } from "./map.ts";
import { writeExtension } from "./extension.ts";
import { findPi, PiProcess } from "./rpc.ts";
import { BAO_BASH_NOTE, type Bash, setShell } from "./shell.ts";
import { LEVELS, providerSetup, type Provider } from "./settings.ts";

export const INSTALL_COMMAND = "npm install -g --ignore-scripts @earendil-works/pi-coding-agent";

export const sessionsDir = (pluginDataDir: string) => join(pluginDataDir, "sessions");

/** pi's session files of session `id`. */
/** What the model held at the last answer a session file has; null when that is not known. */
export function savedContext(file: string | undefined): number | null {
  if (!file) return 0;
  for (const line of readFileSync(file, "utf8").trimEnd().split("\n").reverse()) {
    if (!line.includes('"assistant"') && !line.includes('"compaction"')) continue;
    try {
      const entry = JSON.parse(line);
      if (entry.type === "compaction") return null;
      const held = entry.type === "message" ? contextOf(entry.message) : null;
      if (held !== null) return held;
    } catch {
      // A line still being written.
    }
  }
  return 0;
}

export const sessionFiles = (pluginDataDir: string, id: string) => filesNamed(pluginDataDir, (name) => name.endsWith(`_${id}.jsonl`));

/** The id of a session that starts anew in a conversation pi has a file of. */
export const anotherId = (id: string) => `${id}.again-${randomUUID().slice(0, 8)}`;

/** The files of session `id` and of those `anotherId` named after it. */
export const conversationFiles = (pluginDataDir: string, id: string) =>
  filesNamed(pluginDataDir, (name) => name.endsWith(`_${id}.jsonl`) || name.includes(`_${id}.again-`));

function filesNamed(pluginDataDir: string, matches: (name: string) => boolean): string[] {
  const dir = sessionsDir(pluginDataDir);
  try {
    return (readdirSync(dir, { recursive: true }) as string[])
      .filter((name) => name.endsWith(".jsonl") && matches(name))
      .map((name) => join(dir, name));
  } catch {
    return [];
  }
}

/**
 * Puts the folder of today into the header of a session file. pi works in the
 * one stored there, and will not open the file once that one is gone.
 */
function moveSession(file: string, cwd: string): void {
  const text = readFileSync(file, "utf8");
  const end = text.indexOf("\n");
  let header: any;
  try {
    header = JSON.parse(text.slice(0, end));
  } catch {
    return; // Empty or cut short: pi says what is wrong with it.
  }
  if (header.type !== "session" || header.cwd === cwd) return;
  writeFileSync(`${file}.tmp`, JSON.stringify({ ...header, cwd }) + text.slice(end));
  renameSync(`${file}.tmp`, file);
}

export interface Launch {
  pluginDataDir: string;
  env: Record<string, string | undefined>;
  binaryPath?: unknown;
  cwd: string;
  /** Null for a session that is not saved. */
  session: { id: string; file?: string } | null;
  tools: string[] | null;
  prompt: string;
  replacePrompt?: boolean;
  mcp: unknown[];
  /** Whether the model may hand work to agents (see `runOnce`). */
  agents?: boolean;
  /** What its commands run in; null for the bash pi finds. */
  bash?: Bash | null;
  templates?: string[];
}

/** Starts pi with BaoCode's extension loaded and set up. */
export async function launchPi(options: Launch): Promise<PiProcess> {
  const executable = findPi(options.env, options.binaryPath);
  if (!executable) throw new Error(`pi is not installed. Run: ${INSTALL_COMMAND}`);
  const agent = join(options.pluginDataDir, "agent");
  const extension = writeExtension(join(options.pluginDataDir, "extension"));
  mkdirSync(agent, { recursive: true });
  if (options.bash !== undefined) setShell(agent, options.bash);
  const { session } = options;
  if (session?.file) moveSession(session.file, options.cwd);
  const args = [
    "--mode", "rpc",
    "--offline",
    "--no-approve",
    "--no-extensions",
    "--extension", "builtin:mcp",
    "--extension", "builtin:codemode",
    "--extension", extension,
    "--no-context-files",
    "--no-skills",
    "--no-prompt-templates",
    "--no-themes",
    ...(options.templates ?? []).flatMap((path) => ["--prompt-template", path]),
    ...toolArgs(options.tools, options.mcp.length > 0),
    "--agent-dir", agent,
    "--session-dir", sessionsDir(options.pluginDataDir),
    ...(!session ? ["--no-session"] : session.file ? ["--session", session.file] : ["--session-id", session.id]),
  ];
  const pi = new PiProcess(executable, args, options.cwd, piEnv(options.env));
  try {
    const { commands } = await pi.request({ type: "get_commands" });
    // Without the extension the setup below would be sent to a model as text.
    for (const name of ["baocode-setup", "baocode-provider"]) {
      if (!commands.some((c: any) => c.name === name && c.source === "extension")) {
        throw new Error("BaoCode's pi extension did not load.");
      }
    }
    await command(pi, "baocode-setup", {
      prompt: [options.bash?.bao ? BAO_BASH_NOTE : "", options.prompt].filter(Boolean).join("\n\n"),
      replace: options.replacePrompt,
      tools: options.tools,
      mcp: options.mcp,
      agents: options.agents === true,
    });
  } catch (error) {
    await pi.close(500);
    throw error;
  }
  return pi;
}

export async function command(pi: PiProcess, name: string, payload: unknown): Promise<void> {
  await pi.request({ type: "prompt", message: `/${name} ${JSON.stringify(payload)}` });
}

/**
 * Copies a session within pi's own tree of it: all of its branch, or what came
 * before turn `before`. Done by a pi of its own, as pi goes over to the copy.
 * Returns the copy's id; null when pi has nothing to copy.
 */
export async function forkSession(options: Launch, before: string | undefined, title: string): Promise<string | null> {
  const pi = await launchPi(options);
  try {
    let result: { cancelled: boolean };
    if (before) {
      const { entries } = await pi.request({ type: "get_entries" });
      const mark = entries.findLast((e: any) => e.type === "custom" && e.customType === "baocode-turn" && e.data?.turn === before);
      if (!mark) return null; // Not a turn of pi's, or of before turns were marked.
      result = await pi.request({ type: "fork", entryId: mark.data.entry });
    } else {
      result = await pi.request({ type: "clone" });
    }
    if (result.cancelled) return null;
    if (title.trim()) await pi.request({ type: "set_session_name", name: title.trim() });
    const { sessionId, sessionFile } = await pi.request({ type: "get_state" });
    return sessionFile && existsSync(sessionFile) ? sessionId : null;
  } finally {
    await pi.close();
  }
}

/** A model as pi has it, with what pi's own catalogue knows of it. */
export interface PiModel {
  provider: string;
  id: string;
  name: string;
  input: string[];
  contextWindow: number;
}

export interface Applied {
  model: PiModel;
  effort: string;
  levels: string[];
  /** Set when the wanted effort was not one of the model's. */
  warning?: string;
}

/**
 * Puts pi on the chosen model, or throws: it is never left to answer with
 * another one. `sent` remembers the provider pi already has.
 */
export async function applyModel(
  pi: PiProcess,
  provider: Provider,
  modelId: string,
  effort: string | undefined,
  sent: { provider?: string },
): Promise<Applied> {
  const setup = providerSetup(provider);
  const fingerprint = JSON.stringify(setup);
  if (sent.provider !== fingerprint) {
    await command(pi, "baocode-provider", setup);
    sent.provider = fingerprint;
  }
  await pi.request({ type: "set_model", provider: setup.id, modelId });
  const state = await pi.request({ type: "get_state" });
  const model = state.model as PiModel | undefined;
  if (model?.provider !== setup.id || model.id !== modelId) {
    throw new Error(`pi did not switch to model ${modelId}.`);
  }
  const { levels } = await pi.request({ type: "get_available_thinking_levels" });
  const wanted = effort && effort !== "auto" ? effort : undefined;
  const chosen = provider.models.find((m) => m.id === modelId)?.efforts;
  // xhigh is offered for every model that thinks, also where pi's catalogue has none
  // of it. It is then only ever used when asked for, never fallen back to.
  const offered = chosen || levels.length < 2 ? levels : LEVELS.filter((l) => l === "xhigh" || levels.includes(l));
  if (wanted === "xhigh" && !levels.includes(wanted) && offered.includes(wanted)) {
    const models = provider.models.map((m) => (m.id === modelId ? { ...m, efforts: offered } : m));
    return applyModel(pi, { ...provider, models }, modelId, effort, sent);
  }
  const level = wanted ? pickEffort(wanted, levels) : (state.thinkingLevel as string);
  if (wanted) await pi.request({ type: "set_thinking_level", level });
  return {
    model,
    levels: offered,
    effort: level,
    ...(wanted && wanted !== level ? { warning: `${model.name} has no "${wanted}" effort: using "${level}".` } : {}),
  };
}
