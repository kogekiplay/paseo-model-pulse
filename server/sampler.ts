import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, realpath, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { z } from "zod";
import type { Route, SubmitInput } from "../shared/pulse";
import { routeFrom } from "./route";

type Paseo = PluginHandlerContext["paseo"];
type Agent = ReturnType<Paseo["agents"]["ref"]>;
type Workspace = ReturnType<Paseo["workspaces"]["ref"]>;
type Snapshot = NonNullable<ReturnType<Agent["current"]>>;
type Page = Awaited<ReturnType<Agent["timeline"]["refetch"]>>;
type Event = Parameters<Parameters<Agent["timeline"]["subscribe"]>[0]>[0]["event"];
type Sample = Pick<SubmitInput, "status" | "text"> & { note?: string; stop?: boolean };
type Owner = z.infer<typeof marker> & { id: string; file: string; cwd: string };
type Dispatch = { pending?: Promise<void> };

const LABEL = "model-pulse.sampler";
const TIMEOUT = 120_000;
const CLEANUP_TIMEOUT = 5_000;
const SEND_GRACE = 1_000;
const marker = z.strictObject({
  host: z.string().min(1),
  token: z.uuidv4(),
  // Older scratch markers predate explicit workspace placement.
  workspaceId: z.string().regex(/^wks_[a-f0-9]{16}$/).optional(),
  projectId: z.string().trim().min(1).optional(),
}).refine((record) => !!record.workspaceId === !!record.projectId);
const projectUnavailable = "无法读取源会话所属的工作区或项目，请在已有项目中检测或改用手动采样。";
const workspaceFailed = "无法在源项目中创建独立的后台工作区，请改用手动采样。";
const workspaceUnsafe = "无法确认采样工作区的归属、隔离状态或空目录。";
const restricted = ["read-only", "readonly", "read_only", "no-tools", "plan", "ask"];
const codexOptions = {
  sandbox_mode: "read-only",
  approval_policy: "never",
  web_search: "disabled",
};

class Exclusion extends Error {
  constructor(note: string, readonly status: Sample["status"] = "invalid") {
    super(note);
  }
}

function failure(error: unknown, fallback: string): Exclusion {
  if (error instanceof Exclusion) return error;
  // Never persist an SDK diagnostic, which can contain paths, prompts or credentials.
  const message = error instanceof Error ? error.message : String(error);
  if (/\b429\b|rate[ _-]?limit|too many requests|quota|usage limit|限流|额度|请求过多/i.test(message)) {
    return new Exclusion("模型服务限流或额度不足。", "rate_limit");
  }
  if (/timed?\s*out|超时/i.test(message)) return new Exclusion("后台采样超时。", "timeout");
  if (/permission|approval|tool[ _-]?call|权限|工具调用/i.test(message)) {
    return new Exclusion("采样触发工具或权限请求。", "tool");
  }
  return new Exclusion(fallback);
}

function wait<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    task.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

function owns(owner: Owner, agent: Agent, snapshot: Snapshot | null): snapshot is Snapshot {
  return agent.id === owner.id && agent.address.agentId === owner.id &&
    agent.address.serverId === owner.host && snapshot?.id === owner.id &&
    snapshot.background === true && !snapshot.internal && snapshot.cwd === owner.cwd &&
    (!owner.workspaceId || snapshot.workspaceId === owner.workspaceId) &&
    snapshot.labels[LABEL] === owner.token && !snapshot.labels["paseo.parent-agent-id"];
}

function sameModel(route: Route, model: string) {
  // The SDK splits provider/model only at the first slash. Keep the entire
  // configured model on create, tolerating a single Codex namespace on read.
  if (route.provider !== "codex") return model === route.model;
  return model.replace(/^codex\//, "") === route.model?.replace(/^codex\//, "");
}

function checkRuntime(route: Route, mode: string, runtime: Snapshot["runtimeInfo"]) {
  if (!runtime) return;
  if (runtime.provider !== route.provider || (runtime.model && !sameModel(route, runtime.model))) {
    throw new Exclusion("运行时提供方或模型与源会话不一致。");
  }
  if (runtime.modeId && runtime.modeId !== mode) throw new Exclusion("运行时受限模式已改变。");
  const effort = route.effort ?? route.runtimeEffort;
  if (runtime.thinkingOptionId && runtime.thinkingOptionId !== effort) {
    throw new Exclusion("运行时推理档与源会话不一致。");
  }
}

function checkSnapshot(owner: Owner, agent: Agent, snapshot: Snapshot | null, route: Route, mode: string) {
  if (!owns(owner, agent, snapshot) || snapshot.archivedAt) {
    throw new Exclusion("无法确认后台采样会话的归属。");
  }
  if (snapshot.pendingPermissions.length || snapshot.attentionReason === "permission") {
    throw new Exclusion("采样触发了权限请求。", "tool");
  }
  if (snapshot.lastError || snapshot.status === "error" || snapshot.attentionReason === "error") {
    throw failure(snapshot.lastError, "后台采样会话出错。");
  }
  if (snapshot.status !== "idle" || snapshot.activeTurn || snapshot.nextTurnPending ||
      snapshot.waitingOn || snapshot.backgroundWork?.count || snapshot.providerUnavailable) {
    throw new Exclusion("后台采样会话未就绪或仍有其他任务。");
  }
  const actual = routeFrom(route.host, snapshot);
  if (actual.provider !== route.provider || !actual.model || !sameModel(route, actual.model)) {
    throw new Exclusion("采样提供方或模型与源会话不一致。");
  }
  const features = snapshot.options?.features;
  const restrictedCodex = Object.entries(codexOptions).every(([key, value]) => snapshot.options?.[key] === value)
    && !!features && typeof features === "object" && "multi_agent_v2" in features && features.multi_agent_v2 === false;
  if (mode !== actual.mode || (actual.provider === "codex" && !restrictedCodex)) {
    throw new Exclusion("无法确认后台采样的受限模式或只读配置。");
  }
  const effort = route.effort ?? route.runtimeEffort;
  if (actual.effort !== effort || (snapshot.effectiveThinkingOptionId &&
      snapshot.effectiveThinkingOptionId !== effort)) {
    throw new Exclusion("采样推理档与源会话不一致。");
  }
  const legacy = snapshot.features?.find((item) => item.id === "service_tier")?.value;
  if (actual.tier !== route.tier || (legacy != null && legacy !== actual.tier)) {
    throw new Exclusion("采样服务等级与源会话不一致。");
  }
  checkRuntime(route, mode, snapshot.runtimeInfo);
}

function checkItem(item: Page["entries"][number]["item"]) {
  switch (item.type) {
    case "tool_call":
    case "todo":
      throw new Exclusion("采样过程中出现工具调用。", "tool");
    case "error":
      throw failure(item.message, "模型服务返回错误。");
    case "notification":
      if (item.level !== "info" || /rate[ _-]?limit|too many requests|限流|额度不足/i.test(item.message)) {
        throw failure(item.message, "模型服务返回警告或错误。");
      }
      break;
    case "provider_switch":
    case "compaction":
    case "plugin":
      throw new Exclusion("采样会话中出现额外上下文。");
  }
}

function checkEvent(event: Event, route: Route) {
  if ("provider" in event && event.provider !== route.provider) {
    throw new Exclusion("采样期间提供方发生变化。");
  }
  switch (event.type) {
    case "timeline":
      return checkItem(event.item);
    case "permission_requested":
    case "permission_resolved":
      throw new Exclusion("采样过程中出现权限请求。", "tool");
    case "attention_required":
      if (event.reason === "permission") throw new Exclusion("采样需要权限。", "tool");
      if (event.reason === "error") throw new Exclusion("后台采样会话出错。");
      break;
    case "turn_failed":
      throw failure([event.code, event.error, event.diagnostic].join(" "), "模型执行失败。");
    case "turn_canceled":
      throw failure(event.reason, "模型执行被中断。");
    case "error":
      throw failure(event.error, "无法持续核验采样事件。");
    case "replacement":
    case "rewind":
    case "subscription_restored":
      throw new Exclusion("采样记录已改变或连接中断。");
  }
}

function answer(page: Page, owner: Owner, route: Route, prompt: string): Sample {
  if (page.error) throw failure(page.error, "读取采样记录失败。");
  if (page.agentId !== owner.id || page.gap || page.reset || page.staleCursor ||
      page.hasOlder || page.hasNewer || page.retirements?.length) {
    throw new Exclusion("无法核验完整的单轮采样记录。");
  }
  let asked = false;
  let text = "";
  for (const { item, provider } of page.entries) {
    if (provider !== route.provider) throw new Exclusion("采样记录中的提供方不一致。");
    checkItem(item);
    if (item.type === "user_message") {
      if (asked || item.text.trim() !== prompt.trim() || item.images?.length) {
        throw new Exclusion("采样题目被修改或出现其他消息。");
      }
      asked = true;
    }
    if (item.type === "assistant_message") {
      if (!asked) throw new Exclusion("采样回复缺少对应的题目。");
      text = item.text;
    }
  }
  if (!text.trim() || text.length > 16_000) {
    return { status: "invalid", text: "", note: "模型回复为空或超过长度限制。" };
  }
  // A numeric fingerprint can itself contain 429. Only treat a textual
  // service diagnostic as a rate limit here.
  if (/^\s*(?:HTTP\s+429\b|(?:429\s+)?too many requests|rate[ _-]?limit|请求过多|服务限流|额度不足)/i.test(text)) {
    throw new Exclusion("模型服务限流或额度不足。", "rate_limit");
  }
  return { status: "answer", text };
}

async function ask(
  agent: Agent, owner: Owner, route: Route, mode: string, prompt: string, signal: AbortSignal,
  dispatch: Dispatch,
) {
  checkSnapshot(owner, agent, agent.current(), route, mode);
  const monitor = new AbortController();
  const active = AbortSignal.any([signal, monitor.signal]);
  const unsubscribe = agent.timeline.subscribe(({ agentId, event }) => {
    if (agentId !== owner.id) return;
    try {
      checkEvent(event, route);
    } catch (error) {
      monitor.abort(error);
    }
  });
  try {
    await wait(unsubscribe.ready, active);
    active.throwIfAborted();
    // An in-flight send can reopen an archived agent. The caller owns the
    // dispatch until the daemon has acknowledged or rejected it.
    dispatch.pending = agent.send(prompt, { messageId: randomUUID() });
    await wait(dispatch.pending, active);
    dispatch.pending = undefined;
    active.throwIfAborted();
    const result = await wait(agent.waitForFinish(TIMEOUT), active);
    if (result.status === "permission") throw new Exclusion("采样需要权限。", "tool");
    if (result.status === "timeout") throw new Exclusion("模型答题超时。", "timeout");
    if (result.status !== "idle" || result.error) {
      throw failure(result.error ?? result.final?.lastError, "模型执行失败。");
    }
    checkSnapshot(owner, agent, result.final, route, mode);
    // lastMessage alone loses earlier tool calls and permission events.
    const page = await wait(agent.timeline.refetch({ direction: "tail", limit: 64, wholeTurns: true }), active);
    active.throwIfAborted();
    if (page.agent) checkSnapshot(owner, agent, page.agent, route, mode);
    return answer(page, owner, route, prompt);
  } finally {
    unsubscribe();
  }
}

async function removeEmpty(cwd: string) {
  try {
    await rmdir(cwd);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Only remove empty scratch directories, even during startup recovery.
    if (code !== "ENOENT" && code !== "ENOTEMPTY") throw error;
  }
}

async function sourceProject(paseo: Paseo, host: string, sourceId: string, cwd: string, signal: AbortSignal) {
  if (!sourceId?.trim()) throw new Exclusion(projectUnavailable);
  const ref = paseo.agents.ref(sourceId);
  if (ref.address.serverId !== host || ref.address.agentId !== sourceId) throw new Exclusion(projectUnavailable);
  const source = (await wait(ref.refresh(), signal))?.agent;
  if (source?.id !== sourceId || !source.workspaceId?.trim() || source.background || source.internal ||
      source.archivedAt) throw new Exclusion(projectUnavailable);
  const workspace = paseo.workspaces.ref(source.workspaceId);
  const data = await wait(workspace.refresh(), signal);
  if (workspace.id !== source.workspaceId || data?.id !== source.workspaceId || !data.projectId?.trim() ||
      data.background || data.internal || data.archivingAt) throw new Exclusion(projectUnavailable);
  // TMPDIR can itself be inside a checkout. Fail before creating any files in it.
  const roots = new Set([source.cwd, data.workspaceDirectory, data.projectRootPath]);
  for (const root of roots) {
    if (!root) continue;
    const path = relative(await wait(realpath(root), signal), cwd);
    if (path !== ".." && !path.startsWith(".." + sep) && !isAbsolute(path)) {
      throw new Exclusion(workspaceUnsafe);
    }
  }
  return data.projectId;
}

function ownsWorkspace(owner: Owner, workspaceId: string, data: NonNullable<ReturnType<Workspace["current"]>>) {
  return data.id === workspaceId && data.background === true && data.workspaceKind === "directory" &&
    data.workspaceDirectory === owner.cwd &&
    !data.internal && !data.parentWorkspaceId && !data.archivingAt && !data.pinnedAt &&
    (!owner.workspaceId || (workspaceId === owner.workspaceId && data.projectId === owner.projectId &&
      data.metadata?.[LABEL] === owner.token));
}

async function isEmpty(paseo: Paseo, owner: Owner, workspace: Workspace, signal: AbortSignal, beforeCreate = false) {
  const workspaceId = workspace.id;
  // Archiving a workspace also stops its other sessions and terminals.
  const [members, terminals] = await wait(Promise.all([
    paseo.agents.list({
      filter: { workspaceId, includeBackground: true, includeArchived: true },
      page: { limit: 2 },
    }),
    workspace.terminals.list(),
  ]), signal);
  const shared = members.entries.some(({ agent }) => beforeCreate || agent.id !== owner.id ||
    agent.workspaceId !== workspaceId || agent.labels[LABEL] !== owner.token || !agent.archivedAt ||
    !agent.background || agent.internal || agent.labels["paseo.parent-agent-id"]);
  if (members.pageInfo.hasMore || shared || terminals.entries.length) return false;
  try {
    return await realpath(owner.cwd) === owner.cwd && (await readdir(owner.cwd)).length === 0;
  } catch (error) {
    // The system may already have reclaimed a previous process's temporary directory.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function cleanup(paseo: Paseo, owner: Owner, agent: Agent, source: "current" | "recover" | "sent") {
  const signal = AbortSignal.timeout(CLEANUP_TIMEOUT);
  const snapshot = source === "current" ? agent.current() : (await wait(agent.refresh(), signal))?.agent;
  if (snapshot && !owns(owner, agent, snapshot)) return;
  if (!snapshot && source !== "recover") throw new Error("无法核对采样会话。");
  const workspaceId = owner.workspaceId ?? snapshot?.workspaceId;
  const workspace = workspaceId ? paseo.workspaces.ref(workspaceId) : null;
  const data = workspace && await wait(workspace.refresh(), signal);
  if (workspace && workspace.id !== workspaceId) return;
  if (workspace && data && !ownsWorkspace(owner, workspace.id, data)) return;
  if (snapshot && !snapshot.archivedAt) {
    if (owner.workspaceId && !data) return;
    await wait(agent.archive(), signal);
  }
  if (data && workspace) {
    if (!await isEmpty(paseo, owner, workspace, signal)) return;
    signal.throwIfAborted();
    const result = await wait(workspace.archive(), signal);
    if (result.workspaceId !== workspaceId || result.warnings?.length || result.error || !result.archivedAt) {
      throw new Error("工作区归档被阻止。");
    }
  }
  await removeEmpty(owner.cwd);
  await unlink(owner.file);
}

export class PaseoSampler {
  private readonly records: string;
  private readonly shutdown = new AbortController();
  private readonly jobs = new Set<Promise<Sample>>();
  private readonly lateCleanups = new Set<Promise<void>>();
  private recovery?: Promise<void>;

  constructor(directory: string) {
    this.records = join(directory, "samplers");
  }

  async recover(paseo: Paseo): Promise<void> {
    this.recovery ??= this.restore(paseo).catch((error) => {
      this.recovery = undefined;
      throw error;
    });
    return this.recovery;
  }

  private async restore(paseo: Paseo) {
    await mkdir(this.records, { recursive: true, mode: 0o700 });
    const files = await readdir(this.records, { withFileTypes: true });
    for (const entry of files) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const id = entry.name.slice(0, -5);
      if (!z.uuidv4().safeParse(id).success) continue;
      const file = join(this.records, entry.name);
      const raw = await readFile(file, "utf8");
      let record: unknown;
      try {
        record = JSON.parse(raw);
      } catch {
        continue;
      }
      const parsed = marker.safeParse(record);
      if (!parsed.success) continue;
      const agent = paseo.agents.ref(id);
      if (agent.address.serverId !== parsed.data.host || agent.address.agentId !== id) continue;
      const cwd = join(await realpath(tmpdir()), "model-pulse-" + parsed.data.token);
      await cleanup(paseo, { id, ...parsed.data, file, cwd }, agent, "recover");
    }
  }

  async sample(paseo: Paseo, route: Route, prompt: string, signal: AbortSignal, sourceId: string): Promise<Sample> {
    const job = this.collect(paseo, route, prompt, signal, sourceId);
    this.jobs.add(job);
    try {
      return await job;
    } finally {
      this.jobs.delete(job);
    }
  }

  private trackCleanup(pending: Promise<void>) {
    const task = pending.catch(() => {
      // A subsequent startup can recover the marker if the host disconnected.
    }).finally(() => this.lateCleanups.delete(task));
    this.lateCleanups.add(task);
  }

  private async collect(paseo: Paseo, route: Route, prompt: string, signal: AbortSignal, sourceId: string): Promise<Sample> {
    const deadline = AbortSignal.timeout(TIMEOUT);
    const active = AbortSignal.any([signal, this.shutdown.signal, deadline]);
    try {
      active.throwIfAborted();
      if (!route.model?.trim() || !route.provider.trim() || route.provider.includes("/") ||
          (route.runtimeModel && !sameModel(route, route.runtimeModel)) ||
          (route.runtimeEffort && route.effort && route.runtimeEffort !== route.effort)) {
        throw new Exclusion("源模型或推理档缺失或冲突，无法安全复现。");
      }
      await wait(this.recover(paseo), active);
      const id = randomUUID();
      const ref = paseo.agents.ref(id);
      if (ref.address.serverId !== route.host || ref.address.agentId !== id) {
        throw new Exclusion("采样主机与源会话不一致。");
      }
      const codex = route.provider === "codex";
      const modes = await wait(paseo.providers.listModes(route.provider), active);
      const mode = (codex ? ["auto"] : restricted).find((id) =>
        modes.modes?.some((mode) => mode.id === id && !mode.isUnattended));
      if (modes.error || modes.provider !== route.provider || !mode) {
        throw new Exclusion("当前提供方未公开可安全限制的采样模式。");
      }
      const token = randomUUID();
      const workspaceId = "wks_" + randomBytes(8).toString("hex");
      const cwd = join(await realpath(tmpdir()), "model-pulse-" + token);
      const projectId = await sourceProject(paseo, route.host, sourceId, cwd, active).catch((error) => {
        throw error instanceof Exclusion ? error : new Exclusion(projectUnavailable);
      });
      const record = { host: route.host, token, workspaceId, projectId };
      const owner = { id, ...record, file: join(this.records, id + ".json"), cwd };
      active.throwIfAborted();
      await mkdir(cwd, { mode: 0o700 });
      try {
        await writeFile(owner.file, JSON.stringify(record), { mode: 0o600, flag: "wx" });
      } catch (error) {
        await removeEmpty(cwd);
        throw error;
      }
      let creating: Promise<Workspace | Agent> | undefined;
      let agent: Agent | undefined;
      const dispatch: Dispatch = {};
      try {
        active.throwIfAborted();
        const opening = paseo.workspaces.create({
          workspaceId, idempotencyKey: workspaceId, background: true,
          source: { kind: "directory", path: cwd, projectId }, metadata: { [LABEL]: token },
        }).catch((error: unknown) => { throw failure(error, workspaceFailed); });
        creating = opening;
        const workspace = await wait(opening, active);
        creating = undefined;
        const data = workspace.current();
        if (workspace.id !== workspaceId || !data || !ownsWorkspace(owner, workspaceId, data) ||
            !await isEmpty(paseo, owner, workspace, active, true)) {
          throw new Exclusion(workspaceUnsafe);
        }
        active.throwIfAborted();
        const starting = workspace.agents.create({
          agentId: id, idempotencyKey: id, background: true,
          title: "模型检测", labels: { [LABEL]: token },
          config: {
            provider: route.provider + "/" + route.model,
            modeId: mode,
            thinkingOptionId: route.effort ?? route.runtimeEffort ?? undefined,
            options: {
              ...(codex ? { ...codexOptions, features: { multi_agent_v2: false } } : {}),
              ...(route.tier ? { service_tier: route.tier } : {}),
            },
            mcpServers: {},
            toolPolicy: { preapproved: [], unmatched: "deny" },
            systemPrompt: "独立答题。仅根据本题作答，严格遵守题目要求。禁止使用工具、文件、网络、其他会话或请求权限。只输出答案。",
          },
        });
        creating = starting;
        agent = await wait(starting, active);
        creating = undefined;
        active.throwIfAborted();
        return await ask(agent, owner, route, mode, prompt, active, dispatch);
      } finally {
        if (creating && active.aborted) {
          // Either create can complete after cancellation. Resolve the original
          // IDs only after the host settles the RPC, including a partial failure.
          this.trackCleanup(creating.catch(() => {}).then(() => cleanup(paseo, owner, ref, "recover")));
        } else if (dispatch.pending) {
          // A cancellation can race the send acknowledgement. Wait briefly,
          // then keep the marker until the late send settles and ownership is
          // confirmed afresh. Never issue a second send.
          const settled = dispatch.pending.catch(() => {});
          const pending = settled.then(() => cleanup(paseo, owner, ref, "sent"));
          this.trackCleanup(pending);
          await wait(pending, AbortSignal.timeout(SEND_GRACE)).catch(() => {});
        } else {
          await cleanup(paseo, owner, agent ?? ref, agent ? "current" : "recover").catch(() => {
            throw new Exclusion("后台采样会话清理失败，已保留恢复记录。");
          });
        }
      }
    } catch (error) {
      const reason = deadline.aborted ? new Exclusion("后台采样超时。", "timeout")
        : active.aborted ? new Exclusion("后台采样已取消。")
        : failure(error, "无法创建或核验受限采样会话，请检查提供方支持的模式和配置。");
      return { status: reason.status, text: "", note: reason.message, stop: true };
    }
  }

  async close(): Promise<void> {
    this.shutdown.abort();
    await Promise.allSettled([...this.jobs, this.recovery]);
    if (this.lateCleanups.size) {
      await wait(Promise.allSettled(this.lateCleanups), AbortSignal.timeout(CLEANUP_TIMEOUT)).catch(() => {});
    }
  }
}
