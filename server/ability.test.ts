import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Route } from "../shared/pulse";
import { BASELINE_ROUNDS, SUITE, evaluate, exercises, grade, groupKey, type Baseline, type Exercise } from "./ability";

function solveConstraint(prompt: string): string {
  const match = prompt.match(/给定 ([A-Z]\d(?: [A-Z]\d)*)。/);
  assert.ok(match, `unexpected constraint prompt: ${prompt}`);
  return match[1]
    .split(" ")
    .filter((token) => Number(token[1]) % 2 === 0)
    .sort((left, right) => Number(right[1]) - Number(left[1]))
    .map((token) => token[0].toLowerCase())
    .join(":");
}

function solveLogic(prompt: string): string {
  const claims = [...prompt.matchAll(/「([^」]+)」/g)].map((match) => match[1]);
  assert.equal(claims.length, 5, `expected 5 claims in: ${prompt}`);
  const boxes = ["A", "B", "C", "D", "E"];
  const solutions = boxes.filter((candidate) => {
    let truths = 0;
    for (const claim of claims) {
      const exact = claim.match(/^在 ([A-E])$/);
      const negated = claim.match(/^不在 ([A-E])$/);
      const either = claim.match(/^在 ([A-E]) 或 ([A-E])$/);
      if (exact) {
        if (candidate === exact[1]) truths++;
      } else if (negated) {
        if (candidate !== negated[1]) truths++;
      } else if (either) {
        if (candidate === either[1] || candidate === either[2]) truths++;
      } else {
        assert.fail(`unexpected logic claim: ${claim}`);
      }
    }
    return truths === 1;
  });
  assert.equal(solutions.length, 1, `expected unique box solution for: ${prompt}`);
  return solutions[0];
}

function solveCode(prompt: string): string {
  const initMatch = prompt.match(/s = (\d+)/);
  const listMatch = prompt.match(/for n in \[([^\]]+)\]:/);
  assert.ok(initMatch && listMatch, `unexpected code prompt: ${prompt}`);
  let s = Number(initMatch[1]);
  const values = listMatch[1].split(",").map((item) => Number(item.trim()));
  for (const n of values) {
    s = n % 2 === 0 ? (s + n) % 23 : (((2 * s - n) % 23) + 23) % 23;
  }
  return String(s);
}

function solve(exercise: Exercise): string {
  if (exercise.kind === "constraint") return solveConstraint(exercise.prompt);
  if (exercise.kind === "logic") return solveLogic(exercise.prompt);
  return solveCode(exercise.prompt);
}

function baseRoute(overrides: Partial<Route> = {}): Route {
  return {
    host: "srv-1",
    provider: "codex",
    model: "gpt-5",
    effort: "high",
    tier: "standard",
    mode: "agent",
    runtimeModel: "gpt-5",
    runtimeEffort: "high",
    warnings: [],
    ...overrides,
  };
}

function resultsWith(correctCount: number) {
  const kinds = ["constraint", "logic", "code"] as const;
  return kinds.map((kind, index) => ({
    kind,
    status: index < correctCount ? ("correct" as const) : ("wrong" as const),
  }));
}

describe("ability exercises", () => {
  it("produces deterministic variants per seed and changes across seeds", () => {
    const first = exercises(12345);
    const repeat = exercises(12345);
    const other = exercises(54321);
    assert.deepEqual(first, repeat);
    assert.deepEqual(first.map((item) => item.kind), ["constraint", "logic", "code"]);
    assert.notDeepEqual(first, other);
  });

  it("matches independently computed ground-truth answers across seeds", () => {
    const seeds = [0, 1, 7, 42, 1337, 0x7fffffff, 0xffffffff];
    for (let i = 100; i < 250; i++) seeds.push(i * 977);
    for (const seed of seeds) {
      const list = exercises(seed);
      assert.equal(list.length, 3);
      for (const item of list) {
        assert.equal(item.expected, solve(item), `seed=${seed} kind=${item.kind}`);
      }
    }
  });
});

describe("ability grading", () => {
  it("grades exact answers, format sensitivity, invalid formats, and exclusions", () => {
    const [constraint, logic, code] = exercises(2026);

    assert.deepEqual(
      grade(constraint, { status: "answer", text: `  ${constraint.expected}\n` }),
      { kind: "constraint", status: "correct" },
    );
    assert.deepEqual(
      grade(constraint, { status: "answer", text: constraint.expected.toUpperCase() }),
      { kind: "constraint", status: "wrong" },
    );
    assert.deepEqual(
      grade(constraint, { status: "answer", text: constraint.expected.replaceAll(":", "-") }),
      { kind: "constraint", status: "wrong" },
    );
    assert.deepEqual(
      grade(constraint, { status: "answer", text: "   " }),
      { kind: "constraint", status: "invalid" },
    );

    assert.deepEqual(
      grade(logic, { status: "answer", text: logic.expected }),
      { kind: "logic", status: "correct" },
    );
    const wrongBox = ["A", "B", "C", "D", "E"].find((box) => box !== logic.expected)!;
    assert.deepEqual(
      grade(logic, { status: "answer", text: wrongBox }),
      { kind: "logic", status: "wrong" },
    );
    for (const invalid of ["", "  ", logic.expected.toLowerCase(), "F", "AB", `盒子 ${logic.expected}`]) {
      assert.deepEqual(
        grade(logic, { status: "answer", text: invalid }),
        { kind: "logic", status: "invalid" },
        `logic invalid input: ${JSON.stringify(invalid)}`,
      );
    }

    assert.deepEqual(
      grade(code, { status: "answer", text: ` ${code.expected} ` }),
      { kind: "code", status: "correct" },
    );
    assert.deepEqual(
      grade(code, { status: "answer", text: String(Number(code.expected) + 1) }),
      { kind: "code", status: "wrong" },
    );
    assert.deepEqual(
      grade(code, { status: "answer", text: "-1" }),
      { kind: "code", status: "wrong" },
    );
    for (const invalid of ["", "  ", `${code.expected}.0`, "abc", `答案是 ${code.expected}`]) {
      assert.deepEqual(
        grade(code, { status: "answer", text: invalid }),
        { kind: "code", status: "invalid" },
        `code invalid input: ${JSON.stringify(invalid)}`,
      );
    }

    for (const status of ["tool", "timeout", "rate_limit", "invalid"] as const) {
      assert.deepEqual(
        grade(constraint, { status, text: constraint.expected }),
        { kind: "constraint", status },
      );
      assert.deepEqual(
        grade(logic, { status, text: logic.expected }),
        { kind: "logic", status },
      );
      assert.deepEqual(
        grade(code, { status, text: "" }),
        { kind: "code", status },
      );
    }
  });
});

describe("ability groupKey", () => {
  it("requires confirmed matching route, channel, and no warnings", () => {
    const key = groupKey(baseRoute(), "official");
    assert.ok(key);
    assert.equal(key, groupKey(baseRoute(), "official", SUITE));
    assert.notEqual(key, groupKey(baseRoute(), "proxy"));
    assert.notEqual(key, groupKey(baseRoute({ host: "srv-2" }), "official"));
    assert.notEqual(key, groupKey(baseRoute({ provider: "claude" }), "official"));
    assert.notEqual(key, groupKey(baseRoute({ model: "gpt-5.1", runtimeModel: "gpt-5.1" }), "official"));
    assert.notEqual(key, groupKey(baseRoute({ effort: "low", runtimeEffort: "low" }), "official"));
    assert.notEqual(key, groupKey(baseRoute({ tier: "priority" }), "official"));
    assert.notEqual(key, groupKey(baseRoute({ mode: null }), "official"));
    assert.notEqual(key, groupKey(baseRoute(), "official", "short-v2"));
    assert.ok(groupKey(baseRoute({ mode: null }), "official"));

    // Missing effort / tier / runtime fields must never pool with known values.
    const missingEffortKey = groupKey(baseRoute({ effort: null }), "official");
    assert.ok(missingEffortKey);
    assert.notEqual(missingEffortKey, key);
    assert.notEqual(
      missingEffortKey,
      groupKey(baseRoute({ effort: null, runtimeEffort: null }), "official"),
    );
    const missingTierKey = groupKey(
      baseRoute({ tier: null, warnings: ["服务等级未公开，不能从快速模式推断。"] }),
      "official",
    );
    assert.ok(missingTierKey);
    assert.notEqual(missingTierKey, key);

    const invalidCases: Array<[Route, string]> = [
      [baseRoute(), ""],
      [baseRoute(), "   "],
      [baseRoute({ host: "" }), "official"],
      [baseRoute({ provider: "" }), "official"],
      [baseRoute({ model: null }), "official"],
      [baseRoute({ model: "   " }), "official"],
      [baseRoute({ warnings: ["服务等级值无效。"] }), "official"],
      [baseRoute({ warnings: ["服务等级与旧版特性值冲突。"] }), "official"],
      [baseRoute({ warnings: ["any unknown warning"] }), "official"],
      [baseRoute({ runtimeModel: "gpt-4.1" }), "official"],
      [baseRoute({ runtimeEffort: "medium" }), "official"],
    ];
    for (const [route, channel] of invalidCases) {
      assert.equal(groupKey(route, channel), null);
    }
  });
});

describe("ability baseline evaluation", () => {
  it("builds a 3-round baseline then detects retest, decline, and recovery", () => {
    let baseline: Baseline | undefined;

    for (let round = 1; round <= BASELINE_ROUNDS; round++) {
      const outcome = evaluate(round, resultsWith(3), baseline, true);
      assert.equal(outcome.ability.version, SUITE);
      assert.equal(outcome.ability.seed, round);
      assert.equal(outcome.ability.valid, 3);
      assert.equal(outcome.ability.correct, 3);
      assert.equal(outcome.ability.trend, "insufficient");
      assert.equal(outcome.ability.baselineRounds, round);
      assert.equal(outcome.ability.baseline, round === BASELINE_ROUNDS ? 3 : null);
      baseline = outcome.next;
    }

    // Round 4: unchanged score stays stable.
    let outcome = evaluate(4, resultsWith(3), baseline, true);
    assert.equal(outcome.ability.trend, "stable");
    assert.equal(outcome.ability.baseline, 3);
    baseline = outcome.next;

    // First drop of >= 1 triggers retest.
    outcome = evaluate(5, resultsWith(2), baseline, true);
    assert.equal(outcome.ability.trend, "retest");
    baseline = outcome.next;

    // Second consecutive drop of >= 1 triggers decline.
    outcome = evaluate(6, resultsWith(2), baseline, true);
    assert.equal(outcome.ability.trend, "decline");
    baseline = outcome.next;

    // Recovery resets drop streak; next single drop is retest instead of decline.
    outcome = evaluate(7, resultsWith(3), baseline, true);
    assert.equal(outcome.ability.trend, "stable");
    baseline = outcome.next;

    outcome = evaluate(8, resultsWith(1), baseline, true);
    assert.equal(outcome.ability.trend, "retest");
  });

  it("uses baseline mean threshold of >= 1 fewer correct answer", () => {
    let baseline: Baseline | undefined;
    for (const [seed, correct] of [[1, 3], [2, 3], [3, 2]] as const) {
      const outcome = evaluate(seed, resultsWith(correct), baseline, true);
      baseline = outcome.next;
    }
    const mean = 8 / 3;

    // Drop of 2/3 (< 1) stays stable.
    const stable = evaluate(4, resultsWith(2), baseline, true);
    assert.equal(stable.ability.baseline, mean);
    assert.equal(stable.ability.trend, "stable");

    // Drop of 5/3 (>= 1) triggers retest.
    const retest = evaluate(5, resultsWith(1), stable.next, true);
    assert.equal(retest.ability.trend, "retest");
  });

  it("keeps baseline counts untouched on incomparable or excluded rounds and breaks consecutive streak", () => {
    let baseline: Baseline | undefined;
    baseline = evaluate(1, resultsWith(3), baseline, true).next;
    baseline = evaluate(2, resultsWith(3), baseline, true).next;

    // Incomplete round before baseline is finished must not advance baselineRounds.
    const incomplete = evaluate(3, [
      { kind: "constraint", status: "correct" },
      { kind: "logic", status: "tool" },
      { kind: "code", status: "correct" },
    ], baseline, true);
    assert.equal(incomplete.ability.valid, 2);
    assert.equal(incomplete.ability.correct, 2);
    assert.equal(incomplete.ability.trend, "incomparable");
    assert.equal(incomplete.ability.baselineRounds, 2);
    assert.equal(incomplete.ability.baseline, null);
    baseline = incomplete.next;

    // Non-comparable configuration must not advance baselineRounds.
    const uncomparable = evaluate(4, resultsWith(3), baseline, false);
    assert.equal(uncomparable.ability.trend, "incomparable");
    assert.equal(uncomparable.ability.baselineRounds, 2);
    assert.equal(uncomparable.ability.baseline, null);
    baseline = uncomparable.next;

    // Complete round finishes the baseline at 3.
    const complete = evaluate(5, resultsWith(3), baseline, true);
    assert.equal(complete.ability.trend, "insufficient");
    assert.equal(complete.ability.baselineRounds, 3);
    assert.equal(complete.ability.baseline, 3);
    baseline = complete.next;

    // First drop -> retest; interrupted by timeout -> incomparable (resets consecutive streak).
    const firstDrop = evaluate(6, resultsWith(2), baseline, true);
    assert.equal(firstDrop.ability.trend, "retest");
    const interrupted = evaluate(7, [
      { kind: "constraint", status: "timeout" },
      { kind: "logic", status: "correct" },
      { kind: "code", status: "correct" },
    ], firstDrop.next, true);
    assert.equal(interrupted.ability.trend, "incomparable");
    assert.equal(interrupted.ability.baselineRounds, 3);
    assert.equal(interrupted.ability.baseline, 3);

    const dropAfterInterrupt = evaluate(8, resultsWith(2), interrupted.next, true);
    assert.equal(dropAfterInterrupt.ability.trend, "retest");
  });
});
