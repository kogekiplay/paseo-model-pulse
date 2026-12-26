import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { homedir } from "node:os";
import { join } from "node:path";
import { PulseService } from "./server/pulse";
import { readRoute } from "./server/route";
import { autoRpc, cancelRpc, installRpc, snapshotRpc, startRpc, submitRpc } from "./shared/pulse";

export default function contribute(server: PluginServerContext) {
  const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  return registerPulse(server, new PulseService(join(home, "model-pulse")));
}

export function registerPulse(server: Pick<PluginServerContext, "handle">, service: PulseService) {
  function route(context: PluginHandlerContext, agentId: string) {
    void service.recover(context.paseo);
    return readRoute(context, agentId);
  }
  server.handle(autoRpc, ({ agentId }, context) => service.auto(agentId, context));
  server.handle(installRpc, (input, context) => service.install(input, context));
  server.handle(snapshotRpc, async ({ agentId }, context) =>
    service.snapshot(agentId, await route(context, agentId)));
  server.handle(startRpc, async (input, context) =>
    service.start(input, await route(context, input.agentId)));
  server.handle(submitRpc, async (input, context) =>
    service.submit(input, await route(context, input.agentId)));
  server.handle(cancelRpc, (input, context) => service.cancelFrom(input, context));
  return () => service.close();
}
