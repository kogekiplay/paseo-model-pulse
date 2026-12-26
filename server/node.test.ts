import assert from "node:assert/strict";
import childProcess, { type ExecFileSyncOptions } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import { nodeExecutable } from "./node";

test("selects standalone Node 25+ and caches a successful fallback for older daemons", (t) => {
  const { versions, execPath } = process;
  t.after(() => {
    Object.defineProperty(process, "versions", { value: versions });
    process.execPath = execPath;
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  process.execPath = "/daemon/bin/node";
  const host = (node: string, electron?: string) => {
    Object.defineProperty(process, "versions", { value: { ...versions, node, electron } });
  };
  const paths = ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"];
  const probes: string[] = [];
  const options: ExecFileSyncOptions[] = [];
  let installed = false;
  t.mock.method(fs, "realpathSync", (path: string) => path);
  t.mock.method(childProcess, "execFileSync", (path: string, args: string[], config: ExecFileSyncOptions) => {
    probes.push([path, ...args].join(" "));
    options.push(config);
    if (path === paths[0]) return "v24.12.0\n";
    if (path === paths[1]) throw new Error("timeout");
    return installed ? "v25.0.0\n" : "invalid";
  });
  syncBuiltinESMExports();

  host("25.0.0");
  assert.equal(nodeExecutable(), process.execPath);
  assert.deepEqual(probes, []);

  host("26.0.0", "40.0.0");
  assert.throws(nodeExecutable, /standalone Node\.js 25/);
  assert.deepEqual(probes, paths.map((path) => path + " --version"));

  host("22.18.0");
  installed = true;
  probes.length = 0;
  assert.equal(nodeExecutable(), paths[2]);
  assert.equal(nodeExecutable(), paths[2]);
  assert.deepEqual(probes, paths.map((path) => path + " --version"));
  for (const config of options) {
    assert.equal(config.shell, false);
    assert.deepEqual(config.env, {});
    assert.ok(config.timeout && config.timeout > 0 && config.timeout <= 1000);
  }
});
