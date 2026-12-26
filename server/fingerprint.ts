import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { EngineInfo, Fingerprint, Route, SubmitInput } from "../shared/pulse";
import { runCli, runSdk } from "./cli";

export type Challenge = { id: string; prompt: string; expected_count: number };
export type Reply = Pick<SubmitInput, "status" | "text">;
export type FingerprintSample = Reply & { expected_count: number };

type Output = { text: string; expected_count: number };
type Answer = Output & { label: string };
type Bank = Pick<EngineInfo, "referenceSha256" | "models">;

// RPC replies are bounded at 16,000 characters. Even one-digit values need separators.
const MAX_TEXT = 16_000;
const MAX_COUNT = Math.ceil(MAX_TEXT / 2);
const challengesSchema = z.array(z.object({
  id: z.string().max(160).regex(/^[\w.-]+$/),
  expected_count: z.int().positive().max(MAX_COUNT),
  prompt: z.string().min(1).max(MAX_TEXT),
})).length(3);
const probability = z.number().min(0).max(1).nullable();
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const analysisSchema = z.object({
  decision: z.enum(["scored", "partial", "unscorable", "not_model"]).optional(),
  prediction: z.string(),
  used_outputs: z.int().min(0).max(3),
  results: z.array(z.object({
    model: z.string().max(160).regex(/^[\w.+@:/-]+$/),
    display_name: z.string().min(1).max(160).regex(/^[^\p{C}]+$/u),
    score: z.number(),
    probability,
  })),
  probability,
  probability_status: z.enum(["reference_calibrated", "unavailable"]),
  probability_scope: z.string().nullish(),
  calibration: z.object({
    method: z.string().min(1), run: z.string().min(1),
    tau: z.number().positive(), sha256: sha256.nullable(),
  }).nullish(),
  diagnostics: z.array(z.object({
    raw_out_of_range_count: z.int().nonnegative().optional(),
  })).max(3).optional(),
  sequence: z.object({ model_like: z.boolean() }).nullish(),
});
const reportSchema = z.object({
  schema: z.literal("fpd-detection-v1"),
  bank: z.object({ reference_sha256: sha256, models: z.int().positive() }),
  requested_rounds: z.literal(1),
  completed_rounds: z.literal(1),
  cancelled: z.literal(false),
  scored_rounds: z.union([z.literal(0), z.literal(1)]),
  analysis: analysisSchema.nullish(),
  rounds: z.array(z.object({
    index: z.literal(1),
    error: z.string().nullish(),
    analysis: analysisSchema.nullish(),
    samples: z.array(z.object({
      expectedCount: z.int().positive(),
      count: z.int().nonnegative().max(MAX_TEXT),
      text: z.string().max(MAX_TEXT * 2).optional(),
      state: z.enum(["failed", "complete", "truncated"]),
    })).min(1).max(3),
  })).length(1),
});
type CliSample = z.infer<typeof reportSchema>["rounds"][number]["samples"][number];

function verify(ok: unknown): asserts ok {
  if (!ok) throw new Error("本地指纹引擎返回的数据与离线协议不符。");
}

export async function generateChallenges(directory: string, signal: AbortSignal): Promise<Challenge[]> {
  const parsed = challengesSchema.safeParse(await runSdk(directory, signal));
  verify(parsed.success);
  const challenges = parsed.data;
  verify(new Set(challenges.map((item) => item.id)).size === 3);
  const prompts = challenges.map(({ prompt }) => prompt.trim());
  verify(prompts.every(Boolean) && new Set(prompts).size === 3);
  return challenges;
}

async function analyze(directory: string, signal: AbortSignal, outputs: Output[]) {
  const { code, json } = await runCli(directory, signal,
    outputs.map(({ text, expected_count }) => ({ text, expected_count })));
  const parsed = reportSchema.safeParse(json);
  verify(parsed.success);
  const report = parsed.data;
  const bank = { referenceSha256: report.bank.reference_sha256, models: report.bank.models };
  const [{ samples, analysis, error }] = report.rounds;
  verify(isDeepStrictEqual(report.analysis, analysis));
  verify(samples.length === outputs.length);
  for (const [index, sample] of samples.entries()) {
    verify(sample.expectedCount === outputs[index].expected_count);
    verify(sample.state === "failed" || sample.count > 0);
  }
  // Acceptance thresholds belong to this release of fpd. A rejected sample can
  // have any number of parsed values, including the full requested count.
  const valid = samples.filter((sample) => sample.state !== "failed").length;
  const common = { bank, valid, samples };
  if (!analysis) {
    verify(code === 1 && report.scored_rounds === 0 && valid === 0);
    return { ...common, decision: "unscorable" as const, results: [], confidence: null };
  }

  const { results, probability, probability_status } = analysis;
  verify(analysis.used_outputs === valid);
  // A full v1 ranking omits decision. The checks below still require three valid samples.
  const decision = analysis.decision ?? "scored";
  if (decision === "not_model" || decision === "unscorable") {
    verify(code === 1 && report.scored_rounds === 0 && results.length === 0 &&
      !analysis.prediction && probability === null && probability_status === "unavailable");
    if (decision === "not_model") verify(valid > 0 && analysis.sequence?.model_like === false);
    else verify(valid < 3);
    return { ...common, decision, results, confidence: null };
  }

  verify(code === 0 && report.scored_rounds === 1 && !error && analysis.sequence?.model_like);
  verify(valid > 0 && (decision === "scored") === (valid === 3));
  verify(results.length === bank.models && new Set(results.map((r) => r.model)).size === bank.models);
  verify(results.every((r, i) => !i || r.score <= results[i - 1].score));
  verify(analysis.prediction === results[0].model && probability === results[0].probability);
  if (decision === "partial" || probability_status === "unavailable") {
    verify(probability === null && probability_status === "unavailable");
  }
  const calibrated = decision === "scored" && probability_status === "reference_calibrated" &&
    analysis.probability_scope === "reference-closed-set" && analysis.calibration &&
    !analysis.diagnostics?.some((item) => item.raw_out_of_range_count);
  return { ...common, decision, results, confidence: calibrated ? probability : null };
}

// Pick between two seeded draws to favor larger jumps between consecutive values.
function syntheticAnswers(challenges: Challenge[]): Output[] {
  return challenges.map(({ expected_count }, index) => {
    let seed = 0x4d50554c + index;
    function draw() {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return 1 + (seed >>> 24);
    }
    let previous = draw();
    const numbers = Array.from({ length: expected_count }, () => {
      const a = draw();
      const b = draw();
      previous = Math.abs(a - previous) > Math.abs(b - previous) ? a : b;
      return previous;
    });
    return { text: numbers.join(" "), expected_count };
  });
}

export async function selfTest(directory: string, signal: AbortSignal): Promise<Bank> {
  const challenges = await generateChallenges(directory, signal);
  const full = await analyze(directory, signal, syntheticAnswers(challenges));
  verify(full.decision === "scored");
  const negative = await analyze(directory, signal, [{
    expected_count: challenges[0].expected_count, text: "No answer",
  }]);
  verify(negative.decision === "unscorable" && negative.valid === 0 && isDeepStrictEqual(negative.bank, full.bank));
  return full.bank;
}

const skipped = {
  tool: "使用了工具",
  invalid: "回答无效",
  rate_limit: "遭遇限流",
  timeout: "等待超时",
};

function targetName({ provider, model }: Route): string | null {
  if (provider === "codex" && model?.startsWith("codex/")) {
    return model.slice("codex/".length) || null;
  }
  return model;
}

function independentAnswers(answers: Answer[], samples: CliSample[], notes: string[]) {
  const seen = new Set<string>();
  return answers.filter(({ text, label }, index) => {
    const sample = samples[index];
    if (sample.state === "failed") return true;
    // Check both the submitted sequence and any capped sequence returned by fpd.
    const versions = sample.text && sample.text !== text ? [text, sample.text] : [text];
    const signatures = versions.map((version) => version.match(/\d+/g)
      ?.map((value) => value.replace(/^0+(?=\d)/, "")).join(",") ?? "");
    if (signatures.some((signature) => seen.has(signature))) {
      notes.push(`${label}与前题重复，已剔除。`);
      return false;
    }
    for (const signature of signatures) if (signature) seen.add(signature);
    return true;
  });
}

function completeAnswer(answer: Answer, sample: CliSample, notes: string[]) {
  const { label, text } = answer;
  const { count, expectedCount, state } = sample;
  const counts = `${count} / ${expectedCount}`;
  if (state === "failed") notes.push(`${label}未通过样本检查（${counts}），已剔除。`);
  else if (state === "truncated") notes.push(`${label}已截断（${counts}）。`);
  else if (count !== expectedCount) notes.push(`${label}解析到 ${counts} 个数字，回答不完整。`);
  else if (text.match(/\d+/g)?.length !== count) notes.push(`${label}包含额外或异常数字。`);
  else return true;
  return false;
}

export async function fingerprintResult(
  directory: string, info: EngineInfo, route: Route, samples: FingerprintSample[], signal: AbortSignal,
): Promise<Fingerprint> {
  signal.throwIfAborted();
  const target = targetName(route);
  const notes: string[] = [];
  const empty: Fingerprint = {
    target, decision: "unscorable", builtAt: null, engine: info,
    top: [], rank: null, valid: 0, confidence: null, notes,
  };
  const answers: Answer[] = [];
  for (const [index, sample] of samples.entries()) {
    const label = `第 ${index + 1} 题`;
    if (sample.status !== "answer") {
      notes.push(`${label}${skipped[sample.status]}，已剔除。`);
    } else if (!Number.isSafeInteger(sample.expected_count) || sample.expected_count < 1 || sample.expected_count > MAX_COUNT ||
      !sample.text.trim() || sample.text.length > MAX_TEXT) {
      notes.push(`${label}回答无效，已剔除。`);
    } else {
      answers.push({ text: sample.text, expected_count: sample.expected_count, label });
    }
  }
  if (!answers.length || samples.length > 3) {
    notes.push("请按原题独立作答后复测。");
    return empty;
  }

  let report = await analyze(directory, signal, answers);
  verify(report.bank.referenceSha256 === info.referenceSha256 && report.bank.models === info.models);
  const unique = independentAnswers(answers, report.samples, notes);
  if (unique.length !== answers.length) {
    const rescored = await analyze(directory, signal, unique);
    verify(isDeepStrictEqual(report.bank, rescored.bank));
    report = rescored;
  }
  const { decision, valid, results, confidence } = report;
  const complete = unique.map((answer, i) => completeAnswer(answer, report.samples[i], notes));
  const full = decision === "scored" && complete.every(Boolean);
  if (decision === "not_model") notes.push("序列形态与库内模型回答差异较大，请确认模型独立作答后复测。");
  if (decision === "unscorable") notes.push("样本不足以评分，请按原题重新采样。");
  if (decision === "partial" || (decision === "scored" && !full)) {
    notes.push("样本不完整，排名仅供参考，请补齐后复测。");
  }
  if (full && confidence === null) notes.push("本轮样本或校准信息不足以提供库内置信度。");
  const position = results.findIndex((result) => result.model === target);
  const rank = position < 0 ? null : position + 1;
  if (!target) notes.push("请求模型未知，无法对齐目标。");
  else if (results.length && !rank) notes.push("参考库中未找到精确匹配的目标 ID。");
  else if (full && rank && rank > 1) notes.push("本轮首选与目标不同，请在相同配置下独立复测。");
  return {
    ...empty, decision, valid, rank, confidence: full ? confidence : null,
    top: results.slice(0, 3).map(({ model, display_name }) => ({ model, name: display_name })),
  };
}
