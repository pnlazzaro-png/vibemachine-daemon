// One name for a project's folder. PROJECTS_DIR can be a symlink (~/dev, moved into ~/Projects/Dev):
// a shell, git and the agents' transcripts then name the folder the link leads to, while sessions,
// queue rules and stats were kept under the link. Everything is kept under PROJECTS_DIR as set.
import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";

const REFRESH_MS = 60_000;
let known: { dir: string; real: string; at: number } | null = null;

function realProjectsDir(): string {
  const dir = config.projectsDir;
  if (known?.dir === dir && Date.now() - known.at < REFRESH_MS) return known.real;
  let real = dir;
  try {
    real = fs.realpathSync.native(dir);
  } catch {
    /* not there: nothing to map */
  }
  known = { dir, real, at: Date.now() };
  return real;
}

export function projectPath(cwd: string): string {
  const dir = config.projectsDir;
  const real = realProjectsDir();
  if (real === dir) return cwd;
  if (cwd === real) return dir;
  return cwd.startsWith(real + path.sep) ? path.join(dir, cwd.slice(real.length + 1)) : cwd;
}
