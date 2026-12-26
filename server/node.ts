import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { basename } from "node:path";

let standalone: string | undefined;

function supportsEngine(version: string) {
  const match = /^v?(\d+)\.\d+\.\d+(?:-[\w.-]+)?$/.exec(version);
  return !!match && Number(match[1]) >= 25;
}

// Paseo may host plugins in an Electron Helper. An isolated child has no
// ELECTRON_RUN_AS_NODE and must start with a standalone Node executable.
export function nodeExecutable(): string {
  if (!process.versions.electron && supportsEngine(process.versions.node) &&
    /^(node|nodejs)(\.exe)?$/i.test(basename(process.execPath))) {
    return process.execPath;
  }
  if (standalone) return standalone;
  for (const path of ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"]) {
    try {
      if (!/^(node|nodejs)$/.test(basename(realpathSync(path)))) continue;
      const version = execFileSync(path, ["--version"], {
        shell: false, env: {}, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
        timeout: 1000, killSignal: "SIGKILL", maxBuffer: 256,
      });
      if (!supportsEngine(version.trim())) continue;
      standalone = path;
      return path;
    } catch {
      // Try the next standard installation.
    }
  }
  throw new Error("The fingerprint engine requires standalone Node.js 25 or later.");
}
