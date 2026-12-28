// A disposable home keeps the suggested folders, CLI settings, aliases and database isolated.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vm-projects-")));
const projects = path.join(home, "Projects");
const dev = path.join(home, "dev");
const primary = path.join(projects, "Dev");
const outside = path.join(home, "Personal");
const spring = path.join(projects, "Springbound");
const glass = path.join(spring, "Glass");
const other = path.join(home, "Work");
const mkdir = (dir: string) => fs.mkdirSync(dir, { recursive: true });
function mark(cwd: string, marker: string) {
  mkdir(cwd);
  fs.writeFileSync(path.join(cwd, marker), "{}");
}
for (const dir of [primary, outside, other, glass]) mkdir(dir);
fs.symlinkSync(primary, dev);
fs.symlinkSync(outside, path.join(projects, "shortcut"));
Object.assign(process.env, { HOME: home, PROJECTS_DIR: dev, DATA_DIR: path.join(home, "data"), EXTRA_PROJECTS: "{}",
  MAC_DIR: path.join(home, "Mac"), PUSH_RELAY: "off", LAN: "0" });
const { Store } = await import("../src/db.js");
const { listProjects } = await import("../src/projects.js");
const { addLocation, browse, changeLocation, FolderError, forgetProject, locations, saveProject,
  savedProjects, sessionFolderAllowed } = await import("../src/projectfolders.js");

execFileSync("git", ["init", "-q", "-b", "main", spring]);
execFileSync("git", ["-C", spring, "-c", "user.email=tests@example.com", "-c", "user.name=Test",
  "commit", "--allow-empty", "-qm", "snapshot"]);
mark(glass, "tsconfig.json");
mark(glass, "App.swift");
mark(path.join(primary, "Notebook"), "pyproject.toml");
mark(path.join(other, "Notebook"), "Package.swift");
mark(path.join(primary, "Client", "apps", "Companion"), "package.json");
mark(path.join(primary, "Client"), "package.json");
mkdir(path.join(primary, "Client", "platforms", "ios", "Client.xcodeproj"));
mkdir(path.join(primary, "Tools", "Layout.xcodeproj"));
for (const dir of ["node_modules", ".private", ".vibemachine-worktrees", "dist", "build", "App-backup-round8", "old", "Pods"]) {
  mark(path.join(primary, dir, "Skip me"), "package.json");
}
after(() => fs.rmSync(home, { recursive: true, force: true }));

test("multiple locations, nested apps, aliases, empty folders and Git roots each keep a distinct identity", async () => {
  const store = new Store(":memory:");
  try {
    const before = await listProjects(store);
    assert.deepEqual(before.map(p => p.name), ["Mac", "Client", "Companion", "Notebook", "Tools"]);
    assert.equal(before.find(p => p.name === "Tools")?.preview, true);
    assert.equal(before.find(p => p.name === "Client")?.preview, true, "the generated iOS build belongs to the parent");
    assert.equal(sessionFolderAllowed(glass, store), false);
    assert.equal(locations(store).find(item => item.cwd === projects)?.enabled, false);
    assert.throws(() => changeLocation(store, outside, true), FolderError, "the phone cannot grant itself a random root");
    changeLocation(store, projects, true);
    addLocation(store, other);
    addLocation(store, other);
    assert.equal(locations(store).filter(item => item.enabled).length, 3);
    const found = await listProjects(store);
    assert.ok(found.every(p => sessionFolderAllowed(p.cwd, store)));
    assert.equal(found.filter(p => p.name === "Notebook").length, 2, "two different folders, no duplicate through the ~/dev link");
    assert.equal(found.find(p => p.name === "Notebook" && p.cwd.startsWith(dev))?.path, "~/dev/Notebook");
    const app = found.find(p => p.cwd === spring)!;
    assert.equal(app.repo, true);
    assert.equal(app.branch, "main");
    assert.ok(app.last_commit);
    const nested = found.find(p => p.cwd === glass)!;
    assert.equal(nested.mac, false);
    assert.equal(nested.repo, false);
    assert.equal(nested.branch, null);
    assert.equal(nested.last_commit, null);
    assert.equal(saveProject(store, glass, "Spring Glass"), glass);
    saveProject(store, glass);
    assert.equal((await listProjects(store)).find(p => p.cwd === glass)?.name, "Spring Glass");
    const blank = saveProject(store, projects, undefined, "Blank project");
    assert.deepEqual(fs.readdirSync(blank), []);
    assert.equal((await listProjects(store)).find(p => p.cwd === blank)?.saved, true);
    assert.throws(() => saveProject(store, projects, undefined, "Blank project"), /already in use/);
    forgetProject(store, blank);
    assert.equal((await listProjects(store)).find(p => p.cwd === blank), undefined);
    assert.equal(fs.existsSync(blank), true);
    store.insertSession({ id: "recent", cwd: blank, title: "project", agent: "codex", model: null,
      permission_mode: "default", status: "idle", created_at: new Date().toISOString() });
    assert.ok((await listProjects(store)).find(p => p.cwd === blank)?.last_used);
    changeLocation(store, projects, false);
    assert.equal(sessionFolderAllowed(glass, store), false, "saving an alias never grants access");
    assert.equal(sessionFolderAllowed(path.join(dev, "Notebook"), store), true);
    assert.equal((await listProjects(store)).some(p => p.cwd === blank || p.cwd === glass), false);
    assert.equal(fs.existsSync(glass), true);
  } finally {
    store.close();
  }
});

test("browsing only returns visible directories and never follows links or accepts traversal", async () => {
  const store = new Store(":memory:");
  try {
    changeLocation(store, projects, true);
    const page = await browse(store, projects, 0);
    assert.equal(page.path, "~/Projects");
    assert.ok(page.folders.some(p => p.name === "Springbound"));
    assert.equal(page.folders.some(p => p.name === "shortcut"), false);
    assert.equal((await browse(store, primary, 0)).cwd, dev);
    assert.equal((await browse(store, dev, 0)).folders.some(p => p.name === ".private"), false);
    const attack = path.join(projects, "shortcut");
    for (const input of [outside, attack, home, "/", projects + "/../Personal", projects + "/./Dev",
      path.join(dev, ".private"), path.join(dev, "dist"), "relative", ""]) {
      await assert.rejects(browse(store, input, 0), FolderError);
      assert.throws(() => saveProject(store, input, undefined, "child"), FolderError);
    }
    assert.equal(sessionFolderAllowed(attack, store), false);
    assert.throws(() => changeLocation(store, dev, false), FolderError);
    assert.throws(() => addLocation(store, home), FolderError);
    assert.throws(() => addLocation(store, "/"), FolderError);
    assert.throws(() => saveProject(store, projects, "  "), FolderError);
    for (const name of ["../escape", "..", "a/b", "a\\b", "a\nb", ".git", "node_modules", "New.app", "", "x".repeat(110)]) {
      assert.throws(() => saveProject(store, projects, undefined, name), FolderError);
    }
    assert.throws(() => saveProject(store, projects, undefined, "shortcut"), /already in use/);
    assert.deepEqual(fs.readdirSync(outside), []);
    await assert.rejects(browse(store, dev, -1), FolderError);
  } finally {
    store.close();
  }
});

test("a linked home keeps suggestions and denies home, its ancestors and Library under either spelling", async () => {
  const store = new Store(":memory:");
  const actual = path.join(home, "Homes", "Person");
  const link = path.join(home, "Current");
  const work = path.join(actual, "Projects");
  const library = path.join(actual, "Library");
  mkdir(work);
  mkdir(path.join(library, "Preferences"));
  fs.symlinkSync(actual, link);
  fs.symlinkSync(library, path.join(actual, "Developer"));
  const previous = process.env.HOME;
  process.env.HOME = link;
  try {
    for (const folder of [link, actual, path.dirname(actual), library, path.join(link, "Library", "Preferences"),
      path.join(link, "Developer")]) {
      assert.throws(() => addLocation(store, folder), FolderError);
    }
    const lower = path.join(actual, "library");
    if (fs.existsSync(lower)) assert.throws(() => addLocation(store, lower), FolderError);
    // An old setting must not continue to grant a location we would reject today.
    store.setSetting("projects.locations", JSON.stringify([actual, library]));
    assert.equal(sessionFolderAllowed(library, store), false);
    await assert.rejects(browse(store, actual, 0), FolderError);
    assert.equal(locations(store).find(l => l.cwd === actual)?.available, false);
    changeLocation(store, actual, false);
    changeLocation(store, library, false);
    assert.deepEqual(locations(store).filter(l => !l.enabled).map(l => l.path), ["~/Projects"]);
    const code = path.join(actual, "code");
    mkdir(code);
    if (fs.existsSync(path.join(actual, "Code"))) {
      assert.equal(locations(store).find(l => l.cwd === code)?.path, "~/code");
    }
    changeLocation(store, work, true);
    assert.equal((await browse(store, work, 0)).path, "~/Projects");
    assert.equal(sessionFolderAllowed(work, store), true);
  } finally {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
    store.close();
  }
});

test("a replacement symlink, stale saved folder or missing location cannot widen access", async () => {
  const store = new Store(":memory:");
  const location = path.join(home, "Mounted");
  const child = path.join(location, "Book");
  try {
    mkdir(child);
    addLocation(store, location);
    saveProject(store, child);
    fs.renameSync(location, location + "-offline");
    fs.symlinkSync(outside, location);
    assert.equal(locations(store).find(l => l.cwd === location)?.available, false);
    assert.equal(sessionFolderAllowed(location, store), false);
    await assert.rejects(browse(store, location, 0), FolderError);
    assert.equal((await listProjects(store)).some(p => p.cwd === child), false);
    changeLocation(store, location, false);
    assert.ok(!locations(store).some(l => l.cwd === location));
  } finally {
    store.close();
  }
});

test("a saved alias survives a daemon restart, including a primary directory reached from another location", async () => {
  const db = path.join(home, "data", "persistent.sqlite");
  let store = new Store(db);
  try {
    changeLocation(store, projects, true);
    const notebook = path.join(primary, "Notebook");
    saveProject(store, notebook, "Notes");
    store.close();
    store = new Store(db);
    assert.equal(savedProjects(store).get(notebook), "Notes");
    assert.equal((await listProjects(store)).find(p => p.name === "Notes")?.cwd, path.join(dev, "Notebook"));
    assert.ok(sessionFolderAllowed(glass, store));
    forgetProject(store, path.join(dev, "Notebook"));
    assert.ok(!savedProjects(store).has(notebook));
  } finally {
    store.close();
  }
});

test("large folder pages are bounded and ordered", async () => {
  const store = new Store(":memory:");
  try {
    const parent = path.join(primary, "Paged");
    for (let index = 1; index <= 203; index++) mkdir(path.join(parent, "book " + index));
    const first = await browse(store, parent, 0);
    const second = await browse(store, parent, first.folders.length);
    assert.equal(first.more, true);
    assert.equal(second.more, false);
    assert.equal(first.folders.length, 200);
    assert.deepEqual(second.folders.map(p => p.name), ["book 201", "book 202", "book 203"]);
  } finally {
    store.close();
  }
});

test("a fresh Mac can create the missing default location without accepting an arbitrary path", () => {
  const store = new Store(":memory:");
  fs.unlinkSync(dev);
  try {
    const item = locations(store).find(l => l.primary)!;
    assert.equal(item.can_create, true);
    assert.equal(item.available, false);
    assert.equal(fs.existsSync(dev), false, "asking about locations is read-only");
    assert.throws(() => changeLocation(store, path.join(home, "Something else"), true), FolderError);
    changeLocation(store, dev, true);
    assert.equal(locations(store).find(l => l.primary)?.available, true);
    assert.equal(fs.statSync(dev).isDirectory(), true);
    assert.throws(() => changeLocation(store, dev, false), FolderError);
    assert.deepEqual(fs.readdirSync(dev), []);
  } finally {
    store.close();
    fs.rmSync(dev, { recursive: true, force: true });
    fs.symlinkSync(primary, dev);
  }
});
