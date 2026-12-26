import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { IncomingMessage } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { OfficialRegistry, pinnedRelease, readDownload, withRegistry } from "./registry";
import lock from "./runtime/package-lock.json" with { type: "json" };
import manifest from "./runtime/package.json" with { type: "json" };

const registry = "https://registry.npmjs.org/";
const archive = "@example/module/-/module-1.0.0.tgz";
const bytes = Buffer.from("local archive");
const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
const nested = "node_modules/parent/node_modules/@example/module";
const packages = { [nested]: { version: "1.0.0", resolved: registry + archive, integrity } };

test("the bundled manifest and complete runtime lock determine the pinned release", async () => {
  const { "": root, ...entries } = lock.packages;
  assert.deepEqual(manifest.dependencies, { lmfpd: "0.0.1798136798414", "lmfpd-sdk": "0.4.0" });
  assert.deepEqual(root.dependencies, manifest.dependencies);
  for (const name of ["lmfpd", "lmfpd-sdk"] as const) {
    const entry = entries[`node_modules/${name}`];
    assert.equal(entry.version, manifest.dependencies[name]);
    assert.deepEqual(pinnedRelease[name], { version: entry.version, integrity: entry.integrity });
  }
  assert.ok(Object.keys(entries).length > 2);
  await withRegistry(async () => assert.fail(), AbortSignal.timeout(5000), entries, async (url, local) => {
    assert.deepEqual(Object.keys(local), Object.keys(entries));
    for (const [path, entry] of Object.entries(entries)) {
      assert.ok(entry.resolved.startsWith(registry));
      assert.deepEqual(local[path], { ...entry, resolved: url + entry.resolved.slice(registry.length) });
    }
  });
});

test("the installer rejects any changed direct version or digest before downloading and cleans up on abort", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pulse-registry-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const requests: string[] = [];
  const source = new OfficialRegistry(async (url) => {
    requests.push(url);
    return bytes;
  });
  const controller = new AbortController();
  for (const name of ["lmfpd", "lmfpd-sdk"] as const) {
    for (const change of [{ version: "9.0.0" }, { integrity }]) {
      const release = { ...pinnedRelease, [name]: { ...pinnedRelease[name], ...change } };
      await assert.rejects(source.install(directory, release, controller.signal), /locked/);
    }
  }
  const pending = source.install(directory, structuredClone(pinnedRelease), controller.signal);
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.deepEqual(requests, []);
  assert.deepEqual(await readdir(directory), []);
});

test("the registry rejects untrusted sources, mismatched names, ranges and weak digests before npm", async () => {
  for (const change of [
    { resolved: "https://example.org/" + archive },
    { resolved: registry + "other/-/other-1.0.0.tgz" },
    { resolved: registry + archive + "?query" },
    { version: "^1.0.0" }, { integrity: "sha1-unsupported" },
  ]) {
    const invalid = { [nested]: { ...packages[nested], ...change } };
    let started = false;
    await assert.rejects(withRegistry(async () => assert.fail(), AbortSignal.timeout(5000), invalid, async () => {
      started = true;
    }));
    assert.equal(started, false);
  }
});

test("temporary registry forwards only locked GETs and verifies dependency bytes before serving", async () => {
  const requests: string[] = [];
  let corrupt = false;
  const upstream = async (url: string) => {
    requests.push(url);
    return corrupt ? Buffer.from("wrong bytes") : bytes;
  };
  let endpoint = "";
  await withRegistry(upstream, AbortSignal.timeout(5000), packages, async (url, local) => {
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/[\da-f-]+\/$/);
    endpoint = local[nested].resolved;
    assert.equal(endpoint, url + archive);
    assert.equal((await fetch(endpoint, { method: "POST" })).status, 403);
    for (const path of [
      "https://example.org", "../outside", archive + "?query", "-/ping", "@example%2fmodule", "other/-/other-1.0.0.tgz",
    ]) {
      assert.equal((await fetch(url + path)).status, 403);
    }
    assert.deepEqual(requests, []);
    assert.equal(await (await fetch(endpoint)).text(), bytes.toString());
    corrupt = true;
    assert.equal((await fetch(endpoint)).status, 502);
  });
  assert.deepEqual(requests, [registry + archive, registry + archive]);
  assert.equal(packages[nested].resolved, registry + archive);
  await assert.rejects(fetch(endpoint));
});

test("an upstream 302 is rejected before npm receives it and a failed install closes the listener", async () => {
  let endpoint = "";
  const redirect = new IncomingMessage(new Socket());
  redirect.statusCode = 302;
  redirect.headers.location = "https://example.org/redirect";
  const read = async () => readDownload(redirect, 1024);
  await assert.rejects(withRegistry(read, AbortSignal.timeout(5000), packages, async (url) => {
    endpoint = url + archive;
    const response = await fetch(endpoint, { redirect: "manual" });
    assert.equal(response.status, 502);
    assert.equal(response.headers.get("location"), null);
    assert.equal(redirect.destroyed, true);
    throw new Error("npm failed");
  }), /npm failed/);
  await assert.rejects(fetch(endpoint));
});
