import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ForeignBrief, ForeignBriefCommand, KernelCommand } from "@baocode/kernel-sdk";

/** The user's skills and commands, as BaoCode found them for its agents. */
const ofBrief = (brief: ForeignBrief | null | undefined): ForeignBriefCommand[] => (brief && !brief.ownPrompt ? (brief.commands ?? []) : []);

/** The slash menu: `own` first, then those of the user that no name of `own` hides. */
export function menu(own: KernelCommand[], brief: ForeignBrief | null | undefined): KernelCommand[] {
  const seen = new Set<string>();
  return [...own, ...ofBrief(brief).map(({ name, description, argumentHint }) => ({ name, description, argumentHint }))].filter(
    ({ name }) => name && !seen.has(name) && seen.add(name),
  );
}

/** What the model is told for a message that starts with a skill or command of the user's; null for any other. */
export function expandCommand(text: string, brief: ForeignBrief | null | undefined, sessionId: string): string | null {
  const called = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  const command = called && ofBrief(brief).find((c) => c.name === called[1]);
  if (!command) return null;
  const args = called[2] ?? "";
  let body: string;
  try {
    body = readFileSync(command.path, "utf8").replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, "").trim();
  } catch {
    body = `Follow the instructions in ${command.path}.`;
  }
  const words = [...args.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]!);
  let told = false;
  const put = (value: string | undefined, as: string) => {
    if (value === undefined) return as;
    told = true;
    return value;
  };
  const dir = dirname(command.path);
  // In one go: what the user wrote is not searched for more of these.
  body = body.replace(/\$ARGUMENTS\[(\d+)\]|\$ARGUMENTS|\$(\d+)|\$\{(CLAUDE_PLUGIN_ROOT|CLAUDE_SKILL_DIR|CLAUDE_SESSION_ID)\}/g, (all, at, nth, name) => {
    if (at) return put(words[Number(at)] ?? "", all);
    if (nth) return put(words[Number(nth) - 1], all);
    if (name) return { CLAUDE_PLUGIN_ROOT: command.pluginRoot, CLAUDE_SKILL_DIR: dir, CLAUDE_SESSION_ID: sessionId }[name as string] ?? all;
    return put(args, all);
  });
  if (args && !told) body += `\n\nARGUMENTS: ${args}`;
  return command.isSkill === false ? body : `Base directory for this skill: ${dir}\n\n${body}`;
}
