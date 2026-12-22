import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { compareVersions, staleNote } from "../src/version.ts";

test("compareVersions orders major.minor.patch and ignores a pre-release suffix", () => {
  assert.ok(compareVersions("0.18.4", "0.19.0") < 0);
  assert.ok(compareVersions("0.19.0", "0.18.13") > 0);
  assert.ok(compareVersions("1.0.0", "0.99.99") > 0);
  assert.equal(compareVersions("0.19.0", "0.19.0-rc.1"), 0);
});

test("staleNote: only an engine older than the client is stale", () => {
  assert.match(staleNote({ version: "0.18.4" }, "0.19.0")!, /0\.18\.4.*0\.19\.0.*nage restart/);
  assert.match(staleNote({}, "0.19.0")!, /doesn't report a version/);
  assert.equal(staleNote({ version: "0.19.0" }, "0.19.0"), undefined);
  assert.equal(staleNote({ version: "0.20.0" }, "0.19.0"), undefined, "a newer engine is fine");
  assert.equal(staleNote({}, "unknown"), undefined, "a client that doesn't know its version can't judge");
});

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "src/cli.ts");

test("nage doctor flags a stale engine and nage restart replaces it", () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "age-ver-"));
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), "age-verp-"));
  fs.mkdirSync(path.join(proj, "flows"));
  const env = { ...process.env, AGE_STATE_DIR: state, AGE_PROJECT: proj, AGE_HOME: proj, AGE_NOTIFY: "off", AGE_NO_BROWSER: "1" };
  const nage = (...a: string[]) => spawnSync(process.execPath, [cli, ...a], { env, encoding: "utf8", timeout: 60_000 });
  try {
    const up = nage("up");
    assert.equal(up.status, 0, up.stderr);
    const info = path.join(state, "daemon.json");
    const first = JSON.parse(fs.readFileSync(info, "utf8"));
    assert.ok(first.version && first.entry, "the engine records its version and folder");

    let d = nage("doctor");
    assert.equal(d.status, 0, d.stdout + d.stderr);
    assert.match(d.stdout, /the engine is up to date/);

    // an engine from before this release: older version
    fs.writeFileSync(info, JSON.stringify({ ...first, version: "0.1.0" }));
    d = nage("doctor");
    assert.equal(d.status, 1);
    assert.match(d.stdout, /✗ The running engine is 0\.1\.0/);
    assert.match(nage("status").stderr, /warning: The running engine is 0\.1\.0/);

    const r = nage("restart");
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /running at http:\/\/localhost:\d+ \(was 0\.1\.0\)/);
    const second = JSON.parse(fs.readFileSync(info, "utf8"));
    assert.notEqual(second.pid, first.pid);
    assert.equal(nage("doctor").status, 0);
  } finally {
    nage("down");
  }
});
