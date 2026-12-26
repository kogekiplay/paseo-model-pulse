import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync, realpathSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import { get } from "node:https";
import { basename, delimiter, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { nodeExecutable } from "./node";
import lock from "./runtime/package-lock.json" with { type: "json" };
import manifest from "./runtime/package.json" with { type: "json" };

const registry = "https://registry.npmjs.org";
const { "": root, ...dependencies } = lock.packages;
const version = z.string().max(128).regex(/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?$/);
const integrity = z.string().regex(/^sha512-[A-Za-z0-9+/]{85}[AQgw]==$/);
const artifact = z.object({ version, integrity });
export const releaseSchema = z.object({ lmfpd: artifact, "lmfpd-sdk": artifact });
export type Release = z.infer<typeof releaseSchema>;
export const pinnedRelease: Release = Object.freeze({
  lmfpd: Object.freeze(artifact.parse(dependencies["node_modules/lmfpd"])),
  "lmfpd-sdk": Object.freeze(artifact.parse(dependencies["node_modules/lmfpd-sdk"])),
});

export interface ReleaseSource {
  latest(signal: AbortSignal): Promise<Release>;
  install(directory: string, release: Release, signal: AbortSignal): Promise<void>;
}

async function download(url: string, limit: number, signal: AbortSignal): Promise<Buffer> {
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    get(url, { agent: false, rejectUnauthorized: true, signal }, resolve).on("error", reject);
  });
  return readDownload(response, limit);
}

export async function readDownload(response: IncomingMessage, limit: number) {
  // Never follow a redirect, including redirects to another registry.
  if (response.statusCode !== 200 || Number(response.headers["content-length"]) > limit) {
    response.destroy();
    throw new Error("Download failed.");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > limit) throw new Error("Download exceeds the size limit.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

function tarball(name: string, version: string) {
  return `${registry}/${name}/-/${basename(name)}-${version}.tgz`;
}

function sri(body: Buffer) {
  return "sha512-" + createHash("sha512").update(body).digest("base64");
}

function packageName(path: string) {
  // The last node_modules segment identifies the package, including its scope.
  const match = /^(?:node_modules\/((?:@[\w-][\w.-]*\/)?[\w-][\w.-]*)\/)+$/.exec(path + "/");
  if (!match) throw new Error("Invalid package path in runtime lock.");
  return match[1];
}

type LockedPackages = Record<string, { version: string; integrity: string; resolved: string }>;

// npm follows redirects. Rewrite only the resolved URLs in a private copy
// of the lock and serve only the exact, verified archives over loopback.
export async function withRegistry(
  read: typeof download, signal: AbortSignal, packages: LockedPackages,
  run: (url: string, local: LockedPackages) => Promise<void>,
) {
  const prefix = "/" + randomUUID() + "/";
  const stop = new AbortController();
  const lifetime = AbortSignal.any([signal, stop.signal]);
  const archives = new Map<string, string>();
  let url = "";
  let requests = 0;
  let running = 0;
  let remaining = 128 * 1024 * 1024;
  const server = createServer(async (req, res) => {
    const path = req.url ?? "";
    const key = path.slice(prefix.length);
    const expected = archives.get(key);
    if (!expected || req.method !== "GET" || !path.startsWith(prefix) || "http://" + req.headers.host + prefix !== url) {
      res.writeHead(403).end();
      return;
    }
    if (++requests > archives.size * 2 || running >= 4 || remaining <= 0) {
      res.writeHead(429).end();
      return;
    }
    running++;
    try {
      const deadline = AbortSignal.any([lifetime, AbortSignal.timeout(14_000)]);
      const body = await read(registry + "/" + key, 32 * 1024 * 1024, deadline);
      remaining -= body.length;
      if (remaining < 0 || sri(body) !== expected) throw new Error("Package integrity check failed.");
      res.writeHead(200, { "Content-Type": "application/octet-stream" }).end(body);
    } catch {
      res.writeHead(502).end();
    } finally {
      running--;
    }
  });
  server.maxConnections = 12;
  try {
    signal.throwIfAborted();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Local registry unavailable.");
    url = "http://127.0.0.1:" + address.port + prefix;
    signal.throwIfAborted();
    const local = structuredClone(packages);
    for (const [path, entry] of Object.entries(local)) {
      const { version, integrity } = artifact.parse(entry);
      if (entry.resolved !== tarball(packageName(path), version)) throw new Error("Untrusted runtime package source.");
      const key = entry.resolved.slice(registry.length + 1);
      archives.set(key, integrity);
      entry.resolved = url + key;
    }
    await run(url, local);
  } finally {
    stop.abort();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
}

function npmCli(bins: string[]) {
  // npm 11.17 added registry-path validation for --allow-remote=none.
  for (const bin of bins) {
    try {
      const cli = realpathSync(join(bin, "npm"));
      if (basename(cli) !== "npm-cli.js") continue;
      const pkg = JSON.parse(readFileSync(join(dirname(cli), "..", "package.json"), "utf8"));
      if (!/^\d+\.\d+\.\d+$/.test(pkg.version)) continue;
      const [major, minor] = pkg.version.split(".").map(Number);
      if (pkg.name === "npm" && (major > 11 || (major === 11 && minor >= 17))) return cli;
    } catch {
      // Try the next standard location.
    }
  }
  throw new Error("npm 11.17.0 or later is required.");
}

async function installDependencies(cwd: string, url: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const node = nodeExecutable();
  const bins = [dirname(node), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"];
  const child = spawnProcess(node, [
    npmCli(bins), "ci", "--prefix=" + cwd, "--ignore-scripts", "--no-audit", "--no-fund", "--no-update-notifier",
    "--no-bin-links", "--workspaces=false", "--allow-git=none", "--allow-remote=none",
    "--allow-directory=none", "--allow-file=none", "--replace-registry-host=never",
    "--registry=" + url, "--fetch-retries=1", "--fetch-timeout=15000", "--maxsockets=4",
  ], {
    cwd, stdio: "ignore", shell: false,
    env: {
      PATH: bins.join(delimiter), HOME: cwd, TMPDIR: cwd,
      NPM_CONFIG_CACHE: join(cwd, "cache"),
      NPM_CONFIG_USERCONFIG: join(cwd, "user.npmrc"),
      NPM_CONFIG_GLOBALCONFIG: join(cwd, "global.npmrc"),
    },
  });
  const stop = () => { void terminateProcess(child).catch(() => undefined); };
  try {
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code) => {
        if (code === 0) resolve();
        else reject(new Error("npm ci failed."));
      });
      signal.addEventListener("abort", stop, { once: true });
      if (signal.aborted) stop();
    });
  } finally {
    signal.removeEventListener("abort", stop);
  }
  signal.throwIfAborted();
}

export class OfficialRegistry implements ReleaseSource {
  private readonly read: typeof download;

  constructor(read = download) {
    this.read = read;
  }

  async latest(signal: AbortSignal): Promise<Release> {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
    const metadata = async (name: keyof Release) => {
      const body = await this.read(registry + "/" + name + "/latest", 1024 * 1024, deadline);
      const pkg = JSON.parse(body.toString("utf8"));
      const item = artifact.parse({ version: pkg.version, integrity: pkg.dist.integrity });
      if (pkg.name !== name || pkg.dist.tarball !== tarball(name, item.version)) {
        throw new Error("Unexpected package metadata.");
      }
      return item;
    };
    return { lmfpd: await metadata("lmfpd"), "lmfpd-sdk": await metadata("lmfpd-sdk") };
  }

  async install(directory: string, release: Release, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!isDeepStrictEqual(release, pinnedRelease)) {
      throw new Error("Release does not match the locked versions and SHA-512 digests.");
    }
    const cwd = join(directory, "install");
    await mkdir(cwd, { mode: 0o700 });
    try {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(90_000)]);
      await withRegistry(this.read, deadline, dependencies, async (url, local) => {
        const localLock = { ...lock, packages: { "": root, ...local } };
        await writeFile(join(cwd, "package.json"), JSON.stringify(manifest), { flag: "wx", signal: deadline });
        await writeFile(join(cwd, "package-lock.json"), JSON.stringify(localLock), { flag: "wx", signal: deadline });
        await installDependencies(cwd, url, deadline);
      });
      for (const [path, entry] of Object.entries(dependencies)) {
        const pkg = JSON.parse(await readFile(join(cwd, path, "package.json"), "utf8"));
        if (pkg.name !== packageName(path) || pkg.version !== entry.version) {
          throw new Error("Installed package does not match the runtime lock.");
        }
      }
      await rm(join(cwd, "node_modules", ".package-lock.json"), { force: true });
      deadline.throwIfAborted();
      await rename(join(cwd, "node_modules"), join(directory, "node_modules"));
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }
}
