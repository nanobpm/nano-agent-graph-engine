import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Host } from "../src/daemon.ts";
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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A state dir and a project whose "slow" flow runs one step for a minute. */
function sandbox() {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "age-rs-"));
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), "age-rsp-"));
  fs.mkdirSync(path.join(proj, "flows"));
  fs.writeFileSync(
    path.join(proj, "flows/slow.flow.ts"),
    `import { defineFlow } from "agent-graph-engine";
export const slow = defineFlow("slow", (w) => {
  w.run("nap", () => new Promise((r) => setTimeout(r, 60_000)));
});
`,
  );
  const env = { ...process.env, AGE_STATE_DIR: state, AGE_PROJECT: proj, AGE_HOME: proj, AGE_NOTIFY: "off", AGE_NO_BROWSER: "1" };
  const run = (script: string, ...a: string[]) =>
    new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
      const c = spawn(process.execPath, [script, ...a], { env });
      let stdout = "";
      let stderr = "";
      c.stdout.on("data", (d) => (stdout += d));
      c.stderr.on("data", (d) => (stderr += d));
      c.on("close", (status) => resolve({ status, stdout, stderr }));
    });
  const info = () => JSON.parse(fs.readFileSync(path.join(state, "daemon.json"), "utf8"));
  return { state, proj, env, run, info };
}

test("the engine itself refuses an ifIdle shutdown while a step runs; --force restarts", async () => {
  const { run, info } = sandbox();
  try {
    const s = await run(cli, "start", "slow");
    assert.equal(s.status, 0, s.stderr);
    const first = info();
    for (let i = 0; ; i++) {
      const { running } = (await (await fetch(`${first.url}/api/state`)).json()) as { running: unknown[] };
      if (running.length) break;
      assert.ok(i < 100, "the step starts");
      await sleep(100);
    }
    // No client-side look first: the refusal is the engine's.
    const r = await fetch(`${first.url}/api/shutdown`, { method: "POST", body: JSON.stringify({ ifIdle: true }) });
    assert.equal(r.status, 409);
    assert.match(((await r.json()) as { error: string }).error, /1 step\(s\) are running.*--force/);
    const refused = await run(cli, "restart");
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /1 step\(s\) are running/);
    assert.equal(info().pid, first.pid);
    const forced = await run(cli, "restart", "--force");
    assert.equal(forced.status, 0, forced.stderr);
    assert.notEqual(info().pid, first.pid);
  } finally {
    await run(cli, "down");
  }
});

test("once a shutdown is accepted, no step starts before the engine exits", async () => {
  const { state, proj } = sandbox();
  const home = process.env.AGE_HOME;
  process.env.AGE_HOME = proj;
  const host = new Host(state);
  try {
    await host.reload();
    host.run();
    assert.equal(host.quiesce(true), true);
    host.start("slow");
    await sleep(1_200); // two ticks
    assert.equal(host.running.size, 0);
  } finally {
    host.stop();
    if (home === undefined) delete process.env.AGE_HOME;
    else process.env.AGE_HOME = home;
  }
});

/** Another install (0.1.0), and an old engine that takes 3 s to exit after its shutdown. */
async function slowOldEngine(state: string) {
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "age-other-"));
  fs.cpSync(path.join(root, "src"), path.join(other, "src"), { recursive: true });
  fs.symlinkSync(path.join(root, "node_modules"), path.join(other, "node_modules"));
  fs.writeFileSync(path.join(other, "package.json"), JSON.stringify({ name: "@nanobpm/nano-agent-graph-engine", version: "0.1.0", type: "module" }));
  const old = spawn(process.execPath, ["-e", `
    const fs = require("node:fs"), http = require("node:http");
    const s = http.createServer((q, r) => {
      r.setHeader("content-type", "application/json");
      r.end(JSON.stringify({ ok: true, running: [] }));
      if (q.url === "/api/shutdown") { fs.writeFileSync(process.argv[1] + "/stopping", ""); s.close(); s.closeIdleConnections(); setTimeout(() => process.exit(0), 3000); }
    });
    s.listen(0, "127.0.0.1", () => fs.writeFileSync(process.argv[1] + "/daemon.json", JSON.stringify({ pid: process.pid, port: s.address().port, url: "http://127.0.0.1:" + s.address().port, startedAt: "" })));
  `, state], { stdio: "ignore" });
  const appears = async (f: string) => {
    for (let i = 0; !fs.existsSync(path.join(state, f)); i++) {
      assert.ok(i < 200, `${f} appears`);
      await sleep(50);
    }
  };
  await appears("daemon.json");
  return { cli: path.join(other, "src/cli.ts"), old, stopping: () => appears("stopping") };
}

test("a client of another install that connects during a restart gets the new engine", async () => {
  const { state, run, info } = sandbox();
  const other = await slowOldEngine(state);
  try {
    const restart = run(cli, "restart");
    await other.stopping();
    const up = run(other.cli, "up");
    const r = await restart;
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /\(was unversioned\)/);
    assert.equal((await up).status, 0);
    assert.equal(info().entry, path.join(root, "src"));
    assert.equal(fs.existsSync(path.join(state, "starting.lock")), false);
  } finally {
    other.old.kill();
    await run(cli, "down");
  }
});

test("nage restart fails when an engine of another install took over", async () => {
  const { state, run } = sandbox();
  const other = await slowOldEngine(state);
  try {
    const restart = run(cli, "restart");
    await other.stopping();
    const rival = run(other.cli, "daemon"); // started directly: no start lock
    const r = await restart;
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stderr, /another engine \(0\.1\.0, .*started during the restart/);
    await run(cli, "down");
    await rival;
  } finally {
    other.old.kill();
    await run(cli, "down");
  }
});

test("nage mcp --http warns each client once about a stale engine, not on every request", async () => {
  const { state, env, run, info } = sandbox();
  assert.equal((await run(cli, "up")).status, 0);
  fs.writeFileSync(path.join(state, "daemon.json"), JSON.stringify({ ...info(), version: "0.1.0" }));
  const probe = net.createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  const { port } = probe.address() as net.AddressInfo;
  await new Promise((r) => probe.close(r));
  const mcp = spawn(process.execPath, [cli, "mcp", "--http", String(port)], { env, stdio: ["ignore", "ignore", "pipe"] });
  const post = async (client: string, method: string, params: unknown) => {
    const r = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "user-agent": client },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return r.text();
  };
  const init = (client: string) => post(client, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: client, version: "1" } });
  const warned = async (client: string) => {
    const out = await post(client, "tools/call", { name: "flow_status", arguments: {} });
    assert.match(out, /"content"/);
    return /The running engine is 0\.1\.0/.test(out);
  };
  try {
    await new Promise<void>((resolve, reject) => {
      mcp.stderr.on("data", (d) => String(d).includes("/mcp") && resolve());
      mcp.on("exit", () => reject(new Error("nage mcp exited")));
    });
    await init("a");
    assert.equal(await warned("a"), true);
    assert.equal(await warned("a"), false, "the same client is not told again");
    await init("b");
    assert.equal(await warned("b"), true, "another client is told");
    assert.equal(await warned("a"), false);
    await init("a");
    assert.equal(await warned("a"), true, "a new connection is told");
  } finally {
    mcp.kill();
    await run(cli, "down");
  }
});
