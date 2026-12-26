import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { PluginRpcContract } from "@getpaseo/plugin";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { registerPulse } from "../index.server";
import { autoRpc, cancelRpc, installRpc, snapshotRpc, startRpc, submitRpc } from "../shared/pulse";
import { EngineManager, type Engines } from "./engine";
import type { FingerprintSample } from "./fingerprint";
import { PulseService } from "./pulse";
import { pinnedRelease, type Release } from "./registry";
import { PaseoSampler } from "./sampler";

const source = { agentId: "visible-agent" };
const info = { cliVersion: "1", sdkVersion: "2", referenceSha256: "a".repeat(64), models: 42 };
const questions = [1, 2, 3].map((index) => ({
  id: `challenge-${index}`, prompt: `private-prompt-${index}`, expected_count: index + 10,
}));
const secret = "raw-answer /Users/private/file sk-secret";
type Sample = Awaited<ReturnType<PaseoSampler["sample"]>>;
type Handler = (input: unknown, context: PluginHandlerContext) => Promise<unknown>;

function gate(t: TestContext) {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  t.after(open);
  return { wait, open };
}

function fixture(t: TestContext, createEngines?: (directory: string) => Engines) {
  const root = fileURLToPath(new URL("../.pulse-check/", import.meta.url));
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "auto-"));
  const file = join(dir, "history.json");
  const agent = {
    provider: "codex", model: "codex/model-a", thinkingOptionId: "high",
    currentModeId: "agent", options: { service_tier: "priority" },
    runtimeInfo: { provider: "codex", model: "codex/model-a", thinkingOptionId: "high" },
    internal: false, background: false,
  };
  const sourceWrites: string[] = [];
  function host(serverId: string) {
    return {
      paseo: {
        providers: {
          async listModes(provider: string) { return { provider, modes: [] }; },
        },
        agents: {
          ref(agentId: string) {
            return {
              address: { serverId, agentId },
              async refresh() {
                await mock.refresh();
                return { agent: { ...agent, id: agentId } };
              },
              send() { sourceWrites.push("send"); },
              run() { sourceWrites.push("run"); },
              interrupt() { sourceWrites.push("interrupt"); },
              archive() { sourceWrites.push("archive"); },
            };
          },
        },
      },
    } as unknown as PluginHandlerContext;
  }
  const context = host("primary");
  const samples: Parameters<PaseoSampler["sample"]>[] = [];
  const scores: FingerprintSample[][] = [];
  const mock = {
    acquired: 0, released: 0, prepared: 0, recovered: 0, closed: 0,
    async refresh() {},
    async prepare() { return questions; },
    async recover() {},
    async sample(): Promise<Sample> { return { status: "answer", text: secret }; },
    async score() {},
    async close() {},
  };
  const engines: Engines = createEngines?.(dir) ?? {
    status: () => ({ active: info, checkedAt: null, state: "ready", message: "" }),
    acquire() {
      mock.acquired++;
      return {
        info,
        async challenges() {
          mock.prepared++;
          return mock.prepare();
        },
        async score(route, answers) {
          scores.push(answers);
          await mock.score();
          const valid = answers.filter(({ status }) => status === "answer").length;
          return {
            decision: valid === 3 ? "scored" : valid ? "partial" : "unscorable",
            builtAt: null, valid, top: [], target: route.model, rank: null, confidence: null, notes: [],
          };
        },
        release() { mock.released++; },
      };
    },
    close() {},
  };
  const service = new PulseService(dir, engines, {
    async recover() {
      mock.recovered++;
      await mock.recover();
    },
    async sample(...args) {
      samples.push(args);
      return mock.sample();
    },
    async close() {
      mock.closed++;
      await mock.close();
    },
  });
  const handlers = new Map<string, Handler>();
  const cleanup = registerPulse({
    handle(contract: PluginRpcContract, handler: Handler) { handlers.set(contract.name, handler); },
  } as Pick<PluginServerContext, "handle">, service);
  t.after(async () => {
    await cleanup();
    rmSync(dir, { recursive: true, force: true });
  });

  async function call(contract: PluginRpcContract, input: unknown = source, ctx = context) {
    const handler = handlers.get(contract.name);
    assert.ok(handler, contract.name);
    const result = await handler(contract.input.parse(input), ctx);
    return autoRpc.output.parse(result);
  }
  async function finished() {
    await setImmediate();
    const snapshot = await call(snapshotRpc);
    assert.equal(snapshot.active, null);
    assert.ok(snapshot.history.length);
    return snapshot.history[0];
  }
  return { mock, call, finished, cleanup, agent, host, context, sourceWrites, samples, scores, dir, file };
}

function installFixture(t: TestContext) {
  const download = gate(t);
  const attempts: Release[] = [];
  const f = fixture(t, (directory) => new EngineManager(directory, {
    source: {
      async latest() {
        return { ...pinnedRelease, lmfpd: { ...pinnedRelease.lmfpd, version: "100.0.0" } };
      },
      async install(_stage, release) {
        attempts.push(release);
        await download.wait;
      },
    },
    adapter: {
      async selfTest() { return { referenceSha256: info.referenceSha256, models: info.models }; },
      async generateChallenges() { return questions; },
      async fingerprintResult() { throw new Error(secret); },
    },
  }));
  const request = {
    ...source, confirmed: true,
    cliVersion: pinnedRelease.lmfpd.version, sdkVersion: pinnedRelease["lmfpd-sdk"].version,
  };
  return { ...f, request, download, attempts };
}

it("only a verified visible agent can confirm the offered locked pair, with no implicit sampling", async (t) => {
  const f = installFixture(t);
  const { request, attempts } = f;
  assert.equal(installRpc.name, "pulse.install");
  for (const invalid of [
    { confirmed: false }, { confirmed: "true" }, { confirmed: undefined }, { agentId: "../path" },
    { cliVersion: undefined }, { sdkVersion: 1 }, { url: "https://example.org/" }, { automatic: true },
  ]) {
    assert.equal(installRpc.input.safeParse({ ...request, ...invalid }).success, false);
  }
  const initial = await f.call(snapshotRpc);
  assert.deepEqual(initial.engine.install, { cliVersion: request.cliVersion, sdkVersion: request.sdkVersion });
  assert.equal(initial.engine.active, null);
  await assert.rejects(f.call(autoRpc), /指纹引擎暂不可用/);
  await assert.rejects(f.call(startRpc, { ...source, channel: "", fingerprint: true, ability: false }));
  const ability = await f.call(startRpc, { ...source, channel: "", fingerprint: false, ability: true });
  assert.ok(ability.active);
  await f.call(cancelRpc, { ...source, runId: ability.active.id });
  await assert.rejects(f.call(installRpc, { ...request, cliVersion: "100.0.0" }));
  await assert.rejects(f.call(installRpc, { ...request, sdkVersion: "0.0.0" }));
  f.agent.internal = true;
  await assert.rejects(f.call(installRpc, request), /Agent/);
  f.agent.internal = false;
  f.agent.background = true;
  await assert.rejects(f.call(installRpc, request), /Agent/);
  f.agent.background = false;
  f.mock.refresh = async () => { throw new Error(secret); };
  await assert.rejects(f.call(installRpc, request), /Agent/);
  assert.equal(attempts.length, 0);

  const refresh = gate(t);
  f.mock.refresh = () => refresh.wait;
  const installing = f.call(installRpc, request);
  await assert.rejects(f.call(installRpc, request), /安装中/);
  assert.equal(attempts.length, 0);
  refresh.open();
  const checking = await installing;
  assert.equal(checking.engine.state, "checking");
  assert.equal(checking.engine.install, undefined);
  assert.equal(checking.active, null);
  assert.deepEqual(attempts, [pinnedRelease]);
  assert.equal((await f.call(snapshotRpc)).engine.state, "checking");
  await assert.rejects(f.call(installRpc, request));
  await assert.rejects(f.call(autoRpc), /指纹引擎暂不可用/);
  f.download.open();
  await setImmediate();
  const done = await f.call(snapshotRpc);
  assert.equal(done.engine.state, "ready");
  assert.equal(done.engine.active?.cliVersion, request.cliVersion);
  assert.equal(done.engine.active?.sdkVersion, request.sdkVersion);
  assert.equal(done.engine.install, undefined);
  assert.equal(done.active, null);
  assert.deepEqual(done.history, []);
  await assert.rejects(f.call(installRpc, request));
  assert.equal(attempts.length, 1);
  assert.deepEqual(f.samples, []);
  assert.deepEqual(f.sourceWrites, []);
});

it("discards a pending installation confirmation when the plugin shuts down during agent refresh", async (t) => {
  const f = installFixture(t);
  await f.call(snapshotRpc);
  const refresh = gate(t);
  f.mock.refresh = () => refresh.wait;
  const installing = f.call(installRpc, f.request);
  await f.cleanup();
  refresh.open();
  await assert.rejects(installing);
  assert.equal(f.attempts.length, 0);
});

it("accepts only a source id, reserves once before recovery, and returns progress without exposing prompts", async (t) => {
  assert.equal(autoRpc.name, "pulse.auto");
  for (const extra of [{ prompt: "override" }, { model: "other" }, { text: "answer" }, { automatic: false }]) {
    assert.equal(autoRpc.input.safeParse({ ...source, ...extra }).success, false);
  }
  const recovery = gate(t);
  const first = gate(t);
  const scoring = gate(t);
  const f = fixture(t);
  f.mock.recover = () => recovery.wait;
  f.mock.sample = async () => {
    if (f.samples.length === 1) await first.wait;
    return { status: "answer", text: secret };
  };
  f.mock.score = () => scoring.wait;
  await f.call(snapshotRpc);
  assert.equal(f.mock.recovered, 1);
  const [a, b] = await Promise.all([f.call(autoRpc), f.call(autoRpc)]);
  assert.deepEqual(a, b);
  assert.equal(a.active?.automatic, true);
  assert.equal(a.active?.total, 3);
  assert.equal(a.active?.done, 0);
  assert.equal(a.active?.question.prompt, "");
  assert.equal(f.mock.prepared, 0);
  assert.equal(f.mock.acquired, 1);
  const runId = a.active!.id;
  recovery.open();
  await setImmediate();
  assert.equal(f.samples.length, 1);
  assert.equal(f.mock.recovered, 1);
  assert.equal((await f.call(autoRpc)).active?.id, runId);
  await assert.rejects(f.call(submitRpc, {
    ...source, runId, questionId: questions[0].id, status: "answer", text: "forged",
  }), /不能手动提交/);
  first.open();
  await setImmediate();
  const pending = await f.call(snapshotRpc);
  assert.equal(pending.active?.done, 3);
  assert.equal(pending.active?.question.prompt, "");
  assert.equal(pending.history.length, 0);
  assert.equal((await f.call(autoRpc)).active?.id, runId);
  assert.equal(f.mock.prepared, 1);
  assert.equal(f.scores.length, 1);
  assert.deepEqual(f.samples.map(([, , prompt]) => prompt), questions.map((q) => q.prompt));
  for (const [paseo, route, , , sourceId] of f.samples) {
    assert.equal(paseo, f.context.paseo);
    assert.equal(sourceId, source.agentId);
    assert.deepEqual(route, a.active!.route);
    assert.equal(route.provider, "codex");
    assert.equal(route.model, f.agent.model);
    assert.equal(route.effort, "high");
    assert.equal(route.tier, "priority");
  }
  assert.deepEqual(f.scores[0], questions.map(({ expected_count }) => ({ expected_count, status: "answer", text: secret })));
  scoring.open();
  const result = await f.finished();
  assert.equal(result.id, runId);
  assert.equal(result.automatic, true);
  assert.equal(result.ability, null);
  assert.deepEqual(result.fingerprint?.engine, info);
  assert.equal(result.fingerprint?.valid, 3);
  assert.match(result.notes.join(""), /源会话/);
  assert.equal(f.mock.released, 1);
  assert.deepEqual(f.sourceWrites, []);
  assert.doesNotMatch(readFileSync(f.file, "utf8"), /private-prompt|visible-agent|raw-answer|Users|sk-secret/);
  assert.equal((await f.call(snapshotRpc, source, f.host("other"))).history.length, 0);
  assert.equal((await f.call(snapshotRpc, { agentId: "other" })).history.length, 0);
});

it("preserves an active manual run and rejects hidden sources and unknown models", async (t) => {
  const f = fixture(t);
  const manual = await f.call(startRpc, { ...source, ability: true, fingerprint: false, channel: "manual" });
  assert.deepEqual(await f.call(autoRpc), manual);
  assert.deepEqual(await f.call(snapshotRpc), manual);
  await f.call(cancelRpc, { ...source, runId: manual.active!.id });
  f.agent.internal = true;
  await assert.rejects(f.call(autoRpc), /Agent/);
  f.agent.internal = false;
  f.agent.model = "";
  await assert.rejects(f.call(autoRpc), /模型/);
  assert.equal(f.mock.acquired, 0);
  assert.equal(f.samples.length, 0);
});

it("stops before sending another question if the source tier switches and retains the original route", async (t) => {
  const f = fixture(t);
  f.mock.sample = async () => {
    f.agent.options.service_tier = "standard";
    return { status: "answer", text: "a" };
  };
  await f.call(autoRpc);
  const result = await f.finished();
  assert.equal(f.samples.length, 1);
  assert.equal(result.route.tier, "priority");
  assert.match(result.notes.join(""), /配置发生变化.*不可比/);
  assert.deepEqual(f.scores[0].map((s) => s.status), ["answer", "invalid", "invalid"]);
});

it("rechecks the source during final scoring even without a polling client", async (t) => {
  const f = fixture(t);
  f.mock.score = async () => { f.agent.model = "codex/other"; };
  await f.call(autoRpc);
  const result = await f.finished();
  assert.equal(result.route.model, "codex/model-a");
  assert.match(result.notes.join(""), /配置发生变化/);
});

it("excludes tool, timeout, rate limit and invalid replies, stops on request and never retries", async (t) => {
  const f = fixture(t);
  const replies: Sample[] = [
    { status: "tool", text: secret },
    { status: "timeout", text: secret },
    { status: "rate_limit", text: secret },
    { status: "invalid", stop: true, text: secret, note: secret },
  ];
  f.mock.sample = async () => replies.shift()!;
  await f.call(autoRpc);
  const first = await f.finished();
  assert.match(first.notes.join(""), /工具.*超时.*限流/);
  await f.call(autoRpc);
  const second = await f.finished();
  assert.equal(f.samples.length, 4);
  assert.deepEqual(f.scores.map((answers) => answers.map((item) => item.status)), [
    ["tool", "timeout", "rate_limit"], ["invalid", "invalid", "invalid"],
  ]);
  assert.ok(f.scores.flat().every((item) => item.text === ""));
  assert.match(second.notes.join(""), /停止采样/);
  assert.doesNotMatch(readFileSync(f.file, "utf8"), /raw-answer|Users|sk-secret/);
});

it("persists fixed sampler diagnostics but drops untrusted variants", async (t) => {
  const f = fixture(t);
  const sampler = new PaseoSampler(f.dir);
  t.after(() => sampler.close());
  const { route } = await f.call(snapshotRpc);
  const denied = await sampler.sample(f.context.paseo, route, questions[0].prompt, new AbortController().signal, source.agentId);
  assert.equal(denied.stop, true);
  assert.ok(denied.note && /提供方.*模式/.test(denied.note));
  const reason = denied.note;
  f.mock.sample = async () => denied;
  await f.call(autoRpc);
  const first = await f.finished();
  assert.ok(first.notes.some((note) => note.includes(reason)));
  f.mock.sample = async () => ({ status: "invalid", text: "", note: reason + secret, stop: true });
  await f.call(autoRpc);
  const next = await f.finished();
  assert.match(next.notes.join(""), /未取得有效回答/);
  assert.doesNotMatch(readFileSync(f.file, "utf8"), /raw-answer|Users|sk-secret/);
  assert.equal(f.samples.length, 2);
});

it("records sanitized terminal failures for recovery, generation, sampling and scoring", async (t) => {
  const f = fixture(t);
  const fail = async (): Promise<never> => { throw new Error(secret); };
  f.mock.recover = fail;
  await f.call(autoRpc);
  assert.match((await f.finished()).notes.join(""), /清理失败/);
  f.mock.recover = async () => {};
  f.mock.prepare = fail;
  const started = await f.call(autoRpc);
  const generation = await f.finished();
  assert.equal(generation.id, started.active!.id);
  assert.equal(generation.fingerprint?.decision, "unavailable");
  assert.equal(f.samples.length, 0);
  f.mock.prepare = async () => questions;
  f.mock.sample = fail;
  await f.call(autoRpc);
  const sampling = await f.finished();
  assert.equal(sampling.fingerprint?.valid, 0);
  assert.equal(f.samples.length, 1);
  f.mock.sample = async () => ({ status: "answer", text: secret });
  f.mock.score = fail;
  await f.call(autoRpc);
  assert.equal((await f.finished()).fingerprint?.decision, "unavailable");
  assert.equal(f.mock.released, 4);
  assert.doesNotMatch(readFileSync(f.file, "utf8"), /raw-answer|Users|sk-secret/);
});

it("retains a scoped in-memory result and a visible reason on a failed history write", async (t) => {
  const f = fixture(t);
  f.mock.score = async () => { mkdirSync(f.file); };
  const started = await f.call(autoRpc);
  const summary = await f.finished();
  assert.equal(summary.id, started.active!.id);
  assert.equal(summary.fingerprint?.valid, 3);
  assert.match(summary.notes.join(""), /历史写入失败.*内存/);
  assert.equal((await f.call(snapshotRpc, source, f.host("other"))).history.length, 0);
  assert.equal((await f.call(snapshotRpc, { agentId: "other" })).history.length, 0);
  assert.equal(f.mock.released, 1);
});

it("cancels only the requested host and run, caps jobs and drains pending cleanup on close", async (t) => {
  const reply = gate(t);
  const cleanup = gate(t);
  const f = fixture(t);
  f.mock.sample = async () => {
    await reply.wait;
    return { status: "answer", text: secret };
  };
  f.mock.close = () => cleanup.wait;
  const a = await f.call(autoRpc);
  const other = f.host("other");
  const b = await f.call(autoRpc, source, other);
  assert.notEqual(a.active!.id, b.active!.id);
  await assert.rejects(f.call(autoRpc, { agentId: "over-limit" }), /本机/);
  await setImmediate();
  assert.equal(f.samples.length, 2);
  const cancel = { ...source, runId: a.active!.id };
  await assert.rejects(f.call(cancelRpc, cancel, other));
  assert.equal(f.samples[0][3].aborted, false);
  assert.equal((await f.call(cancelRpc, cancel)).active, null);
  assert.equal(f.samples[0][3].aborted, true);
  assert.equal(f.samples[1][3].aborted, false);
  let closed = false;
  const done = f.cleanup().then(() => { closed = true; });
  assert.equal(f.samples[1][3].aborted, true);
  assert.equal(f.mock.released, 2);
  reply.open();
  await setImmediate();
  assert.equal(closed, false);
  cleanup.open();
  await done;
  assert.equal(f.mock.closed, 1);
  assert.equal(f.scores.length, 0);
  assert.equal(f.samples.length, 2);
  assert.equal((await f.call(snapshotRpc)).history.length, 0);
  assert.deepEqual(f.sourceWrites, []);
});

it("keeps the host and agent reserved until cancelled sampling finishes cleanup", async (t) => {
  const cleanup = gate(t);
  const f = fixture(t);
  f.mock.sample = async () => {
    if (f.samples.length === 1) await cleanup.wait;
    return { status: "answer", text: secret };
  };
  const started = await f.call(autoRpc);
  await setImmediate();
  const cancelled = await f.call(cancelRpc, { ...source, runId: started.active!.id });
  assert.equal(cancelled.active, null);
  assert.equal(cancelled.history.length, 0);
  assert.equal(f.samples[0][3].aborted, true);
  await assert.rejects(f.call(autoRpc, source, f.host("primary")), /正在清理.*稍后再试/);
  assert.equal(f.mock.acquired, 1);
  assert.equal(f.samples.length, 1);

  const other = await f.call(autoRpc, source, f.host("other"));
  assert.ok(other.active?.automatic);
  await assert.rejects(f.call(autoRpc, { agentId: "third" }), /本机/);
  await setImmediate();
  const neighbor = await f.call(autoRpc, { agentId: "neighbor" });
  assert.ok(neighbor.active?.automatic);
  await setImmediate();
  await assert.rejects(f.call(autoRpc), /正在清理.*稍后再试/);

  cleanup.open();
  await setImmediate();
  assert.equal((await f.call(snapshotRpc)).history.length, 0);
  const restarted = await f.call(autoRpc);
  assert.notEqual(restarted.active?.id, started.active!.id);
  const result = await f.finished();
  assert.equal(result.id, restarted.active!.id);
  assert.equal(result.fingerprint?.valid, 3);
});

it("discards a late score after cancellation", async (t) => {
  const score = gate(t);
  const f = fixture(t);
  f.mock.score = () => score.wait;
  const started = await f.call(autoRpc);
  await setImmediate();
  assert.equal(f.scores.length, 1);
  await f.call(cancelRpc, { ...source, runId: started.active!.id });
  score.open();
  await setImmediate();
  assert.equal((await f.call(snapshotRpc)).history.length, 0);
  assert.equal(f.mock.released, 1);
});

it("can cancel and close while a source refresh is stalled, without issuing another read", async (t) => {
  const refresh = gate(t);
  const f = fixture(t);
  let waiting = 0;
  f.mock.prepare = async () => {
    f.mock.refresh = () => {
      waiting++;
      return refresh.wait;
    };
    return questions;
  };
  const started = await f.call(autoRpc);
  await setImmediate();
  assert.equal(waiting, 1);
  const cancelled = await f.call(cancelRpc, { ...source, runId: started.active!.id });
  await f.cleanup();
  assert.equal(waiting, 1);
  assert.equal(cancelled.active, null);
  assert.equal(cancelled.history.length, 0);
  assert.equal(f.mock.released, 1);
  refresh.open();
  await setImmediate();
  assert.equal(f.samples.length, 0);
});

it("expires stalled sampling with a terminal result while late answers stay discarded", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_700_000_000_000 });
  const pending = gate(t);
  const f = fixture(t);
  f.mock.sample = async () => {
    await pending.wait;
    return { status: "answer", text: secret };
  };
  const started = await f.call(autoRpc);
  await setImmediate();
  t.mock.timers.tick(30 * 60_000);
  assert.equal(f.samples[0][3].aborted, true);
  pending.open();
  const result = await f.finished();
  assert.equal(result.id, started.active!.id);
  assert.match(result.notes.join(""), /超时/);
  assert.equal(f.scores.length, 0);
  assert.equal(f.mock.released, 1);
});
