// Where a project's state lives and how clients find (or start) its daemon.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";
import { ENGINE_ENTRY, ENGINE_VERSION, installCommand } from "./version.ts";

export interface DaemonInfo {
  pid: number;
  port: number;
  url: string;
  /** The project this client acts on (the engine itself serves every project). */
  project: string;
  startedAt: string;
  /** The engine build (absent in older engines), and the folder it runs from. */
  version?: string;
  entry?: string;
}

/** The engine's home: one engine per user, for every project (AGE_STATE_DIR moves it). */
export function engineDir(): string {
  return path.resolve(process.env.AGE_STATE_DIR ?? path.join(process.env.HOME ?? "/tmp", ".agent-graph"));
}

/** Before 0.5 each project had its own engine in <project>/.agent-graph. */
export function legacyStateDir(project: string): string {
  return path.join(path.resolve(project), ".agent-graph");
}

/** A short, stable, BPMN-id-safe name for a project: "<folder>-<hash>". It prefixes the
 *  process ids of the project's flows, so two repos can both have a "release" flow. */
export function projectSlug(project: string): string {
  const abs = path.resolve(project);
  let base = path.basename(abs).replace(/[^A-Za-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "project";
  if (!/^[A-Za-z]/.test(base)) base = `p-${base}`;
  return `${base}-${crypto.createHash("sha1").update(abs).digest("hex").slice(0, 4)}`;
}

/** Home for flows when there is no project (Claude Desktop chat starts servers in /). */
export function defaultHome(): string {
  return process.env.AGE_HOME ?? path.join(process.env.HOME ?? "/tmp", "AgentGraph");
}

/** The project a client acts on: AGE_PROJECT, else the nearest ancestor with flows/,
 *  else the git repo root, else cwd — or the library (~/AgentGraph) when cwd is / or
 *  the home dir itself. */
export function resolveProject(start = process.env.AGE_PROJECT ?? process.env.CLAUDE_PROJECT_DIR ?? process.cwd()): string {
  if (process.env.AGE_PROJECT && start === process.env.AGE_PROJECT) return path.resolve(start); // explicit wins
  const s = path.resolve(start);
  const home = path.resolve(process.env.HOME ?? "/");
  if (s === "/" || s === home) return defaultHome();
  let git: string | undefined;
  for (let dir = s; ; ) {
    if (dir === home) break; // ~/flows would make every folder one project
    if (fs.existsSync(path.join(dir, "flows"))) return dir;
    if (!git && fs.existsSync(path.join(dir, ".git"))) git = dir;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return git ?? s;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The user's running engine, if any (never starts one). `project` is recorded on the
 *  returned info for the caller's convenience. */
export async function findDaemon(project = defaultHome()): Promise<DaemonInfo | undefined> {
  const f = path.join(engineDir(), "daemon.json");
  let info: DaemonInfo;
  try {
    info = JSON.parse(fs.readFileSync(f, "utf8"));
  } catch {
    return undefined;
  }
  if (!alive(info.pid)) return undefined;
  // A live engine can be slow to answer (a big journal write, a busy handler). Keep
  // asking rather than report it gone: a caller would start a second engine on the
  // same journal.
  for (let i = 0; i < 5; i++) {
    try {
      const r = await fetch(`${info.url}/api/health`, { signal: AbortSignal.timeout(1500 + i * 1000) });
      if (r.ok) return { ...info, project: path.resolve(project) };
    } catch {
      /* retry */
    }
    if (!alive(info.pid)) return undefined;
  }
  return undefined;
}

/** Run `fn` while no other process is in here for `dir`. The pid lock files below are read, judged
 *  stale, removed and created in several steps; without this, two processes can judge the same dead
 *  owner and the slower one then removes the faster one's new lock. It is an OS file lock (through
 *  SQLite, as Node has no flock), so a process that dies in here leaves nothing to clean up. */
function withLockFiles<T>(dir: string, fn: () => T): T {
  fs.mkdirSync(dir, { recursive: true });
  const db = new (sqlite().DatabaseSync)(path.join(dir, "locks.db"));
  try {
    db.exec("PRAGMA busy_timeout = 10000");
    db.exec("BEGIN EXCLUSIVE");
    return fn();
  } finally {
    db.close(); // ends the transaction, which wrote nothing
  }
}

/** node:sqlite, without the "experimental" warning Node 22 prints on every command's stderr. */
function sqlite(): typeof import("node:sqlite") {
  const warn = process.emitWarning;
  process.emitWarning = () => {};
  try {
    return process.getBuiltinModule("node:sqlite");
  } finally {
    process.emitWarning = warn;
  }
}

/** The pid in a lock file: 0 when it is empty or unreadable, undefined when there is no file. */
function lockOwner(lock: string): number | undefined {
  try {
    return Number(fs.readFileSync(lock, "utf8").trim()) || 0;
  } catch (e: any) {
    if (e?.code === "ENOENT") return undefined;
    throw e;
  }
}

/** Create a pid lock file, replacing one that `stale` says is abandoned. Returns its release, or
 *  the pid of the owner that keeps it. */
function takeLock(dir: string, name: string, stale: (owner: number, ageMs: number) => boolean): (() => void) | number {
  const lock = path.join(dir, name);
  return withLockFiles(dir, () => {
    const owner = lockOwner(lock);
    if (owner !== undefined) {
      const age = Date.now() - (fs.statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? 0);
      if (!stale(owner, age)) return owner;
      fs.rmSync(lock, { force: true });
    }
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: "wx" });
    } catch (e: any) {
      // Installs from before locks.db don't wait for it: one was faster.
      if (e?.code === "EEXIST") return lockOwner(lock) ?? 0;
      throw e;
    }
    return () => {
      try {
        withLockFiles(dir, () => {
          if (lockOwner(lock) === process.pid) fs.rmSync(lock, { force: true });
        });
      } catch {
        /* left behind: it is taken over once this process is gone */
      }
    };
  });
}

/** The engine's single-writer guarantee: one process owns ~/.agent-graph (its journal).
 *  Held for the process's life via engine.lock (pid). A lock left by a dead process is
 *  taken over. Throws if another live engine holds it. */
export function acquireEngineLock(dir = engineDir()): () => void {
  // An empty file is a lock being written by an older install, unless it stays empty.
  const got = takeLock(dir, "engine.lock", (owner, age) => (owner ? owner === process.pid || !alive(owner) : age > 5_000));
  if (typeof got === "number") throw new Error(`another engine (pid ${got || "unknown"}) owns ${dir}; one engine per state dir`);
  return got;
}

/** Find the user's engine or start it detached (it outlives the Claude session, so
 *  timers and long agent jobs keep running), and make sure it knows `project`. */
export async function ensureDaemon(project: string): Promise<DaemonInfo> {
  let info = await findDaemon(project);
  if (!info) info = await startDaemon(project);
  await api(info, "/api/projects", { path: path.resolve(project) });
  return info;
}

/** starting.lock: whoever holds it is the only one that may start an engine. Returns its
 *  release, or undefined while another live client holds it. The holder keeps it fresh, so it
 *  can span a restart; a lock whose owner died, or that is 15 s old, is taken over. */
export function takeStartLock(dir: string): (() => void) | undefined {
  const release = takeLock(dir, "starting.lock", (owner, age) => age > 15_000 || (owner !== 0 && !alive(owner)));
  if (typeof release === "number") return undefined;
  const lock = path.join(dir, "starting.lock");
  const fresh = setInterval(() => {
    try {
      if (lockOwner(lock) === process.pid) fs.utimesSync(lock, new Date(), new Date());
    } catch {
      /* gone */
    }
  }, 2_000);
  fresh.unref();
  return () => {
    clearInterval(fresh);
    release();
  };
}

async function startDaemon(project: string): Promise<DaemonInfo> {
  // Several clients may start at once (sessions, hooks, the mod): one spawns, the rest wait.
  const release = takeStartLock(engineDir());
  try {
    if (release) spawnDaemon(engineDir());
    return await waitForDaemon(project);
  } finally {
    release?.();
  }
}

async function waitForDaemon(project: string): Promise<DaemonInfo> {
  for (let i = 0; i < 150; i++) {
    await new Promise((r) => setTimeout(r, 100));
    const info = await findDaemon(project);
    if (info) return info;
  }
  throw new Error(`engine did not start; see ${path.join(engineDir(), "daemon.log")}`);
}

/** Stop the running engine (if any) and start one from this install. The start lock is held
 *  throughout, so a client of another install waits for ours instead of starting its own.
 *  Without `force`, the engine itself refuses while steps run. */
export async function restartDaemon(project: string, force = false): Promise<{ old?: DaemonInfo; info: DaemonInfo }> {
  let release = takeStartLock(engineDir());
  for (const end = Date.now() + 20_000; !release; release = takeStartLock(engineDir())) {
    if (Date.now() > end) throw new Error("another client is starting or restarting the engine; try again");
    await new Promise((r) => setTimeout(r, 100));
  }
  const busy = (why: string) => new Error(`${why}: \`${installCommand("restart --force")}\``);
  try {
    const old = await findDaemon(project);
    if (old) {
      if (!force) {
        // Engines from before `ifIdle` ignore it and just stop, so look first. For those a step
        // that starts between the two calls is still interrupted (and retried after the start).
        const { running = [] } = await api<{ running?: unknown[] }>(old, "/api/state");
        if (running.length) throw busy(busyMessage(running.length));
      }
      await api(old, "/api/shutdown", { ifIdle: !force }).catch((e) => {
        throw e?.status === 409 ? busy(e.message) : e; // a step started since the look
      });
      if (!(await waitForExit(old.pid))) throw new Error(`the engine (pid ${old.pid}) did not exit; stop it yourself and run \`${installCommand("up")}\``);
    }
    spawnDaemon(engineDir());
    const info = await waitForDaemon(project);
    // `nage daemon` doesn't take the start lock: make sure the engine that answers is ours.
    if (info.version !== ENGINE_VERSION || info.entry !== ENGINE_ENTRY)
      throw new Error(`another engine (${info.version ?? "unversioned"}, ${info.entry ?? "unknown install"}, pid ${info.pid}) started during the restart, not this install's (${ENGINE_VERSION}, ${ENGINE_ENTRY}); run \`${installCommand("restart")}\` again`);
    await api(info, "/api/projects", { path: path.resolve(project) });
    return { old, info };
  } finally {
    release();
  }
}

/** Why a restart without --force is refused. The running engine sends this too, and it may be
 *  another install than the client's, so the client adds the command to run. */
export function busyMessage(n: number): string {
  return `${n} step(s) are running and would be interrupted; wait for them, or restart with --force`;
}

function spawnDaemon(dir: string) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const cli = fs.existsSync(path.join(here, "cli.js")) ? path.join(here, "cli.js") : path.join(here, "cli.ts");
  const out = fs.openSync(path.join(dir, "daemon.log"), "a");
  const { AGE_PROJECT: _p, ...env } = process.env;
  const child = spawn(process.execPath, [cli, "daemon"], { detached: true, stdio: ["ignore", out, out], env, cwd: dir });
  child.unref();
}

export async function api<T = any>(info: DaemonInfo, p: string, body?: unknown): Promise<T> {
  const r = await fetch(`${info.url}${p}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  const data = r.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text;
  if (!r.ok) throw Object.assign(new Error((data as any)?.error ?? `HTTP ${r.status}`), { status: r.status });
  return data as T;
}

/** A prompt's file for a `prompt: { resourceId }` binding: flows/prompts/<id>, or, for ids
 *  that carry their folder as nano-workforce's do ("prompts/fix-ci.md"), flows/<id>. */
export function promptFile(projectDir: string, resourceId: string): string {
  const inPrompts = path.join(projectDir, "flows", "prompts", resourceId);
  if (fs.existsSync(inPrompts)) return inPrompts;
  const inFlows = path.join(projectDir, "flows", resourceId);
  return fs.existsSync(inFlows) ? inFlows : inPrompts;
}

/** Wait until a process has exited (the engine, after a shutdown). */
async function waitForExit(pid: number, ms = 10_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (alive(pid)) {
    if (Date.now() > end) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
  return true;
}
