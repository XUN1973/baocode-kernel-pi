import { applyModel, launchPi, type Launch } from "./launch.ts";
import { addUsage } from "./map.ts";
import type { Provider } from "./settings.ts";
import type { PiProcess, PiRecord } from "./rpc.ts";

export interface Once {
  launch: Omit<Launch, "session">;
  provider: Provider;
  modelId: string;
  effort?: string;
  prompt: string;
  signal: AbortSignal;
  /** Settles when pi has taken too long. */
  limit: Promise<Error>;
  onRecord?(pi: PiProcess, record: PiRecord): void;
}

/** One prompt answered by a pi of its own, of which nothing is saved. */
export async function runOnce({ launch, provider, modelId, effort, prompt, signal, limit, onRecord }: Once) {
  signal.throwIfAborted();
  const pi = await launchPi({ ...launch, session: null });
  const stop = () => pi.kill();
  signal.addEventListener("abort", stop);
  try {
    signal.throwIfAborted();
    const applied = await applyModel(pi, provider, modelId, effort, {});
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
        onRecord?.(pi, record);
        if (record.type === "agent_settled") resolve();
      };
    });
    await pi.request({ type: "prompt", message: prompt });
    const exit = await Promise.race([settled, pi.exited, limit]);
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
