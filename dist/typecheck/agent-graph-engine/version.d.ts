/** This build's version: set by the bundle (scripts/build.mjs), else the nearest package.json. */
export declare const ENGINE_VERSION: string;
/** The folder this build runs from (dist/ of a plugin install or a dev checkout, or src/). */
export declare const ENGINE_ENTRY: string;
/** The shell command that runs this very install. Messages name it rather than `nage`, which a
 *  plugin install doesn't put on PATH, and which may be another install that wasn't updated.
 *  It names this process's own Node too: Claude Desktop runs the extension with its built-in
 *  one, so there may be no `node` on PATH. And it names this process's AGE_STATE_DIR, as the
 *  shell it is pasted into may not have it and would then act on another engine. */
export declare function installCommand(args: string, { platform, execPath, electron, PATH, stateDir, exists }?: {
    platform: string;
    execPath: string;
    electron?: string;
    PATH?: string;
    stateDir?: string;
    exists?: (file: string) => boolean;
}): string;
/** <0, 0, >0 like a comparator, on major.minor.patch (a pre-release suffix is ignored). */
export declare function compareVersions(a: string, b: string): number;
export interface EngineBuild {
    version?: string;
    entry?: string;
}
/** Why a running engine is behind `self`, or undefined when it is current (or newer). An engine
 *  that reports no version predates this check, so it is older than any install that has it. */
export declare function staleNote(engine: EngineBuild, self?: string): string | undefined;
