import type { Ability, AbilityResult, Route, SubmitInput } from "../shared/pulse";
import { canCompare } from "./route";

export const SUITE = "short-v1";
export const BASELINE_ROUNDS = 3;
const DROP = 1;

export interface Exercise {
  kind: AbilityResult["kind"];
  prompt: string;
  expected: string;
}

// The seed and suite version reproduce the same permutations across hosts.
export function exercises(seed: number): Exercise[] {
  let state = seed;
  function random(size: number) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * size);
  }
  function shuffle<T>(items: T[]): T[] {
    for (let i = items.length - 1; i > 0; i--) {
      const j = random(i + 1);
      [items[i], items[j]] = [items[j], items[i]];
    }
    return items;
  }

  const letters = shuffle([..."ABCDEFGHJKLMNPQRSTUVWX"]);
  const tokens = shuffle([2, 4, 6, 8, 3, 7]).map((digit, i) => ({ digit, letter: letters[i] }));
  const tokenText = tokens.map(({ digit, letter }) => letter + digit).join(" ");
  const answer = tokens.filter((token) => token.digit % 2 === 0)
    .sort((left, right) => right.digit - left.digit)
    .map(({ letter }) => letter.toLowerCase()).join(":");

  const [a, b, c, d, e] = shuffle([..."ABCDE"]);
  const claims = shuffle([
    `在 ${a}`, `在 ${b} 或 ${c}`, `不在 ${c}`, `在 ${d}`, `在 ${e} 或 ${a}`,
  ]);
  // In [a,b,c,d,e] order the number of true claims is [3,2,1,2,2].
  const initial = 2 + random(8);
  const values = shuffle([2, 3, 5, 6, 8, 9]);
  let total = initial;
  for (const value of values) {
    total = value % 2 === 0 ? (total + value) % 23 : (2 * total - value + 23) % 23;
  }

  return [
    {
      kind: "constraint",
      prompt: `请独立作答，禁止调用工具。给定 ${tokenText}。保留末位为偶数的项，按数字从大到小排列，只取各项的字母并转成小写，用英文冒号连接。只输出结果，不加空格、引号或解释。`,
      expected: answer,
    },
    {
      kind: "logic",
      prompt: `请独立作答，禁止调用工具。A、B、C、D、E 五个盒子中恰有一个藏了球。关于球的位置，有五句话，恰好一句为真。五句话分别是「${claims.join("」「")}」。球在哪个盒子？只输出一个大写字母。`,
      expected: c,
    },
    {
      kind: "code",
      prompt: [
        "请独立阅读下面的 Python 3 代码，禁止运行代码或调用工具。只输出最后打印的整数。",
        `s = ${initial}`,
        `for n in [${values.join(", ")}]:`,
        "    if n % 2 == 0:",
        "        s = (s + n) % 23",
        "    else:",
        "        s = (2 * s - n) % 23",
        "print(s)",
      ].join("\n"),
      expected: String(total),
    },
  ];
}

export function grade(exercise: Exercise, reply: Pick<SubmitInput, "status" | "text">): AbilityResult {
  const { kind, expected } = exercise;
  if (reply.status !== "answer") return { kind, status: reply.status };
  const answer = reply.text.trim();
  if (!answer || (kind === "logic" && !/^[A-E]$/.test(answer)) ||
    (kind === "code" && !/^-?\d+$/.test(answer))) {
    return { kind, status: "invalid" };
  }
  // Format is part of the constraint exercise, including case and separators.
  return { kind, status: answer === expected ? "correct" : "wrong" };
}

export interface Baseline {
  rounds: number;
  total: number;
  dropped: boolean;
}

export function groupKey(route: Route, channel: string, version = SUITE): string | null {
  if (!channel.trim() || !canCompare(route)) return null;
  const key = [
    "manual", route.host, route.provider, channel, route.model,
    route.effort, route.tier, route.mode, version,
  ];
  // Preserve existing complete keys. Never pool an unknown value with a known one.
  if (!route.runtimeModel || !route.runtimeEffort || !route.effort) {
    key.push(route.runtimeModel, route.runtimeEffort);
  }
  return JSON.stringify(key);
}

export function evaluate(
  seed: number,
  results: AbilityResult[],
  previous: Baseline | undefined,
  comparable: boolean,
): { ability: Ability; next: Baseline } {
  const next = { rounds: 0, total: 0, ...previous, dropped: false };
  const correct = results.filter((r) => r.status === "correct").length;
  const valid = correct + results.filter((r) => r.status === "wrong").length;
  const notes: string[] = [];
  let trend: Ability["trend"];

  if (!comparable || valid !== 3) {
    trend = "incomparable";
    if (!comparable) notes.push("缺少已确认的同渠道配置，或配置发生变化。本轮不加入基线。");
    if (valid !== 3) notes.push("只用三题均有效的轮次比较。异常样本不计为答错。");
  } else if (next.rounds < BASELINE_ROUNDS) {
    next.rounds++;
    next.total += correct;
    trend = "insufficient";
    notes.push(`同配置基线已采集 ${next.rounds} / ${BASELINE_ROUNDS} 轮，后续完整轮次用于比较。`);
  } else {
    next.dropped = next.total / next.rounds - correct >= DROP;
    trend = !next.dropped ? "stable" : previous?.dropped ? "decline" : "retest";
    notes.push("手动样本采用初始阈值。连续两轮比基线均值少答对至少一题时提示疑似退化。");
  }
  return {
    next,
    ability: {
      seed, version: SUITE, correct, valid, results, trend, notes,
      baselineRounds: next.rounds,
      baseline: next.rounds === BASELINE_ROUNDS ? next.total / next.rounds : null,
    },
  };
}
