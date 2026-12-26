import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { Route } from "../shared/pulse";

type AgentHandle = ReturnType<PluginHandlerContext["paseo"]["agents"]["ref"]>;
type Source = Pick<NonNullable<ReturnType<AgentHandle["current"]>>,
  "provider" | "model" | "thinkingOptionId" | "effectiveThinkingOptionId" |
  "currentModeId" | "options" | "features" | "runtimeInfo"
>;

function option(value: unknown): string | null {
  return typeof value === "string" ? value.trim() || null : null;
}

const missingTier = "服务等级未公开，不能从快速模式推断。";
const missingEffort = "源会话未指定推理档。";
const missingRuntime = "运行时模型或推理档缺失。";
const missingMode = "源会话未公开模式。";
const missingFields = new Set([missingTier, missingEffort, missingRuntime, missingMode]);

// Manual groups can match the same missing fields. A conflict (including an
// unfamiliar warning from an older snapshot) must never count as a match.
export function canCompare(route: Route): boolean {
  return !!route.host.trim() && !!route.provider.trim() && !!route.model?.trim() &&
    (!route.runtimeModel || route.model === route.runtimeModel) &&
    (!route.runtimeEffort || !route.effort || route.effort === route.runtimeEffort) &&
    route.warnings.every((warning) => missingFields.has(warning));
}

export function routeFrom(host: string, source: Source): Route {
  const { provider, runtimeInfo, options } = source;
  const model = option(source.model);
  const mode = option(source.currentModeId);
  const feature = source.features?.find((item) => item.id === "service_tier");
  const legacyTier = option(feature?.value);
  const explicitTier = options && Object.hasOwn(options, "service_tier");
  const rawTier = explicitTier ? options.service_tier : feature?.value;
  const tier = option(rawTier);
  const effort = option(source.thinkingOptionId);
  const effective = option(source.effectiveThinkingOptionId);
  const runtimeModel = option(runtimeInfo?.model);
  const runtimeEffort = option(runtimeInfo?.thinkingOptionId);
  const runtimeMode = option(runtimeInfo?.modeId);
  const warnings: string[] = [];
  if (!tier) warnings.push(missingTier);
  if (!tier && rawTier != null) warnings.push("服务等级值无效。");
  if (legacyTier && tier !== legacyTier) warnings.push("服务等级与旧版特性值冲突。");
  if (!model) warnings.push("请求模型缺失。");
  if (!mode) {
    warnings.push(runtimeMode ? `源会话模式缺失，无法核对运行时模式 ${runtimeMode}。` : missingMode);
  }
  if (!effort) warnings.push(missingEffort);
  if (!runtimeModel || !runtimeEffort) warnings.push(missingRuntime);
  if (effective && effective !== (effort ?? runtimeEffort)) {
    warnings.push(`生效推理档为 ${effective}，与请求或运行时记录无法对齐。`);
  }
  if (
    (runtimeInfo && provider !== runtimeInfo.provider) ||
    (runtimeModel && model && model !== runtimeModel) ||
    (runtimeEffort && effort && effort !== runtimeEffort) ||
    (runtimeMode && mode && mode !== runtimeMode)
  ) warnings.push("请求与运行时配置不一致。");

  return {
    host, provider, model, effort, tier, mode,
    runtimeModel, runtimeEffort, warnings,
  };
}

const unidentified = "无法确认当前主机和 Agent 配置，请重新打开检测面板。";

// PluginHandlerContext in 0.22.4 provides only the selected daemon's PaseoApi.
export function sourceHost(ref: AgentHandle, agentId: string): string {
  try {
    const { serverId, agentId: target } = ref.address;
    if (serverId?.trim() && target === agentId) return serverId;
  } catch {
    // A disconnected handle may throw when reading its address.
  }
  throw new Error(unidentified);
}

export async function readRoute(context: PluginHandlerContext, agentId: string): Promise<Route> {
  const ref = context.paseo.agents.ref(agentId);
  const result = await ref.refresh().catch(() => { throw new Error(unidentified); });
  const agent = result?.agent;
  if (!agent || agent.id !== agentId || agent.archivedAt || agent.internal || agent.background) {
    throw new Error("请在可见且未归档的 Agent 中打开 Model Pulse。");
  }
  if (!agent.provider?.trim()) throw new Error(unidentified);
  return routeFrom(sourceHost(ref, agentId), agent);
}
