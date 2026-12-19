// Where a new session can start, for the phone's picker: the Mac's own folder (no repo: a chat,
// or a task about the Mac itself), then every git repository directly under PROJECTS_DIR (~/dev),
// newest commit first.
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { config } from "./config.js";
import { previewSummary } from "./project.js";

const run = promisify(execFile);

export interface Project {
  name: string;
  cwd: string;
  branch: string | null;
  /** The last commit's date (ISO), when there is one. */
  last_commit: string | null;
  /** Builds get screenshots: an iPhone app the daemon found, or a .vibemachine.json. */
  preview: boolean;
  /** False for the Mac's own folder: no branch, no commits, nothing for the queue to branch from. */
  repo: boolean;
}

/** The Mac's own folder (MAC_DIR), made when first asked for: where a session that names no repo runs. */
export function macFolder(): string {
  fs.mkdirSync(config.macDir, { recursive: true });
  return config.macDir;
}

/**
 * Whether a session may start in `cwd` (a folder that exists): under PROJECTS_DIR, or the Mac's
 * own folder. The phone picks from a list; a request naming any other folder is refused, not obeyed.
 */
export function sessionFolderAllowed(cwd: string): boolean {
  const real = fs.realpathSync(cwd);
  const within = (dir: string) => {
    if (!fs.existsSync(dir)) return false;
    const root = fs.realpathSync(dir);
    return real === root || real.startsWith(root + path.sep);
  };
  return within(config.projectsDir) || within(config.macDir);
}

export async function listProjects(root = config.projectsDir): Promise<Project[]> {
  const mac: Project = { name: path.basename(config.macDir), cwd: macFolder(), branch: null, last_commit: null, preview: false, repo: false };
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [mac];
  }
  const repos = entries.filter((e) => e.isDirectory() && !e.name.startsWith(".") && fs.existsSync(path.join(root, e.name, ".git")));
  const projects = await Promise.all(
    repos.map(async (e): Promise<Project> => {
      const cwd = path.join(root, e.name);
      const [branch, last] = await Promise.all([git(cwd, "rev-parse", "--abbrev-ref", "HEAD"), git(cwd, "log", "-1", "--format=%cI")]);
      return { name: e.name, cwd, branch, last_commit: last, preview: previewSummary(cwd) !== null, repo: true };
    }),
  );
  return [mac, ...projects.sort((a, b) => (b.last_commit ?? "").localeCompare(a.last_commit ?? ""))];
}

async function git(cwd: string, ...args: string[]): Promise<string | null> {
  try {
    const { stdout } = await run("git", args, { cwd, timeout: 5000 });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}
