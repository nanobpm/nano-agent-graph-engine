// Which build this is, and whether a running engine is older than the client talking to it.
// The engine is one long-lived process per user, so after a plugin update it keeps running
// the old code until it is restarted; clients compare versions to say so.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** This build's version: set by the bundle (scripts/build.mjs), else the nearest package.json. */
export const ENGINE_VERSION: string = (() => {
  if (process.env.NAGE_VERSION) return process.env.NAGE_VERSION;
  try {
    let dir = path.dirname(fileURLToPath(import.meta.url));
    while (path.dirname(dir) !== dir) {
      const f = path.join(dir, "package.json");
      if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, "utf8")).version as string;
      dir = path.dirname(dir);
    }
  } catch {
    /* fall through */
  }
  return "unknown";
})();

/** The folder this build runs from (dist/ of a plugin install or a dev checkout, or src/). */
export const ENGINE_ENTRY: string = path.dirname(fileURLToPath(import.meta.url));

/** The shell command that runs this very install. Messages name it rather than `nage`, which a
 *  plugin install doesn't put on PATH, and which may be another install that wasn't updated.
 *  It names this process's own Node too: Claude Desktop runs the extension with its built-in
 *  one, so there may be no `node` on PATH. And it names this process's AGE_STATE_DIR, as the
 *  shell it is pasted into may not have it and would then act on another engine. */
export function installCommand(
  args: string,
  { platform, execPath, electron, PATH, stateDir, exists = fs.existsSync }: {
    platform: string;
    execPath: string;
    electron?: string;
    PATH?: string;
    stateDir?: string;
    exists?: (file: string) => boolean;
  } = {
    platform: process.platform,
    execPath: process.execPath,
    electron: process.versions.electron,
    PATH: process.env.PATH,
    stateDir: process.env.AGE_STATE_DIR,
  },
): string {
  const cli = ["cli.js", "cli.ts"].map((f) => path.join(ENGINE_ENTRY, f));
  const win = platform === "win32";
  // Single quotes, as a POSIX shell still expands $ and backticks inside double ones.
  const quote = (p: string) => (win ? `"${p}"` : `'${p.replaceAll("'", "'\\''")}'`);
  const setEnv = (name: string, value: string) => (win ? `set "${name}=${value}" && ` : `${name}=${value} `);
  // Absolute, as engineDir() resolves it: the shell may be in another folder.
  const dir = stateDir === undefined ? undefined : (win ? path.win32 : path.posix).resolve(stateDir);
  const state = dir === undefined ? "" : setEnv("AGE_STATE_DIR", win ? dir : quote(dir));
  const run = (node: string) => `${state}${node} ${quote(fs.existsSync(cli[0]) ? cli[0] : cli[1])} ${args}`;
  // An app's built-in Node can be the app's own (Electron) binary: without this it opens the app.
  if (electron) return run(`${setEnv("ELECTRON_RUN_AS_NODE", "1")}${quote(execPath)}`);
  // PowerShell doesn't run a quoted path, so use plain `node` there when that runs this same Node:
  // the first one on PATH, as a later one is shadowed.
  const first = win ? PATH?.split(";").map((d) => path.win32.join(d, "node.exe")).find((f) => exists(f)) : undefined;
  if (first?.toLowerCase() === execPath.toLowerCase()) return run("node");
  return run(quote(execPath));
}

/** <0, 0, >0 like a comparator, on major.minor.patch (a pre-release suffix is ignored). */
export function compareVersions(a: string, b: string): number {
  const n = (v: string) => v.split("-")[0].split(".").map((x) => parseInt(x, 10) || 0);
  const [x, y] = [n(a), n(b)];
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
}

export interface EngineBuild {
  version?: string;
  entry?: string;
}

/** Why a running engine is behind `self`, or undefined when it is current (or newer). An engine
 *  that reports no version predates this check, so it is older than any install that has it. */
export function staleNote(engine: EngineBuild, self: string = ENGINE_VERSION): string | undefined {
  if (self === "unknown") return undefined;
  const fix = `Restart it with \`${installCommand("restart")}\` (runs keep their state).`;
  if (!engine.version) return `The running engine is older than this install (${self}) and doesn't report a version. ${fix}`;
  if (engine.version === "unknown" || compareVersions(engine.version, self) >= 0) return undefined;
  return `The running engine is ${engine.version}, this install is ${self}: new features won't work until it restarts. ${fix}`;
}
