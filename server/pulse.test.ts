import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  cancelRpc,
  snapshotRpc,
  startRpc,
  submitRpc,
  summarySchema,
  type EngineInfo,
  type EngineStatus,
  type Fingerprint,
  type Question,
  type Route,
  type Snapshot,
} from "../shared/pulse";
import { SUITE, groupKey } from "./ability";
import type { EngineLease, Engines } from "./engine";
import type { Challenge, FingerprintSample } from "./fingerprint";
import { PulseService } from "./pulse";

const PROJECT_ROOT = fileURLToPath(new URL("..", import.meta.url));
const TEST_ROOT = join(PROJECT_ROOT, ".pulse-check");
mkdirSync(TEST_ROOT, { recursive: true });
const SUITE_DIR = mkdtempSync(join(TEST_ROOT, "pulse-test-"));

after(() => {
  rmSync(SUITE_DIR, { recursive: true, force: true });
});

function freshDir(label: string): string {
  const dir = mkdtempSync(join(SUITE_DIR, `${label}-`));
  return dir;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

const V1_INFO: EngineInfo = {
  cliVersion: "1.0.0",
  sdkVersion: "1.0.0",
  referenceSha256: "a".repeat(64),
  models: 42,
};

const V2_INFO: EngineInfo = {
  cliVersion: "2.0.0",
  sdkVersion: "2.0.0",
  referenceSha256: "b".repeat(64),
  models: 55,
};

function makeRoute(overrides: Partial<Route> = {}): Route {
  return {
    host: "srv-1",
    provider: "codex",
    model: "codex/gpt-5",
    effort: "high",
    tier: "standard",
    mode: "agent",
    runtimeModel: "codex/gpt-5",
    runtimeEffort: "high",
    warnings: [],
    ...overrides,
  };
}

function makeFingerprint(
  info: EngineInfo | null,
  route: Route,
  samples: FingerprintSample[],
  overrides: Partial<Fingerprint> = {},
): Fingerprint {
  const answered = samples.filter((sample) => sample.status === "answer").length;
  return {
    decision: answered === 0 ? "unscorable" : answered === 3 ? "scored" : "partial",
    builtAt: null,
    engine: info,
    top: answered > 0 ? [{ model: "gpt-5", name: "GPT-5" }] : [],
    target: route.provider === "codex" && route.model?.startsWith("codex/")
      ? route.model.slice("codex/".length)
      : route.model,
    rank: answered > 0 ? 1 : null,
    valid: answered,
    confidence: answered === 3 ? 0.92 : null,
    notes: answered === 0 ? ["没有可评分的指纹样本。"] : [],
    ...overrides,
  };
}

function makeChallenges(prefix: string): Challenge[] {
  return [1, 2, 3].map((index) => ({
    id: `${prefix}-fp-${index}`,
    prompt: `UNIQUE_PROMPT_MARKER_${prefix}_${index}`,
    expected_count: 10,
  }));
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface MockLeaseRecord {
  info: EngineInfo;
  released: number;
  challengeCalls: number;
  scoreCalls: Array<{ route: Route; samples: FingerprintSample[]; signal: AbortSignal }>;
  challengeSignals: AbortSignal[];
}

interface MockEngineController {
  engines: Engines;
  leases: MockLeaseRecord[];
  acquireCount: number;
  closeCount: number;
  setStatus(status: EngineStatus): void;
  setActive(info: EngineInfo | null, state?: EngineStatus["state"], message?: string): void;
  onChallenges: (info: EngineInfo, signal: AbortSignal, index: number) => Promise<Challenge[]>;
  onScore: (
    info: EngineInfo,
    route: Route,
    samples: FingerprintSample[],
    signal: AbortSignal,
    index: number,
  ) => Promise<Fingerprint>;
}

function createMockEngines(initialInfo: EngineInfo | null = V1_INFO): MockEngineController {
  let status: EngineStatus = initialInfo
    ? { active: initialInfo, state: "ready", checkedAt: 1_700_000_000_000, message: "ready" }
    : { active: null, state: "unavailable", checkedAt: 1_700_000_000_000, message: "no engine" };

  const leases: MockLeaseRecord[] = [];
  const controller: MockEngineController = {
    leases,
    acquireCount: 0,
    closeCount: 0,
    setStatus(next) {
      status = next;
    },
    setActive(info, state = info ? "ready" : "unavailable", message = state) {
      status = { active: info, state, checkedAt: Date.now(), message };
    },
    onChallenges: async (info, _signal, index) => makeChallenges(`${info.cliVersion}-l${index}`),
    onScore: async (info, route, samples) => makeFingerprint(info, route, samples),
    engines: {
      status() {
        return status;
      },
      acquire(): EngineLease {
        controller.acquireCount++;
        if (!status.active) throw new Error("当前无可用指纹引擎版本。");
        const info = status.active;
        const leaseIndex = leases.length;
        const record: MockLeaseRecord = {
          info,
          released: 0,
          challengeCalls: 0,
          scoreCalls: [],
          challengeSignals: [],
        };
        leases.push(record);
        return {
          info,
          async challenges(signal) {
            record.challengeCalls++;
            record.challengeSignals.push(signal);
            return controller.onChallenges(info, signal, leaseIndex);
          },
          async score(route, samples, signal) {
            record.scoreCalls.push({ route, samples, signal });
            return controller.onScore(info, route, samples, signal, leaseIndex);
          },
          release() {
            record.released++;
          },
        };
      },
      close() {
        controller.closeCount++;
      },
    },
  };
  return controller;
}

function solveAbilityPrompt(question: Question): string {
  if (question.kind === "constraint") {
    const match = question.prompt.match(/给定 ([A-Z]\d(?: [A-Z]\d)*)。/);
    assert.ok(match);
    return match[1]
      .split(" ")
      .filter((token) => Number(token[1]) % 2 === 0)
      .sort((left, right) => Number(right[1]) - Number(left[1]))
      .map((token) => token[0].toLowerCase())
      .join(":");
  }
  if (question.kind === "logic") {
    const claims = [...question.prompt.matchAll(/「([^」]+)」/g)].map((match) => match[1]);
    const match = ["A", "B", "C", "D", "E"].find((candidate) => {
      let truths = 0;
      for (const claim of claims) {
        const exact = claim.match(/^在 ([A-E])$/);
        const negated = claim.match(/^不在 ([A-E])$/);
        const either = claim.match(/^在 ([A-E]) 或 ([A-E])$/);
        if (exact && candidate === exact[1]) truths++;
        else if (negated && candidate !== negated[1]) truths++;
        else if (either && (candidate === either[1] || candidate === either[2])) truths++;
      }
      return truths === 1;
    });
    assert.ok(match);
    return match;
  }
  const initMatch = question.prompt.match(/s = (\d+)/);
  const listMatch = question.prompt.match(/for n in \[([^\]]+)\]:/);
  assert.ok(initMatch && listMatch);
  let s = Number(initMatch[1]);
  for (const raw of listMatch[1].split(",")) {
    const n = Number(raw.trim());
    s = n % 2 === 0 ? (s + n) % 23 : (((2 * s - n) % 23) + 23) % 23;
  }
  return String(s);
}

async function completeAbilityQuestions(
  service: PulseService,
  agentId: string,
  route: Route,
  snapshot: Snapshot,
  correctTarget: number,
  overrideStatus?: (abilityIndex: number) => "answer" | "tool" | "timeout" | "rate_limit" | "invalid",
): Promise<Snapshot> {
  let current = snapshot;
  let abilityIndex = 0;
  while (current.active) {
    const { id: runId, question } = current.active;
    let status: "answer" | "tool" | "timeout" | "rate_limit" | "invalid" = "answer";
    let text = "1 2 3 4 5 6 7 8 9 10";
    if (question.kind !== "fingerprint") {
      status = overrideStatus ? overrideStatus(abilityIndex) : "answer";
      if (status === "answer") {
        const expected = solveAbilityPrompt(question);
        if (abilityIndex < correctTarget) {
          text = expected;
        } else if (question.kind === "logic") {
          text = ["A", "B", "C", "D", "E"].find((box) => box !== expected)!;
        } else if (question.kind === "code") {
          text = String(Number(expected) + 1);
        } else {
          text = expected.toUpperCase();
        }
      } else {
        text = "";
      }
      abilityIndex++;
    }
    current = await service.submit({ agentId, runId, questionId: question.id, status, text }, route);
  }
  return current;
}

describe("RPC input validation contracts", () => {
  it("rejects illegal start, submit, cancel, and snapshot inputs", () => {
    assert.equal(snapshotRpc.input.safeParse({ agentId: "agent_1-a.b" }).success, true);
    assert.equal(snapshotRpc.input.safeParse({ agentId: "" }).success, false);
    assert.equal(snapshotRpc.input.safeParse({ agentId: "bad/id" }).success, false);

    assert.equal(
      startRpc.input.safeParse({ agentId: "a1", fingerprint: false, ability: false, channel: "ch1" }).success,
      false,
    );
    assert.equal(
      startRpc.input.safeParse({ agentId: "a1", fingerprint: true, ability: false, channel: "x".repeat(25) }).success,
      false,
    );
    assert.equal(
      startRpc.input.safeParse({ agentId: "a1", fingerprint: true, ability: false, channel: "bad/ch" }).success,
      false,
    );
    assert.equal(
      startRpc.input.safeParse({ agentId: "a1", fingerprint: true, ability: false, channel: "官方-1" }).success,
      true,
    );

    assert.equal(
      submitRpc.input.safeParse({ agentId: "a1", runId: "r1", questionId: "q1", status: "answer", text: "   " }).success,
      false,
    );
    assert.equal(
      submitRpc.input.safeParse({ agentId: "a1", runId: "r1", questionId: "q1", status: "tool", text: "" }).success,
      true,
    );
    assert.equal(
      submitRpc.input.safeParse({ agentId: "a1", runId: "r1", questionId: "q1", status: "answer", text: "a".repeat(16_001) }).success,
      false,
    );

    assert.equal(cancelRpc.input.safeParse({ agentId: "a1", runId: "bad id" }).success, false);
  });
});

describe("PulseService dimensions, isolation, and engine lifecycle", () => {
  it("runs ability-only sampling even when engine is unavailable and never acquires a lease", async () => {
    const dir = freshDir("ability-only");
    const mock = createMockEngines(null);
    const service = new PulseService(dir, mock.engines);
    try {
      const route = makeRoute();
      const started = await service.start(
        { agentId: "agent-1", fingerprint: false, ability: true, channel: "official" },
        route,
      );
      assert.equal(mock.acquireCount, 0);
      assert.equal(started.engine.state, "unavailable");
      assert.equal(started.active?.engine, null);
      assert.equal(started.active?.total, 3);
      assert.equal(started.active?.fingerprint, false);
      assert.equal(started.active?.ability, true);

      const finished = await completeAbilityQuestions(service, "agent-1", route, started, 3);
      assert.equal(finished.active, null);
      assert.equal(finished.history.length, 1);
      assert.equal(finished.history[0].fingerprint, null);
      assert.equal(finished.history[0].ability?.correct, 3);
      assert.equal(finished.history[0].ability?.trend, "insufficient");
      assert.equal(snapshotRpc.output.safeParse(finished).success, true);
    } finally {
      service.close();
    }
  });

  it("blocks fingerprint start when no engine version is available", async () => {
    const dir = freshDir("no-engine-fp");
    const mock = createMockEngines(null);
    const service = new PulseService(dir, mock.engines);
    try {
      await assert.rejects(
        () => service.start(
          { agentId: "agent-1", fingerprint: true, ability: false, channel: "official" },
          makeRoute(),
        ),
      );
      assert.equal(service.snapshot("agent-1", makeRoute()).active, null);
    } finally {
      service.close();
    }
  });

  it("supports fingerprint-only runs with builtAt null and releases lease on completion", async () => {
    const dir = freshDir("fp-only");
    const mock = createMockEngines(V1_INFO);
    const service = new PulseService(dir, mock.engines);
    try {
      const route = makeRoute();
      const started = await service.start(
        { agentId: "agent-1", fingerprint: true, ability: false, channel: "official" },
        route,
      );
      assert.equal(started.active?.total, 3);
      assert.deepEqual(started.active?.engine, V1_INFO);
      assert.equal(mock.leases.length, 1);
      assert.equal(mock.leases[0].released, 0);

      let current = started;
      for (let i = 0; i < 3; i++) {
        assert.equal(current.active?.question.kind, "fingerprint");
        current = await service.submit(
          {
            agentId: "agent-1",
            runId: current.active!.id,
            questionId: current.active!.question.id,
            status: "answer",
            text: `${i + 1} ${i + 2} ${i + 3} ${i + 4} ${i + 5}`,
          },
          route,
        );
      }

      assert.equal(current.active, null);
      assert.equal(mock.leases[0].released, 1);
      assert.equal(mock.leases[0].scoreCalls.length, 1);
      assert.equal(current.history[0].ability, null);
      assert.equal(current.history[0].fingerprint?.builtAt, null);
      assert.equal(current.history[0].fingerprint?.decision, "scored");
      assert.deepEqual(current.history[0].fingerprint?.engine, V1_INFO);
    } finally {
      service.close();
    }
  });

  it("records unavailable with reason and preserves ability result when score throws", async () => {
    const dir = freshDir("score-throw");
    const mock = createMockEngines(V1_INFO);
    mock.onScore = async () => {
      throw new Error("protocol-boom-xyz");
    };
    const service = new PulseService(dir, mock.engines);
    try {
      const route = makeRoute();
      const started = await service.start(
        { agentId: "agent-1", fingerprint: true, ability: true, channel: "official" },
        route,
      );
      assert.equal(started.active?.total, 6);

      const finished = await completeAbilityQuestions(service, "agent-1", route, started, 3);
      assert.equal(finished.active, null);
      assert.equal(mock.leases[0].released, 1);
      assert.equal(finished.history.length, 1);

      const fp = finished.history[0].fingerprint;
      assert.ok(fp);
      assert.equal(fp.decision, "unavailable");
      assert.equal(fp.builtAt, null);
      assert.equal(fp.valid, 0);
      assert.deepEqual(fp.top, []);
      assert.equal(fp.confidence, null);
      assert.ok(fp.notes.length > 0);
      assert.ok(
        fp.notes.some((note) => note.includes("protocol-boom-xyz") || note.includes("不可用") || note.includes("失败") || note.includes("异常")),
        `expected failure reason in notes: ${JSON.stringify(fp.notes)}`,
      );

      assert.equal(finished.history[0].ability?.valid, 3);
      assert.equal(finished.history[0].ability?.correct, 3);
      assert.equal(finished.history[0].ability?.baselineRounds, 1);
      assert.equal(finished.history[0].ability?.trend, "insufficient");
    } finally {
      service.close();
    }
  });

  it("isolates excluded samples across fingerprint and ability dimensions", async () => {
    const dir = freshDir("dim-isolation");
    const mock = createMockEngines(V1_INFO);
    const service = new PulseService(dir, mock.engines);
    try {
      const route = makeRoute();
      // Round 1: all fingerprint samples excluded, all ability answers valid.
      let current = await service.start(
        { agentId: "agent-1", fingerprint: true, ability: true, channel: "official" },
        route,
      );
      while (current.active) {
        const { id: runId, question } = current.active;
        if (question.kind === "fingerprint") {
          current = await service.submit(
            { agentId: "agent-1", runId, questionId: question.id, status: "timeout", text: "" },
            route,
          );
        } else {
          current = await service.submit(
            { agentId: "agent-1", runId, questionId: question.id, status: "answer", text: solveAbilityPrompt(question) },
            route,
          );
        }
      }
      assert.equal(current.history[0].fingerprint?.decision, "unscorable");
      assert.equal(current.history[0].ability?.baselineRounds, 1);
      assert.equal(current.history[0].ability?.correct, 3);
      assert.equal(mock.leases[0].released, 1);

      // Round 2: fingerprint scored normally, ability has a tool anomaly.
      current = await service.start(
        { agentId: "agent-1", fingerprint: true, ability: true, channel: "official" },
        route,
      );
      current = await completeAbilityQuestions(service, "agent-1", route, current, 3, (idx) => (idx === 1 ? "tool" : "answer"));
      assert.equal(current.history[0].fingerprint?.decision, "scored");
      assert.equal(current.history[0].ability?.trend, "incomparable");
      assert.equal(current.history[0].ability?.baselineRounds, 1);
      assert.equal(mock.leases[1].released, 1);
    } finally {
      service.close();
    }
  });

  it("marks ability incomparable when route configuration changes mid-round", async () => {
    const dir = freshDir("config-changed");
    const mock = createMockEngines(V1_INFO);
    const service = new PulseService(dir, mock.engines);
    try {
      const route1 = makeRoute({ tier: "standard" });
      const route2 = makeRoute({ tier: "priority" });
      let current = await service.start(
        { agentId: "agent-1", fingerprint: false, ability: true, channel: "official" },
        route1,
      );
      const q1 = current.active!.question;
      current = await service.submit(
        { agentId: "agent-1", runId: current.active!.id, questionId: q1.id, status: "answer", text: solveAbilityPrompt(q1) },
        route2,
      );
      current = await completeAbilityQuestions(service, "agent-1", route1, current, 3);
      assert.equal(current.history[0].ability?.trend, "incomparable");
      assert.equal(current.history[0].ability?.baselineRounds, 0);
      assert.ok(current.history[0].notes.some((note) => note.includes("配置")));
    } finally {
      service.close();
    }
  });

  it("isolates active runs, cancellation, submissions, and history per agent and host", async () => {
    const dir = freshDir("agent-isolation");
    const mock = createMockEngines(V1_INFO);
    const service = new PulseService(dir, mock.engines);
    try {
      const routeHost1 = makeRoute({ host: "srv-1" });
      const routeHost2 = makeRoute({ host: "srv-2" });
      const runA = await service.start(
        { agentId: "agent-a", fingerprint: true, ability: false, channel: "c1" },
        routeHost1,
      );
      const runB = await service.start(
        { agentId: "agent-b", fingerprint: true, ability: false, channel: "c2" },
        routeHost1,
      );
      assert.notEqual(runA.active!.id, runB.active!.id);

      // Cross-agent cancel and submit must fail without disturbing either run.
      assert.throws(() => service.cancel({ agentId: "agent-a", runId: runB.active!.id }));
      await assert.rejects(() =>
        service.submit(
          {
            agentId: "agent-a",
            runId: runB.active!.id,
            questionId: runB.active!.question.id,
            status: "answer",
            text: "1 2 3",
          },
          routeHost1,
        ),
      );
      await assert.rejects(() =>
        service.submit(
          {
            agentId: "agent-a",
            runId: runA.active!.id,
            questionId: runB.active!.question.id,
            status: "answer",
            text: "1 2 3",
          },
          routeHost1,
        ),
      );
      assert.equal(service.snapshot("agent-a", routeHost1).active?.id, runA.active!.id);
      assert.equal(service.snapshot("agent-b", routeHost1).active?.id, runB.active!.id);

      // Finish agent-a on host 1; host 2 with same agentId sees empty history.
      const finishedA = await completeAbilityQuestions(service, "agent-a", routeHost1, runA, 0);
      assert.equal(finishedA.history.length, 1);
      assert.equal(service.snapshot("agent-a", routeHost2).history.length, 0);
      assert.equal(service.snapshot("agent-b", routeHost1).history.length, 0);

      service.cancel({ agentId: "agent-b", runId: runB.active!.id });
      assert.equal(service.snapshot("agent-b", routeHost1).active, null);
    } finally {
      service.close();
    }
  });

  it("pins engine version during mid-round upgrade and fallback transitions", async () => {
    const dir = freshDir("upgrade-in-flight");
    const mock = createMockEngines(V1_INFO);
    const service = new PulseService(dir, mock.engines);
    try {
      const route = makeRoute();
      const runA = await service.start(
        { agentId: "agent-a", fingerprint: true, ability: false, channel: "official" },
        route,
      );
      assert.deepEqual(runA.active?.engine, V1_INFO);

      // Upgrade happens while agent-a is mid-round.
      mock.setActive(V2_INFO, "ready", "upgraded");
      const runB = await service.start(
        { agentId: "agent-b", fingerprint: true, ability: false, channel: "official" },
        route,
      );
      assert.deepEqual(runB.active?.engine, V2_INFO);
      assert.deepEqual(service.snapshot("agent-a", route).engine.active, V2_INFO);
      assert.deepEqual(service.snapshot("agent-a", route).active?.engine, V1_INFO);

      // Transition to fallback then unavailable; existing runs still finish on their pinned leases.
      mock.setActive(V1_INFO, "fallback", "fallback active");
      assert.equal(service.snapshot("agent-a", route).engine.state, "fallback");
      mock.setActive(null, "unavailable", "offline");

      const finishedA = await completeAbilityQuestions(service, "agent-a", route, runA, 0);
      const finishedB = await completeAbilityQuestions(service, "agent-b", route, runB, 0);
      assert.equal(mock.leases[0].scoreCalls.length, 1);
      assert.equal(mock.leases[0].released, 1);
      assert.equal(mock.leases[1].scoreCalls.length, 1);
      assert.equal(mock.leases[1].released, 1);
      assert.deepEqual(finishedA.history[0].fingerprint?.engine, V1_INFO);
      assert.deepEqual(finishedB.history[0].fingerprint?.engine, V2_INFO);

      // New fingerprint run is blocked now that engine is unavailable, while ability-only works.
      await assert.rejects(() =>
        service.start({ agentId: "agent-c", fingerprint: true, ability: false, channel: "official" }, route),
      );
      const abilityOnly = await service.start(
        { agentId: "agent-c", fingerprint: false, ability: true, channel: "official" },
        route,
      );
      assert.equal(abilityOnly.active?.engine, null);
    } finally {
      service.close();
    }
  });

  it("handles duplicate, concurrent start/submit, run cap, and failed challenges cleanly", async () => {
    const dir = freshDir("concurrency");
    const mock = createMockEngines(V1_INFO);
    const service = new PulseService(dir, mock.engines);
    try {
      const route = makeRoute();

      // Failing challenges must release the lease and leave no active run.
      mock.onChallenges = async () => {
        throw new Error("challenge-gen-failed");
      };
      await assert.rejects(() =>
        service.start({ agentId: "agent-fail", fingerprint: true, ability: false, channel: "c" }, route),
      );
      assert.equal(mock.leases.at(-1)?.released, 1);
      assert.equal(service.snapshot("agent-fail", route).active, null);

      // Concurrent starts for the same agent: only one may succeed, no leaked lease.
      const gate = deferred<Challenge[]>();
      mock.onChallenges = () => gate.promise;
      const firstStart = service.start(
        { agentId: "agent-race", fingerprint: true, ability: false, channel: "c" },
        route,
      );
      const secondStart = service.start(
        { agentId: "agent-race", fingerprint: true, ability: false, channel: "c" },
        route,
      );
      gate.resolve(makeChallenges("race"));
      const startResults = await Promise.allSettled([firstStart, secondStart]);
      const fulfilled = startResults.filter((item) => item.status === "fulfilled");
      const rejected = startResults.filter((item) => item.status === "rejected");
      assert.equal(fulfilled.length, 1);
      assert.equal(rejected.length, 1);
      const activeRace = (fulfilled[0] as PromiseFulfilledResult<Snapshot>).value;
      const totalUnreleased = mock.leases.filter((lease) => lease.released === 0).length;
      assert.equal(totalUnreleased, 1);

      // Duplicate/stale questionId submit rejected.
      const q1 = activeRace.active!.question;
      const afterQ1 = await service.submit(
        { agentId: "agent-race", runId: activeRace.active!.id, questionId: q1.id, status: "answer", text: "1 2 3" },
        route,
      );
      await assert.rejects(() =>
        service.submit(
          { agentId: "agent-race", runId: activeRace.active!.id, questionId: q1.id, status: "answer", text: "1 2 3" },
          route,
        ),
      );
      const afterQ2 = await service.submit(
        { agentId: "agent-race", runId: afterQ1.active!.id, questionId: afterQ1.active!.question.id, status: "answer", text: "4 5 6" },
        route,
      );

      // Concurrent submit on final question: score runs once, second submit rejected, history has 1 entry.
      const scoreGate = deferred<Fingerprint>();
      let scoreEntered = 0;
      mock.onScore = async (info, r, s) => {
        scoreEntered++;
        await scoreGate.promise;
        return makeFingerprint(info, r, s);
      };
      const finalQ = afterQ2.active!.question;
      const final1 = service.submit(
        { agentId: "agent-race", runId: afterQ2.active!.id, questionId: finalQ.id, status: "answer", text: "7 8 9" },
        route,
      );
      const final2 = service.submit(
        { agentId: "agent-race", runId: afterQ2.active!.id, questionId: finalQ.id, status: "answer", text: "7 8 9" },
        route,
      );
      scoreGate.resolve(makeFingerprint(V1_INFO, route, []));
      const finalResults = await Promise.allSettled([final1, final2]);
      assert.equal(finalResults.filter((item) => item.status === "fulfilled").length, 1);
      assert.equal(finalResults.filter((item) => item.status === "rejected").length, 1);
      assert.equal(scoreEntered, 1);
      assert.equal(service.snapshot("agent-race", route).history.length, 1);
      assert.equal(mock.leases.filter((lease) => lease.released === 0).length, 0);

      // Enforces maximum 16 concurrent runs.
      mock.onChallenges = async (info, _signal, idx) => makeChallenges(`${info.cliVersion}-${idx}`);
      for (let i = 0; i < 16; i++) {
        await service.start(
          { agentId: `cap-${i}`, fingerprint: false, ability: true, channel: "c" },
          route,
        );
      }
      await assert.rejects(() =>
        service.start({ agentId: "cap-overflow", fingerprint: false, ability: true, channel: "c" }, route),
      );
    } finally {
      service.close();
    }
  });

  it("handles cancel during scoring, close during start, expiry, and restart", async (t) => {
    const dir = freshDir("lifecycle");
    const mock = createMockEngines(V1_INFO);
    const service = new PulseService(dir, mock.engines);
    const route = makeRoute();

    // Cancel while score is pending: aborts signal, rejects submit, releases lease, writes no history.
    const scoreStarted = deferred<AbortSignal>();
    const scoreFinish = deferred<void>();
    mock.onScore = async (info, r, s, signal) => {
      scoreStarted.resolve(signal);
      await scoreFinish.promise;
      return makeFingerprint(info, r, s);
    };
    let current = await service.start(
      { agentId: "agent-cancel", fingerprint: true, ability: false, channel: "c" },
      route,
    );
    const leaseForCancel = mock.leases[0];
    for (let i = 0; i < 2; i++) {
      current = await service.submit(
        { agentId: "agent-cancel", runId: current.active!.id, questionId: current.active!.question.id, status: "answer", text: `${i + 1} 10 20` },
        route,
      );
    }
    const submitPromise = service.submit(
      { agentId: "agent-cancel", runId: current.active!.id, questionId: current.active!.question.id, status: "answer", text: "3 30 40" },
      route,
    );
    const scoreSignal = await scoreStarted.promise;
    assert.equal(scoreSignal.aborted, false);
    service.cancel({ agentId: "agent-cancel", runId: current.active!.id });
    assert.equal(scoreSignal.aborted, true);
    scoreFinish.resolve();
    await assert.rejects(() => submitPromise);
    assert.equal(leaseForCancel.released, 1);
    assert.equal(service.snapshot("agent-cancel", route).history.length, 0);

    // Expiry after 30 minutes removes active run and releases lease.
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_700_000_000_000 });
    try {
      const expiring = await service.start(
        { agentId: "agent-expire", fingerprint: true, ability: false, channel: "c" },
        route,
      );
      const expiringLease = mock.leases.at(-1)!;
      assert.equal(expiringLease.released, 0);
      t.mock.timers.tick(30 * 60_000);
      assert.equal(service.snapshot("agent-expire", route).active, null);
      assert.equal(expiringLease.released, 1);
      await assert.rejects(() =>
        service.submit(
          { agentId: "agent-expire", runId: expiring.active!.id, questionId: expiring.active!.question.id, status: "answer", text: "1 2 3" },
          route,
        ),
      );
      assert.throws(() => service.cancel({ agentId: "agent-expire", runId: expiring.active!.id }));
    } finally {
      t.mock.timers.reset();
    }

    // Complete one round, leave another in-flight, close during pending start, then restart.
    mock.onScore = async (info, r, s) => makeFingerprint(info, r, s);
    mock.onChallenges = async (info, _signal, idx) => makeChallenges(`${info.cliVersion}-${idx}`);
    const savedRun = await service.start(
      { agentId: "agent-persist", fingerprint: true, ability: true, channel: "official" },
      route,
    );
    await completeAbilityQuestions(service, "agent-persist", route, savedRun, 3);

    const pendingStartGate = deferred<Challenge[]>();
    mock.onChallenges = () => pendingStartGate.promise;
    const inflightStart = service.start(
      { agentId: "agent-inflight", fingerprint: true, ability: false, channel: "official" },
      route,
    );
    const inflightLease = mock.leases.at(-1)!;
    service.close();
    pendingStartGate.resolve(makeChallenges("late"));
    await inflightStart.catch(() => undefined);
    assert.equal(inflightLease.released, 1);
    assert.equal(mock.closeCount, 1);

    // After restart, completed history survives while unfinished runs do not.
    const restarted = new PulseService(dir, createMockEngines(V2_INFO).engines);
    try {
      const snap = restarted.snapshot("agent-persist", route);
      assert.equal(snap.active, null);
      assert.equal(snap.history.length, 1);
      assert.deepEqual(snap.history[0].fingerprint?.engine, V1_INFO);
      assert.equal(snap.history[0].ability?.baselineRounds, 1);
      assert.equal(restarted.snapshot("agent-inflight", route).active, null);
    } finally {
      restarted.close();
    }
  });
});

describe("PulseService persistence minimization and legacy history", () => {
  it("stores minimized 0o600 history without raw agentId, prompts, or answers", async () => {
    const dir = freshDir("persist-min");
    const mock = createMockEngines(V1_INFO);
    const service = new PulseService(dir, mock.engines);
    try {
      const route = makeRoute();
      const secretAgent = "secret-agent-id-999";
      const secretFp = "991122 334455 667788 123456";
      let current = await service.start(
        { agentId: secretAgent, fingerprint: true, ability: true, channel: "official" },
        route,
      );
      while (current.active) {
        const { id: runId, question } = current.active;
        const text = question.kind === "fingerprint" ? `${secretFp} ${current.active.done}` : solveAbilityPrompt(question);
        current = await service.submit(
          { agentId: secretAgent, runId, questionId: question.id, status: "answer", text },
          route,
        );
      }

      const file = join(dir, "history.json");
      const raw = readFileSync(file, "utf8");
      const mode = statSync(file).mode & 0o777;
      assert.equal(mode, 0o600);
      assert.equal(raw.includes(secretAgent), false);
      assert.equal(raw.includes("UNIQUE_PROMPT_MARKER"), false);
      assert.equal(raw.includes("991122"), false);
      assert.equal(raw.includes("请独立作答"), false);
      assert.equal(raw.includes("请独立阅读下面的 Python"), false);

      const parsed = JSON.parse(raw) as { version: number; entries: Array<{ agent: string; summary: unknown }> };
      assert.equal(parsed.version, 1);
      assert.equal(parsed.entries.length, 1);
      assert.equal(parsed.entries[0].agent, sha256(JSON.stringify([route.host, secretAgent])));
      assert.equal(summarySchema.safeParse(parsed.entries[0].summary).success, true);
    } finally {
      service.close();
    }
  });

  it("reads legacy history without fingerprint.engine and continues its baseline", async () => {
    const dir = freshDir("legacy-history");
    const route = makeRoute();
    const agentId = "legacy-agent";
    const key = groupKey(route, "official", SUITE);
    assert.ok(key);

    const legacyFile = {
      version: 1,
      entries: [
        {
          agent: sha256(JSON.stringify([route.host, agentId])),
          summary: {
            id: "legacy-run-1",
            finishedAt: 1_700_000_000_000,
            route,
            channel: "official",
            fingerprint: {
              decision: "scored",
              builtAt: "2026-01-01T00:00:00Z",
              top: [{ model: "gpt-5", name: "GPT-5" }],
              target: "gpt-5",
              rank: 1,
              valid: 3,
              confidence: 0.9,
              notes: ["legacy entry"],
            },
            ability: {
              version: SUITE,
              seed: 10,
              valid: 3,
              correct: 3,
              results: [
                { kind: "constraint", status: "correct" },
                { kind: "logic", status: "correct" },
                { kind: "code", status: "correct" },
              ],
              trend: "insufficient",
              baselineRounds: 2,
              baseline: null,
              notes: [],
            },
            notes: ["legacy"],
          },
        },
      ],
      groups: [
        {
          key: sha256(key),
          rounds: 2,
          total: 6,
          dropped: false,
        },
      ],
    };
    writeFileSync(join(dir, "history.json"), JSON.stringify(legacyFile));

    const mock = createMockEngines(V1_INFO);
    const service = new PulseService(dir, mock.engines);
    try {
      const snap = service.snapshot(agentId, route);
      assert.equal(snap.history.length, 1);
      assert.equal(snap.history[0].fingerprint?.builtAt, "2026-01-01T00:00:00Z");
      assert.equal(snap.history[0].fingerprint?.engine, undefined);
      assert.equal(snap.history[0].ability?.baselineRounds, 2);

      // Next complete round finishes the seeded baseline at 3 rounds with mean 3.
      const run = await service.start(
        { agentId, fingerprint: false, ability: true, channel: "official" },
        route,
      );
      const finished = await completeAbilityQuestions(service, agentId, route, run, 3);
      assert.equal(finished.history.length, 2);
      assert.equal(finished.history[0].ability?.baselineRounds, 3);
      assert.equal(finished.history[0].ability?.baseline, 3);
      assert.equal(finished.history[0].ability?.trend, "insufficient");
    } finally {
      service.close();
    }
  });

  it("reports an error on corrupted history.json rather than silently overwriting it", () => {
    const dir = freshDir("corrupt-history");
    writeFileSync(join(dir, "history.json"), "{not-valid-json");
    const service = new PulseService(dir, createMockEngines(null).engines);
    try {
      assert.throws(() => service.snapshot("agent-1", makeRoute()), /历史读取失败/);
      assert.equal(readFileSync(join(dir, "history.json"), "utf8"), "{not-valid-json");
    } finally {
      service.close();
    }
  });
});
