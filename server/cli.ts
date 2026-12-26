import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, open, readdir, realpath, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { nodeExecutable } from "./node";

const MAX_PROCESSES = 2;
const MAX_BYTES = 2 * 1024 * 1024;
const TIMEOUT = 15_000;
let running = 0;
const waiting = new Set<() => void>();

async function reserve(signal: AbortSignal) {
  signal.throwIfAborted();
  if (running < MAX_PROCESSES) {
    running++;
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const start = () => {
      signal.removeEventListener("abort", cancel);
      resolve();
    };
    const cancel = () => {
      waiting.delete(start);
      reject(signal.reason);
    };
    waiting.add(start);
    signal.addEventListener("abort", cancel, { once: true });
  });
}

type Result = { code: number; json: unknown };

function runNode(cwd: string, reads: string[], args: string[], signal: AbortSignal): Promise<Result> {
  signal.throwIfAborted();
  const flags = ["--permission", "--no-allow-net", ...reads.map((path) => `--allow-fs-read=${path}`)];
  return new Promise((resolve, reject) => {
    const child = spawn(nodeExecutable(), [...flags, ...args], {
      cwd, env: { FPD_NO_UPDATE_CHECK: "1" }, windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    let size = 0;
    let failure: Error | undefined;
    const chunks: Buffer[] = [];
    const stop = () => { child.kill("SIGKILL"); };
    const fail = () => {
      failure ??= new Error("无法运行本地指纹引擎。");
      stop();
    };
    const timer = setTimeout(() => {
      failure = new Error("本地指纹引擎运行超时。");
      stop();
    }, TIMEOUT);
    signal.addEventListener("abort", stop, { once: true });
    child.once("error", fail);
    child.stdout.once("error", fail);
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BYTES) return fail();
      chunks.push(chunk);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      if (signal.aborted) return reject(signal.reason);
      if (failure) return reject(failure);
      if (code !== 0 && code !== 1) return reject(new Error("本地指纹引擎异常退出。"));
      try {
        resolve({ code, json: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
      } catch {
        // Parser errors and stderr may contain the submitted text.
        reject(new Error("本地指纹引擎未返回有效 JSON。"));
      }
    });
  });
}

// Keep package resolution in the version directory, outside Paseo's plugin bundle.
const SDK = `
  const entry = import.meta.resolve("lmfpd-sdk");
  if (!entry.startsWith(new URL("./node_modules/lmfpd-sdk/", import.meta.url).href)) process.exit(1);
  const sdk = await import(entry);
  process.stdout.write(JSON.stringify(sdk.generateChallenges(3)));
`;

// Clean up only our own orphaned inputs after a plugin process was killed.
async function removeOrphans(directory: string) {
  for (const name of await readdir(directory)) {
    const match = /^\.pulse-fpd-([1-9]\d{0,9})-[a-f0-9-]{36}\.json$/.exec(name);
    if (!match || Number(match[1]) === process.pid) continue;
    try {
      process.kill(Number(match[1]), 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") {
        await rm(join(directory, name), { force: true });
      }
    }
  }
}

async function engineDirectory(directory: string) {
  // Match the child's physical cwd while keeping the version itself a real directory.
  const path = resolve(directory);
  const cwd = join(await realpath(dirname(path)), basename(path));
  if (!(await lstat(cwd)).isDirectory()) throw new Error("Invalid fingerprint engine version directory.");
  return cwd;
}

export async function runSdk(directory: string, signal: AbortSignal) {
  await reserve(signal);
  try {
    const cwd = await engineDirectory(directory);
    const result = await runNode(cwd, [join(cwd, "node_modules/lmfpd-sdk")],
      ["--input-type=module", "--eval", SDK], signal);
    if (result.code !== 0) throw new Error("本地指纹 SDK 运行失败。");
    return result.json;
  } finally {
    release();
  }
}

export async function runCli(
  directory: string, signal: AbortSignal, outputs: { text: string; expected_count: number }[],
) {
  await reserve(signal);
  try {
    const cwd = await engineDirectory(directory);
    const modules = join(cwd, "node_modules");
    const path = join(cwd, `.pulse-fpd-${process.pid}-${randomUUID()}.json`);
    await removeOrphans(cwd);
    signal.throwIfAborted();
    const file = await open(path, "wx", 0o600);
    try {
      try {
        await file.writeFile(JSON.stringify(outputs));
      } finally {
        await file.close();
      }
      return await runNode(cwd, [modules, path],
        [join(modules, "lmfpd/bin/fpd.js"), "--input", path, "--json"], signal);
    } finally {
      await rm(path, { force: true });
    }
  } finally {
    release();
  }
}

function release() {
  const next = waiting.values().next().value;
  if (next) {
    waiting.delete(next);
    next();
  } else {
    running--;
  }
}
