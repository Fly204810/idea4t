import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { build } from "esbuild";

const bundle = await build({entryPoints:["src/view.ts"],bundle:true,write:false,
  platform:"node",format:"cjs",external:["obsidian"]});
function prototype(mobile = false) {
  const module = {exports:{}};
  // Browser timing globals: the view schedules paints instead of blocking onOpen.
  const globals = {
    activeDocument: {visibilityState: "visible"},
    window: {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      requestAnimationFrame: fn => setTimeout(() => fn(performance.now()), 0),
      cancelAnimationFrame: id => clearTimeout(id),
    },
    performance: {now: () => Number(performance.now())},
  };
  vm.runInNewContext(bundle.outputFiles[0].text, {
    module,exports:module.exports,...globals,
    require:() => ({ItemView:class {},Notice:class {},Platform:{isMobile:mobile}}),
  });
  return module.exports.MemoriaView.prototype;
}

test("menu write failures show a notice without reporting success", async () => {
  const callbacks = new Map(), notices = [], errors = [];
  class Menu {
    addItem(callback) {
      let icon;
      const item = {setTitle(){return item;},setIcon(value){icon=value;return item;},
        onClick(fn){callbacks.set(icon,fn);return item;}};
      callback(item);
    }
    addSeparator() {}
    showAtMouseEvent() {}
  }
  const module = {exports:{}};
  vm.runInNewContext(bundle.outputFiles[0].text, {
    module,exports:module.exports,console:{error:(...args)=>errors.push(args)},
    require:() => ({ItemView:class {},Menu,Notice:class {constructor(message){notices.push(message);}}}),
  });
  const view = Object.create(module.exports.MemoriaView.prototype);
  const reject = async () => {throw new Error("fixture conflict");};
  view.store = {togglePinned:reject,toggleStarred:reject,deleteMemo:reject};
  view.confirmAsync = async () => true;
  view.showMemoMenu({},{});
  for (const icon of ["pin","star","trash"]) await callbacks.get(icon)();
  assert.equal(notices.length,3);
  assert.equal(errors.length,3);
  assert.ok(notices.every(message=>message.includes("fixture conflict")));
});

test("saving an edit restores the existing new-note draft without clearing it", async () => {
  const memo = {date:"2026-10-21",time:"10:00"};
  let saved = null;
  const view = {
    inputEl:{value:"edited text",blur:() => assert.fail("Must not blur the restored draft")},
    editingMemo:memo,editDateTimeEl:{value:"2026-10-21T10:00"},
    settings:{clearAfterSave:true,mobileInputStyle:"fab"},
    store:{editMemo:async (m,text) => {assert.equal(m,memo);saved=text;}},
    exitEditMode(){this.editingMemo=null;this.inputEl.value="unsent draft";},
    clearDraft:() => assert.fail("Must preserve saved draft"),
    autoResizeInput(){},syncInputCardContentState(){},
  };
  await prototype().submitMemo.call(view);
  assert.equal(saved,"edited text");
  assert.equal(view.inputEl.value,"unsent draft");
});

for (const [name,mobile,width,windowWidth,narrow] of [
  ["desktop side pane",false,360,1400,true],
  ["desktop main area",false,1200,1400,false],
  ["phone",true,390,390,true],
  ["tablet split pane",true,500,1100,false],
]) {
  test(`sidebar mode matches its CSS breakpoint: ${name}`, () => {
    const classes = new Set();
    const root = {
      clientWidth:width,ownerDocument:{defaultView:{innerWidth:windowWidth}},
      removeClass:cls => classes.delete(cls),
      toggleClass:(cls,on) => on ? classes.add(cls) : classes.delete(cls),
    };
    const view = {contentEl:root,narrowSidebarLayout:false,settings:{sidebarCollapsed:true},
      syncFabMode(){},syncSidebarControls(){}};
    prototype(mobile).syncSidebarLayout.call(view);
    assert.equal(view.narrowSidebarLayout,narrow);
    assert.equal(classes.has("memoria-narrow-panel"),narrow && !mobile);
  });
}

function paintFixture({ loaded = false, disposed = false } = {}) {
  const calls = [], layoutCallbacks = [];
  const view = Object.create(prototype());
  Object.assign(view, {
    disposed, initialPaintScheduled:false,
    app:{workspace:{layoutReady:false, onLayoutReady(cb){layoutCallbacks.push(cb);}}},
    store:{isLoaded:loaded, reloadAll:async () => {calls.push("scan");}, getAll:() => []},
    listEl:{querySelector:() => null},
    loadDraft:() => null,
    autoResizeInput(){calls.push("resize");},
    syncInputCardContentState(){calls.push("input-state");},
    requestRender(){calls.push("render");},
  });
  return {view, calls, layoutCallbacks};
}

test("the first paint waits for layout ready before touching the vault", async () => {
  const f = paintFixture();
  f.view.scheduleInitialPaint();
  assert.deepEqual(f.calls, [], "onOpen must stay synchronous and idle");
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(f.calls, [], "nothing may run before Obsidian finishes loading plugins");
  assert.equal(f.layoutCallbacks.length, 1, "the paint is deferred to layout ready");
  f.layoutCallbacks[0]();
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(f.calls, ["resize", "scan", "render"]);
});

test("an already loaded store is painted without a second scan", async () => {
  const f = paintFixture({loaded:true});
  f.view.scheduleInitialPaint();
  f.layoutCallbacks[0]();
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(f.calls, ["resize", "render"]);
});

test("a view closed before layout ready never paints", async () => {
  const f = paintFixture();
  f.view.scheduleInitialPaint();
  f.view.disposed = true;
  f.layoutCallbacks[0]();
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(f.calls, []);
});

test("cards are queued and painted over later frames, not inside renderList", async () => {
  const drawn = [];
  const view = Object.create(prototype());
  Object.assign(view, {
    disposed:false, cardQueue:[], cardFlushHandle:null,
    renderMemoCard:(parent, memo) => drawn.push(memo),
  });
  view.enqueueCards({isConnected:true}, [1, 2, 3]);
  assert.deepEqual(drawn, [], "renderList must hand off instead of painting inline");
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(drawn, [1, 2, 3]);
});

test("resetting the card queue drops work for a list that is about to be rebuilt", async () => {
  const drawn = [];
  const view = Object.create(prototype());
  Object.assign(view, {
    disposed:false, cardQueue:[], cardFlushHandle:null,
    listEl:{contains:() => true},
    renderMemoCard:(parent, memo) => drawn.push(memo),
  });
  view.enqueueCards({isConnected:true}, [1, 2, 3]);
  view.resetCardQueue();
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(drawn, []);
});

test("the first screenful of cards is painted synchronously, not after a delay", async () => {
  const drawn = [];
  const view = Object.create(prototype());
  Object.assign(view, {
    disposed:false, cardQueue:[], cardFlushHandle:null, cardEagerRemaining:6,
    listEl:{contains:() => true},
    renderMemoCard:(parent, memo) => drawn.push(memo),
  });
  view.enqueueCards({isConnected:true}, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.deepEqual(drawn, [1, 2, 3, 4, 5, 6], "an empty page must not wait for a frame");
  assert.equal(view.cardQueue.length, 4, "the rest stays queued for later frames");
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(drawn, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
});

test("a rebuilt list gets its own eager batch", () => {
  const view = Object.create(prototype());
  Object.assign(view, {
    disposed:false, cardQueue:[], cardFlushHandle:null, cardEagerRemaining:3,
    listEl:{contains:() => true},
    renderMemoCard(){},
  });
  view.enqueueCards({isConnected:true}, [1, 2, 3]);
  assert.equal(view.cardEagerRemaining, 0);
  view.resetCardQueue();
  assert.equal(view.cardEagerRemaining, 6);
});

test("one broken card does not strand the rest of the queue", async () => {
  const attempted = [];
  const view = Object.create(prototype());
  Object.assign(view, {
    disposed:false, cardQueue:[], cardFlushHandle:null, cardEagerRemaining:2,
    listEl:{contains:() => true},
    renderMemoCard:(parent, memo) => {
      attempted.push(memo);
      if (memo === 2) throw new Error("bad markdown");
    },
  });
  view.enqueueCards({isConnected:true}, [1, 2, 3, 4, 5]);
  await new Promise(resolve => setTimeout(resolve, 20));
  // If the throw escaped the frame callback the queue would stop here; every card
  // must still be attempted, including the ones queued after the broken one.
  assert.equal(attempted.join(","), "1,2,3,4,5");
});

test("a burst of store changes paints one frame, not several", async () => {
  let renders = 0;
  const view = Object.create(prototype());
  Object.assign(view, {
    disposed:false, renderPending:false,
    renderAll(){renders++;},
  });
  view.requestRender();
  view.requestRender();
  view.requestRender();
  assert.equal(renders, 0, "rendering is deferred to the next frame");
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(renders, 1, "three changes in one tick must not paint three times");
});

function fakeList(cards, scrollTop, top = 100) {
  return {
    scrollTop,
    getBoundingClientRect: () => ({top}),
    querySelectorAll: () => cards,
  };
}
const fakeCard = (key, top) => ({
  dataset: {memoKey: key},
  getBoundingClientRect: () => ({top}),
});

test("the viewport anchor is the first card at or below the top edge", () => {
  const view = Object.create(prototype());
  view.listEl = fakeList([fakeCard("A", 50), fakeCard("B", 120)], 300);
  const anchor = view.captureScrollAnchor();
  assert.equal(anchor.key, "B", "a card scrolled past the top edge is not an anchor");
  assert.equal(anchor.visualTop, 20);
});

test("no anchor is captured when the list is already at the top", () => {
  const view = Object.create(prototype());
  view.listEl = fakeList([fakeCard("A", 100)], 0);
  assert.equal(view.captureScrollAnchor(), null, "a rebuild at the top must not scroll anywhere");
});

test("restoring keeps the anchored card where the reader left it", () => {
  const view = Object.create(prototype());
  const rebuilt = fakeList([fakeCard("A", -400), fakeCard("B", 500)], 0);
  view.listEl = rebuilt;
  view.restoreScroll({key: "B", visualTop: 20});
  // B now sits 400px into the content; it was 20px below the top edge, so scroll 380.
  assert.equal(rebuilt.scrollTop, 380);
});

test("a deleted anchor leaves the list alone instead of jumping", () => {
  const view = Object.create(prototype());
  const rebuilt = fakeList([fakeCard("A", 100)], 0);
  view.listEl = rebuilt;
  view.restoreScroll({key: "gone", visualTop: 20});
  assert.equal(rebuilt.scrollTop, 0);
});

test("cards paint even when the view is not attached to the document yet", async () => {
  const drawn = [];
  const view = Object.create(prototype());
  // Detached from the document (isConnected === false) but still inside the list.
  const group = {isConnected: false};
  Object.assign(view, {
    disposed:false, cardQueue:[], cardFlushHandle:null, cardEagerRemaining:6,
    listEl:{contains: node => node === group},
    renderMemoCard:(parent, memo) => drawn.push(memo),
  });
  view.enqueueCards(group, [1, 2, 3]);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(drawn, [1, 2, 3], "a not-yet-attached list must still fill in");
});

test("a group from a superseded render is discarded", () => {
  const drawn = [];
  const view = Object.create(prototype());
  Object.assign(view, {
    disposed:false, cardQueue:[], cardFlushHandle:null, cardEagerRemaining:6,
    listEl:{contains: () => false},
    renderMemoCard:(parent, memo) => drawn.push(memo),
  });
  view.enqueueCards({isConnected:true}, [1, 2, 3]);
  assert.deepEqual(drawn, [], "cards for a replaced group must not be drawn into it");
});

test("the blank guard redraws when notes are loaded but nothing was drawn", () => {
  let renders = 0, directSeen = null;
  const view = Object.create(prototype());
  Object.assign(view, {
    disposed:false, directRenderOnce:false,
    store:{getAll:() => [{}], isStable:true},
    listEl:{querySelector:() => null},
    renderList(){
      renders++;
      directSeen = view.directRenderOnce;
    },
  });
  view.runBlankGuard();
  assert.equal(renders, 1, "a blank list with data must be repainted");
  assert.equal(directSeen, true, "the rescue bypasses the card queue");
  assert.equal(view.directRenderOnce, false, "the bypass is one-shot");
});

test("the blank guard leaves a populated list alone", () => {
  let renders = 0;
  const view = Object.create(prototype());
  Object.assign(view, {
    disposed:false, directRenderOnce:false,
    store:{getAll:() => [{}], isStable:true, reloadAll: async () => {assert.fail("must not rescan");}},
    listEl:{querySelector: () => ({})},
    renderList(){renders++;},
  });
  view.runBlankGuard();
  assert.equal(renders, 0);
});

test("the blank guard rescans when no note was loaded at all", async () => {
  let scans = 0;
  const view = Object.create(prototype());
  Object.assign(view, {
    disposed:false, directRenderOnce:false,
    store:{getAll:() => [], isStable:true, reloadAll: async () => {scans++;}},
    listEl:{querySelector:() => null},
    renderList(){assert.fail("nothing to draw yet");},
  });
  view.runBlankGuard();
  assert.equal(scans, 1, "an empty store is re-read instead of force-drawing an empty page");
});

test("the blank guard rescans when no authoritative scan has happened yet", () => {
  let scans = 0, renders = 0;
  const view = Object.create(prototype());
  Object.assign(view, {
    disposed:false, directRenderOnce:false,
    store:{getAll:() => [{}], isStable:false, reloadAll: async () => {scans++;}},
    listEl:{querySelector:() => ({})},
    renderList(){renders++;},
  });
  view.runBlankGuard();
  assert.equal(scans, 1, "stale cached data must be replaced by a real scan");
  assert.equal(renders, 0);
});
