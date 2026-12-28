// Discover projects without starting agents, walking entire drives or reading project files.
// A project can be a Git root, a nested app, or an empty folder selected by the user.
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { config } from "./config.js";
import type { Store } from "./db.js";
import { directory, displayPath, explicitProjects, roots, savedProjects, visibleFolder } from "./projectfolders.js";
import { projectPath } from "./projectpath.js";

const run = promisify(execFile);

export interface Project {
  name: string;
  cwd: string;
  path: string;
  branch: string | null;
  last_commit: string | null;
  last_used: string | null;
  preview: boolean;
  /** Only a checkout root can supply worktrees for Queue and Team. */
  repo: boolean;
  mac: boolean;
  saved: boolean;
}

export function macFolder(): string {
  fs.mkdirSync(config.macDir, { recursive: true });
  return config.macDir;
}

const BACKUP = /(?:^|[-_. ])(?:backups?|archives?|copies|copy|old|bak)(?:$|[-_. ])/i;
const MARKERS = new Set([".vibemachine.json", "package.json", "Package.swift", "pyproject.toml", "requirements.txt",
  "setup.py", "Cargo.toml", "go.mod", "Gemfile", "composer.json", "pom.xml", "build.gradle", "build.gradle.kts",
  "CMakeLists.txt", "pubspec.yaml", "project.yml"]);
const WORKSPACE = /^(apps|packages|services|modules|clients)$/i;
const XCODE = /\.(xcodeproj|xcworkspace)$/;
const MAX_DIRECTORIES = 1000;
const MAX_DISCOVERED = 200;

interface Candidate {
  real: string;
  repo: boolean;
  preview: boolean;
}

async function entries(cwd: string) {
  try {
    return await fs.promises.readdir(cwd, { withFileTypes: true });
  } catch {
    return [];
  }
}

function inspect(real: string, files: fs.Dirent[]): Candidate {
  const repo = files.some(e => e.name === ".git" && (e.isFile() || e.isDirectory()));
  const preview = files.some(e => (e.isDirectory() && XCODE.test(e.name)) ||
    (e.isFile() && (e.name === "project.yml" || e.name === ".vibemachine.json")));
  return { real, repo, preview };
}

/** Breadth first so a large monorepo cannot crowd out other locations. Inspect a project's
 * immediate children and conventional workspace containers, stopping before their source trees. */
async function discover(locations: string[]) {
  const pending = locations.map(real => ({ real, depth: 0, parent: undefined as Candidate | undefined }));
  const seen = new Set(locations);
  const found = new Map<string, Candidate>();
  for (const { real, depth, parent } of pending) {
    if (found.size >= MAX_DISCOVERED) break;
    const files = await entries(real);
    const item = inspect(real, files);
    if (parent && item.preview) parent.preview = true;
    // NativeScript and similar apps generate their Xcode project under platforms/ios.
    // Show preview support on the actual app without listing that generated tree.
    if (!item.preview && files.some(e => e.name === "platforms" && e.isDirectory())) {
      const ios = path.join(real, "platforms", "ios");
      if (directory(ios) === ios) item.preview = (await entries(ios)).some(e => e.isDirectory() && XCODE.test(e.name));
    }
    const marked = item.repo || item.preview || files.some(e => e.isFile() && (MARKERS.has(e.name) || e.name.endsWith(".csproj"))) ||
      (files.some(e => e.isFile() && e.name === "tsconfig.json") && files.some(e => e.isFile() && /\.(swift|tsx?)$/.test(e.name)));
    if (marked) found.set(real, item);
    if (depth >= 3 || (parent && !WORKSPACE.test(path.basename(real)))) continue;
    for (const entry of files) {
      if (seen.size >= MAX_DIRECTORIES) break;
      if (!entry.isDirectory() || !visibleFolder(entry.name) || BACKUP.test(entry.name)) continue;
      const child = path.join(real, entry.name);
      if (seen.has(child)) continue;
      seen.add(child);
      pending.push({ real: child, depth: depth + 1, parent: marked ? item : parent });
    }
  }
  return found;
}

async function describe(item: Candidate, name: string, saved: boolean, lastUsed: string | null): Promise<Project> {
  const cwd = projectPath(item.real);
  // Only probe real checkout roots. git in an ordinary folder reports its parent's branch.
  const [branch, last] = item.repo ? await Promise.all([
    git(cwd, "symbolic-ref", "--short", "HEAD"), git(cwd, "log", "-1", "--format=%cI"),
  ]) : [null, null];
  return { name, cwd, path: displayPath(cwd), branch, last_commit: last, last_used: lastUsed,
    preview: item.preview, repo: item.repo, mac: false, saved };
}

export async function listProjects(store: Store): Promise<Project[]> {
  const cwd = macFolder();
  const mac: Project = { name: path.basename(cwd), cwd, path: displayPath(cwd), branch: null, last_commit: null,
    last_used: null, preview: false, repo: false, mac: true, saved: false };
  const macReal = directory(cwd) ?? cwd;
  const locations = roots(store);
  const explicit = explicitProjects();
  const saved = savedProjects(store);
  const recent = new Map<string, string>();
  for (const { folder, used } of store.recentProjects()) {
    const real = directory(folder);
    if (real && !recent.has(real)) recent.set(real, used);
  }
  const found = await discover(locations);
  for (const real of new Set([...explicit.keys(), ...saved.keys(), ...recent.keys()])) {
    if (found.has(real) || real === macReal) continue;
    if (!explicit.has(real) && !locations.some(root => root === real || real.startsWith(root + path.sep))) continue;
    if (directory(real) !== real || real.includes("/.vibemachine-worktrees/")) continue;
    found.set(real, inspect(real, await entries(real)));
  }
  found.delete(macReal);
  const items = [...found.values()].filter(item => directory(item.real) === item.real);
  const projects: Project[] = [];
  // Keep the number of concurrent git processes small even on a Mac with hundreds of repos.
  for (let i = 0; i < items.length; i += 4) {
    projects.push(...await Promise.all(items.slice(i, i + 4).map(item => describe(item,
      saved.get(item.real) ?? explicit.get(item.real) ?? path.basename(item.real),
      saved.has(item.real), recent.get(item.real) ?? null))));
  }
  return [mac, ...projects.sort((a, b) => (b.last_used ?? "").localeCompare(a.last_used ?? "") ||
    (b.last_commit ?? "").localeCompare(a.last_commit ?? "") || a.name.localeCompare(b.name))];
}

async function git(cwd: string, ...args: string[]): Promise<string | null> {
  try {
    const { stdout } = await run("git", args, { cwd, timeout: 3000 });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}
