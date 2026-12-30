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
 *  plugin install doesn't put on PATH, and which may be another install that wasn't updated. */
export function installCommand(args: string): string {
  const cli = ["cli.js", "cli.ts"].map((f) => path.join(ENGINE_ENTRY, f));
  return `node "${fs.existsSync(cli[0]) ? cli[0] : cli[1]}" ${args}`;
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
