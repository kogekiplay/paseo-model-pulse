import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { canCompare, readRoute, routeFrom } from "./route";

type RouteSource = Parameters<typeof routeFrom>[1];
type AgentRefetchResult = Awaited<ReturnType<ReturnType<PluginHandlerContext["paseo"]["agents"]["ref"]>["refresh"]>>;
type AgentSnapshot = NonNullable<AgentRefetchResult>["agent"];

function makeSource(overrides: Partial<RouteSource> = {}): RouteSource {
  return {
    provider: "codex",
    model: "codex/gpt-5",
    thinkingOptionId: "high",
    effectiveThinkingOptionId: "high",
    currentModeId: "agent",
    options: { service_tier: "standard" },
    features: undefined,
    runtimeInfo: {
      provider: "codex",
      sessionId: "sess-1",
      model: "codex/gpt-5",
      thinkingOptionId: "high",
    },
    ...overrides,
  };
}

function legacyTierFeature(value: string | null): NonNullable<RouteSource["features"]> {
  return [
    {
      type: "select",
      id: "service_tier",
      label: "Service tier",
      value,
      options: [{ id: "standard", label: "Standard" }, { id: "priority", label: "Priority" }],
    },
  ];
}

function makeContext(
  serverId: string,
  agent: (Partial<AgentSnapshot> & { id: string }) | null,
): PluginHandlerContext {
  const fullAgent = agent === null
    ? null
    : {
        ...makeSource(),
        archivedAt: null,
        internal: false,
        background: false,
        ...agent,
      };
  return {
    paseo: {
      agents: {
        ref(agentId: string) {
          assert.equal(typeof agentId, "string");
          return {
            address: { serverId, agentId },
            async refresh() {
              return fullAgent ? { agent: fullAgent } : null;
            },
          };
        },
      },
    },
  } as unknown as PluginHandlerContext;
}

describe("routeFrom", () => {
  it("maps an aligned route with host options without warnings", () => {
    const route = routeFrom("srv-main", makeSource());
    assert.deepEqual(route, {
      host: "srv-main",
      provider: "codex",
      model: "codex/gpt-5",
      effort: "high",
      tier: "standard",
      mode: "agent",
      runtimeModel: "codex/gpt-5",
      runtimeEffort: "high",
      warnings: [],
    });
  });

  it("falls back to legacy features when options omits service_tier and accepts matching values", () => {
    const fromLegacy = routeFrom(
      "srv-1",
      makeSource({
        options: { fast_mode: true },
        features: legacyTierFeature("priority"),
      }),
    );
    assert.equal(fromLegacy.tier, "priority");
    assert.deepEqual(fromLegacy.warnings, []);

    const matched = routeFrom(
      "srv-1",
      makeSource({
        options: { service_tier: "priority" },
        features: legacyTierFeature("priority"),
      }),
    );
    assert.equal(matched.tier, "priority");
    assert.deepEqual(matched.warnings, []);
  });

  it("prefers options.service_tier and warns on conflict or explicit blank/non-string override", () => {
    const conflict = routeFrom(
      "srv-1",
      makeSource({
        options: { service_tier: "standard" },
        features: legacyTierFeature("priority"),
      }),
    );
    assert.equal(conflict.tier, "standard");
    assert.ok(conflict.warnings.some((warning) => warning.includes("冲突")));

    const explicitNull = routeFrom(
      "srv-1",
      makeSource({
        options: { service_tier: null },
        features: legacyTierFeature("priority"),
      }),
    );
    assert.equal(explicitNull.tier, null);
    assert.ok(explicitNull.warnings.some((warning) => warning.includes("服务等级未公开")));
    assert.ok(explicitNull.warnings.some((warning) => warning.includes("冲突")));

    for (const badValue of ["", "   ", true, 42, { tier: "priority" }, ["priority"]]) {
      const bad = routeFrom(
        "srv-1",
        makeSource({
          options: { service_tier: badValue },
          features: undefined,
        }),
      );
      assert.equal(bad.tier, null, `expected null tier for ${JSON.stringify(badValue)}`);
      assert.ok(bad.warnings.some((warning) => warning.includes("服务等级未公开")));
      assert.ok(bad.warnings.some((warning) => warning.includes("服务等级值无效")));
      assert.equal(canCompare(bad), false);
    }
  });

  it("does not infer service_tier from fast_mode or unrelated features", () => {
    const route = routeFrom(
      "srv-1",
      makeSource({
        options: { fast_mode: true },
        features: [{ type: "toggle", id: "fast_mode", label: "Fast mode", value: true }],
      }),
    );
    assert.equal(route.tier, null);
    assert.ok(route.warnings.some((warning) => warning.includes("服务等级未公开")));
    assert.equal(canCompare(route), true);
  });

  it("reports missing model, effort, runtimeInfo, and effectiveThinkingOptionId mismatch", () => {
    const missing = routeFrom(
      "srv-1",
      makeSource({
        model: null,
        thinkingOptionId: "  ",
        effectiveThinkingOptionId: null,
        runtimeInfo: undefined,
      }),
    );
    assert.equal(missing.model, null);
    assert.equal(missing.effort, null);
    assert.equal(missing.runtimeModel, null);
    assert.equal(missing.runtimeEffort, null);
    assert.ok(missing.warnings.some((warning) => warning.includes("请求模型缺失")));
    assert.ok(missing.warnings.some((warning) => warning.includes("源会话未指定推理档")));
    assert.ok(missing.warnings.some((warning) => warning.includes("运行时模型或推理档缺失")));
    assert.equal(canCompare(missing), false);

    const effectiveDiff = routeFrom(
      "srv-1",
      makeSource({
        thinkingOptionId: "xhigh",
        effectiveThinkingOptionId: "high",
        runtimeInfo: {
          provider: "codex",
          sessionId: "sess-1",
          model: "codex/gpt-5",
          thinkingOptionId: "xhigh",
        },
      }),
    );
    assert.ok(effectiveDiff.warnings.some((warning) => warning.includes("high")));
    assert.equal(canCompare(effectiveDiff), false);

    const effectiveFallbackAligned = routeFrom(
      "srv-1",
      makeSource({
        thinkingOptionId: null,
        effectiveThinkingOptionId: "high",
        runtimeInfo: {
          provider: "codex",
          sessionId: "sess-1",
          model: "codex/gpt-5",
          thinkingOptionId: "high",
        },
      }),
    );
    assert.equal(effectiveFallbackAligned.warnings.some((warning) => warning.includes("生效推理档")), false);
    assert.equal(canCompare(effectiveFallbackAligned), true);
  });

  it("reports request vs runtime mismatch on provider, model, effort, or mode", () => {
    const providerDiff = routeFrom(
      "srv-1",
      makeSource({
        runtimeInfo: {
          provider: "claude",
          sessionId: "sess-1",
          model: "codex/gpt-5",
          thinkingOptionId: "high",
        },
      }),
    );
    assert.ok(providerDiff.warnings.some((warning) => warning.includes("不一致")));
    assert.equal(canCompare(providerDiff), false);

    const modelDiff = routeFrom(
      "srv-1",
      makeSource({
        runtimeInfo: {
          provider: "codex",
          sessionId: "sess-1",
          model: "codex/gpt-5-mini",
          thinkingOptionId: "high",
        },
      }),
    );
    assert.ok(modelDiff.warnings.some((warning) => warning.includes("不一致")));
    assert.equal(canCompare(modelDiff), false);

    const effortDiff = routeFrom(
      "srv-1",
      makeSource({
        runtimeInfo: {
          provider: "codex",
          sessionId: "sess-1",
          model: "codex/gpt-5",
          thinkingOptionId: "medium",
        },
      }),
    );
    assert.ok(effortDiff.warnings.some((warning) => warning.includes("不一致")));
    assert.equal(canCompare(effortDiff), false);

    const modeDiff = routeFrom(
      "srv-1",
      makeSource({
        currentModeId: "agent",
        runtimeInfo: {
          provider: "codex",
          sessionId: "sess-1",
          model: "codex/gpt-5",
          thinkingOptionId: "high",
          modeId: "plan",
        },
      }),
    );
    assert.ok(modeDiff.warnings.some((warning) => warning.includes("不一致")));
    assert.equal(canCompare(modeDiff), false);
  });

  it("rejects unfamiliar legacy warnings in canCompare", () => {
    const route = routeFrom("srv-1", makeSource());
    assert.equal(canCompare(route), true);
    assert.equal(canCompare({ ...route, warnings: ["旧版未知警告"] }), false);
  });
});

describe("readRoute", () => {
  it("reads host serverId and maps a visible unarchived agent", async () => {
    const route = await readRoute(
      makeContext("srv-alpha", { id: "agent-1" }),
      "agent-1",
    );
    assert.equal(route.host, "srv-alpha");
    assert.equal(route.model, "codex/gpt-5");
    assert.deepEqual(route.warnings, []);
  });

  it("rejects missing, mismatched, archived, internal, background, or unidentifiable host/provider agents", async () => {
    const cases: Array<Parameters<typeof makeContext>[1]> = [
      null,
      { id: "agent-other" },
      { id: "agent-1", archivedAt: "2026-12-26T00:00:00.000Z" },
      { id: "agent-1", internal: true },
      { id: "agent-1", background: true },
    ];
    for (const agent of cases) {
      await assert.rejects(
        () => readRoute(makeContext("srv-alpha", agent), "agent-1"),
        /Agent/,
      );
    }

    await assert.rejects(
      () => readRoute(makeContext("   ", { id: "agent-1" }), "agent-1"),
      /主机/,
    );
    await assert.rejects(
      () => readRoute(makeContext("srv-alpha", { id: "agent-1", provider: "  " }), "agent-1"),
      /主机/,
    );
  });
});
