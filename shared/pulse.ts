import { defineRpc, type RpcInput } from "@getpaseo/plugin";
import { z } from "zod";

const id = z.string().min(1).max(160).regex(/^[\w.-]+$/);
const channel = z.string().trim().max(24).regex(/^[a-zA-Z0-9_\-\u4e00-\u9fff]*$/, "请填写简短渠道代号");
const count = z.number().int().min(0).max(3);
const notes = z.array(z.string());
const engineInfoSchema = z.object({
  cliVersion: z.string(),
  sdkVersion: z.string(),
  referenceSha256: z.string(),
  models: z.number().int().nonnegative(),
});
export type EngineInfo = z.infer<typeof engineInfoSchema>;

const installVersions = engineInfoSchema.pick({ cliVersion: true, sdkVersion: true });
const engineStatusSchema = z.object({
  active: engineInfoSchema.nullable(),
  install: installVersions.optional(),
  state: z.enum(["checking", "ready", "fallback", "unavailable"]),
  checkedAt: z.number().nullable(),
  message: z.string(),
});
export type EngineStatus = z.infer<typeof engineStatusSchema>;

const routeSchema = z.object({
  host: z.string(),
  provider: z.string(),
  model: z.string().nullable(),
  effort: z.string().nullable(),
  tier: z.string().nullable(),
  mode: z.string().nullable(),
  runtimeModel: z.string().nullable(),
  runtimeEffort: z.string().nullable(),
  warnings: notes,
});
export type Route = z.infer<typeof routeSchema>;

const exclusions = ["tool", "timeout", "rate_limit", "invalid"] as const;
const abilityKinds = ["constraint", "logic", "code"] as const;
const questionSchema = z.object({
  id,
  kind: z.enum(["fingerprint", ...abilityKinds]),
  prompt: z.string(),
});
export type Question = z.infer<typeof questionSchema>;

const activeSchema = z.object({
  id,
  automatic: z.boolean().optional(),
  startedAt: z.number(),
  expiresAt: z.number(),
  done: z.number().int().nonnegative(),
  total: z.number().int().min(3).max(6),
  channel,
  route: routeSchema,
  fingerprint: z.boolean(),
  ability: z.boolean(),
  engine: engineInfoSchema.nullable(),
  question: questionSchema,
});
export type Active = z.infer<typeof activeSchema>;

const fingerprintSchema = z.object({
  decision: z.enum(["scored", "partial", "unscorable", "not_model", "unavailable"]),
  builtAt: z.string().nullable(),
  engine: engineInfoSchema.nullable().optional(),
  top: z.array(z.object({ model: z.string(), name: z.string() })).max(3),
  target: z.string().nullable(),
  rank: z.number().int().positive().nullable(),
  valid: count,
  confidence: z.number().min(0).max(1).nullable(),
  notes,
});
export type Fingerprint = z.infer<typeof fingerprintSchema>;

const abilitySchema = z.object({
  version: z.string(),
  seed: z.number().int(),
  valid: count,
  correct: count,
  results: z.array(z.object({
    kind: z.enum(abilityKinds),
    status: z.enum(["correct", "wrong", ...exclusions]),
  })).length(3),
  trend: z.enum(["insufficient", "stable", "retest", "decline", "incomparable"]),
  baselineRounds: count,
  baseline: z.number().min(0).max(3).nullable(),
  notes,
});
export type Ability = z.infer<typeof abilitySchema>;
export type AbilityResult = Ability["results"][number];

export const summarySchema = z.object({
  id,
  automatic: z.boolean().optional(),
  finishedAt: z.number(),
  route: routeSchema,
  channel,
  fingerprint: fingerprintSchema.nullable(),
  ability: abilitySchema.nullable(),
  notes,
});
export type Summary = z.infer<typeof summarySchema>;

const snapshotSchema = z.object({
  route: routeSchema,
  engine: engineStatusSchema,
  active: activeSchema.nullable(),
  history: z.array(summarySchema),
});
export type Snapshot = z.infer<typeof snapshotSchema>;

const agent = z.object({ agentId: id });
export const snapshotRpc = defineRpc({
  name: "pulse.snapshot",
  input: agent,
  output: snapshotSchema,
});
export const installRpc = defineRpc({
  name: "pulse.install",
  input: agent.extend({ ...installVersions.shape, confirmed: z.literal(true) }).strict(),
  output: snapshotSchema,
});
export const autoRpc = defineRpc({
  name: "pulse.auto",
  input: agent.strict(),
  output: snapshotSchema,
});
export const startRpc = defineRpc({
  name: "pulse.start",
  input: agent.extend({
    fingerprint: z.boolean(),
    ability: z.boolean(),
    channel,
  }).refine((input) => input.fingerprint || input.ability, "请至少选择一种检测"),
  output: snapshotSchema,
});
const run = agent.extend({ runId: id });
export const cancelRpc = defineRpc({
  name: "pulse.cancel",
  input: run,
  output: snapshotSchema,
});
export const submitRpc = defineRpc({
  name: "pulse.submit",
  input: run.extend({
    questionId: id,
    status: z.enum(["answer", ...exclusions]),
    text: z.string().max(16_000),
  }).refine((input) => input.status !== "answer" || input.text.trim().length > 0, "请粘贴回答或标记异常"),
  output: snapshotSchema,
});

export type InstallInput = RpcInput<typeof installRpc>;
export type StartInput = RpcInput<typeof startRpc>;
export type SubmitInput = RpcInput<typeof submitRpc>;
export type CancelInput = RpcInput<typeof cancelRpc>;
