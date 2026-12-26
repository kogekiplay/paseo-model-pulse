import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { EngineInfo, Fingerprint, Route } from "../shared/pulse";
import { EngineManager } from "./engine";
import type { FingerprintSample } from "./fingerprint";
import { OfficialRegistry, pinnedRelease, type Release, type ReleaseSource } from "./registry";

const CHECK = 6 * 60 * 60_000;
const RETRY = 15 * 60_000;
const signal = new AbortController().signal;
const route: Route = {
  host: "test", provider: "test", model: "demo", mode: null, effort: null, tier: null,
  runtimeModel: null, runtimeEffort: null, warnings: [],
};

function release(cli: string, sdk = "1.0.0"): Release {
  const item = (version: string) => ({
    version, integrity: "sha512-" + createHash("sha512").update(version).digest("base64"),
  });
  return { lmfpd: item(cli), "lmfpd-sdk": item(sdk) };
}

function local(directory: string): Release {
  return JSON.parse(readFileSync(join(directory, "release.json"), "utf8"));
}

function block(signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

class SimulatedRegistry implements ReleaseSource {
  pinnedRelease = release("1.0.0");
  upstream?: Release;
  checks = 0;
  installs = 0;
  offline = false;
  stallMetadata = false;
  badArchive = false;
  invalidProtocol = false;
  missingNode = false;
  stallInstall = false;
  stallScore = false;
  failScore = false;
  failChallenges = false;

  async latest(signal: AbortSignal) {
    this.checks++;
    if (this.stallMetadata) await block(signal);
    if (this.offline) throw new Error("private network error");
    return this.upstream ?? this.pinnedRelease;
  }

  async install(directory: string, release: Release, signal: AbortSignal) {
    this.installs++;
    writeFileSync(join(directory, "release.json"), JSON.stringify(release));
    if (this.stallInstall) await block(signal);
    if (this.badArchive) throw new Error("private archive error");
  }

  async selfTest(directory: string) {
    if (this.missingNode) throw new Error("spawn ENOENT");
    if (this.invalidProtocol) throw new Error("private protocol error");
    const version = local(directory).lmfpd.version;
    return { referenceSha256: createHash("sha256").update(version).digest("hex"), models: 30 };
  }

  async generateChallenges(directory: string) {
    if (this.failChallenges) throw new Error("private challenge error");
    const prompt = local(directory).lmfpd.version;
    return [1, 2, 3].map((n) => ({ id: String(n), prompt, expected_count: 300 + n }));
  }

  async fingerprintResult(
    directory: string, info: EngineInfo, _route: Route, _samples: FingerprintSample[], signal: AbortSignal,
  ): Promise<Fingerprint> {
    if (this.stallScore) await block(signal);
    if (this.failScore) throw new Error("private score error: timeout");
    const pair = local(directory);
    assert.equal(info.cliVersion, pair.lmfpd.version);
    assert.equal(info.sdkVersion, pair["lmfpd-sdk"].version);
    return {
      target: null, decision: "unscorable", builtAt: null, top: [], rank: null,
      valid: 0, confidence: null, engine: info, notes: [],
    };
  }
}

async function until(done: () => boolean) {
  const end = Date.now() + 3000;
  while (!done()) {
    assert.ok(Date.now() < end, "timed out waiting for the engine");
    await setImmediate();
  }
}

function confirmation(manager: EngineManager) {
  const offer = manager.status().install;
  assert.ok(offer);
  return { agentId: "fixture", ...offer, confirmed: true as const };
}

function fixture(t: TestContext) {
  const root = fileURLToPath(new URL("../.pulse-check/", import.meta.url));
  mkdirSync(root, { recursive: true });
  const directory = mkdtempSync(join(root, "engine-test-"));
  const versions = join(directory, "engines");
  const source = new SimulatedRegistry();
  const managers: EngineManager[] = [];
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(async () => {
    for (const manager of managers) await manager.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const start = () => {
    const manager = new EngineManager(directory, { adapter: source, source });
    managers.push(manager);
    return manager;
  };
  const finish = async (manager: EngineManager, tick = 0) => {
    if (tick) {
      t.mock.timers.tick(tick);
      await setImmediate();
    }
    await until(() => manager.status().state !== "checking");
    assert.doesNotMatch(manager.status().message, /private/);
    return manager.status();
  };
  const install = async (manager: EngineManager, tick = 0) => {
    await finish(manager, tick);
    manager.install(confirmation(manager));
    assert.equal(manager.status().state, "checking");
    assert.equal(manager.status().install, undefined);
    return finish(manager);
  };
  return { versions, directory, source, start, finish, install };
}

test("confirmed pair and SDK-only updates preserve every in-flight directory until release", async (t) => {
  const { versions, source, start, finish, install } = fixture(t);
  const manager = start();
  assert.throws(() => manager.acquire(), /指纹引擎暂不可用/);
  const first = await install(manager);
  assert.equal(first.state, "ready");
  assert.equal(first.install, undefined);
  assert.ok(first.checkedAt && first.checkedAt > 1_000_000_000_000);
  const id = readdirSync(versions).find((entry) => entry !== "current.json")!;
  source.pinnedRelease = release("2.0.0");
  t.mock.timers.tick(CHECK - 1);
  assert.equal(source.checks, 1);
  const old = manager.acquire();
  assert.deepEqual((await finish(manager, 1)).active, first.active);
  assert.equal(source.installs, 1);
  assert.equal((await install(manager)).active?.cliVersion, "2.0.0");
  source.pinnedRelease = release("2.0.0", "1.1.0");
  assert.equal((await install(manager, CHECK)).active?.sdkVersion, "1.1.0");
  assert.equal((await old.challenges(signal))[0].prompt, "1.0.0");
  assert.deepEqual((await old.score(route, [], signal)).engine, first.active);
  assert.ok(existsSync(join(versions, id)));
  old.release();
  old.release();
  await assert.rejects(old.challenges(signal));
  await until(() => !existsSync(join(versions, id)));
  await finish(manager, CHECK);
  assert.equal(source.installs, 3);
});

test("opening, polling, offline checks and upstream updates never download software", async (t) => {
  const { source, start, finish, install } = fixture(t);
  source.offline = true;
  const manager = start();
  const initial = await finish(manager);
  assert.equal(initial.state, "unavailable");
  assert.deepEqual(initial.install, { cliVersion: "1.0.0", sdkVersion: "1.0.0" });
  assert.throws(() => manager.acquire());
  assert.deepEqual(await finish(manager, CHECK - 1), initial);
  assert.equal(source.checks, 1);
  source.offline = false;
  source.upstream = release("1.1.0");
  const drift = await finish(manager, 1);
  assert.match(drift.message, /更新插件/);
  assert.deepEqual(drift.install, initial.install);
  assert.equal(source.installs, 0);
  const request = confirmation(manager);
  assert.throws(() => manager.install({ ...request, cliVersion: "1.1.0" }));
  assert.throws(() => manager.install({ ...request, sdkVersion: "2.0.0" }));
  assert.throws(() => manager.install({ ...request, confirmed: false } as unknown as typeof request));
  assert.equal(source.installs, 0);
  const active = await install(manager);
  assert.equal(active.active?.cliVersion, "1.0.0");
  assert.equal(active.install, undefined);
  assert.match(active.message, /更新插件/);
  assert.throws(() => manager.install(request));
  assert.equal((await finish(manager, CHECK)).state, "ready");
  assert.equal(source.installs, 1);
  assert.equal(source.checks, 3);
});

test("a stalled metadata check cannot delay a locked install or supply artifacts", async (t) => {
  const { source, start, install } = fixture(t);
  source.stallMetadata = true;
  const manager = start();
  assert.equal((await install(manager)).state, "ready");
  assert.equal(source.checks, 1);
  assert.equal(source.installs, 1);
  await manager.close();
});

test("a failed first installation stays idle across timers and restart until confirmed again", async (t) => {
  const { source, start, finish, install } = fixture(t);
  source.badArchive = true;
  const manager = start();
  const failed = await install(manager);
  assert.equal(failed.state, "unavailable");
  assert.match(failed.message, /安装、校验或自检失败/);
  assert.ok(failed.install);
  source.badArchive = false;
  await finish(manager, RETRY);
  await finish(manager, CHECK);
  assert.equal(source.installs, 1);
  await manager.close();
  source.offline = true;
  const restart = start();
  assert.deepEqual((await finish(restart)).install, failed.install);
  assert.equal(source.installs, 1);
  assert.equal((await install(restart)).state, "ready");
  assert.equal(source.installs, 2);
});

test("a new lock invalidates old consent and an older plugin never downgrades either cached package", async (t) => {
  const { source, start, finish, install } = fixture(t);
  const manager = start();
  await finish(manager);
  const stale = confirmation(manager);
  source.pinnedRelease = release("1.0.10", "2.0.0-rc.11");
  assert.throws(() => manager.install(stale));
  assert.equal(source.installs, 0);
  const first = await install(manager);
  await manager.close();
  source.pinnedRelease = release("1.0.9", "2.0.0");
  const restarted = start();
  assert.deepEqual((await finish(restarted)).active, first.active);
  for (const pair of [source.pinnedRelease, release("2.0.0", "2.0.0-rc.2"), release("1.0.10-beta", "3.0.0")]) {
    source.pinnedRelease = pair;
    assert.equal(restarted.status().install, undefined);
    assert.throws(() => restarted.install({
      ...stale, cliVersion: pair.lmfpd.version, sdkVersion: pair["lmfpd-sdk"].version,
    }));
  }
  assert.equal(source.installs, 1);
});

test("bad archive, protocol, network and pointer writes keep the verified release", async (t) => {
  const { source, versions, start, finish, install } = fixture(t);
  const manager = start();
  const first = await install(manager);
  const file = join(versions, "current.json");
  const original = readFileSync(file, "utf8");
  source.pinnedRelease = release("2.0.0");
  source.badArchive = true;
  assert.equal((await install(manager, CHECK)).state, "fallback");
  source.badArchive = false;
  assert.deepEqual((await finish(manager, CHECK)).active, first.active);
  assert.equal(source.installs, 2);
  source.invalidProtocol = true;
  assert.equal((await install(manager, RETRY)).state, "fallback");
  assert.equal(source.installs, 3);
  source.invalidProtocol = false;
  assert.equal(readFileSync(file, "utf8"), original);
  renameSync(file, file + ".saved");
  mkdirSync(file);
  assert.equal((await install(manager, RETRY)).state, "fallback");
  assert.equal(source.installs, 4);
  assert.deepEqual(manager.status().active, first.active);
  rmSync(file, { recursive: true });
  renameSync(file + ".saved", file);
  await manager.close();
  assert.equal(readdirSync(versions).length, 2);
  source.offline = true;
  const restart = start();
  assert.equal((await finish(restart)).state, "fallback");
  assert.deepEqual(restart.status().active, first.active);
  source.offline = false;
  assert.deepEqual((await finish(restart, CHECK)).active, first.active);
  assert.equal(source.installs, 4);
  assert.equal((await install(restart)).active?.cliVersion, "2.0.0");
  await restart.close();
  const current = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(join(versions, current.active.id, "release.json"), JSON.stringify(release("3.0.0")));
  source.offline = true;
  assert.deepEqual((await finish(start())).active, first.active);
});

test("temporary startup test failure preserves the cache for another offline recovery", async (t) => {
  const { source, versions, start, finish, install } = fixture(t);
  const manager = start();
  const first = await install(manager);
  await manager.close();
  const file = join(versions, "current.json");
  const saved = JSON.parse(readFileSync(file, "utf8"));
  // Previous pointer format omitted suspended builds.
  delete saved.suspended;
  writeFileSync(file, JSON.stringify(saved));
  source.offline = true;
  source.invalidProtocol = true;
  const restart = start();
  assert.equal((await finish(restart)).state, "unavailable");
  assert.equal(restart.status().install, undefined);
  assert.throws(() => restart.acquire(), /指纹引擎暂不可用/);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).suspended[0].build, saved.active);
  assert.ok(existsSync(join(versions, saved.active.id)));
  source.invalidProtocol = false;
  assert.deepEqual((await finish(restart, RETRY)).active, first.active);
  assert.equal(source.installs, 1);
});

test("a missing version directory requires new consent to reinstall the same official release", async (t) => {
  const { source, start, finish, versions, install } = fixture(t);
  const manager = start();
  const first = await install(manager);
  await manager.close();
  const saved = JSON.parse(readFileSync(join(versions, "current.json"), "utf8"));
  rmSync(join(versions, saved.active.id), { recursive: true });
  const restarted = start();
  assert.equal((await finish(restarted)).active, null);
  assert.equal(source.installs, 1);
  assert.deepEqual((await install(restarted)).active, first.active);
  assert.equal(source.installs, 2);
});

test("timeout retains the only cache and offline retries revalidate the same release", async (t) => {
  const { source, start, finish, versions, install } = fixture(t);
  const manager = start();
  const first = await install(manager);
  const old = manager.acquire();
  const failed = manager.acquire();
  source.failScore = true;
  source.offline = true;
  await assert.rejects(failed.score(route, [], signal), /timeout/);
  failed.release();
  assert.equal(manager.status().state, "unavailable");
  assert.throws(() => manager.acquire());
  t.mock.timers.tick(RETRY - 1);
  assert.equal(source.checks, 1);
  source.missingNode = true;
  assert.equal((await finish(manager, 1)).state, "unavailable");
  assert.equal((await finish(manager, RETRY)).state, "unavailable");
  source.missingNode = false;
  assert.deepEqual((await finish(manager, RETRY)).active, first.active);
  await assert.rejects(old.score(route, [], signal), /timeout/);
  old.release();
  assert.deepEqual(manager.status().active, first.active);
  source.failScore = false;
  const healthy = manager.acquire();
  await healthy.score(route, [], signal);
  source.failScore = true;
  await assert.rejects(healthy.score(route, [], signal));
  healthy.release();
  await manager.close();
  assert.equal(readdirSync(versions).length, 2);
  const restart = start();
  assert.deepEqual((await finish(restart)).active, first.active);
  assert.equal(source.installs, 1);
});

test("runtime failure rolls back immediately and a repeated score fault stays isolated across restart", async (t) => {
  const { source, start, finish, install } = fixture(t);
  const manager = start();
  await install(manager);
  source.pinnedRelease = release("2.0.0");
  await install(manager, CHECK);
  const broken = manager.acquire();
  source.failScore = true;
  await assert.rejects(broken.score(route, [], signal), /private score error/);
  assert.equal(broken.info.cliVersion, "2.0.0");
  assert.equal((await broken.challenges(signal))[0].prompt, "2.0.0");
  assert.equal(manager.status().active?.cliVersion, "1.0.0");
  assert.equal(manager.status().state, "fallback");
  assert.doesNotMatch(manager.status().message, /private/);
  broken.release();
  source.offline = true;
  assert.equal((await finish(manager, RETRY)).active?.cliVersion, "2.0.0");
  const repeated = manager.acquire();
  await assert.rejects(repeated.score(route, [], signal), /timeout/);
  repeated.release();
  assert.equal(manager.status().active?.cliVersion, "1.0.0");
  await manager.close();
  source.offline = false;
  const restart = start();
  assert.equal((await finish(restart)).active?.cliVersion, "1.0.0");
  assert.equal(restart.status().install, undefined);
  assert.equal(source.installs, 2);
  source.failScore = false;
  const old = restart.acquire();
  source.pinnedRelease = release("3.0.0");
  assert.equal((await install(restart, RETRY)).state, "ready");
  source.failChallenges = true;
  await assert.rejects(old.challenges(signal), /private challenge/);
  assert.equal(restart.status().active?.cliVersion, "3.0.0");
  old.release();
  const active = restart.acquire();
  await assert.rejects(active.challenges(signal), /private challenge/);
  active.release();
  assert.equal(restart.status().state, "unavailable");
  assert.throws(() => restart.acquire(), /指纹引擎暂不可用/);
  source.failChallenges = false;
  source.pinnedRelease = release("4.0.0");
  assert.equal((await install(restart, RETRY)).active?.cliVersion, "4.0.0");
});

test("reproducible protocol failures isolate both builds and allow a later release", async (t) => {
  const { source, start, finish, install } = fixture(t);
  const manager = start();
  await install(manager);
  source.pinnedRelease = release("2.0.0");
  await install(manager, CHECK);
  source.failChallenges = true;
  for (const version of ["2.0.0", "1.0.0"]) {
    const lease = manager.acquire();
    assert.equal(lease.info.cliVersion, version);
    await assert.rejects(lease.challenges(signal));
    lease.release();
  }
  await manager.close();
  source.invalidProtocol = true;
  const restart = start();
  assert.equal((await finish(restart)).state, "unavailable");
  source.invalidProtocol = false;
  assert.equal((await finish(restart, RETRY)).state, "unavailable");
  assert.equal(source.installs, 2);
  source.failChallenges = false;
  source.pinnedRelease = release("3.0.0");
  assert.equal((await install(restart, RETRY)).active?.cliVersion, "3.0.0");
});

test("caller abort, release and shutdown cancel pending work without rollback or concurrent installs", async (t) => {
  const { versions, source, start, finish, install } = fixture(t);
  const manager = start();
  const first = await install(manager);
  const a = manager.acquire();
  const b = manager.acquire();
  source.stallScore = true;
  const abort = new AbortController();
  const firstCall = a.score(route, [], abort.signal);
  const secondCall = b.score(route, [], signal);
  abort.abort();
  await assert.rejects(firstCall, { name: "AbortError" });
  b.release();
  await assert.rejects(secondCall, { name: "AbortError" });
  assert.deepEqual(manager.status(), first);
  source.pinnedRelease = release("2.0.0");
  source.stallInstall = true;
  const request = confirmation(manager);
  manager.install(request);
  assert.throws(() => manager.install(request));
  assert.equal(manager.status().state, "checking");
  const during = manager.acquire();
  assert.deepEqual(during.info, first.active);
  during.release();
  await until(() => source.installs === 2);
  t.mock.timers.tick(CHECK);
  await setImmediate();
  assert.equal(source.checks, 2);
  assert.equal(manager.status().state, "checking");
  assert.equal(source.installs, 2);
  const pending = assert.rejects(a.score(route, [], signal), { name: "AbortError" });
  await manager.close();
  await pending;
  a.release();
  await manager.close();
  assert.throws(() => manager.acquire());
  assert.throws(() => manager.install(request));
  t.mock.timers.tick(3 * CHECK);
  assert.equal(source.checks, 2);
  assert.equal(readdirSync(versions).length, 2);
  source.stallInstall = false;
  const restarted = start();
  assert.deepEqual((await finish(restarted)).active, first.active);
  assert.ok((await finish(restarted, CHECK)).install);
  assert.equal(source.installs, 2);
});

test("registry rejects unexpected package identity, remote URL, version and SHA-512 before npm", async (t) => {
  const { directory } = fixture(t);
  const item = release("0.0.1798136798414").lmfpd;
  const metadata = {
    name: "lmfpd", version: item.version,
    dist: { tarball: "https://registry.npmjs.org/lmfpd/-/lmfpd-" + item.version + ".tgz", integrity: item.integrity },
  };
  for (const change of [
    { name: "other" }, { version: "latest" }, { version: "../other" },
    { dist: { ...metadata.dist, tarball: "https://registry.npmjs.org.example.org/other.tgz" } },
    { dist: { ...metadata.dist, integrity: "sha1-unsupported" } },
  ]) {
    const source = new OfficialRegistry(async () => Buffer.from(JSON.stringify({ ...metadata, ...change })));
    await assert.rejects(source.latest(signal));
  }
  const requests: string[] = [];
  const source = new OfficialRegistry(async (url) => {
    requests.push(url);
    if (url === "https://registry.npmjs.org/lmfpd/latest") return Buffer.from(JSON.stringify(metadata));
    if (url === "https://registry.npmjs.org/lmfpd-sdk/latest") {
      const pkg = {
        name: "lmfpd-sdk", version: "1.0.0",
        dist: { tarball: "https://registry.npmjs.org/lmfpd-sdk/-/lmfpd-sdk-1.0.0.tgz", integrity: item.integrity },
      };
      return Buffer.from(JSON.stringify(pkg));
    }
    return Buffer.from("broken archive");
  });
  await assert.rejects(source.install(directory, await source.latest(signal), signal), /locked/);
  for (const name of ["lmfpd", "lmfpd-sdk"] as const) {
    const mismatch = { ...pinnedRelease, [name]: { ...pinnedRelease[name], integrity: item.integrity } };
    await assert.rejects(source.install(directory, mismatch, signal), /locked/);
  }
  assert.deepEqual(requests, [
    "https://registry.npmjs.org/lmfpd/latest", "https://registry.npmjs.org/lmfpd-sdk/latest",
  ]);
});
