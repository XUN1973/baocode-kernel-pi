import { type AgentItem, type CompactionNote, parseUnifiedDiff, type SessionEmitter, splitPath, type TurnUsage } from "@baocode/kernel-sdk";
import { addUsage, toolKind, toolOutput, toolTarget } from "./map.ts";
import type { PiRecord } from "./rpc.ts";

/** Turns pi's events of one turn into the chat's items. */
export class TurnView {
  usage: TurnUsage = {};
  /** The model's last failure, cleared by a later success. */
  error: string | undefined;
  /** Tools executing now: pi is silent while they run. */
  readonly running = new Map<string, { startedAt: number; output: string }>();
  private message = 0;
  private blocks = new Map<number, { id: string; text: string; thinking: boolean; at: number }>();
  private notices = 0;

  constructor(
    readonly turnId: string,
    private readonly emit: SessionEmitter,
    /** Whether BaoCode takes the diff of an edit it already shows as running. */
    private readonly showsEdits = false,
  ) {}

  notice(kind: "error" | "warning" | "info" | "retry", text: string): void {
    this.emit.notice(`${this.turnId}:n${++this.notices}`, kind, text);
  }

  private block(index: number, thinking: boolean) {
    let block = this.blocks.get(index);
    if (!block) {
      block = { id: `${this.turnId}:${this.message}:${index}`, text: "", thinking, at: Date.now() };
      this.blocks.set(index, block);
      if (thinking) this.emit.thinkingStart(block.id);
      else this.emit.assistantStart(block.id);
    }
    return block;
  }

  private finish(index: number, content?: string): void {
    const block = this.blocks.get(index);
    if (!block) return;
    this.blocks.delete(index);
    const text = content ?? block.text;
    if (block.thinking) this.emit.thinkingDone(block.id, text, Math.max(1, Math.round((Date.now() - block.at) / 1000)));
    else this.emit.assistantDone(block.id, text);
  }

  /** Closes what a cancelled or broken turn left open. */
  close(): void {
    for (const index of [...this.blocks.keys()]) this.finish(index);
    for (const id of [...this.running.keys()]) this.toolEnd({ toolCallId: id, isError: true }, "Interrupted.");
  }

  handle(event: PiRecord): void {
    switch (event.type) {
      case "message_start":
        if (event.message?.role === "assistant") this.message++;
        break;
      case "message_update":
        this.update(event.assistantMessageEvent);
        break;
      case "message_end": {
        const message = event.message;
        if (message?.role !== "assistant") break;
        for (const index of [...this.blocks.keys()]) this.finish(index);
        this.usage = addUsage(this.usage, message.usage, message.model);
        this.error = message.stopReason === "error" ? message.errorMessage || "The model request failed." : undefined;
        break;
      }
      case "tool_execution_start":
        this.running.set(event.toolCallId, { startedAt: Date.now(), output: "" });
        this.tool(event, "running", "");
        break;
      case "tool_execution_update": {
        const run = this.running.get(event.toolCallId);
        if (!run) break;
        run.output = toolOutput(event.partialResult).text;
        this.tool(event, "running", run.output);
        break;
      }
      case "tool_execution_end":
        this.toolEnd(event);
        break;
      case "auto_retry_start":
        this.notice("retry", `Retrying (${event.attempt}/${event.maxAttempts}): ${event.errorMessage}`);
        break;
      case "summarization_retry_scheduled":
        this.notice("retry", `Retrying the summary (${event.attempt}/${event.maxAttempts}): ${event.errorMessage}`);
        break;
      case "compaction_start":
        this.emit.activity("compacting", Date.now());
        break;
      case "compaction_end":
        this.compacted(event);
        break;
    }
  }

  private update(delta: PiRecord): void {
    const thinking = delta.type.startsWith("thinking");
    if (delta.type === "text_delta" || delta.type === "thinking_delta") {
      const block = this.block(delta.contentIndex, thinking);
      this.emit.textDelta(block.id, block.text.length, delta.delta);
      block.text += delta.delta;
    } else if (delta.type === "text_end" || delta.type === "thinking_end") {
      this.finish(delta.contentIndex, delta.content);
    }
  }

  private calls = new Map<string, { name: string; args: Record<string, unknown> }>();

  /** What is known of the agents at work, by their call. */
  private agents = new Map<string, Partial<AgentItem>>();

  /** Tells how the agent of a call is getting on. */
  agent(callId: string, fields: Partial<AgentItem>): void {
    this.agents.set(callId, { ...this.agents.get(callId), ...fields });
    if (this.running.has(callId)) this.tool({ toolCallId: callId }, "running", "");
  }

  /** What the edits did, by their call. */
  private patches = new Map<string, { path: string; patch: string }>();

  /** Tells what an edit that is about to end did to its file. */
  patched(callId: string, path: string, patch: string): void {
    if (this.running.has(callId)) this.patches.set(callId, { path, patch });
  }

  private tool(event: PiRecord, status: "running" | "succeeded" | "failed", output: string, images: any[] = []): void {
    if (event.toolName) this.calls.set(event.toolCallId, { name: event.toolName, args: event.args ?? this.calls.get(event.toolCallId)?.args ?? {} });
    const call = this.calls.get(event.toolCallId);
    if (!call) return;
    const id = `${this.turnId}:${event.toolCallId}`;
    if (call.name === "bash") {
      this.emit.terminal(id, {
        command: String(call.args.command ?? ""),
        output,
        status,
        startedAt: this.running.get(event.toolCallId)?.startedAt,
      });
      return;
    }
    if (call.name === "agent") {
      this.emit.agent(id, {
        id: event.toolCallId,
        description: String(call.args.description ?? ""),
        prompt: String(call.args.prompt ?? ""),
        status,
        startedAt: this.running.get(event.toolCallId)?.startedAt,
        ...this.agents.get(event.toolCallId),
        ...(status === "running" ? {} : { result: output }),
      });
      return;
    }
    if (toolKind(call.name) === "edit") {
      // Only a diff has its lines counted, and an older BaoCode keeps an item the kind it came as.
      if (status === "running" && !this.showsEdits) return;
      const done = this.patches.get(event.toolCallId);
      if (status !== "running") this.patches.delete(event.toolCallId);
      if (done && status === "succeeded") {
        const diff = parseUnifiedDiff(done.patch);
        if (diff.lines.length > 0) return this.emit.diff(id, { ...splitPath(done.path), ...diff });
      }
    }
    this.emit.tool(id, {
      kind: toolKind(call.name),
      tool: call.name,
      callId: event.toolCallId,
      target: toolTarget(call.name, call.args),
      ...(typeof call.args.path === "string" ? { path: call.args.path } : {}),
      input: call.args,
      status,
      output,
      ...(images.length ? { images } : {}),
    });
  }

  private toolEnd(event: PiRecord, fallback = ""): void {
    const result = toolOutput(event.result);
    const output = result.text || this.running.get(event.toolCallId)?.output || fallback;
    this.tool(event, event.isError ? "failed" : "succeeded", output, result.images);
    this.running.delete(event.toolCallId);
  }

  private compacted(event: PiRecord): void {
    this.emit.activity(null);
    if (!event.result) {
      if (!event.aborted) this.notice("error", event.errorMessage || "Compaction failed.");
      return;
    }
    const auto = event.reason !== "manual";
    const note: CompactionNote = {
      auto,
      tooLong: event.reason === "overflow",
      before: event.result.tokensBefore,
      after: event.result.estimatedTokensAfter,
    };
    this.emit.itemUpserted(`${this.turnId}:n${++this.notices}`, { t: "notice", kind: "compaction", text: "Context compacted", compaction: note });
    this.emit.compactionRecorded({ trigger: auto ? "auto" : "manual", beforeUsed: note.before, summary: event.result.summary });
  }
}
