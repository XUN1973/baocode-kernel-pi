/** BaoCode's record of a conversation as words for a pi that lost its own. */

function blockText(block: any): string {
  if (block?.type === "text") return String(block.text ?? "");
  if (block?.type === "tool_use") return `[called ${block.name} ${JSON.stringify(block.input ?? {}).slice(0, 500)}]`;
  if (block?.type === "tool_result") {
    const content = Array.isArray(block.content) ? block.content.map(blockText).join("\n") : String(block.content ?? "");
    return `[result: ${content.slice(0, 1000)}]`;
  }
  return block?.type === "image" ? "[image]" : "";
}

/**
 * The note that tells pi what was said before the turn now being sent (the
 * record's last user message), the newest of it within `budget` characters;
 * null when there was nothing.
 */
export function historyNote(chain: Record<string, any>[], budget: number): string | null {
  const entries = chain.filter((e) => (e.type === "user" || e.type === "assistant") && e.message);
  const current = entries.findLastIndex((e) => e.type === "user" && !asBlocks(e).some((b) => b?.type === "tool_result"));
  const said: string[] = [];
  let size = 0;
  for (let i = current - 1; i >= 0; i--) {
    const text = asBlocks(entries[i]!).map(blockText).filter(Boolean).join("\n");
    if (!text) continue;
    const line = `## ${entries[i]!.type}\n${text}`;
    if (size + line.length > budget) {
      said.push(size === 0 ? line.slice(-budget) : "(Earlier messages left out.)");
      break;
    }
    size += line.length;
    said.push(line);
  }
  if (said.length === 0) return null;
  return [
    "Your own record of this conversation is lost. What was said and done before this message follows: take it up from there, without mentioning this note.",
    ...said.reverse(),
  ].join("\n\n");
}

function asBlocks(entry: Record<string, any>): any[] {
  const content = entry.message.content;
  return typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
}
