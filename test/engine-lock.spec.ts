import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { acquireEngineLock } from "../src/paths.ts";

test("one engine per state dir: a live owner blocks a second, a dead one is taken over", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "age-lock-"));
  const lock = path.join(dir, "engine.lock");
  // Another live process (our parent) owns it.
  fs.writeFileSync(lock, String(process.ppid));
  assert.throws(() => acquireEngineLock(dir), /another engine \(pid \d+\) owns/);
  // Its owner died: taken over.
  fs.writeFileSync(lock, "999999");
  const release = acquireEngineLock(dir);
  assert.equal(fs.readFileSync(lock, "utf8"), String(process.pid));
  release();
  assert.equal(fs.existsSync(lock), false);
});

const paths = new URL("../src/paths.ts", import.meta.url).href;

/** Processes that all find the same dead owner's lock and take it at the same moment. The rm is
 *  slowed down, so that one that judged the old lock stale removes it after another replaced it. */
async function contend(name: string, take: string): Promise<number> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "age-race-"));
  fs.writeFileSync(path.join(dir, name), "999999");
  const at = Date.now() + 2_000;
  const script = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const { rmSync } = fs;
    const nap = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    const i = Number(process.argv[1]);
    fs.rmSync = (...a) => { nap(i * 100); rmSync(...a); };
    syncBuiltinESMExports();
    const { ${take} } = await import(${JSON.stringify(paths)});
    nap(Math.max(0, ${at} - Date.now()));
    let got;
    try { got = ${take}(${JSON.stringify(dir)}); } catch {}
    console.log(got ? "held" : "refused");
    setTimeout(() => {}, 4_000); // stay alive: a holder's lock must not look dead
  `;
  const outs = await Promise.all(
    [0, 1, 2, 3].map(
      (i) =>
        new Promise<string>((resolve) => {
          const c = spawn(process.execPath, ["--input-type=module", "-e", script, String(i)], { stdio: ["ignore", "pipe", "inherit"] });
          let out = "";
          c.stdout.on("data", (d) => (out += d));
          c.on("close", () => resolve(out.trim()));
        }),
    ),
  );
  assert.ok(outs.every((o) => o === "held" || o === "refused"), outs.join());
  return outs.filter((o) => o === "held").length;
}

test("only one of several processes takes over a dead engine's lock", async () => {
  assert.equal(await contend("engine.lock", "acquireEngineLock"), 1);
});

test("only one of several clients takes over a dead client's start lock", async () => {
  assert.equal(await contend("starting.lock", "takeStartLock"), 1);
});

test("a lock file another install is still writing (empty) is not taken over until it is old", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "age-lock-"));
  const lock = path.join(dir, "engine.lock");
  fs.writeFileSync(lock, "");
  assert.throws(() => acquireEngineLock(dir), /another engine \(pid unknown\) owns/);
  fs.utimesSync(lock, new Date(0), new Date(0));
  acquireEngineLock(dir)();
  assert.equal(fs.existsSync(lock), false);
});
