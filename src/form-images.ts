// Images on a human-task form: which files the daemon may serve for a pending task.
import fs from "node:fs";
import path from "node:path";

const TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
};

/** An http(s) source is shown as is; anything else is a file the daemon serves. */
export const isRemote = (src: string): boolean => /^https?:\/\//i.test(src);

/** The file behind a form image `src` (absolute, `~/`, or relative to the run's project), if it
 *  is a regular image file. Only image types are served, so a form can't expose other files. */
export function resolveFormImage(src: string, project: string): { file: string; type: string } | undefined {
  if (!src || isRemote(src)) return undefined;
  const expanded = src.startsWith("~/") ? path.join(process.env.HOME ?? "", src.slice(2)) : src;
  const file = path.resolve(project, expanded);
  const type = TYPES[path.extname(file).toLowerCase()];
  if (!type) return undefined;
  try {
    if (!fs.statSync(file).isFile()) return undefined;
  } catch {
    return undefined;
  }
  return { file, type };
}
