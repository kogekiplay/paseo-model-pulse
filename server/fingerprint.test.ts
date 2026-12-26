import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { EngineInfo, Route } from "../shared/pulse";
import { runCli } from "./cli";
import { EngineManager } from "./engine";
import { fingerprintResult, generateChallenges, selfTest, type FingerprintSample } from "./fingerprint";

const signal = new AbortController().signal;
const route: Route = {
  provider: "codex", model: "codex/gpt-test", host: "local", mode: null, effort: null,
  tier: null, runtimeModel: "gpt-test-mini", runtimeEffort: null, warnings: [],
};
const info: EngineInfo = {
  cliVersion: "1.0.0", sdkVersion: "2.0.0", referenceSha256: "a".repeat(64), models: 4,
};
const samples: FingerprintSample[] = [300, 301, 302].map((expected_count, index) => {
  const bytes = createHash("shake256", { outputLength: expected_count * 2 }).update(String(index)).digest();
  const numbers: number[] = [];
  for (let i = 0; i < bytes.length; i += 2) {
    const first = bytes[i] + 1;
    const second = bytes[i + 1] + 1;
    const last = numbers.at(-1) ?? 0;
    numbers.push(Math.abs(first - last) > Math.abs(second - last) ? first : second);
  }
  return { status: "answer", expected_count, text: numbers.join(", ") };
});

function fixture(t: TestContext) {
  const root = fileURLToPath(new URL("../.pulse-check/", import.meta.url));
  mkdirSync(root, { recursive: true });
  const directory = mkdtempSync(join(root, "adapter-dev-test-"));
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  const sdk = join(directory, "node_modules/lmfpd-sdk");
  const bin = join(directory, "node_modules/lmfpd/bin");
  mkdirSync(sdk, { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(sdk, "package.json"), JSON.stringify({ type: "module", exports: "./index.js" }));
  writeFileSync(join(sdk, "index.js"), `
    export function generateChallenges() {
      return [300, 301, 302].map(n => ({ id: "fixture-" + n, prompt: n + " integers", expected_count: n }));
    }
  `);
  const cli = (source: string) => writeFileSync(join(bin, "fpd.js"), source);
  const inputs = () => readdirSync(directory).filter((name) => name.startsWith(".pulse-fpd-"));
  return { directory, cli, inputs, sdk };
}

function ranked(overrides: Record<string, unknown> = {}) {
  const results = ["gpt-test-mini", "gpt-Test", "other", "gpt-test"].map((model, index) => ({
    model, display_name: index === 0 ? "gpt-test" : model,
    score: 4 - index, probability: [0.7, 0.2, 0.08, 0.02][index],
  }));
  const analysis = {
    prediction: results[0].model, results, used_outputs: 3,
    probability: 0.7, probability_status: "reference_calibrated", probability_scope: "reference-closed-set",
    calibration: { method: "ranking-temperature", run: "fixture", tau: 1, sha256: "b".repeat(64) },
    evidence: { reason: "private evidence" }, sequence: { model_like: true }, ...overrides,
  };
  return {
    schema: "fpd-detection-v1",
    bank: { reference_sha256: info.referenceSha256, models: info.models },
    cancelled: false, requested_rounds: 1, completed_rounds: 1, scored_rounds: 1, analysis,
    rounds: [{
      index: 1, analysis,
      samples: samples.map(({ expected_count }) => ({
        state: "complete", count: expected_count, expectedCount: expected_count, rawText: "private sample",
      })),
    }],
  };
}

function emit(report: unknown, code = 0) {
  return `process.stdout.write(${JSON.stringify(JSON.stringify(report))}); process.exitCode = ${code};`;
}

test("uses the pinned SDK, exact model IDs across the full ranking, and a compact summary", async (t) => {
  const { directory, cli, sdk, inputs } = fixture(t);
  const challenges = await generateChallenges(directory, signal);
  assert.deepEqual(challenges.map(c => c.id), ["fixture-300", "fixture-301", "fixture-302"]);
  cli(emit(ranked()));
  const result = await fingerprintResult(directory, info, route, samples, signal);
  assert.equal(result.decision, "scored");
  assert.equal(result.valid, 3);
  assert.equal(result.confidence, 0.7);
  assert.equal(result.target, "gpt-test");
  assert.equal(result.rank, 4);
  assert.deepEqual(result.top.map(r => r.model), ["gpt-test-mini", "gpt-Test", "other"]);
  assert.equal(result.builtAt, null);
  assert.deepEqual(result.engine, info);
  assert.match(result.notes.join(""), /复测/);
  assert.doesNotMatch(JSON.stringify(result), /private/);
  assert.deepEqual(inputs(), []);
  writeFileSync(join(sdk, "index.js"), "export function generateChallenges(){ return []; }");
  await assert.rejects(selfTest(directory, signal), /协议/);
  rmSync(sdk, { recursive: true });
  await assert.rejects(generateChallenges(directory, signal));
});

test("rejects duplicate, empty and oversized SDK challenges", async (t) => {
  const { directory, sdk } = fixture(t);
  const challenges = await generateChallenges(directory, signal);
  for (const bad of [
    { id: challenges[0].id }, { prompt: "  " }, { prompt: " " + challenges[0].prompt },
    { expected_count: 0 }, { expected_count: 1_000_000 },
  ]) {
    const invalid = [...challenges.slice(0, 2), { ...challenges[2], ...bad }];
    writeFileSync(join(sdk, "index.js"), `export function generateChallenges(){return ${JSON.stringify(invalid)}}`);
    await assert.rejects(generateChallenges(directory, signal), /协议/);
  }
});

test("a release can change counts, valid values, thresholds and calibration without quarantining short replies", async (t) => {
  const { directory, sdk, cli } = fixture(t);
  writeFileSync(join(sdk, "index.js"), `
    export function generateChallenges() {
      return [48, 48, 412].map((expected_count, i) => ({
        id: "new-" + i, prompt: ["甲题", "乙题", "丙题"][i], expected_count,
      }));
    }
  `);
  cli(`
    const inputs = JSON.parse(require("node:fs").readFileSync(process.argv[3], "utf8"));
    const report = ${JSON.stringify(ranked())};
    const round = report.rounds[0];
    round.samples = inputs.map(({ text, expected_count }) => {
      const count = (text.match(/\\d+/g) ?? []).length;
      return { expectedCount: expected_count, count, state: count >= expected_count - 2 ? "complete" : "failed" };
    });
    const used = round.samples.filter(s => s.state === "complete").length;
    if (!used) {
      report.scored_rounds = 0;
      delete report.analysis;
      delete round.analysis;
      round.error = "réponses rejetées";
      process.exitCode = 1;
    } else {
      const a = report.analysis;
      a.used_outputs = used;
      a.decision = used === 3 ? "scored" : "partial";
      a.probability_status = "unavailable";
      a.probability_scope = a.probability = a.calibration = null;
      for (const candidate of a.results) candidate.probability = null;
      round.analysis = a;
    }
    process.stdout.write(JSON.stringify(report));
  `);
  const release = { version: "3.1.0", integrity: "sha512-" + createHash("sha512").update("fixture").digest("base64") };
  const manager = new EngineManager(directory, {
    source: {
      pinnedRelease: { lmfpd: release, "lmfpd-sdk": release },
      async latest() { return { lmfpd: release, "lmfpd-sdk": release }; },
      async install(stage) {
        cpSync(join(directory, "node_modules"), join(stage, "node_modules"), { recursive: true });
      },
    },
  });
  async function waitForEngine() {
    for (let i = 0; i < 250 && manager.status().state === "checking"; i++) await delay(20);
    return manager.status();
  }
  try {
    const { install } = await waitForEngine();
    assert.ok(install);
    manager.install({ agentId: "fixture", ...install, confirmed: true });
    assert.equal((await waitForEngine()).state, "ready");
    const lease = manager.acquire();
    try {
      const tasks = await lease.challenges(signal);
      assert.deepEqual(tasks.map(t => t.expected_count), [48, 48, 412]);
      const answers: FingerprintSample[] = tasks.map(({ expected_count }, i) => ({
        status: "answer", expected_count, text: Array(expected_count).fill(600 + i).join(", "),
      }));
      const full = await lease.score(route, answers, signal);
      assert.equal(full.decision, "scored");
      assert.equal(full.confidence, null);
      assert.equal(full.rank, 4);
      const short = { ...answers[2], text: Array(300).fill(602).join(" ") };
      const mixed = await lease.score(route, [answers[0], answers[1], short], signal);
      assert.equal(mixed.decision, "partial");
      assert.equal(mixed.valid, 2);
      const rejected = await lease.score(route, [short, { ...answers[0], text: "拒答" }], signal);
      assert.equal(rejected.decision, "unscorable");
      assert.equal(rejected.valid, 0);
      assert.doesNotMatch(JSON.stringify(rejected), /rejetées|拒答/);
    } finally {
      lease.release();
    }
    assert.equal(manager.status().state, "ready");
    manager.acquire().release();
  } finally {
    await manager.close();
  }
});

test("requires closed-set calibration and exact answer lengths for confidence", async (t) => {
  const { directory, cli } = fixture(t);
  for (const changes of [{ calibration: null }, { probability_scope: null }]) {
    cli(emit(ranked(changes)));
    const result = await fingerprintResult(directory, info, route, samples, signal);
    assert.equal(result.confidence, null);
    assert.equal(result.rank, 4);
  }
  for (const size of [250, 305]) {
    const report = ranked();
    report.rounds[0].samples[0].count = Math.min(size, 300);
    if (size > 300) report.rounds[0].samples[0].state = "truncated";
    cli(emit(report));
    const first = { ...samples[0], text: Array(size).fill("51").join(",") };
    const result = await fingerprintResult(directory, info, route, [first, ...samples.slice(1)], signal);
    assert.equal(result.confidence, null);
    assert.match(result.notes.join(""), size > 300 ? /截断/ : /不完整/);
  }
});

test("rejects malformed or inconsistent reports and hides subprocess output from errors", async (t) => {
  const { directory, cli, inputs } = fixture(t);
  const score = () => fingerprintResult(directory, info, route, samples, signal);
  const unsorted = ranked();
  unsorted.analysis.results[2].score = 6;
  const repeated = ranked();
  repeated.analysis.results[2].model = repeated.analysis.results[1].model;
  for (const script of [
    emit(unsorted),
    emit(repeated),
    emit({ ...ranked(), bank: { reference_sha256: info.referenceSha256, models: 5 } }),
    emit(ranked(), 1),
    emit({ ...ranked(), cancelled: true }),
    emit({ ...ranked(), schema: "fpd-detection-batch-v1" }),
    emit({ ...ranked(), bank: { reference_sha256: "c".repeat(64), models: 4 } }),
    emit(ranked({ used_outputs: 2 })),
    emit(ranked({ decision: "partial" })),
    emit(ranked({ prediction: "other" })),
    emit(ranked({ probability: 1.5 })),
    emit({ ...ranked(), analysis: undefined }),
    emit(ranked(), 130),
    'console.error("private diagnostic"); console.log("private malformed output"); process.exitCode = 1;',
    'process.stdout.write("private".repeat(400000));',
  ]) {
    cli(script);
    await assert.rejects(score(), (error: Error) => {
      assert.doesNotMatch(error.message, /private/);
      return true;
    });
    assert.deepEqual(inputs(), []);
  }
});

test("distinguishes too few numbers from a detector failure on exit 1", async (t) => {
  const { directory, cli } = fixture(t);
  const short = [{ ...samples[0], text: "1, 2" }];
  const score = () => fingerprintResult(directory, info, route, short, signal);
  const report = {
    ...ranked(), analysis: undefined, scored_rounds: 0,
    rounds: [{
      index: 1, samples: [{ state: "failed", count: 2, expectedCount: 300 }],
      error: "新版样本要求未满足",
    }],
  };
  cli(emit(report, 1));
  assert.equal((await score()).decision, "unscorable");
  report.rounds[0].samples[0].state = "complete";
  cli(emit(report, 1));
  await assert.rejects(score(), /协议/);
});

test("performs no child work for excluded answers, and propagates cancellation", async () => {
  const ignored: FingerprintSample[] = [
    { ...samples[0], status: "tool" }, { ...samples[1], status: "invalid" },
    { ...samples[2], status: "rate_limit" },
  ];
  const result = await fingerprintResult("", info, route, ignored, signal);
  assert.equal(result.valid, 0);
  assert.equal(result.decision, "unscorable");
  assert.match(result.notes.join(""), /工具.*无效.*限流/);
  await assert.rejects(fingerprintResult("", info, route, ignored, AbortSignal.abort()), { name: "AbortError" });
});

test("SDK and CLI resolve parent aliases but reject a symlinked engine version directory", async (t) => {
  const { directory, cli, inputs } = fixture(t);
  const aliases = mkdtempSync(join(tmpdir(), "pulse-alias-"));
  t.after(() => rmSync(aliases, { recursive: true, force: true }));
  symlinkSync(dirname(directory), join(aliases, "home"), "junction");
  const version = join(aliases, "home", basename(directory));
  assert.equal((await generateChallenges(version, signal)).length, 3);
  cli(`
    const assert = require("node:assert/strict");
    const input = process.argv[3];
    assert.equal(require("node:path").dirname(input), process.cwd());
    assert.equal(process.permission.has("fs.read", process.cwd()), false);
    process.stdout.write(require("node:fs").readFileSync(input));
  `);
  const answers = [{ text: "42", expected_count: 1 }];
  assert.deepEqual((await runCli(version, signal, answers)).json, answers);
  assert.deepEqual(inputs(), []);

  const link = join(aliases, "version");
  symlinkSync(directory, link, "junction");
  await assert.rejects(generateChallenges(link, signal), /version directory/);
  await assert.rejects(runCli(link, signal, answers), /version directory/);
});

test("passes a private offline input to an isolated child and reaps abandoned inputs", async (t) => {
  const { directory, cli, inputs } = fixture(t);
  writeFileSync(join(directory, "private.txt"), "read denied");
  writeFileSync(join(directory, `.pulse-fpd-2147483646-${randomUUID()}.json`), "orphan", { mode: 0o600 });
  cli(`
    const fs = require("node:fs");
    const assert = require("node:assert/strict");
    const [flag, path, json] = process.argv.slice(2);
    assert.equal(flag, "--input");
    assert.equal(json, "--json");
    assert.equal(process.env.FPD_NO_UPDATE_CHECK, "1");
    assert.equal(process.env.PULSE_TEST_MARKER, undefined);
    if (process.platform !== "win32") assert.equal(fs.statSync(path).mode & 0o777, 0o600);
    const [answer] = JSON.parse(fs.readFileSync(path, "utf8"));
    assert.deepEqual(Object.keys(answer).sort(), ["expected_count", "text"]);
    assert.equal(answer.text.startsWith("private\\n"), true);
    assert.throws(() => fs.readFileSync("private.txt"), { code: "ERR_ACCESS_DENIED" });
    for (const scope of ["net", "child", "fs.write"]) assert.equal(process.permission.has(scope), false);
    const socket = new (require("node:net").Socket)();
    socket.once("error", error => {
      assert.equal(error.code, "ERR_ACCESS_DENIED");
      ${emit(ranked())}
    });
    socket.connect(1, "127.0.0.1");
  `);
  const first = { ...samples[0], text: "private\n" + samples[0].text };
  const result = await fingerprintResult(directory, info, route, [first, ...samples.slice(1)], signal);
  assert.equal(result.decision, "scored");
  assert.doesNotMatch(JSON.stringify(result), /private/);
  assert.deepEqual(inputs(), []);
});

test("bounds simultaneous CLI processes, cancels queued/running jobs and cleans up on exit", async (t) => {
  const { directory, cli, inputs } = fixture(t);
  cli("setInterval(() => {}, 1000);");
  const controllers = [new AbortController(), new AbortController(), new AbortController()];
  const jobs = controllers.map(({ signal }) => assert.rejects(
    runCli(directory, signal, [samples[0]]), { name: "AbortError" },
  ));
  try {
    for (let i = 0; i < 100 && inputs().length < 2; i++) await delay(20);
    await delay(100);
    assert.equal(inputs().length, 2);
    controllers[2].abort();
    await jobs[2];
    assert.equal(inputs().length, 2);
  } finally {
    for (const controller of controllers) controller.abort();
    await Promise.all(jobs);
  }
  assert.deepEqual(inputs(), []);
  cli(emit({ ready: true }));
  assert.deepEqual((await runCli(directory, signal, [samples[0]])).json, { ready: true });
});

const real = process.env.PULSE_TEST_ENGINE_DIR;
test("official lmfpd and lmfpd-sdk offline replay", { skip: !real }, async () => {
  assert.ok(real);
  const version = (name: string) => JSON.parse(
    readFileSync(join(real, "node_modules", name, "package.json"), "utf8"),
  ).version;
  const engine: EngineInfo = {
    cliVersion: version("lmfpd"), sdkVersion: version("lmfpd-sdk"), ...await selfTest(real, signal),
  };
  assert.match(engine.referenceSha256, /^[a-f0-9]{64}$/);
  assert.ok(engine.models > 0);
  const score = (items: FingerprintSample[]) => fingerprintResult(real, engine, route, items, signal);
  const scored = await score(samples);
  assert.equal(scored.decision, "scored");
  assert.equal(scored.valid, 3);
  assert.equal(scored.top.length, 3);
  assert.ok(scored.confidence !== null);
  assert.equal(scored.rank, null);
  const duplicate = { ...samples[1], text: samples[0].text.replaceAll(", ", " ") };
  const partial = await score([samples[0], duplicate, { ...samples[2], status: "tool" }]);
  assert.equal(partial.decision, "partial");
  assert.equal(partial.valid, 1);
  assert.equal(partial.confidence, null);
  assert.match(partial.notes.join(""), /重复/);
  const short = { ...samples[0], text: "17, 3" };
  const insufficient = await score([short]);
  assert.equal(insufficient.decision, "unscorable");
  assert.equal(insufficient.valid, 0);
  const prefix = { ...samples[0], text: samples[1].text.split(", ").slice(0, 100).join(" ") };
  const mixed = await score([prefix, ...samples.slice(1)]);
  assert.equal(mixed.decision, "partial");
  assert.equal(mixed.valid, 2);
  const ordered = Array.from({ length: 300 }, (_, i) => i + 1).join(" ");
  const rejected = await score([{ ...samples[0], text: ordered }]);
  assert.equal(rejected.decision, "not_model");
  assert.equal(rejected.valid, 1);
  assert.equal(rejected.top.length, 0);
  const extra = { ...samples[0], text: samples[0].text + ", 7" };
  const truncated = await score([extra, ...samples.slice(1)]);
  assert.equal(truncated.confidence, null);
  assert.match(truncated.notes.join(""), /截断/);
});
