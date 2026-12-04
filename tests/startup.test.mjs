import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { build } from "esbuild";

// Keep the real plugin lifecycle, store and parser; only replace UI constructors.
const bundle = await build({
  entryPoints: ["src/main.ts"], bundle: true, write: false,
  platform: "node", format: "cjs", external: ["obsidian"],
  plugins: [{ name: "headless-views", setup(build) {
    build.onResolve({filter: /^\.\/(view|settings|stats|year-panorama)$/}, args =>
      ({path: args.path, namespace: "ui-stub"}));
    build.onLoad({filter: /.*/, namespace: "ui-stub"}, () => ({contents:
      "export class MemoriaView {} export class MemoriaSettingTab {} export class StatsView {} export class YearPanoramaView {}"}));
  }}],
});

class TFile {
  constructor(path, content = "") {
    this.path = path;
    this.name = path.split("/").at(-1);
    this.extension = this.name.split(".").at(-1);
    this.content = content;
  }
}
const memo = text => `## 2026-10-21 Wednesday\n- 10:00 ${text}\n`;
const flush = () => new Promise(resolve => setImmediate(resolve));

function fakeStorage() {
  const map = new Map();
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: key => { map.delete(key); },
    clear: () => map.clear(),
    key: () => [...map.keys()][0] ?? null,
    get length() { return map.size; },
    get size() { return map.size; },
  };
}

async function fixture(files = [], ready = false, options = {}) {
  const events = new Map();
  const layoutCallbacks = [];
  const byPath = new Map(files.map(f => [f.path, f]));
  const reads = [], errors = [];
  let scans = 0;
  class Plugin {
    constructor(app) { this.app = app; }
    async loadData() { return {language: "en-US"}; }
    registerView() {}
    addRibbonIcon() {}
    addCommand() {}
    registerObsidianProtocolHandler() {}
    registerEvent() {}
    addSettingTab() {}
  }
  const app = {
    vault: {
      on(name, callback) { events.set(name, callback); },
      getMarkdownFiles() { scans++; return [...byPath.values()].filter(f => f.extension.toLowerCase() === "md"); },
      getAbstractFileByPath(path) { return byPath.get(path); },
      getName() { return "TestVault"; },
      async read(file) { reads.push(file.path); return file.content; },
    },
    workspace: {
      layoutReady: ready,
      onLayoutReady(callback) { ready ? callback() : layoutCallbacks.push(callback); },
    },
  };
  const module = {exports: {}};
  const storage = options.storage ?? fakeStorage();
  vm.runInNewContext(bundle.outputFiles[0].text, {
    module, exports: module.exports,
    // The plugin caches its parsed notes for the next first paint; timers are
    // stubbed so the debounce never fires inside a test.
    window: {localStorage: storage, setTimeout: () => 0, clearTimeout: () => {}},
    console: {error: (...args) => errors.push(args)},
    require: () => ({Plugin, TFile, normalizePath: p => p.replace(/\/+$/, ""), Platform: {isMobile: false}}),
  });
  const plugin = new module.exports.default(app);
  await plugin.onload();
  let notifications = 0;
  plugin.store.onChange(() => notifications++);
  return {
    plugin, app, reads, errors, byPath, storage,
    get scans() { return scans; },
    get notifications() { return notifications; },
    emit(name, ...args) { events.get(name)?.(...args); },
    async finishStartup() {
      app.workspace.layoutReady = true;
      layoutCallbacks.splice(0).forEach(callback => callback());
      await flush();
    },
  };
}

test("3000 startup attachment events cause no text reads or refreshes", async () => {
  const images = Array.from({length: 3000}, (_, i) => new TFile(`Memoria/attachments/${i}.jpg`));
  const f = await fixture(images);
  for (const image of images) f.emit("create", image);
  await flush();
  assert.equal(f.reads.length, 0);
  assert.equal(f.notifications, 0);
  await f.finishStartup();
  assert.equal(f.scans, 1);
  assert.equal(f.reads.length, 0);
  assert.equal(f.notifications, 1);
  for (const image of images) {
    f.emit("create", image);
    f.emit("modify", image);
    await f.plugin.store.reloadFile(image);
  }
  assert.equal(f.reads.length, 0);
  assert.equal(f.notifications, 1);
});

test("concurrent scan requests share one read pass and all wait for its data", async () => {
  const f = await fixture([new TFile("Memoria/2026.md", memo("only"))]);
  const read = f.app.vault.read;
  // Force the scan to actually be in flight when the second caller arrives.
  f.app.vault.read = async file => {
    await new Promise(resolve => setImmediate(resolve));
    return read(file);
  };
  await Promise.all([f.plugin.store.reloadAll(), f.plugin.store.reloadAll()]);
  assert.equal(f.reads.length, 1);
  assert.equal(f.plugin.store.isLoaded, true);
  assert.equal(f.plugin.store.getAll().length, 1);
});

test("a memo saved while the first scan is running stays in the list", async () => {
  const f = await fixture([new TFile("Memoria/2026.md", memo("existing"))]);
  const read = f.app.vault.read;
  let release;
  let gated = true;
  // The scan takes its snapshot, then stalls — exactly like a cold start where the
  // view becomes interactive before the scan resolves.
  f.app.vault.read = async file => {
    const snapshot = file.content;
    if (gated) {
      gated = false;
      await new Promise(resolve => (release = resolve));
    }
    return snapshot;
  };
  f.app.vault.createFolder = async () => {};
  f.app.vault.modify = async (file, text) => { file.content = text; };
  const scanning = f.plugin.store.reloadAll();
  await new Promise(resolve => setImmediate(resolve));
  await f.plugin.store.addMemo("written during the scan");
  release();
  await scanning;
  // Arrays created inside the vm realm fail deepStrictEqual, so compare as text.
  const contents = Array.from(f.plugin.store.getAll(), m => m.content).sort();
  assert.equal(contents.join(" | "), "existing | written during the scan");
  f.app.vault.read = read;
});

test("a file deleted while the first scan is running does not come back", async () => {
  const keep = new TFile("Memoria/2026.md", memo("keep"));
  const drop = new TFile("Memoria/2025.md", memo("drop"));
  const f = await fixture([keep, drop]);
  const read = f.app.vault.read;
  let release;
  let gated = true;
  f.app.vault.read = async file => {
    const snapshot = file.content;
    if (gated) {
      gated = false;
      await new Promise(resolve => (release = resolve));
    }
    return snapshot;
  };
  const scanning = f.plugin.store.reloadAll();
  await new Promise(resolve => setImmediate(resolve));
  f.plugin.store.removeFile(drop.path);
  release();
  await scanning;
  assert.equal(Array.from(f.plugin.store.getAll(), m => m.content).join(","), "keep");
  f.app.vault.read = read;
});

test("startup scans existing Markdown once even without a Memoria view", async () => {
  const files = [new TFile("Memoria/2026.md", memo("first")), new TFile("Memoria/archive/2025.MD", memo("second")),
    new TFile("Memoria/_trash.md", memo("trash")), new TFile("Memoria-copy/2026.md", memo("outside")),
    new TFile("Memoria/attachments/file.pdf"), new TFile("Memoria/attachments/photo.webp")];
  const f = await fixture(files);
  files.forEach(file => f.emit("create", file));
  await flush();
  assert.equal(f.reads.length, 0);
  await f.finishStartup();
  assert.deepEqual(f.reads.sort(), ["Memoria/2026.md", "Memoria/archive/2025.MD"]);
  assert.equal(f.plugin.store.getAll().length, 2);
  assert.equal(f.notifications, 1);
});

test("post-startup create, modify, rename and delete still update notes", async () => {
  const f = await fixture();
  await f.finishStartup();
  const file = new TFile("Memoria/2026.md", memo("created"));
  f.byPath.set(file.path, file);
  f.emit("create", file);
  await flush();
  assert.equal(f.plugin.store.getAll()[0].content, "created");
  file.content = memo("modified");
  f.emit("modify", file);
  await flush();
  assert.equal(f.plugin.store.getAll()[0].content, "modified");
  const renamed = new TFile("Memoria/archive/2026.md", file.content);
  f.byPath.delete(file.path);
  f.byPath.set(renamed.path, renamed);
  f.emit("rename", renamed, file.path);
  await flush();
  assert.equal(f.plugin.store.getAll().length, 1);
  assert.equal(f.plugin.store.getAll()[0].file, renamed.path);
  f.byPath.delete(renamed.path);
  f.emit("delete", renamed);
  assert.equal(f.plugin.store.getAll().length, 0);
});

test("moving a note outside the folder or renaming to non-Markdown removes it", async () => {
  for (const path of ["Elsewhere/2026.md", "Memoria/2026.txt"]) {
    const file = new TFile("Memoria/2026.md", memo("old"));
    const f = await fixture([file]);
    await f.finishStartup();
    f.byPath.delete(file.path);
    const renamed = new TFile(path, file.content);
    f.byPath.set(path, renamed);
    f.emit("rename", renamed, file.path);
    await flush();
    assert.equal(f.plugin.store.getAll().length, 0);
    assert.equal(f.reads.length, 1);
  }
});

test("enabling after layout is ready still loads existing notes", async () => {
  const f = await fixture([new TFile("Memoria/2026.md", memo("existing"))], true);
  await flush();
  assert.equal(f.plugin.store.getAll().length, 1);
  assert.equal(f.scans, 1);
});

test("unloading before layout is ready cancels deferred initialization", async () => {
  const f = await fixture([new TFile("Memoria/2026.md", memo("existing"))]);
  f.plugin.onunload();
  await f.finishStartup();
  assert.equal(f.scans, 0);
  assert.equal(f.reads.length, 0);
});

test("failed event reads are handled and later updates can recover", async () => {
  const f = await fixture();
  await f.finishStartup();
  const file = new TFile("Memoria/2026.md", memo("recovered"));
  f.byPath.set(file.path, file);
  const read = f.app.vault.read;
  f.app.vault.read = async () => { throw new Error("read failure"); };
  f.emit("create", file);
  await flush();
  assert.equal(f.errors.length, 1);
  f.app.vault.read = read;
  f.emit("modify", file);
  await flush();
  assert.equal(f.plugin.store.getAll()[0].content, "recovered");
});

test("saving an image still writes binary data without triggering memo parsing", async () => {
  const f = await fixture();
  await f.finishStartup();
  f.app.vault.createFolder = async () => {};
  const writes = [];
  f.app.vault.createBinary = async (path, bytes) => {
    writes.push({path, bytes});
    const file = new TFile(path);
    f.byPath.set(path, file);
    f.emit("create", file);
    return file;
  };
  const bytes = new Uint8Array([137, 80, 78, 71]).buffer;
  const path = await f.plugin.store.saveImageAttachment(bytes, "png");
  await flush();
  assert.match(path, /^Memoria\/attachments\/memoria-.*\.png$/);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].bytes, bytes);
  assert.equal(f.reads.length, 0);
  assert.equal(f.notifications, 1);
});

test("a scan that found no notes is not treated as final", async () => {
  // The view scans before layout is ready; if it lands while the vault index is not
  // usable yet it sees nothing. That result must not block the layout-ready rescan.
  const f = await fixture([new TFile("Elsewhere/2026.md", memo("outside"))]);
  await f.plugin.store.reloadAll();
  assert.equal(f.plugin.store.isLoaded, false, "0 notes + a non-empty vault is provisional");
  assert.equal(f.plugin.store.isStable, false);
});

test("a scan after layout ready is trusted", async () => {
  const f = await fixture([new TFile("Memoria/2026.md", memo("existing"))]);
  await f.finishStartup();
  assert.equal(f.plugin.store.isLoaded, true);
  assert.equal(f.plugin.store.isStable, true);
  assert.equal(f.plugin.store.getAll().length, 1);
});

test("the first paint cache round-trips parsed notes", async () => {
  const storage = fakeStorage();
  const a = await fixture([new TFile("Memoria/2026.md", memo("cached note"))], true, {storage});
  await flush();
  a.plugin.store.writeCache();

  const b = await fixture([], false, {storage});
  assert.equal(b.plugin.store.hydrateFromCache(), true, "the next launch can paint before any read");
  assert.equal(b.reads.length, 0, "hydration must not touch the vault");
  const memo0 = b.plugin.store.getAll()[0];
  assert.equal(memo0.content, "cached note");
  assert.equal(memo0.date, "2026-10-21");
  assert.equal(memo0.time, "10:00");
  assert.ok(memo0.datetime.getTime() > 0, "datetime is revived from date + time");
  assert.equal(b.plugin.store.isLoaded, false, "cached data is display-only, not a load");
});

test("hydration is a no-op when nothing was cached", async () => {
  const f = await fixture([], false);
  assert.equal(f.plugin.store.hydrateFromCache(), false);
  assert.equal(f.plugin.store.getAll().length, 0);
});

test("an oversized cache is skipped instead of filling localStorage", async () => {
  const storage = fakeStorage();
  const f = await fixture([new TFile("Memoria/2026.md", memo("x"))], true, {storage});
  await flush();
  f.plugin.store.getAll()[0].content = "y".repeat(1_100_000);
  f.plugin.store.writeCache();
  assert.equal(storage.size, 0, "a payload over 1 MB must not be stored");
});
