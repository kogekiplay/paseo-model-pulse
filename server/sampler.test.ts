import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmdirSync,
  rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { setImmediate, setTimeout } from "node:timers/promises";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { Route } from "../shared/pulse";
import { PaseoSampler } from "./sampler";

type Paseo = PluginHandlerContext["paseo"];
type CreateWorkspace = Parameters<Paseo["workspaces"]["create"]>[0];
type Workspace = ReturnType<Paseo["workspaces"]["ref"]>;
type Create = Parameters<Workspace["agents"]["create"]>[0];
type Handle = ReturnType<Paseo["agents"]["ref"]>;
type Snapshot = NonNullable<ReturnType<Handle["current"]>>;
type Listener = Parameters<Handle["timeline"]["subscribe"]>[0];
type Run = Awaited<ReturnType<Handle["waitForFinish"]>>;

const route: Route = {
  host: "test-host", provider: "codex", model: "codex/gpt-6.3-astra",
  runtimeModel: "codex/gpt-6.3-astra", effort: "high", runtimeEffort: "high",
  tier: "priority", mode: "full-access", warnings: [],
};
const question = "只输出数字";
const reply = "100 429 200";
const sourceId = "source-agent";
const projectId = "existing-project";

function deferred() {
  let resolve!: () => void;
  const ready = new Promise<void>((done) => { resolve = done; });
  return { ready, resolve };
}

function setup(t: TestContext) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "pulse-unit-")));
  const project = join(home, "source-checkout");
  mkdirSync(project);
  writeFileSync(join(project, "business-file"), "private");
  const dir = join(home, "model-pulse");
  const records = join(dir, "samplers");
  const sampler = new PaseoSampler(dir);
  const created: (Create & { workspaceId: string; cwd: string })[] = [];
  const requested: CreateWorkspace[] = [];
  const spaces = new Map<string, { cwd: string; metadata: CreateWorkspace["metadata"] }>();
  const archived: string[] = [];
  const workspaces: string[] = [];
  const refreshed: string[] = [];
  const runs: string[] = [];
  const snapshots = new Map<string, Partial<Snapshot> & Pick<Snapshot, "id" | "cwd" | "provider">>();
  const controller = new AbortController();
  const mock = {
    host: route.host,
    source: { id: sourceId, workspaceId: "source-workspace", cwd: project },
    grouping: {
      id: "source-workspace", projectId: projectId as string | null,
      workspaceDirectory: project, projectRootPath: project,
    },
    missingWorkspace: false,
    failWorkspaceRead: false,
    modes: ["auto", "auto-review", "full-access"],
    initial: {} as Partial<Snapshot>,
    final: {} as Partial<Snapshot>,
    result: {} as Partial<Run>,
    page: {} as Record<string, unknown>,
    items: [] as unknown[],
    event: undefined as unknown,
    open: async () => {},
    seedDirectory: false,
    failAfterOpen: false,
    create: async () => {},
    send: async () => {},
    run: async () => {},
    failArchive: false,
    subscriptions: 0,
    workspace: {} as Record<string, unknown>,
    otherMember: false,
    terminal: false,
    warning: false,
    waits: 0,
  };
  function handle(id: string) {
    let listener: Listener | undefined;
    return {
      id, address: { agentId: id, serverId: mock.host },
      current: () => snapshots.get(id) ?? null,
      async refresh() {
        if (id === sourceId) return { agent: mock.source };
        refreshed.push(id);
        return snapshots.has(id) ? { agent: snapshots.get(id) } : null;
      },
      timeline: {
        subscribe(fn: Listener) {
          listener = fn;
          mock.subscriptions++;
          return Object.assign(() => {
            mock.subscriptions--;
            listener = undefined;
          }, { ready: Promise.resolve() });
        },
        async refetch(options: { direction: string; wholeTurns: boolean }) {
          assert.equal(options.direction, "tail");
          assert.equal(options.wholeTurns, true);
          const agent = snapshots.get(id)!;
          const entries = [
            { type: "user_message", text: question },
            { type: "reasoning", text: "私有推理" },
            ...mock.items,
            { type: "assistant_message", text: reply },
          ].map((item) => ({ provider: agent.provider, item }));
          return { agentId: id, agent, entries, ...mock.page };
        },
      },
      async send(prompt: string, options: { messageId: string }) {
        runs.push(prompt);
        assert.ok(options.messageId);
        assert.ok(listener);
        await mock.send();
      },
      async waitForFinish(timeout: number) {
        mock.waits++;
        assert.ok(timeout > 0 && timeout < 300_000);
        assert.ok(listener);
        if (mock.event) listener({ agentId: id, event: mock.event } as Parameters<Listener>[0]);
        await mock.run();
        const final = { ...snapshots.get(id)!, ...mock.final };
        snapshots.set(id, final);
        return { status: "idle", final, lastMessage: "未经核验的回复", error: null, ...mock.result };
      },
      async archive() {
        if (mock.failArchive) throw new Error("private diagnostic");
        archived.push(id);
        const archivedAt = new Date().toISOString();
        snapshots.get(id)!.archivedAt = archivedAt;
        return { archivedAt };
      },
    };
  }
  function workspaceHandle(workspaceId: string) {
    function current() {
      if (workspaceId === "source-workspace") return mock.missingWorkspace ? null : mock.grouping;
      const space = spaces.get(workspaceId);
      return space ? {
        id: workspaceId, projectId, workspaceDirectory: space.cwd, background: true,
        workspaceKind: "directory", metadata: space.metadata,
        ...mock.workspace,
      } : null;
    }
    return {
      id: workspaceId, current,
      async refresh() {
        if (mock.failWorkspaceRead) throw new Error("permission denied");
        return current();
      },
      terminals: { list: async () => ({ entries: mock.terminal ? [{}] : [] }) },
      async archive(options?: unknown) {
        assert.equal(options, undefined);
        for (const agent of snapshots.values()) {
          if (agent.workspaceId === workspaceId) assert.ok(agent.archivedAt);
        }
        const { cwd } = spaces.get(workspaceId)!;
        assert.deepEqual(readdirSync(cwd), []);
        workspaces.push(workspaceId);
        if (mock.warning) return { workspaceId, warnings: [{}], archivedAt: null };
        spaces.delete(workspaceId);
        return { workspaceId, archivedAt: new Date().toISOString(), error: null };
      },
      agents: {
        async create(input: Create) {
          assert.ok(!("cwd" in input));
          const { cwd } = spaces.get(workspaceId)!;
          created.push({ ...input, cwd, workspaceId });
          assert.deepEqual(readdirSync(cwd), []);
          const id = input.agentId!;
          const { config } = input;
          const [provider, ...model] = config.provider.split("/");
          await mock.create();
          snapshots.set(id, {
            id, workspaceId, provider, model: model.join("/"), status: "idle",
            labels: input.labels, cwd, background: input.background,
            currentModeId: config.modeId, options: config.options,
            thinkingOptionId: config.thinkingOptionId, effectiveThinkingOptionId: config.thinkingOptionId,
            pendingPermissions: [],
            runtimeInfo: {
              sessionId: "isolated", provider, model: model.join("/"),
              thinkingOptionId: config.thinkingOptionId, modeId: config.modeId,
            },
            ...mock.initial,
          });
          return handle(id);
        },
      },
    };
  }
  const paseo = {
    providers: {
      async listModes(provider: string) {
        return { provider, modes: mock.modes.map((id) => ({ id, label: id })) };
      },
    },
    workspaces: {
      ref: workspaceHandle,
      async create(input: CreateWorkspace) {
        requested.push(input);
        assert.equal(input.source.kind, "directory");
        const cwd = input.source.path;
        assert.equal(input.source.projectId, projectId);
        assert.equal(cwd, join(realpathSync(tmpdir()), "model-pulse-" + input.metadata!["model-pulse.sampler"]));
        assert.equal(statSync(cwd).mode & 0o777, 0o700);
        assert.deepEqual(readdirSync(cwd), []);
        await mock.open();
        const workspaceId = input.workspaceId!;
        if (mock.seedDirectory) writeFileSync(join(cwd, "data"), "keep");
        spaces.set(workspaceId, { cwd, metadata: input.metadata });
        if (mock.failAfterOpen) throw new Error("response lost");
        return workspaceHandle(workspaceId);
      },
    },
    agents: {
      ref: handle,
      async list({ filter }: { filter: { workspaceId: string; includeBackground: boolean; includeArchived: boolean } }) {
        assert.ok(filter.includeBackground && filter.includeArchived);
        const entries = [...snapshots.values()]
          .filter((agent) => agent.workspaceId === filter.workspaceId).map((agent) => ({ agent }));
        if (mock.otherMember) entries.push({ agent: { ...entries[0].agent, id: "another" } });
        return { entries, pageInfo: { hasMore: false } };
      },
    },
  } as unknown as Paseo;
  t.after(async () => {
    await sampler.close();
    assert.equal(mock.subscriptions, 0);
    assert.equal(readFileSync(join(project, "business-file"), "utf8"), "private");
    assert.ok(!archived.includes(sourceId) && !workspaces.includes("source-workspace"));
    for (const { source, metadata } of requested) {
      if (source.kind !== "directory" || !existsSync(source.path)) continue;
      assert.equal(source.path, join(realpathSync(tmpdir()), "model-pulse-" + metadata!["model-pulse.sampler"]));
      for (const name of ["data", "other"]) rmSync(join(source.path, name), { force: true });
      rmdirSync(source.path);
    }
    rmSync(home, { recursive: true, force: true });
  });
  return {
    dir, records, sampler, paseo, requested, spaces, created, archived, snapshots, refreshed, runs, mock, controller, workspaces,
    sample: (source = route) => sampler.sample(paseo, source, question, controller.signal, sourceId),
  };
}

describe("PaseoSampler isolation and route checks", () => {
  it("uses one new restricted Codex session per prompt and preserves the complete model ID", async (t) => {
    const { sample, created, runs, archived, records, mock, workspaces, requested } = setup(t);
    mock.final.runtimeInfo = {
      provider: "codex", model: "gpt-6.3-astra", sessionId: "isolated", thinkingOptionId: "high",
    };
    for (const tier of ["priority", "ultrafast"]) {
      assert.deepEqual(await sample({ ...route, tier }), { status: "answer", text: reply });
      const request = created.at(-1)!;
      assert.deepEqual(requested.at(-1), {
        workspaceId: request.workspaceId, idempotencyKey: request.workspaceId,
        source: { kind: "directory", path: request.cwd, projectId }, background: true, metadata: request.labels,
      });
      assert.match(request.workspaceId, /^wks_[a-f0-9]{16}$/);
      assert.match(request.agentId!, /^[a-f\d-]{36}$/);
      assert.equal(request.agentId, request.idempotencyKey);
      assert.equal(request.background, true);
      assert.ok(request.labels?.["model-pulse.sampler"]);
      assert.equal(request.parent, undefined);
      assert.equal(request.env, undefined);
      assert.equal(request.prompt, undefined);
      assert.equal(request.config.provider, "codex/codex/gpt-6.3-astra");
      assert.equal(request.config.modeId, "auto");
      assert.equal(request.config.thinkingOptionId, "high");
      assert.deepEqual(request.config.options, {
        sandbox_mode: "read-only", approval_policy: "never", web_search: "disabled", service_tier: tier,
        features: { multi_agent_v2: false },
      });
      assert.deepEqual(request.config.toolPolicy, { preapproved: [], unmatched: "deny" });
      assert.deepEqual(request.config.mcpServers, {});
      assert.match(request.config.systemPrompt!, /禁止使用工具/);
      assert.equal(existsSync(request.cwd), false);
      assert.deepEqual(readdirSync(records), []);
    }
    assert.notEqual(created[0].cwd, created[1].cwd);
    assert.notEqual(created[0].agentId, created[1].agentId);
    assert.deepEqual(runs, [question, question]);
    assert.deepEqual(archived, created.map((request) => request.agentId));
    assert.deepEqual(workspaces, created.map((item) => item.workspaceId));
  });

  it("selects a restricted mode for other providers without Codex options", async (t) => {
    const { sample, mock, created } = setup(t);
    mock.modes = ["full-access", "read-only", "plan"];
    const source = { ...route, provider: "local", model: "org/test", runtimeModel: "org/test", tier: null };
    assert.equal((await sample(source)).status, "answer");
    assert.equal(created[0].config.provider, "local/org/test");
    assert.equal(created[0].config.modeId, "read-only");
    assert.deepEqual(created[0].config.options, {});
    assert.equal(created[0].config.toolPolicy?.unmatched, "deny");
    mock.final.model = "test";
    assert.equal((await sample(source)).status, "invalid");
  });

  it("stops before creation for mismatched sources, hosts or providers without safe modes", async (t) => {
    const { sample, created, mock } = setup(t);
    assert.equal((await sample({ ...route, runtimeModel: "other" })).stop, true);
    assert.equal((await sample({ ...route, runtimeEffort: "low" })).stop, true);
    assert.equal((await sample({ ...route, host: "different" })).stop, true);
    mock.modes = ["auto-review", "full-access"];
    assert.match((await sample()).note!, /受限|安全/);
    assert.equal((await sample({ ...route, provider: "local" })).stop, true);
    assert.deepEqual(created, []);
  });

  it("checks actual read-only options, mode, model, effort and tier before spending a turn", async (t) => {
    const { sample, mock, runs, archived } = setup(t);
    const options = {
      approval_policy: "never", sandbox_mode: "read-only", web_search: "disabled", features: { multi_agent_v2: false },
    };
    for (const initial of [
      { currentModeId: "full-access" }, { model: "other" }, { effectiveThinkingOptionId: "low" },
      { options: { ...options, service_tier: "default" } },
      { options: { ...options, service_tier: "priority", sandbox_mode: "workspace-write" } },
      { options: { ...options, service_tier: "priority", features: { multi_agent_v2: true } } },
    ]) {
      mock.initial = initial;
      assert.equal((await sample()).status, "invalid");
    }
    assert.deepEqual(runs, []);
    assert.equal(archived.length, 6);
  });
});

describe("PaseoSampler reply validation", () => {
  it("excludes tool calls, permissions, interruptions and partial history despite a final answer", async (t) => {
    const { sample, mock, runs, archived } = setup(t);
    mock.items = [{ type: "tool_call", status: "failed" }];
    assert.equal((await sample()).status, "tool");
    mock.items = [{ type: "error", message: "429 Too many requests" }];
    assert.equal((await sample()).status, "rate_limit");
    mock.items = [{ type: "user_message", text: question }];
    assert.equal((await sample()).status, "invalid");
    mock.items = [];
    mock.event = { type: "permission_resolved", provider: "codex" };
    assert.equal((await sample()).status, "tool");
    mock.event = { type: "turn_failed", provider: "codex", code: "rate_limit_exceeded" };
    assert.equal((await sample()).status, "rate_limit");
    mock.event = undefined;
    mock.page = { hasOlder: true };
    assert.equal((await sample()).status, "invalid");
    mock.page = { entries: [] };
    assert.equal((await sample()).status, "invalid");
    mock.page = { entries: [
      { provider: route.provider, item: { type: "user_message", text: question } },
      { provider: route.provider, item: { type: "assistant_message", text: "HTTP 429 Too many requests" } },
    ] };
    assert.equal((await sample()).status, "rate_limit");
    assert.equal(runs.length, 8);
    assert.equal(archived.length, 8);
  });

  it("rejects a runtime downgrade and does not retry a timeout, permission, rate limit or SDK failure", async (t) => {
    const { sample, mock, runs, archived } = setup(t);
    mock.final = { runtimeInfo: { provider: "codex", sessionId: "new", model: "fallback" } };
    assert.match((await sample()).note!, /模型/);
    mock.final = {};
    mock.result = { status: "permission" };
    assert.equal((await sample()).status, "tool");
    mock.result = { status: "timeout" };
    assert.equal((await sample()).status, "timeout");
    mock.result = { status: "error", error: "HTTP 429 confidential" };
    assert.equal((await sample()).status, "rate_limit");
    mock.run = async () => { throw new Error("confidential"); };
    const result = await sample();
    assert.equal(result.stop, true);
    assert.doesNotMatch(JSON.stringify(result), /confidential/);
    assert.equal(result.text, "");
    assert.equal(runs.length, 5);
    assert.equal(archived.length, 5);
  });
});

describe("PaseoSampler cancellation and recovery", () => {
  it("persists ownership before opening a workspace and archives a delayed response after cancellation", async (t) => {
    const { sample, controller, mock, requested, sampler, workspaces, records, created } = setup(t);
    const entered = deferred();
    const release = deferred();
    mock.open = () => {
      entered.resolve();
      return release.ready;
    };
    const pending = sample();
    await entered.ready;
    controller.abort();
    assert.equal((await pending).stop, true);
    const [file] = readdirSync(records);
    const [request] = requested;
    assert.deepEqual(JSON.parse(readFileSync(join(records, file), "utf8")), {
      host: route.host, projectId, workspaceId: request.workspaceId, token: request.metadata!["model-pulse.sampler"],
    });
    assert.equal(workspaces.length, 0);
    release.resolve();
    await sampler.close();
    assert.deepEqual(workspaces, [request.workspaceId]);
    assert.deepEqual(created, []);
    assert.deepEqual(readdirSync(records), []);
  });

  it("stops on an unsupported host and compensates a failed workspace response without a fallback", async (t) => {
    const { sample, mock, requested, workspaces, records, created, runs } = setup(t);
    mock.open = async () => { throw new Error("workspace creation rejected"); };
    const denied = await sample();
    assert.equal(denied.stop, true);
    assert.match(denied.note!, /源项目/);
    const { source } = requested[0];
    assert.equal(source.kind, "directory");
    assert.equal(existsSync(source.path), false);
    assert.equal(requested.length, 1);
    assert.equal(workspaces.length, 0);
    mock.open = async () => {};
    mock.failAfterOpen = true;
    assert.equal((await sample()).stop, true);
    assert.deepEqual(workspaces, [requested[1].workspaceId]);
    assert.deepEqual(readdirSync(records), []);
    assert.deepEqual(created, []);
    assert.deepEqual(runs, []);
  });

  it("rejects a nonempty workspace before agent creation and only removes empty directories", async (t) => {
    const { sample, mock, requested, workspaces, spaces, created } = setup(t);
    mock.seedDirectory = true;
    assert.match((await sample()).note!, /工作区/);
    const cwd = spaces.get(requested[0].workspaceId!)!.cwd;
    assert.equal(readFileSync(join(cwd, "data"), "utf8"), "keep");
    assert.equal(created.length, 0);
    assert.equal(workspaces.length, 0);
    mock.seedDirectory = false;
    assert.equal((await sample()).status, "answer");
    assert.equal(existsSync(created[0].cwd), false);
    assert.deepEqual(workspaces, [requested[1].workspaceId]);
  });

  it("stops before workspace creation when no verified source project is available", async (t) => {
    const { sample, mock, records, requested, created } = setup(t);
    mock.source.workspaceId = "";
    assert.match((await sample()).note!, /手动采样/);
    mock.source.workspaceId = "source-workspace";
    mock.missingWorkspace = true;
    assert.match((await sample()).note!, /源会话/);
    mock.missingWorkspace = false;
    mock.failWorkspaceRead = true;
    assert.match((await sample()).note!, /手动采样/);
    mock.failWorkspaceRead = false;
    mock.grouping.projectId = null;
    assert.match((await sample()).note!, /已有项目/);
    mock.grouping.projectId = "  ";
    assert.equal((await sample()).stop, true);
    mock.grouping.projectId = projectId;
    mock.grouping.id = "unrelated";
    assert.equal((await sample()).stop, true);
    mock.grouping.id = "source-workspace";
    mock.grouping.projectRootPath = tmpdir();
    assert.match((await sample()).note!, /隔离/);
    assert.deepEqual(requested, []);
    assert.deepEqual(created, []);
    assert.deepEqual(readdirSync(records), []);
  });

  it("recovers a workspace left before agent creation only when the host and metadata match", async (t) => {
    const { dir, mock, sample, records, paseo, requested, workspaces } = setup(t);
    mock.failAfterOpen = true;
    mock.warning = true;
    await sample();
    assert.equal(readdirSync(records).length, 1);
    mock.warning = false;
    mock.workspace = { metadata: {} };
    await new PaseoSampler(dir).recover(paseo);
    mock.workspace = {};
    mock.host = "foreign-host";
    await new PaseoSampler(dir).recover(paseo);
    assert.equal(workspaces.length, 1);
    assert.equal(readdirSync(records).length, 1);
    mock.host = route.host;
    await new PaseoSampler(dir).recover(paseo);
    assert.deepEqual(workspaces, [requested[0].workspaceId, requested[0].workspaceId]);
    assert.deepEqual(readdirSync(records), []);
  });

  it("safely retires legacy scratch markers with verified agent ownership", async (t) => {
    const { dir, records, paseo, snapshots, spaces, archived, workspaces } = setup(t);
    const id = randomUUID();
    const token = randomUUID();
    const workspaceId = "legacy-space";
    const cwd = join(realpathSync(tmpdir()), "model-pulse-" + token);
    mkdirSync(cwd, { mode: 0o700 });
    t.after(() => { if (existsSync(cwd)) rmdirSync(cwd); });
    mkdirSync(records, { recursive: true });
    writeFileSync(join(records, id + ".json"), JSON.stringify({ host: route.host, token }));
    snapshots.set(id, {
      id, workspaceId, cwd, provider: route.provider, model: route.model,
      background: true, labels: { "model-pulse.sampler": token },
    });
    spaces.set(workspaceId, { cwd, metadata: undefined });
    await new PaseoSampler(dir).recover(paseo);
    assert.deepEqual(archived, [id]);
    assert.deepEqual(workspaces, [workspaceId]);
    assert.equal(existsSync(cwd), false);
    assert.deepEqual(readdirSync(records), []);
  });

  it("keeps the marker and skips both archives if the project changed before restart", async (t) => {
    const { sample, mock, dir, records, paseo, created, archived, workspaces } = setup(t);
    mock.failArchive = true;
    await sample();
    mock.failArchive = false;
    mock.workspace = { projectId: "different-project" };
    await new PaseoSampler(dir).recover(paseo);
    assert.deepEqual(archived, []);
    assert.deepEqual(workspaces, []);
    assert.equal(existsSync(created[0].cwd), true);
    assert.equal(readdirSync(records).length, 1);
  });

  it("cancels during send only after the dispatch settles, without waiting for the answer", async (t) => {
    const { sample, controller, mock, archived, created, workspaces } = setup(t);
    const entered = deferred();
    const release = deferred();
    mock.send = () => {
      entered.resolve();
      return release.ready;
    };
    const pending = sample();
    await entered.ready;
    controller.abort();
    await setImmediate();
    assert.deepEqual(archived, []);
    release.resolve();
    assert.equal((await pending).stop, true);
    assert.equal(mock.waits, 0);
    assert.deepEqual(archived, [created[0].agentId]);
    assert.deepEqual(workspaces, [created[0].workspaceId]);
  });

  it("retains the marker across a late send and rechecks ownership before cleanup", async (t) => {
    const { sample, controller, mock, sampler, archived, created, records, refreshed, runs } = setup(t);
    const entered = deferred();
    const release = deferred();
    mock.send = () => {
      entered.resolve();
      return release.ready;
    };
    const pending = sample();
    await entered.ready;
    controller.abort();
    const guard = new AbortController();
    try {
      const result = await Promise.race([pending, setTimeout(3000, null, { signal: guard.signal })]);
      assert.ok(result?.stop);
      assert.deepEqual(archived, []);
      assert.deepEqual(readdirSync(records), [created[0].agentId + ".json"]);
      assert.ok(existsSync(created[0].cwd));
    } finally {
      guard.abort();
      release.resolve();
    }
    await sampler.close();
    assert.deepEqual(archived, [created[0].agentId]);
    assert.deepEqual(refreshed, [created[0].agentId]);
    assert.deepEqual(readdirSync(records), []);
    assert.equal(mock.waits, 0);
    assert.deepEqual(runs, [question]);
  });

  it("refuses a foreign, shared or occupied workspace and respects archive warnings", async (t) => {
    const { sample, mock, workspaces, created, archived, records, runs } = setup(t);
    for (const workspace of [
      { background: false }, { id: "wrong" }, { workspaceDirectory: "/elsewhere" }, { workspaceKind: "worktree" },
      { projectId: "user" }, { metadata: {} }, { metadata: { "model-pulse.sampler": randomUUID() } },
    ]) {
      mock.workspace = workspace;
      assert.match((await sample()).note!, /工作区/);
    }
    mock.workspace = {};
    mock.otherMember = true;
    await sample();
    mock.otherMember = false;
    mock.terminal = true;
    await sample();
    mock.terminal = false;
    assert.deepEqual(workspaces, []);
    assert.equal(created.length, 0);
    assert.deepEqual(runs, []);
    mock.warning = true;
    assert.match((await sample()).note!, /清理失败/);
    assert.deepEqual(workspaces, [created.at(-1)!.workspaceId]);
    assert.equal(archived.length, 1);
    assert.ok(created.every(({ cwd }) => existsSync(cwd)));
    assert.equal(readdirSync(records).length, 10);
  });

  it("rechecks an already archived agent’s workspace on restart and skips a foreground workspace", async (t) => {
    const { sample, mock, created, archived, workspaces, dir, records, paseo } = setup(t);
    mock.warning = true;
    await sample();
    const [{ agentId, cwd }] = created;
    mock.warning = false;
    mock.workspace = { background: false };
    const blocked = new PaseoSampler(dir);
    await blocked.recover(paseo);
    await blocked.close();
    assert.equal(workspaces.length, 1);
    assert.equal(existsSync(cwd), true);
    mock.workspace = {};
    const restarted = new PaseoSampler(dir);
    await restarted.recover(paseo);
    await restarted.close();
    assert.deepEqual(archived, [agentId]);
    assert.deepEqual(workspaces, [created[0].workspaceId, created[0].workspaceId]);
    assert.equal(existsSync(cwd), false);
    assert.deepEqual(readdirSync(records), []);
  });

  it("archives a delayed creation after cancellation without sending the prompt", async (t) => {
    const { sample, created, mock, runs, controller, archived, records, sampler } = setup(t);
    const entered = deferred();
    const release = deferred();
    mock.create = () => {
      entered.resolve();
      return release.ready;
    };
    const pending = sample();
    await entered.ready;
    controller.abort();
    assert.equal((await pending).stop, true);
    assert.equal(readdirSync(records).length, 1);
    release.resolve();
    await sampler.close();
    assert.deepEqual(archived, [created[0].agentId]);
    assert.deepEqual(readdirSync(records), []);
    assert.equal(existsSync(created[0].cwd), false);
    assert.deepEqual(runs, []);
  });

  it("handles cancellation before creation and a rejected create without a model turn", async (t) => {
    const { sample, mock, controller, created, runs, records } = setup(t);
    mock.create = async () => { throw new Error("unsupported toolPolicy"); };
    assert.equal((await sample()).stop, true);
    controller.abort();
    assert.equal((await sample()).stop, true);
    assert.equal(created.length, 1);
    assert.equal(existsSync(created[0].cwd), false);
    assert.deepEqual(readdirSync(records), []);
    assert.deepEqual(runs, []);
  });

  it("preserves a nonempty directory and never archives a returned foreground session", async (t) => {
    const { sample, mock, created, archived, runs } = setup(t);
    mock.run = async () => { writeFileSync(join(created[0].cwd, "other"), "keep"); };
    await sample();
    assert.equal(readFileSync(join(created[0].cwd, "other"), "utf8"), "keep");
    mock.initial = { background: false };
    assert.match((await sample()).note!, /归属/);
    assert.deepEqual(runs, [question]);
    assert.deepEqual(archived, [created[0].agentId]);
  });

  it("close interrupts a stuck run, unsubscribes and rejects further work", async (t) => {
    const { sample, mock, created, archived, sampler } = setup(t);
    const entered = deferred();
    mock.run = () => {
      entered.resolve();
      return new Promise<void>(() => {});
    };
    const pending = sample();
    await entered.ready;
    await sampler.close();
    assert.equal((await pending).stop, true);
    assert.equal(mock.subscriptions, 0);
    assert.equal((await sample()).stop, true);
    assert.equal(created.length, 1);
    assert.deepEqual(archived, [created[0].agentId]);
    assert.equal(existsSync(created[0].cwd), false);
  });

  it("persists only an owner marker, recovers once and leaves unrelated sessions alone", async (t) => {
    const { sample, mock, created, archived, snapshots, refreshed, dir, records, paseo, workspaces } = setup(t);
    mock.failArchive = true;
    for (let i = 0; i < 3; i++) assert.match((await sample()).note!, /清理失败/);
    const [owned, foreign, main] = created.map((item) => item.agentId!);
    const file = join(records, owned + ".json");
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
      host: route.host, projectId, token: created[0].labels!["model-pulse.sampler"], workspaceId: created[0].workspaceId,
    });
    snapshots.get(foreign)!.labels = {};
    snapshots.get(main)!.background = false;
    writeFileSync(join(records, randomUUID() + ".json"), "{");
    mock.failArchive = false;
    const restarted = new PaseoSampler(dir);
    await Promise.all([restarted.recover(paseo), restarted.recover(paseo)]);
    await restarted.recover(paseo);
    await restarted.close();
    assert.deepEqual(archived, [owned]);
    assert.deepEqual(workspaces, [created[0].workspaceId]);
    assert.deepEqual(refreshed.sort(), [owned, foreign, main].sort());
    assert.equal(existsSync(file), false);
    assert.deepEqual(created.map(({ cwd }) => existsSync(cwd)), [false, true, true]);
  });
});
