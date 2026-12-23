import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { HealthCheckResult, KernelHostContext } from "@baocode/kernel-sdk";

/**
 * What pi and npm were last found to say. On disk, because BaoCode ends an idle
 * plugin after a minute, and a click should not wait for either to start again.
 */
export interface Cache {
  health?: HealthCheckResult;
  latest?: { version: string; at: number };
  /** pi's effort levels, by what they depend on. */
  levels?: Record<string, string[]>;
}

const file = (ctx: KernelHostContext) => join(ctx.pluginDataDir, "cache.json");

export function readCache(ctx: KernelHostContext): Cache {
  try {
    return JSON.parse(readFileSync(file(ctx), "utf8")) as Cache;
  } catch {
    return {}; // Not there yet, or no longer readable: asked again.
  }
}

export function updateCache(ctx: KernelHostContext, change: Cache): void {
  try {
    mkdirSync(ctx.pluginDataDir, { recursive: true });
    writeFileSync(`${file(ctx)}.tmp`, JSON.stringify({ ...readCache(ctx), ...change }));
    renameSync(`${file(ctx)}.tmp`, file(ctx));
  } catch (error) {
    ctx.log("warn", `Cache: ${error}`);
  }
}
