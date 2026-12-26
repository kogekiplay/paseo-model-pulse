import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { isDeepStrictEqual } from "node:util";
import type {
  AbilityResult, CancelInput, Fingerprint, InstallInput, Question, Route, Snapshot, StartInput, SubmitInput, Summary,
} from "../shared/pulse";
import { exercises, grade, type Exercise } from "./ability";
import { EngineManager, type EngineLease, type Engines } from "./engine";
import type { FingerprintSample, Reply } from "./fingerprint";
import { HistoryStore } from "./history";
import { canCompare, readRoute, sourceHost } from "./route";
import { PaseoSampler } from "./sampler";

type Task = (Question & { kind: "fingerprint"; expected_count: number }) | (Exercise & { id: string });
type Sampler = Pick<PaseoSampler, "sample" | "recover" | "close">;
type Sample = Awaited<ReturnType<Sampler["sample"]>>;
interface Round {
  id: string;
  input: StartInput;
  route: Route;
  configurationChanged: boolean;
  automatic?: { context: PluginHandlerContext; notes: string[] };
  startedAt: number;
  expiresAt: number;
  expiry: NodeJS.Timeout;
  abort: AbortController;
  lease: EngineLease | null;
  seed: number;
  tasks: Task[];
  samples: FingerprintSample[];
  grades: AbilityResult[];
  scored?: { samples: FingerprintSample[]; result: Fingerprint };
  finishing: boolean;
}

const LIFETIME = 30 * 60_000;
const MAX_AUTOMATIC = 2;
const IN_PROGRESS = "当前 Agent 已有一轮检测，请继续或取消。";
const EXPIRED = "本轮已取消、超时或结束，请刷新检测面板。";
const excluded = {
  tool: "检测到工具调用或权限请求。",
  timeout: "等待回答超时。",
  rate_limit: "提供方限流。",
  invalid: "未取得有效回答。",
};
// Only reviewed, literal sampler diagnostics can enter history. Never include
// an arbitrary SDK error or reply, even if it starts with a known message.
const samplerNotes = new Set([
  "源模型或推理档缺失或冲突，无法安全复现。",
  "当前提供方未公开可安全限制的采样模式。",
  "无法读取源会话所属的工作区或项目，请在已有项目中检测或改用手动采样。",
  "无法在源项目中创建独立的后台工作区，请改用手动采样。",
  "无法确认采样工作区的归属、隔离状态或空目录。",
  "无法创建或核验受限采样会话，请检查提供方支持的模式和配置。",
  "采样主机与源会话不一致。",
  "无法确认后台采样会话的归属。",
  "无法确认后台采样的受限模式或只读配置。",
  "后台采样会话未就绪或仍有其他任务。",
  "采样提供方或模型与源会话不一致。",
  "采样推理档与源会话不一致。",
  "采样服务等级与源会话不一致。",
  "运行时提供方或模型与源会话不一致。",
  "运行时受限模式已改变。",
  "运行时推理档与源会话不一致。",
  "采样期间提供方发生变化。",
  "采样触发工具或权限请求。",
  "采样触发了权限请求。",
  "采样过程中出现工具调用。",
  "采样过程中出现权限请求。",
  "采样需要权限。",
  "采样会话中出现额外上下文。",
  "采样题目被修改或出现其他消息。",
  "采样回复缺少对应的题目。",
  "读取采样记录失败。",
  "无法核验完整的单轮采样记录。",
  "采样记录中的提供方不一致。",
  "无法持续核验采样事件。",
  "采样记录已改变或连接中断。",
  "模型服务返回错误。",
  "模型服务返回警告或错误。",
  "模型服务限流或额度不足。",
  "模型执行失败。",
  "模型执行被中断。",
  "模型答题超时。",
  "模型回复为空或超过长度限制。",
  "后台采样超时。",
  "后台采样已取消。",
  "后台采样会话出错。",
  "后台采样会话清理失败，已保留恢复记录。",
]);

function currentTask(round: Round) {
  return round.tasks[round.samples.length + round.grades.length];
}

function engineFailure(error: unknown): string {
  // Keep stderr, paths and any echoed samples out of RPC errors and history.
  const message = error instanceof Error ? error.message : "";
  if (/超时|timeout/i.test(message)) return "本地指纹引擎运行超时。";
  if (/协议|protocol|JSON/i.test(message)) return "本地指纹引擎返回协议异常。";
  return "本地指纹引擎运行失败。";
}

function unavailable(run: Round, reason: string): Fingerprint {
  return {
    decision: "unavailable", builtAt: null, engine: run.lease?.info ?? null,
    top: [], target: null, rank: null, valid: 0, confidence: null, notes: [reason],
  };
}

async function score(run: Round, samples: FingerprintSample[]): Promise<Fingerprint | null> {
  const { lease } = run;
  if (!lease) return null;
  // A failed history write can be retried with the same samples after a rollback.
  if (run.scored && isDeepStrictEqual(run.scored.samples, samples)) return run.scored.result;
  let result: Fingerprint;
  try {
    const fingerprint = await lease.score(run.route, samples, run.abort.signal);
    result = { ...fingerprint, engine: lease.info };
  } catch (error) {
    if (run.abort.signal.aborted) throw new Error(EXPIRED);
    result = unavailable(run, engineFailure(error));
  }
  run.scored = { samples, result };
  return result;
}

export class PulseService {
  private readonly runs = new Map<string, Round>();
  private readonly history: HistoryStore;
  private readonly starting = new Map<string, Promise<Snapshot>>();
  private readonly jobs = new Map<string, Promise<void>>();
  private readonly unsaved: { agentId: string; summary: Summary }[] = [];
  private recovery?: Promise<boolean>;
  private closing?: Promise<void>;
  private confirmingInstall = false;

  constructor(
    directory: string,
    private readonly engines: Engines = new EngineManager(directory),
    private readonly sampler: Sampler = new PaseoSampler(directory),
  ) {
    this.history = new HistoryStore(directory);
  }

  private remove(run: Round) {
    if (!this.runs.delete(run.id)) return;
    clearTimeout(run.expiry);
    run.abort.abort();
    run.lease?.release();
  }

  recover(paseo: PluginHandlerContext["paseo"]): Promise<boolean> {
    if (this.closing) return Promise.resolve(false);
    this.recovery ??= this.sampler.recover(paseo).then(() => true, () => {
      this.recovery = undefined;
      return false;
    });
    return this.recovery;
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    for (const run of this.runs.values()) this.remove(run);
    this.closing = Promise.allSettled([
      ...this.jobs.values(), this.recovery, this.engines.close(), this.sampler.close(),
    ]).then(() => undefined);
    return this.closing;
  }

  private expire(run: Round) {
    if (!this.runs.has(run.id)) return;
    if (run.automatic) this.complete(run, unavailable(run, "自动检测超时，已停止采样。"));
    else this.remove(run);
  }

  private isLive(run: Round): boolean {
    if (run.expiresAt <= Date.now()) this.expire(run);
    return !run.abort.signal.aborted;
  }

  private find(agentId: string, host: string): Round | undefined {
    for (const run of this.runs.values()) {
      if (!this.isLive(run)) continue;
      if (run.input.agentId === agentId && run.route.host === host) return run;
    }
  }

  private active(agentId: string, route: Route, runId?: string): Round | undefined {
    const run = this.find(agentId, route.host);
    if (!run || (runId !== undefined && run.id !== runId)) return;
    if (!isDeepStrictEqual(run.route, route)) run.configurationChanged = true;
    return run;
  }

  snapshot(agentId: string, route: Route): Snapshot {
    const run = this.active(agentId, route);
    const history = this.history.list(route.host, agentId);
    for (const item of this.unsaved) {
      if (item.agentId === agentId && item.summary.route.host === route.host) history.push(item.summary);
    }
    if (this.unsaved.length) history.sort((a, b) => b.finishedAt - a.finishedAt).splice(12);
    const engine = this.engines.status();
    if (!run || (!run.automatic && !run.tasks.length)) return { route, engine, history, active: null };
    const { id, kind, prompt } = run.automatic
      ? { id: run.id, kind: "fingerprint" as const, prompt: "" }
      : currentTask(run);
    return {
      route, engine, history,
      active: {
        id: run.id, route: run.route, channel: run.input.channel,
        ...(run.automatic && { automatic: true }),
        engine: run.lease?.info ?? null,
        fingerprint: run.input.fingerprint, ability: run.input.ability,
        startedAt: run.startedAt, expiresAt: run.expiresAt,
        total: run.automatic ? 3 : run.tasks.length, done: run.samples.length + run.grades.length,
        question: { id, kind, prompt },
      },
    };
  }

  async install(input: InstallInput, context: PluginHandlerContext): Promise<Snapshot> {
    // Reserve before refresh so a second, slower RPC cannot retry a failed download.
    const offer = this.engines.status().install;
    if (this.confirmingInstall) throw new Error("指纹引擎正在安装中。");
    if (this.closing || !this.engines.install || !offer || input.confirmed !== true ||
        input.cliVersion !== offer.cliVersion || input.sdkVersion !== offer.sdkVersion) {
      throw new Error("请求安装的指纹引擎版本已过期，请刷新后重试。");
    }
    this.confirmingInstall = true;
    try {
      const route = await readRoute(context, input.agentId);
      if (this.closing) throw new Error("指纹引擎安装已取消。");
      const snapshot = this.snapshot(input.agentId, route);
      this.engines.install(input);
      return { ...snapshot, engine: this.engines.status() };
    } finally {
      this.confirmingInstall = false;
    }
  }

  private reserve(input: StartInput, route: Route): Round {
    const { agentId } = input;
    if (this.closing) throw new Error(EXPIRED);
    if (!input.fingerprint && !input.ability) throw new Error("请至少选择一种检测。");
    if (this.active(agentId, route)) throw new Error(IN_PROGRESS);
    if (this.runs.size >= 16) throw new Error("本机进行中的检测过多，请稍后再试。");
    this.history.list(route.host, agentId);
    const seed = randomBytes(4).readUInt32LE();
    const tasks: Task[] = [];
    const startedAt = Date.now();
    const run: Round = {
      id: randomUUID(), input, route, seed, tasks, startedAt,
      abort: new AbortController(),
      lease: input.fingerprint ? this.engines.acquire() : null,
      expiresAt: startedAt + LIFETIME,
      expiry: setTimeout(() => this.expire(run), LIFETIME).unref(),
      samples: [], grades: [], finishing: false, configurationChanged: false,
    };
    // Reserve the session before the first await. Pending questions stay private.
    this.runs.set(run.id, run);
    return run;
  }

  private async prepare(run: Round) {
    if (run.lease) {
      const challenges = await run.lease.challenges(run.abort.signal);
      if (!this.isLive(run)) throw new Error(EXPIRED);
      if (challenges.length !== 3) throw new Error("指纹题目协议异常。");
      for (const challenge of challenges) run.tasks.push({ ...challenge, kind: "fingerprint" });
    }
    if (run.input.ability) {
      for (const exercise of exercises(run.seed)) run.tasks.push({ ...exercise, id: randomUUID() });
    }
  }

  async start(input: StartInput, route: Route): Promise<Snapshot> {
    const run = this.reserve(input, route);
    try {
      await this.prepare(run);
      return this.snapshot(input.agentId, route);
    } catch (error) {
      const message = run.abort.signal.aborted ? EXPIRED : engineFailure(error);
      this.remove(run);
      throw new Error(message);
    }
  }

  async auto(agentId: string, context: PluginHandlerContext): Promise<Snapshot> {
    if (this.closing) throw new Error(EXPIRED);
    const recovery = this.recover(context.paseo);
    const host = sourceHost(context.paseo.agents.ref(agentId), agentId);
    const existing = this.find(agentId, host);
    if (existing) {
      if (!existing.automatic && !existing.tasks.length) throw new Error(IN_PROGRESS);
      return this.snapshot(agentId, existing.route);
    }

    // Cancellation removes the visible round immediately. The sampler retains
    // its slot until it finishes cleaning up the hidden session.
    const key = JSON.stringify([host, agentId]);
    if (this.jobs.has(key)) throw new Error("正在清理上一轮采样会话，请稍后再试。");
    // Coalesce clicks even while the source configuration is still being fetched.
    const pending = this.starting.get(key);
    if (pending) return pending;
    const start = readRoute(context, agentId).then((route) => {
      if (route.host !== host || !route.model) throw new Error("无法锁定源主机和模型，请核对 Agent 配置。");
      if (this.jobs.size >= MAX_AUTOMATIC) throw new Error("本机已有两轮自动检测正在运行或清理，请稍后再试。");
      const run = this.reserve({ agentId, fingerprint: true, ability: false, channel: "Paseo" }, route);
      const notes = ["每题使用独立的新会话，结果仅反映本轮采样，无法验证源会话的模型身份。"];
      if (!canCompare(route) || route.warnings.length) {
        notes.push("源配置存在缺失或冲突，样本与源会话不可直接比较。");
      }
      run.automatic = { context, notes };
      const job = this.collect(run, recovery).finally(() => this.jobs.delete(key));
      this.jobs.set(key, job);
      return this.snapshot(agentId, route);
    });
    this.starting.set(key, start);
    try {
      return await start;
    } finally {
      this.starting.delete(key);
    }
  }

  private async verifySource(run: Round): Promise<boolean> {
    if (!run.automatic) return true;
    if (run.configurationChanged) return false;
    const { context, notes } = run.automatic;
    // The SDK's read-only refresh has no signal. A stalled refresh must not
    // keep a cancelled round in the worker pool until its RPC times out.
    const current = await Promise.race([
      readRoute(context, run.input.agentId),
      once(run.abort.signal, "abort").then(() => null),
    ]).catch(() => null);
    if (!this.isLive(run)) throw new Error(EXPIRED);
    if (!current || current.host !== run.route.host) {
      const message = "无法重新核对源 Agent 配置，样本不可比。";
      if (!notes.includes(message)) notes.push(message);
      return false;
    }
    if (!isDeepStrictEqual(current, run.route)) run.configurationChanged = true;
    return !run.configurationChanged;
  }

  private async collect(run: Round, recovery: Promise<boolean>) {
    if (!run.automatic) return;
    const { context, notes } = run.automatic;
    try {
      const recovered = await recovery;
      if (!this.isLive(run)) return;
      if (!recovered) {
        this.complete(run, unavailable(run, "上次采样会话清理失败，已停止本轮检测。"));
        return;
      }
      await this.prepare(run);
      for (const [index, task] of run.tasks.entries()) {
        if (!this.isLive(run)) return;
        if (!await this.verifySource(run)) break;
        run.abort.signal.throwIfAborted();
        let reply: Sample;
        try {
          reply = await this.sampler.sample(context.paseo, run.route, task.prompt, run.abort.signal, run.input.agentId);
        } catch {
          reply = { status: "invalid", text: "", stop: true, note: "后台采样会话出错。" };
        }
        if (!this.isLive(run)) return;
        if (reply.note && samplerNotes.has(reply.note)) {
          notes.push(`第 ${index + 1} 题${reply.note}`);
        } else if (reply.status !== "answer") {
          notes.push(`第 ${index + 1} 题${excluded[reply.status]}`);
        }
        await this.record(run, reply);
        if (reply.stop) break;
      }
      if (run.samples.length < run.tasks.length && this.isLive(run)) {
        notes.push("已停止采样，其余题目标为无效。");
        while (run.samples.length < run.tasks.length && this.isLive(run)) {
          await this.record(run, { status: "invalid", text: "" });
        }
      }
    } catch (error) {
      if (this.isLive(run)) this.complete(run, unavailable(run, engineFailure(error)));
    }
  }

  async cancelFrom(input: CancelInput, context: PluginHandlerContext): Promise<Snapshot> {
    const { agentId, runId } = input;
    void this.recover(context.paseo);
    const run = this.runs.get(runId);
    if (!run?.automatic) return this.cancel(input, await readRoute(context, agentId));
    // Check the daemon and agent address immediately, even if refresh is stuck.
    const host = sourceHost(context.paseo.agents.ref(agentId), agentId);
    if (run.route.host !== host) throw new Error(EXPIRED);
    return this.cancel(input);
  }

  cancel({ agentId, runId }: CancelInput, route?: Route): Snapshot {
    const run = this.runs.get(runId);
    if (!run || this.active(agentId, route ?? run.route, runId) !== run) throw new Error(EXPIRED);
    this.remove(run);
    return this.snapshot(agentId, route ?? run.route);
  }

  async submit(input: SubmitInput, route: Route): Promise<Snapshot> {
    const { agentId, runId, questionId } = input;
    const run = this.active(agentId, route, runId);
    if (!run) throw new Error(EXPIRED);
    if (run.automatic) throw new Error("自动检测由后台独立采样，不能手动提交。");
    if (!run.tasks.length) throw new Error("正在生成检测题目，请稍候。");
    if (run.finishing) throw new Error("本轮正在评分，请稍候。");
    const task = currentTask(run);
    if (task.id !== questionId) throw new Error("题目已更新，请刷新后再提交。");
    await this.record(run, input);
    return this.snapshot(agentId, route);
  }

  private async record(run: Round, input: Reply) {
    const task = currentTask(run);
    const { status } = input;
    const samples = [...run.samples];
    const grades = [...run.grades];
    if (task.kind === "fingerprint") {
      const text = status === "answer" ? input.text : "";
      samples.push({ expected_count: task.expected_count, status, text });
    } else {
      grades.push(grade(task, input));
    }
    const last = samples.length + grades.length === run.tasks.length;
    if (!last || run.automatic) {
      run.samples = samples;
      run.grades = grades;
    }
    if (!last) return;

    // Commit the final answer and baseline together. A failed write leaves the
    // last question available for retry. Recheck ownership after asynchronous I/O.
    run.finishing = true;
    try {
      const fingerprint = await score(run, samples);
      if (!this.isLive(run)) throw new Error(EXPIRED);
      if (run.automatic) await this.verifySource(run);
      this.complete(run, fingerprint, grades);
    } finally {
      run.finishing = false;
    }
  }

  private complete(run: Round, fingerprint: Fingerprint | null, grades: AbilityResult[] = []) {
    if (run.abort.signal.aborted) return;
    const { agentId, channel } = run.input;
    const notes = run.automatic?.notes ?? ["手动采样。渠道、独立上下文及工具使用由提交者确认，服务等级仅来自源配置。"];
    if (run.configurationChanged) notes.push("检测中源配置发生变化，样本不可比，请重测。");
    if (run.automatic && fingerprint?.decision === "unavailable") notes.push(...fingerprint.notes);
    const result = {
      id: run.id, channel, route: run.route, notes, finishedAt: Date.now(), fingerprint,
      ...(run.automatic && { automatic: true }),
    };
    try {
      this.history.append(agentId, result, grades.length
        ? { seed: run.seed, results: grades, configurationChanged: run.configurationChanged }
        : null);
    } catch (error) {
      if (!run.automatic) throw error;
      notes.unshift("本机历史写入失败。本轮结果仅暂存于内存，请检查目录权限和磁盘空间。");
      this.unsaved.unshift({ agentId, summary: { ...result, ability: null } });
      this.unsaved.splice(100);
    }
    this.remove(run);
  }
}
