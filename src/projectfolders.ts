// The Mac owns its project library. Browsing and creating folders must stay within the
// same locations that can start sessions. An explicit project grants only that folder.
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { config, expandHome } from "./config.js";
import type { Store } from "./db.js";
import { projectPath } from "./projectpath.js";

export class FolderError extends Error {}

export interface Location {
  cwd: string;
  path: string;
  primary: boolean;
  enabled: boolean;
  available: boolean;
  can_create?: boolean;
}

const ROOTS = "projects.locations";
const SAVED = "projects.saved";
const MAX_LOCATIONS = 32;
const MAX_SAVED = 500;
const COMMON = ["dev", "Projects", "Developer", "Code"];
const HIDDEN = /^(node_modules|bower_components|__pycache__|DerivedData|Pods|Carthage|SourcePackages|build|dist|target|vendor|venv|coverage|out|platforms|intermediates\.noindex)$/i;
const BUNDLE = /\.(app|appex|bundle|framework|xcassets|xcodeproj|xcworkspace|xcresult|xcarchive|dSYM|photoslibrary|rtfd|pkg)$/i;
const UNSAFE_NAME = /[\u0000-\u001f\u007f/\\:]/u;

export function visibleFolder(name: string): boolean {
  return !!name && !name.startsWith(".") && !HIDDEN.test(name) && !BUNDLE.test(name) && !UNSAFE_NAME.test(name);
}

function checkedName(input: string, folder: boolean): string {
  const name = input.trim();
  if (!name || UNSAFE_NAME.test(name) || name.length > 100 || Buffer.byteLength(name) > 255 || (folder && !visibleFolder(name))) {
    throw new FolderError(folder ? "Choose a short folder name without path separators, hidden prefixes or build folder names" :
      "Choose a project name of up to 100 characters without path separators");
  }
  return name;
}

export function displayPath(cwd: string): string {
  const home = os.homedir();
  if (cwd.startsWith(home + path.sep)) return "~" + cwd.slice(home.length);
  const real = directory(home);
  return real && cwd.startsWith(real + path.sep) ? "~" + cwd.slice(real.length) : cwd;
}

export function directory(cwd: string): string | null {
  try {
    // Darwin's native resolver also returns the on-disk spelling on case-insensitive volumes.
    return path.isAbsolute(cwd) && fs.statSync(cwd).isDirectory() ? fs.realpathSync.native(cwd) : null;
  } catch {
    return null;
  }
}

function under(dir: string, root: string): boolean {
  return dir === root || dir.startsWith(root + path.sep);
}

/** Compare real paths on both sides. HOME and Library may themselves be links.
 * Recheck saved grants as well as new ones, keeping unavailable grants removable. */
function locationPolicy() {
  const home = directory(os.homedir());
  const library = home && (directory(path.join(home, "Library")) ?? path.join(home, "Library"));
  return {
    home,
    allows(cwd: string): boolean {
      return !!home && !!library && cwd !== path.parse(cwd).root && !under(home, cwd) &&
        !under(cwd, library);
    },
  };
}

function names(raw: string): Map<string, string> {
  try {
    const obj: unknown = JSON.parse(raw);
    if (obj && typeof obj === "object" && !Array.isArray(obj)) {
      return new Map(Object.entries(obj).filter((e): e is [string, string] =>
        typeof e[1] === "string" && !!e[0].trim() && !!e[1].trim()));
    }
  } catch {
    // A malformed local setting must not grant access.
  }
  return new Map();
}

/** Explicit aliases from the Mac's .env. Never infer permission for a parent or a sibling. */
export function explicitProjects(): Map<string, string> {
  const explicit = new Map<string, string>();
  for (const [name, cwd] of names(config.extraProjects)) {
    const real = directory(expandHome(cwd));
    if (real) explicit.set(real, name);
  }
  return explicit;
}

function approved(store: Store): string[] {
  try {
    const paths: unknown = JSON.parse(store.getSetting(ROOTS) ?? "[]");
    return Array.isArray(paths) ? paths.filter((p): p is string => typeof p === "string" && path.isAbsolute(p)) : [];
  } catch {
    return [];
  }
}

/** Session rows use the primary link (e.g. ~/dev), while aliases survive changes to that link. */
export function projectNames(store: Store): Map<string, string> {
  const names = new Map<string, string>();
  for (const [cwd, name] of explicitProjects()) names.set(projectPath(cwd), name);
  for (const [cwd, name] of savedProjects(store)) names.set(projectPath(cwd), name);
  return names;
}

export function savedProjects(store: Store): Map<string, string> {
  return names(store.getSetting(SAVED) ?? "{}");
}

/** Store real paths. A replacement symlink must never transfer a grant to a new location. */
export function locations(store: Store): Location[] {
  const roots = new Map<string, Location>();
  const policy = locationPolicy();
  const primary = directory(config.projectsDir);
  const key = primary ?? config.projectsDir;
  const canCreate = config.projectsDir === path.join(os.homedir(), "dev") && !fs.lstatSync(config.projectsDir, { throwIfNoEntry: false });
  roots.set(key, { cwd: config.projectsDir, path: displayPath(config.projectsDir), primary: true,
    enabled: true, available: !!primary, can_create: canCreate });
  for (const cwd of approved(store)) {
    if (!roots.has(cwd)) roots.set(cwd, { cwd, path: displayPath(cwd), primary: false, enabled: true,
      available: policy.allows(cwd) && directory(cwd) === cwd });
  }
  // Only offer conventional, existing directories at the top of the home folder.
  // Their contents are never enumerated until the user includes one.
  if (!policy.home) return [...roots.values()];
  for (const name of COMMON) {
    const candidate = path.join(policy.home, name);
    const cwd = directory(candidate);
    // Keep the folder's actual case, but don't offer links, even to another conventional folder.
    if (cwd && !roots.has(cwd) && policy.allows(cwd) && fs.lstatSync(candidate, { throwIfNoEntry: false })?.isDirectory()) {
      roots.set(cwd, { cwd, path: displayPath(cwd), primary: false, enabled: false, available: true });
    }
  }
  return [...roots.values()];
}

export function roots(store: Store): string[] {
  const primary = directory(config.projectsDir);
  const result = new Set<string>(primary ? [primary] : []);
  const policy = locationPolicy();
  for (const cwd of approved(store)) if (policy.allows(cwd) && directory(cwd) === cwd) result.add(cwd);
  return [...result];
}

/** Only a command on the Mac or its system folder dialog can approve an arbitrary location. */
export function addLocation(store: Store, cwd: string): string {
  const real = directory(cwd);
  if (!real) throw new FolderError("That folder is unavailable on your Mac");
  if (!locationPolicy().allows(real)) {
    throw new FolderError("Choose a folder for projects outside your Mac’s system and Library folders");
  }
  if (real === directory(config.projectsDir)) return config.projectsDir;
  const folders = new Set(approved(store));
  folders.add(real);
  if (folders.size > MAX_LOCATIONS) throw new FolderError("Remove a location before adding another");
  store.setSetting(ROOTS, JSON.stringify([...folders]));
  return real;
}

export function changeLocation(store: Store, cwd: string, enabled: boolean): void {
  const item = locations(store).find(l => l.cwd === cwd);
  if (enabled && item?.can_create) {
    try {
      fs.mkdirSync(config.projectsDir, { mode: 0o700 });
    } catch {
      throw new FolderError("Can’t create the primary location. Check the folder on your Mac");
    }
    return;
  }
  if (!item || item.primary) throw new FolderError("Choose an additional project location from the list");
  if (enabled) {
    if (!item.available || directory(cwd) !== cwd) throw new FolderError("This location is unavailable on your Mac");
    addLocation(store, cwd);
  } else {
    store.setSetting(ROOTS, JSON.stringify(approved(store).filter(p => p !== cwd)));
  }
}

let choosing = false;
export async function chooseLocation(store: Store, signal: AbortSignal): Promise<string | null> {
  if (process.platform !== "darwin") throw new FolderError("Choose a location with vibemachine projects add on your Mac");
  if (choosing) throw new FolderError("A folder picker is already open on this Mac");
  choosing = true;
  try {
    // No client input is interpolated into the script. A person at the Mac makes the choice.
    const { stdout } = await promisify(execFile)("/usr/bin/osascript", ["-e", `
      try
        activate
        set picked to choose folder with prompt "Share this folder and its subfolders with Vibe Machine on your paired devices?"
        return POSIX path of picked
      on error number -128
        return ""
      end try
    `], { timeout: 90_000, signal }).catch(() => {
      throw new FolderError("Couldn’t finish choosing on the Mac. Unlock it and try again, or use vibemachine projects add");
    });
    const cwd = stdout.replace(/\n$/, "");
    return cwd && !signal.aborted ? addLocation(store, cwd) : null;
  } finally {
    choosing = false;
  }
}

export function sessionFolderAllowed(cwd: string, store: Store): boolean {
  const real = directory(cwd);
  if (!real) return false;
  const mac = directory(config.macDir);
  return (!!mac && under(real, mac)) || roots(store).some(root => under(real, root)) || explicitProjects().has(real);
}

/** Resolve every request afresh. Accept the configured spelling of the primary root,
 * but never walk links within a location or host paths outside those locations. */
function browseDirectory(store: Store, input: string): string {
  const reject = () => new FolderError("Choose a visible folder inside an included project location");
  if (!path.isAbsolute(input) || input !== path.normalize(input) || input.includes("\0")) throw reject();
  const primary = directory(config.projectsDir);
  let cwd = input;
  if (primary && under(input, config.projectsDir)) cwd = path.join(primary, path.relative(config.projectsDir, input));
  const matches = roots(store).some(root => under(cwd, root) &&
    (root === cwd || path.relative(root, cwd).split(path.sep).every(visibleFolder)));
  if (!matches || directory(cwd) !== cwd) throw reject();
  return cwd;
}

export async function browse(store: Store, input: string, offset: number) {
  const cwd = browseDirectory(store, input);
  if (!Number.isSafeInteger(offset) || offset < 0) throw new FolderError("Invalid folder page");
  const entries = await fs.promises.readdir(cwd, { withFileTypes: true }).catch(() => {
    throw new FolderError("Can’t read that folder. Check its permissions on the Mac");
  });
  if (browseDirectory(store, input) !== cwd) throw new FolderError("This location has changed on your Mac");
  const children = entries.filter(e => e.isDirectory() && visibleFolder(e.name))
    .map(e => e.name).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const page = children.slice(offset, offset + 200);
  const shown = projectPath(cwd);
  return { cwd: shown, path: displayPath(shown), folders: page.map(name => ({ name, cwd: path.join(shown, name) })),
    more: offset + page.length < children.length };
}

/** The folder name is one component. mkdir is exclusive and never overwrites a folder or follows a leaf link. */
export function saveProject(store: Store, input: string, alias?: string, create?: string): string {
  const saved = savedProjects(store);
  const name = alias === undefined ? null : checkedName(alias, false);
  const folder = create === undefined ? null : checkedName(create, true);
  // Exact projects can have display names without granting permission to browse or create children.
  const explicit = explicitProjects();
  const exact = !folder && explicit.has(input);
  const parent = exact ? input : browseDirectory(store, input);
  const cwd = folder ? path.join(parent, folder) : parent;
  if (!saved.has(cwd) && saved.size >= MAX_SAVED) throw new FolderError("Remove a saved project before adding another");
  if (folder) {
    try {
      fs.mkdirSync(cwd, { mode: 0o700 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") throw new FolderError("That name is already in use. Choose a different name or select the existing folder");
      throw new FolderError("Can’t create a folder here. Check write access on the Mac");
    }
  }
  const real = exact ? cwd : browseDirectory(store, cwd);
  saved.set(real, name ?? saved.get(real) ?? explicit.get(real) ?? path.basename(real));
  store.setSetting(SAVED, JSON.stringify(Object.fromEntries(saved)));
  return real;
}

export function forgetProject(store: Store, input: string): void {
  const saved = savedProjects(store);
  for (const key of saved.keys()) if (projectPath(key) === input) saved.delete(key);
  store.setSetting(SAVED, JSON.stringify(Object.fromEntries(saved)));
}
