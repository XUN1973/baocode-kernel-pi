import { defineKernel } from "@baocode/kernel-sdk";
import { createPiSession } from "./session.ts";
import { auxiliaryPrompt, checkHealth, forgetSession, getModels, getStatus, runAction } from "./status.ts";

export default defineKernel({
  capabilities: ["model", "effort", "contextSize", "commands", "context", "usage", "images", "rename", "queue", "fork", "subagents", "watchEdits", "mcpServers", "auxiliary", "statusPanel", "actions"],
  initialize(ctx) {
    ctx.onConfigUpdated(() => {
      getStatus(ctx).then((status) => ctx.reportStatusUpdated(status)).catch((error) => ctx.log("warn", `Status: ${error}`));
      getModels(ctx).then((models) => ctx.reportModelsUpdated(models)).catch((error) => ctx.log("warn", `Models: ${error}`));
    });
  },
  checkHealth,
  getStatus: (ctx) => getStatus(ctx),
  getModels: (ctx, opts) => getModels(ctx, opts?.refresh),
  runAction: (ctx, actionId, _params, signal) => runAction(ctx, actionId, signal),
  forgetSession,
  auxiliaryPrompt,
  createSession: createPiSession,
});
