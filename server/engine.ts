import { randomUUID } from "node:crypto";
import {
  lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { EngineInfo, EngineStatus, Fingerprint, InstallInput, Route } from "../shared/pulse";
import type { Challenge, FingerprintSample } from "./fingerprint";
import { OfficialRegistry, pinnedRelease, releaseSchema, type Release, type ReleaseSource } from "./registry";

export interface EngineLease {
  info: EngineInfo;
  challenges(signal: AbortSignal): Promise<Challenge[]>;
  score(route: Route, samples: FingerprintSample[], signal: AbortSignal): Promise<Fingerprint>;
  release(): void;
}

export interface Engines {
  status(): EngineStatus;
  install?(input: InstallInput): void;
  acquire(): EngineLease;
  close(): void | Promise<void>;
}

type Adapter = Pick<typeof import("./fingerprint"), "selfTest" | "generateChallenges" | "fingerprintResult">;
type Source = ReleaseSource & { readonly pinnedRelease?: Release };
interface EngineOptions {
  source?: Source;
  adapter?: Adapter;
}

const referenceSchema = z.object({
  referenceSha256: z.string().regex(/^[0-9a-f]{64}$/),
  models: z.number().int().positive(),
});
const buildSchema = z.object({
  id: z.string().uuid(),
  release: releaseSchema,
  reference: referenceSchema,
  strike: z.enum(["challenges", "score"]).optional(),
});
type Build = z.infer<typeof buildSchema>;
const suspendedSchema = z.object({ build: buildSchema, preferred: z.boolean() });
const pointerSchema = z.object({
  active: buildSchema.nullable().catch(null),
  previous: buildSchema.nullable().catch(null),
  rejected: z.array(releaseSchema).max(2).catch([]),
  suspended: z.array(suspendedSchema).max(2).catch([]),
});
type Pointer = z.infer<typeof pointerSchema>;

const interval = 6 * 60 * 60_000;
const retry = 15 * 60_000;

// releaseSchema permits long numeric components as well as prereleases.
function compareVersion(left: string, right: string): number {
  const [a, preA] = left.split(/-(.*)/);
  const [b, preB] = right.split(/-(.*)/);
  const coreA = a.split(".");
  const coreB = b.split(".");
  for (let i = 0; i < coreA.length; i++) {
    const diff = BigInt(coreA[i]) - BigInt(coreB[i]);
    if (diff) return diff > 0n ? 1 : -1;
  }
  if (!preA) return preB ? 1 : 0;
  if (!preB) return -1;
  const partsA = preA.split(".");
  const partsB = preB.split(".");
  for (let i = 0; i < Math.min(partsA.length, partsB.length); i++) {
    const x = partsA[i];
    const y = partsB[i];
    if (x === y) continue;
    const numericX = /^\d+$/.test(x);
    const numericY = /^\d+$/.test(y);
    if (numericX !== numericY) return numericX ? -1 : 1;
    if (!numericX) return x > y ? 1 : -1;
    const diff = BigInt(x) - BigInt(y);
    if (diff) return diff > 0n ? 1 : -1;
  }
  return partsA.length - partsB.length;
}

function newer(candidate: Release, base: Release) {
  return compareVersion(candidate.lmfpd.version, base.lmfpd.version) > 0 ||
    compareVersion(candidate["lmfpd-sdk"].version, base["lmfpd-sdk"].version) > 0;
}

function versions(release: Release) {
  return { cliVersion: release.lmfpd.version, sdkVersion: release["lmfpd-sdk"].version };
}

function info(build: Build): EngineInfo {
  return { ...versions(build.release), ...build.reference };
}

export class EngineManager implements Engines {
  private readonly root: string;
  private readonly source: Source;
  private adapter?: Adapter;
  private readonly stop = new AbortController();
  private metadataTimer?: NodeJS.Timeout;
  private recoveryTimer?: NodeJS.Timeout;
  private readonly pending = new Set<Promise<unknown>>();
  private readonly pins = new Set<{ build: Build }>();
  private pointer: Pointer = { active: null, previous: null, rejected: [], suspended: [] };
  private restored = false;
  private dirty = false;
  private checking: string | null = null;
  private failure: string | null = null;
  private latest?: Release | null;
  private checkedAt: number | null = null;

  constructor(directory: string, options: EngineOptions = {}) {
    this.root = resolve(directory, "engines");
    this.source = options.source ?? new OfficialRegistry();
    this.adapter = options.adapter;
    this.track(this.checkLocal());
    this.track(this.checkMetadata());
  }

  // Only an injected registry can simulate a different bundled lock. Remote
  // metadata and persisted pointers are never sources of installable artifacts.
  private lockedRelease() {
    return releaseSchema.parse(this.source.pinnedRelease ?? pinnedRelease);
  }

  private canInstall(locked: Release) {
    if (this.stop.signal.aborted || this.checking || !this.restored || this.dirty) return false;
    const { active, previous, suspended, rejected } = this.pointer;
    if (rejected.some((failed) => isDeepStrictEqual(failed, locked))) return false;
    const cached = [active, previous, ...suspended.map(({ build }) => build)];
    return cached.every((build) => !build ||
      (!newer(build.release, locked) && newer(locked, build.release)));
  }

  status(): EngineStatus {
    const active = this.pointer.active && info(this.pointer.active);
    const checkedAt = this.checkedAt;
    if (this.checking) return { active, checkedAt, state: "checking", message: this.checking };
    const locked = this.lockedRelease();
    const canInstall = this.canInstall(locked);
    let reason = this.failure;
    if (!reason && this.pointer.rejected.some((failed) => isDeepStrictEqual(failed, locked))) {
      reason = "此版本曾发生运行错误，等待新版本。";
    }
    if (!reason && this.pointer.suspended.some(({ preferred }) => preferred)) {
      reason = "指纹引擎本机自检暂未通过，将自动重试。";
    }
    if (this.latest === null) reason = (reason ?? "") + "官方版本检查失败。";
    let message = active ? "指纹引擎已就绪。" : "等待确认下载并安装指纹引擎。";
    if (reason) message = reason + (active ? "当前使用已验证的本机版本。" : "");
    if (this.latest && newer(this.latest, locked)) {
      message += "官方已有更新的指纹引擎，请更新插件以获取对应的依赖锁。";
    }
    return {
      active, checkedAt, message,
      state: !active ? "unavailable" : reason ? "fallback" : "ready",
      ...(canInstall && { install: versions(locked) }),
    };
  }

  private track<T>(work: Promise<T>) {
    this.pending.add(work);
    const done = () => this.pending.delete(work);
    void work.then(done, done);
    return work;
  }

  async close() {
    clearTimeout(this.metadataTimer);
    clearTimeout(this.recoveryTimer);
    this.stop.abort();
    while (this.pending.size) await Promise.allSettled(this.pending);
  }

  private async checkMetadata() {
    const { signal } = this.stop;
    try {
      this.latest = releaseSchema.parse(await this.source.latest(signal));
    } catch {
      this.latest = null;
    }
    if (signal.aborted) return;
    this.checkedAt = Date.now();
    this.metadataTimer = setTimeout(() => this.track(this.checkMetadata()), interval).unref();
  }

  private scheduleRecovery() {
    clearTimeout(this.recoveryTimer);
    if (this.stop.signal.aborted || this.checking) return;
    this.recoveryTimer = setTimeout(() => this.track(this.checkLocal()), retry).unref();
  }

  private async checkLocal() {
    const { signal } = this.stop;
    this.checking = "正在检查本机指纹引擎。";
    this.failure = null;
    try {
      this.adapter ??= await import("./fingerprint");
      signal.throwIfAborted();
      mkdirSync(this.root, { recursive: true, mode: 0o700 });
      if (!this.restored) await this.restore();
      else await this.recover(this.pointer.suspended);
      signal.throwIfAborted();
      if (this.dirty) this.commit(this.pointer);
    } catch {
      this.failure = "本机指纹引擎读取失败。";
    } finally {
      this.checking = null;
      if (this.failure || this.pointer.suspended.length || this.dirty) this.scheduleRecovery();
    }
  }

  install(input: InstallInput) {
    const release = this.lockedRelease();
    if (!this.canInstall(release) || input.confirmed !== true ||
        input.cliVersion !== release.lmfpd.version || input.sdkVersion !== release["lmfpd-sdk"].version) {
      throw new Error("请求安装的指纹引擎版本已过期，请刷新后重试。");
    }
    clearTimeout(this.recoveryTimer);
    this.checking = "正在安装并验证指纹引擎。";
    this.track(this.installOnce(release));
  }

  private async installOnce(release: Release) {
    try {
      await this.stageRelease(release, this.stop.signal);
      // A successful locked installation supersedes an earlier metadata error.
      if (this.latest === null) this.latest = undefined;
      this.failure = null;
    } catch {
      this.failure = "指纹引擎安装、校验或自检失败。";
    } finally {
      this.checking = null;
      this.checkedAt = Date.now();
      if (this.pointer.suspended.length || this.dirty) this.scheduleRecovery();
    }
  }

  private async stageRelease(release: Release, signal: AbortSignal) {
    const id = randomUUID();
    const directory = join(this.root, id);
    let stage = join(this.root, ".stage-" + id);
    mkdirSync(stage, { mode: 0o700 });
    try {
      await this.source.install(stage, release, signal);
      const reference = await this.selfTest(stage);
      signal.throwIfAborted();
      renameSync(stage, directory);
      stage = directory;
      this.commit({
        active: { id, release, reference }, previous: this.pointer.active,
        rejected: this.pointer.rejected, suspended: [],
      });
    } catch (error) {
      this.remove(stage);
      throw error;
    }
  }

  private async selfTest(directory: string) {
    const signal = AbortSignal.any([this.stop.signal, AbortSignal.timeout(60_000)]);
    signal.throwIfAborted();
    const reference = await this.adapter!.selfTest(directory, signal);
    signal.throwIfAborted();
    return referenceSchema.parse(reference);
  }

  private async inspect(build: Build) {
    try {
      const directory = join(this.root, build.id);
      const entry = lstatSync(directory, { throwIfNoEntry: false });
      if (!entry) return "missing";
      if (!entry.isDirectory()) return "invalid";
      const reference = await this.selfTest(directory);
      return isDeepStrictEqual(reference, build.reference) ? "valid" : "invalid";
    } catch (error) {
      this.stop.signal.throwIfAborted();
      if (error instanceof z.ZodError || (error instanceof Error && /协议|protocol|有效 JSON/i.test(error.message))) {
        return "invalid";
      }
      return "unavailable";
    }
  }

  private async recover(candidates: Pointer["suspended"]) {
    for (const candidate of candidates) {
      const { build, preferred } = candidate;
      const outcome = await this.inspect(build);
      this.stop.signal.throwIfAborted();
      // Another lease may have failed while this self-test was running.
      if (outcome === "unavailable" || !this.pointer.suspended.includes(candidate)) continue;
      const next = { ...this.pointer, suspended: this.pointer.suspended.filter((item) => item !== candidate) };
      if (outcome === "invalid") {
        next.rejected = [build.release, ...next.rejected].slice(0, 2);
      } else if (outcome === "valid") {
        if (preferred || !next.active) {
          next.previous = next.active;
          next.active = build;
        } else {
          next.previous = build;
        }
      }
      this.saveHealth(next);
    }
  }

  private async restore() {
    let saved: Pointer;
    try {
      saved = pointerSchema.parse(JSON.parse(readFileSync(join(this.root, "current.json"), "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.prune(true);
      } else if (!(error instanceof SyntaxError || error instanceof z.ZodError)) {
        throw error;
      }
      this.restored = true;
      return;
    }
    const verified: Build[] = [];
    const suspended = [...saved.suspended];
    for (const build of [saved.active, saved.previous]) {
      if (!build || verified[0]?.id === build.id) continue;
      if (saved.rejected.some((failed) => isDeepStrictEqual(failed, build.release))) continue;
      const outcome = await this.inspect(build);
      if (outcome === "missing") continue;
      if (outcome === "valid") verified.push(build);
      else suspended.push({ build, preferred: build === saved.active && !suspended.some((item) => item.preferred) });
    }
    this.pointer = {
      active: verified[0] ?? null, previous: verified[1] ?? null, rejected: saved.rejected, suspended,
    };
    this.dirty = !isDeepStrictEqual(saved, this.pointer);
    this.restored = true;
    await this.recover(saved.suspended);
    this.prune(true);
  }

  // Serialize the pointer change with acquire() and runtime failure callbacks.
  // No await between publishing a verified directory and pinning it in memory.
  private commit(next: Pointer) {
    const temp = join(this.root, ".pointer-" + randomUUID());
    try {
      writeFileSync(temp, JSON.stringify(next), { flag: "wx", mode: 0o600 });
      renameSync(temp, join(this.root, "current.json"));
    } catch (error) {
      rmSync(temp, { force: true });
      throw error;
    }
    this.pointer = next;
    this.restored = true;
    this.dirty = false;
    this.prune();
  }

  private remove(path: string) {
    this.track(rm(path, { recursive: true, force: true }).catch(() => undefined));
  }

  private prune(startup = false) {
    if (this.dirty || this.stop.signal.aborted) return;
    const keep = new Set([this.pointer.active?.id, this.pointer.previous?.id]);
    for (const { build } of this.pointer.suspended) keep.add(build.id);
    for (const pin of this.pins) keep.add(pin.build.id);
    try {
      for (const name of readdirSync(this.root)) {
        const id = startup ? name.replace(/^\.(stage|pointer)-/, "") : name;
        if (!keep.has(name) && buildSchema.shape.id.safeParse(id).success) {
          this.remove(join(this.root, name));
        }
      }
    } catch {
      // A cleanup failure cannot undo a successful pointer commit.
    }
  }

  private saveHealth(next: Pointer) {
    try {
      this.commit(next);
    } catch {
      // Keep the in-memory decision and all disk directories until the
      // next check can persist it.
      this.pointer = next;
      this.dirty = true;
      this.scheduleRecovery();
    }
  }

  private rejectBuild(build: Build, operation: NonNullable<Build["strike"]>) {
    const { active, previous, rejected, suspended } = this.pointer;
    if (build !== active && build !== previous) return;
    const next: Pointer = { active: build === active ? previous : active, previous: null, rejected, suspended };
    // A second failure of the same operation after an independent self-test
    // is persistent. A single timeout or process error is recoverable.
    if (build.strike === operation) {
      next.rejected = [build.release, ...rejected].slice(0, 2);
    } else {
      const preferred = build === active && !suspended.some((item) => item.preferred);
      // A new object identity prevents late faults from the old lease
      // invalidating a freshly reverified copy of the same release.
      next.suspended = [...suspended, { build: { ...build, strike: operation }, preferred }];
    }
    this.saveHealth(next);
    if (build === active) {
      this.failure = "指纹引擎运行失败，将自动复检。";
    }
    this.scheduleRecovery();
  }

  acquire(): EngineLease {
    const build = this.pointer.active;
    const adapter = this.adapter;
    if (this.stop.signal.aborted || !build || !adapter) {
      throw new Error("指纹引擎暂不可用，请稍后重试或单独检测能力。");
    }
    const pin = { build };
    this.pins.add(pin);
    const lease = new AbortController();
    const directory = join(this.root, build.id);
    const metadata = Object.freeze(info(build));
    let running = 0;
    const unpin = () => {
      if (!running && lease.signal.aborted && this.pins.delete(pin)
        && build !== this.pointer.active && build !== this.pointer.previous) this.prune();
    };
    const run = async <T>(
      operation: NonNullable<Build["strike"]>, signal: AbortSignal, invoke: (signal: AbortSignal) => Promise<T>,
    ) => {
      const combined = AbortSignal.any([signal, lease.signal, this.stop.signal]);
      combined.throwIfAborted();
      running++;
      try {
        const result = await invoke(combined);
        combined.throwIfAborted();
        if (build.strike === operation && (build === this.pointer.active || build === this.pointer.previous)) {
          delete build.strike;
          this.saveHealth(this.pointer);
        }
        return result;
      } catch (error) {
        if (!combined.aborted) this.rejectBuild(build, operation);
        throw error;
      } finally {
        running--;
        unpin();
      }
    };
    return {
      info: metadata,
      challenges: (signal) => this.track(run("challenges", signal, (stop) => adapter.generateChallenges(directory, stop))),
      score: (route, samples, signal) => this.track(run("score", signal, (stop) =>
        adapter.fingerprintResult(directory, metadata, route, samples, stop))),
      release: () => {
        lease.abort();
        unpin();
      },
    };
  }
}
