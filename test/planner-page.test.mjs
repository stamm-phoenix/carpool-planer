import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const pageScript = readFileSync(new URL("../src/pages/index.astro", import.meta.url), "utf8")
  .split("<script>")[1].split("</script>")[0]
  .replace(/import\s+\{([^}]+)\}\s+from "\.\.\/lib\/planner";/, "const {$1} = planner;");
const planner = {};
const plannerSource = readFileSync(new URL("../src/lib/planner.ts", import.meta.url), "utf8");
vm.runInNewContext(ts.transpile(plannerSource, { module: ts.ModuleKind.CommonJS }), { exports: planner });

const hin = "col_K0HMI9HMkVblaqpBqFBu";
const rueck = "col_tSMUO3gitt0dXFMOhWGq";
const contextKey = (event, outbound = hin) => `carpool:${event}:${outbound}:${rueck}`;
const people = [
  ["parent", "Ada", "Wölflinge", 3],
  ["leader", "Gerd", "Leitende", 2],
  ["other", "Bea", "Wölflinge", 2],
  ["rider", "Cem", "Wölflinge", 0],
  ["excluded", "Dora", "Wölflinge", 0],
].map(([id, Vorname, Gruppen, seats]) => ({ id, Vorname, Gruppen, Nachname: "Test", Hinfahrt: seats, Rückfahrt: seats }));

function browserLocks() {
  const active = new Map();
  return {
    request(name, callback) {
      return new Promise((resolve, reject) => {
        const run = async () => {
          try {
            resolve(await callback());
          } catch (error) {
            reject(error);
          } finally {
            const queue = active.get(name);
            if (queue.length) queue.shift()();
            else active.delete(name);
          }
        };
        if (active.has(name)) active.get(name).push(run);
        else {
          active.set(name, []);
          run();
        }
      });
    },
  };
}

function browser(query, entries = {}, initialPeople = people, historyState = null, failWrites = false, locks = browserLocks()) {
  const elements = new Map();
  const storage = entries instanceof Map ? entries : new Map(Object.entries(entries).map(([key, value]) => [key, JSON.stringify(value)]));
  const location = new URL(`https://test.invalid/?${query}`);
  const requests = [];
  const exports = [];
  let afterRead;
  const listeners = new Map();
  let respond = (params) => ({
    events: [{ id: "a", name: "Nord" }, { id: "b", name: "Süd" }],
    columns: [{ id: hin }, { id: rueck }, { id: "alternative" }],
    participants: params.get("event") === "b" ? initialPeople.slice(0, 3) : initialPeople,
  }[params.get("action")]);
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, {
      classList: {
        hidden: false,
        add() { this.hidden = true; },
        remove() { this.hidden = false; },
        toggle(_name, hidden) { this.hidden = hidden; },
      },
      get value() { return this.selectedValue ?? ""; },
      set value(value) {
        this.selectedValue = ["hin-col", "rueck-col"].includes(id) && this.innerHTML &&
          !this.innerHTML.includes(`value="${value}"`) ? "" : value;
      },
      showModal() {}, close() {},
      querySelectorAll: () => [], replaceChildren() { this.innerHTML = ""; },
    });
    return elements.get(id);
  };
  const globals = {
    planner, URL: class extends URL {
      static createObjectURL(blob) { exports.push(blob.text()); return "blob:test"; }
      static revokeObjectURL() {}
    }, URLSearchParams, Blob, location, navigator: {
      locks,
      clipboard: { writeText: async (csv) => { exports.push(csv); } },
    },
    addEventListener: (event, handler) => listeners.set(event, handler),
    history: { get state() { return historyState; }, replaceState: (state, _title, url) => { historyState = state; location.href = url.href; } },
    localStorage: {
      getItem: (key) => {
        const value = storage.get(key) ?? null;
        afterRead?.(key);
        return value;
      },
      setItem: (key, value) => { if (failWrites) throw new Error("Quota exceeded"); storage.set(key, value); },
      removeItem: (key) => storage.delete(key),
    },
    document: { getElementById: element, querySelectorAll: () => [], createElement: () => ({ click() {} }) },
    fetch: async (target) => {
      const params = new URL(target, location).searchParams;
      requests.push(params);
      const data = await respond(params);
      return data === null
        ? { ok: false, status: 503, json: async () => ({ error: "Test-Ausfall" }) }
        : { ok: true, json: async () => ({ [params.get("action")]: data, columnsInferred: data.inferred }) };
    },
  };
  const globalsContext = vm.createContext(globals);
  const ready = vm.runInContext(pageScript, globalsContext);
  return {
    ready, element, location, storage, requests, exports,
    allowWrites() { failWrites = false; },
    afterStorageRead(callback) { afterRead = callback; },
    reload(persons = initialPeople) {
      listeners.get("pagehide")?.();
      return browser(location.search, storage, persons, historyState, failWrites, locks);
    },
    tab(query) {
      return browser(query, storage, initialPeople, null, false, locks);
    },
    open(query, persons = initialPeople, state = null) {
      return browser(query, Object.fromEntries([...storage].map(([key, value]) => [key, JSON.parse(value)])), persons, state);
    },
    exclude(personKey) {
      const button = {};
      element("move-options").querySelectorAll = (selector) => selector === "[data-exclude-person]" ? [button] : [];
      vm.runInContext(`openMove(${JSON.stringify(personKey)}, 0)`, globalsContext);
      button.onclick?.();
    },
    csv: () => vm.runInContext("csv()", globalsContext),
    setResponse(fn) {
      const previous = respond;
      respond = (params) => fn(params, previous);
    },
  };
}

test("legacy local exclusions, forced cars and unassigned moves restore per direction", async () => {
  const app = browser("event=a", {
    "carpool-moves:a": { removeHin: "excluded", forceHin: "other", movesHin: "rider:l" },
  });
  await app.ready;
  await new Promise(setImmediate);
  const [outbound, inbound] = app.csv().split("\n\n");
  assert.doesNotMatch(outbound, /Dora Test/);
  assert.match(outbound, /Eigenes Kind,Bea Test/);
  assert.match(outbound, /Ohne Platz,Cem Test/);
  assert.match(inbound, /Dora Test/);
});

test("legacy bookmarked car indices map to the old car identity", async () => {
  const app = browser("event=a&forceHin=other,leader&removeHin=excluded&movesHin=rider:1");
  await app.ready;
  assert.match(app.csv(), /Hinfahrt,Mitfahrend,Cem Test,Wölflinge,Eltern von Bea Test/);
});

test("failed event and column changes leave both plans intact and CSV locked", async () => {
  const a = { movesHin: "rider:l", carOrderHin: "parent,leader" };
  const b = { disableHin: "leader" };
  const alt = { removeHin: "excluded" };
  const app = browser("event=a", { [contextKey("a")]: a, [contextKey("b")]: b, [contextKey("a", "alternative")]: alt });
  await app.ready;
  let fail = true;
  app.setResponse((params, previous) => params.get("action") === "participants" && fail ? null : previous(params));
  app.element("event").value = "b";
  await app.element("event").onchange();
  assert.equal(app.element("download").disabled, true);
  assert.deepEqual(JSON.parse(app.storage.get(contextKey("a"))), a);
  assert.deepEqual(JSON.parse(app.storage.get(contextKey("b"))), b);

  fail = false;
  app.element("event").value = "a";
  await app.element("event").onchange();
  assert.match(app.csv(), /Hinfahrt,Ohne Platz,Cem Test/);
  fail = true;
  app.element("hin-col").value = "alternative";
  await app.element("hin-col").onchange();
  assert.equal(app.element("copy").disabled, true);
  assert.deepEqual(JSON.parse(app.storage.get(contextKey("a"))), a);
  assert.deepEqual(JSON.parse(app.storage.get(contextKey("a", "alternative"))), alt);
  fail = false;
  await app.element("sync").onclick();
  assert.equal(app.element("download").disabled, false);
  assert.doesNotMatch(app.csv().split("\n\n")[0], /Dora Test/);
});

test("a legacy plan opened with custom fields does not reappear after changing that mapping", async () => {
  const app = browser("event=a&hinCol=alternative", {
    "carpool-moves:a": { removeHin: "excluded" },
  });
  await app.ready;
  await new Promise(setImmediate);
  assert.doesNotMatch(app.csv().split("\n\n")[0], /Dora Test/);
  app.element("hin-col").value = hin;
  await app.element("hin-col").onchange();
  assert.match(app.csv().split("\n\n")[0], /Dora Test/);
  assert.deepEqual(JSON.parse(app.storage.get("carpool-moves:a")), { removeHin: "excluded" });
});

test("a late response cannot replace the restored plan or unlock CSV for a failed switch", async () => {
  const app = browser("event=a", { [contextKey("b")]: { removeHin: "leader" } });
  await app.ready;
  let finishOld;
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  app.setResponse((params, previous) => {
    if (params.get("action") !== "participants") return previous(params);
    if (params.get("event") === "b") return new Promise((resolve) => { finishOld = resolve; markStarted(); });
    return null;
  });
  app.element("event").value = "b";
  const old = app.element("event").onchange();
  await started;
  app.element("event").value = "a";
  await app.element("event").onchange();
  finishOld(people);
  await old;
  assert.equal(app.element("copy").disabled, true);
  assert.equal(app.element("download").disabled, true);
  assert.deepEqual(JSON.parse(app.storage.get(contextKey("b"))), { removeHin: "leader" });
});

test("an unavailable legacy target retains the saved instruction without using a different car", async () => {
  const app = browser("event=a&forceHin=other,leader&movesHin=rider:2");
  await app.ready;
  const outbound = app.csv().split("\n\n")[0];
  assert.doesNotMatch(outbound, /Eltern von Ada Test/);
  assert.equal(app.location.searchParams.get("movesHin"), "rider:2");
  assert.equal(app.storage.has(contextKey("a")), false);
  assert.equal(app.element("move-warning").classList.hidden, false);
});

test("opening and reloading a shared plan leaves the local plan intact", async () => {
  const local = { movesHin: "rider:l", carOrderHin: "parent,leader" };
  let app = browser("event=a&movesHin=excluded:l&carOrderHin=parent,leader", { [contextKey("a")]: local });
  await app.ready;
  app = app.reload();
  await app.ready;
  assert.match(app.csv(), /Hinfahrt,Ohne Platz,Dora Test/);
  assert.deepEqual(JSON.parse(app.storage.get(contextKey("a"))), local);
});

test("a legacy link keeps its original target across capacity changes, syncing and reload", async () => {
  let app = browser("event=a&forceHin=other,leader&removeHin=excluded&movesHin=rider:1");
  await app.ready;
  assert.match(app.csv(), /Hinfahrt,Mitfahrend,Cem Test,Wölflinge,Eltern von Bea Test/);
  const updated = people.map((person) => person.id === "other" ? { ...person, Hinfahrt: 4 } : person);
  app.setResponse((params, previous) => params.get("action") === "participants" ? updated : previous(params));
  await app.element("sync").onclick();
  assert.match(app.csv(), /Hinfahrt,Mitfahrend,Cem Test,Wölflinge,Eltern von Bea Test/);
  app = app.reload(updated);
  await app.ready;
  assert.match(app.csv(), /Hinfahrt,Mitfahrend,Cem Test,Wölflinge,Eltern von Bea Test/);
});

test("excluding someone else retains a temporarily unavailable target across reload", async () => {
  const local = { movesHin: "rider:0", carOrderHin: "other,parent,leader" };
  let app = browser("event=a&movesHin=rider:0&carOrderHin=other,parent,leader", { [contextKey("a")]: local });
  await app.ready;
  app.exclude("excluded");
  assert.equal(app.location.searchParams.get("movesHin"), "rider:0");
  assert.equal(JSON.parse(app.storage.get(contextKey("a"))).movesHin, "rider:0");
  app = app.reload();
  await app.ready;
  assert.equal(app.element("move-warning").classList.hidden, false);
  const updated = people.map((person) => person.id === "other" ? { ...person, Hinfahrt: 4 } : person);
  app.setResponse((params, previous) => params.get("action") === "participants" ? updated : previous(params));
  await app.element("sync").onclick();
  assert.equal(app.element("move-warning").classList.hidden, true);
  assert.match(app.csv(), /Hinfahrt,Mitfahrend,Cem Test,Wölflinge,Eltern von Bea Test/);
});

test("legacy exclusions stay bound to the first field mapping after reload", async () => {
  let app = browser("event=a&hinCol=alternative", { "carpool-moves:a": { removeHin: "excluded" } });
  await app.ready;
  app.element("hin-col").value = hin;
  await app.element("hin-col").onchange();
  app = app.reload();
  await app.ready;
  assert.match(app.csv().split("\n\n")[0], /Dora Test/);
  app.element("hin-col").value = "alternative";
  await app.element("hin-col").onchange();
  assert.doesNotMatch(app.csv().split("\n\n")[0], /Dora Test/);
});

test("the same shared legacy link produces the same result in two browser profiles", async () => {
  const link = "event=a&forceHin=other,leader&movesHin=rider:1";
  const fresh = browser(link);
  const local = browser(link, { [contextKey("a")]: { removeHin: "other" } });
  await Promise.all([fresh.ready, local.ready]);
  assert.equal(local.csv(), fresh.csv());
  assert.equal(local.element("move-warning").classList.hidden, fresh.element("move-warning").classList.hidden);
});

test("sharing after a local edit includes existing moves and the new exclusion", async () => {
  const app = browser("event=a", { [contextKey("a")]: { movesHin: "rider:l", carOrderHin: "parent,leader" } });
  await app.ready;
  app.exclude("excluded");
  const recipient = browser(app.location.search);
  await recipient.ready;
  assert.equal(recipient.csv(), app.csv());
  assert.match(recipient.csv(), /Hinfahrt,Ohne Platz,Cem Test/);
});

test("an incoming shared link cannot bind unmigrated local data to its custom fields", async () => {
  const original = { "carpool-moves:a": { removeHin: "excluded" } };
  const shared = browser("event=a&hinCol=alternative&movesHin=rider:l", original);
  await shared.ready;
  assert.equal(shared.storage.has("carpool-legacy-context:a"), false);
  const local = shared.open("event=a");
  await local.ready;
  await new Promise(setImmediate);
  assert.doesNotMatch(local.csv().split("\n\n")[0], /Dora Test/);
});

test("an incoming link identical to local state stays independent when edited", async () => {
  const saved = { movesHin: "rider:l", carOrderHin: "parent,leader" };
  let app = browser("event=a&movesHin=rider:l&carOrderHin=parent,leader", { [contextKey("a")]: saved });
  await app.ready;
  app = app.reload();
  await app.ready;
  app.exclude("excluded");
  assert.doesNotMatch(app.csv().split("\n\n")[0], /Dora Test/);
  assert.deepEqual(JSON.parse(app.storage.get(contextKey("a"))), saved);
});

test("an explicitly shared empty plan stays empty in a profile with saved changes", async () => {
  const local = { removeHin: "excluded", movesHin: "rider:l", carOrderHin: "parent,leader" };
  const shared = browser("event=a&plan=1", { [contextKey("a")]: local });
  await shared.ready;
  const outbound = shared.csv().split("\n\n")[0];
  assert.match(outbound, /Dora Test/);
  assert.doesNotMatch(outbound, /Ohne Platz,Cem Test/);
  assert.deepEqual(JSON.parse(shared.storage.get(contextKey("a"))), local);
});

test("local tabs retain each other's changes after reload and subsequent edits", async () => {
  let first = browser("event=a");
  await first.ready;
  first.exclude("excluded");
  const second = first.tab("event=a");
  await second.ready;
  second.exclude("rider");
  first = first.reload();
  await first.ready;
  assert.doesNotMatch(first.csv().split("\n\n")[0], /Cem Test/);
  first.exclude("other");
  assert.deepEqual(new Set(JSON.parse(first.storage.get(contextKey("a"))).removeHin.split(",")),
    new Set(["excluded", "rider", "other"]));
  assert.doesNotMatch(first.csv().split("\n\n")[0], /Bea Test|Cem Test|Dora Test/);
});

test("switching events with different fields blocks export until both fields are selected", async () => {
  const app = browser("event=a");
  await app.ready;
  app.setResponse((params, previous) => params.get("event") === "b" && params.get("action") === "columns"
    ? [{ id: "b-hin", name: "Plätze hin" }, { id: "b-rueck", name: "Plätze zurück" }]
    : previous(params));
  app.element("event").value = "b";
  await app.element("event").onchange();
  assert.equal(app.element("download").disabled, true);
  assert.equal(app.element("hin-col").value, "");
  assert.equal(app.element("rueck-col").value, "");
  app.element("hin-col").value = "b-hin";
  await app.element("hin-col").onchange();
  assert.equal(app.element("copy").disabled, true);
  assert.equal(app.requests.filter((p) => p.get("event") === "b" && p.get("action") === "participants").length, 0);
  app.element("rueck-col").value = "b-rueck";
  await app.element("rueck-col").onchange();
  assert.equal(app.element("download").disabled, false);
  assert.equal(app.requests.filter((p) => p.get("action") === "participants").at(-1).get("rueckCol"), "b-rueck");
});

test("failed storage writes preserve the edited plan over reload without reviving old exclusions", async () => {
  const local = { removeHin: "excluded", movesHin: "rider:l", carOrderHin: "parent,leader" };
  let app = browser("event=a", { [contextKey("a")]: local }, people, null, true);
  await app.ready;
  app.exclude("other");
  app = app.reload();
  await app.ready;
  const outbound = app.csv().split("\n\n")[0];
  assert.doesNotMatch(outbound, /Bea Test|Dora Test/);
  assert.match(outbound, /Ohne Platz,Cem Test/);
  assert.deepEqual(JSON.parse(app.storage.get(contextKey("a"))), local);
});

test("inferred columns can be empty or incomplete for an existing configured link", async () => {
  for (const columns of [[], [{ id: "col_test_hin" }]]) {
    const app = browser("event=a&hinCol=col_test_hin&rueckCol=col_test_rueck");
    app.setResponse((params, previous) => params.get("action") === "columns"
      ? Object.assign(columns, { inferred: true }) : previous(params));
    await app.ready;
    assert.equal(app.element("download").disabled, false);
    assert.equal(app.element("rueck-col").value, "col_test_rueck");
    assert.equal(app.requests.find((p) => p.get("action") === "participants").get("rueckCol"), "col_test_rueck");
  }
});

test("explicit reset restores the automatic plan and creates a shareable empty plan", async () => {
  let app = browser("event=a", { [contextKey("a")]: { removeHin: "excluded", movesHin: "rider:l", carOrderHin: "parent,leader" } });
  await app.ready;
  app.element("reset-moves").onclick();
  app = app.reload();
  await app.ready;
  assert.match(app.csv().split("\n\n")[0], /Dora Test/);
  assert.doesNotMatch(app.csv(), /Ohne Platz,Cem Test/);
  assert.equal(app.location.searchParams.get("plan"), "1");
  const recipient = app.open(app.location.search);
  await recipient.ready;
  assert.equal(recipient.csv(), app.csv());
});

test("an inferred list cannot validate fields inherited from another event", async () => {
  const app = browser("event=a");
  await app.ready;
  app.setResponse((params, previous) => params.get("event") === "b" && params.get("action") === "columns"
    ? Object.assign([{ id: "b-hin" }], { inferred: true }) : previous(params));
  app.element("event").value = "b";
  await app.element("event").onchange();
  assert.equal(app.element("download").disabled, true);
  assert.equal(app.location.searchParams.get("rueckCol"), "");
  assert.equal(app.requests.filter((p) => p.get("event") === "b" && p.get("action") === "participants").length, 0);
});

test("Campflow proxy marks inferred columns and recognizes numeric strings", async () => {
  const source = readFileSync(new URL("../api/campflow/index.js", import.meta.url), "utf8");
  const module = {};
  vm.runInNewContext(source, {
    module,
    process: { env: { CAMPFLOW_TOKEN: "test-token" } },
    fetch: async (target) => target.endsWith("/columns")
      ? { ok: false, status: 503 }
      : { ok: true, json: async () => ({ data: [{ col_hin: " 2,0 ", col_note: "Text" }] }) },
  });
  const context = { log: { error: assert.fail } };
  await module.exports(context, { query: { action: "columns", event: "a" } });
  assert.equal(context.res.status, 200);
  const body = JSON.parse(context.res.body);
  assert.equal(body.columnsInferred, true);
  assert.deepEqual(body.columns.map(({ id }) => id), ["col_hin"]);
});

test("an unsaved draft cannot overwrite newer edits from another tab after reload", async () => {
  let first = browser("event=a", {}, people, null, true);
  await first.ready;
  first.exclude("excluded");
  first = first.reload();
  await first.ready;
  const second = first.tab("event=a");
  await second.ready;
  second.exclude("rider");
  first.allowWrites();
  first.exclude("other");
  assert.equal(JSON.parse(first.storage.get(contextKey("a"))).removeHin, "rider");
  assert.doesNotMatch(first.csv().split("\n\n")[0], /Dora Test|Bea Test/);
  assert.match(first.element("storage-warning").textContent, /anderen Tab/);
  first = first.reload();
  await first.ready;
  assert.doesNotMatch(first.csv().split("\n\n")[0], /Dora Test|Bea Test/);
});

test("an unsaved draft survives leaving its event and reloading the other event", async () => {
  let app = browser("event=a", {}, people, null, true);
  await app.ready;
  app.exclude("excluded");
  app.element("event").value = "b";
  await app.element("event").onchange();
  app = app.reload();
  await app.ready;
  app.element("event").value = "a";
  await app.element("event").onchange();
  assert.doesNotMatch(app.csv().split("\n\n")[0], /Dora Test/);
  app.allowWrites();
  app.exclude("other");
  assert.equal(JSON.parse(app.storage.get(contextKey("a"))).removeHin, "excluded,other");
});

test("a missing event in a shared link cannot validate foreign fields against inferred columns", async () => {
  const app = browser("event=removed-event&hinCol=col_old_hin&rueckCol=col_old_rueck&plan=1");
  app.setResponse((params, previous) => params.get("action") === "columns"
    ? Object.assign([{ id: "col_b_hin" }, { id: "col_b_rueck" }], { inferred: true }) : previous(params));
  await app.ready;
  assert.equal(app.element("download").disabled, true);
  assert.equal(app.location.searchParams.get("event"), "a");
  assert.equal(app.requests.filter((p) => p.get("action") === "participants").length, 0);
  app.element("hin-col").value = "col_b_hin";
  await app.element("hin-col").onchange();
  assert.equal(app.element("copy").disabled, true);
  app.element("rueck-col").value = "col_b_rueck";
  await app.element("rueck-col").onchange();
  assert.equal(app.element("download").disabled, false);
});

test("a concurrent write between reading and saving cannot become the draft's base", async () => {
  const key = contextKey("a");
  let app = browser("event=a", {}, people, null, true);
  await app.ready;
  app.afterStorageRead((readKey) => {
    if (readKey !== key) return;
    app.afterStorageRead(undefined);
    app.storage.set(key, JSON.stringify({ removeHin: "rider" }));
  });
  app.exclude("excluded");
  app = app.reload();
  await app.ready;
  app.allowWrites();
  app.exclude("other");
  assert.equal(JSON.parse(app.storage.get(key)).removeHin, "rider");
  assert.doesNotMatch(app.csv().split("\n\n")[0], /Dora Test|Bea Test/);
});

test("an older draft with unknown base can explicitly yield to the saved plan", async () => {
  const key = contextKey("a");
  const saved = { removeHin: "rider" };
  let app = browser("event=a&plan=1&removeHin=excluded", { [key]: saved }, people,
    { carpoolLocalContext: key, carpoolUnsaved: true });
  await app.ready;
  assert.match(app.element("storage-warning").textContent, /Ausgangsstand/);
  assert.doesNotMatch(app.csv().split("\n\n")[0], /Dora Test/);
  app.element("discard-draft").onclick();
  app = app.reload();
  await app.ready;
  assert.match(app.csv().split("\n\n")[0], /Dora Test/);
  assert.doesNotMatch(app.csv().split("\n\n")[0], /Cem Test/);
  assert.deepEqual(JSON.parse(app.storage.get(key)), saved);
});

test("two simultaneous writers validate while holding one lock for the context", async () => {
  const locks = browserLocks();
  const key = contextKey("a");
  const a = browser("event=a", {}, people, null, false, locks);
  const b = a.tab("event=a");
  await Promise.all([a.ready, b.ready]);
  let release;
  const gate = locks.request(key, () => new Promise((resolve) => { release = resolve; }));
  a.exclude("excluded");
  b.exclude("rider");
  assert.equal(a.storage.has(key), false);
  release();
  await gate;
  await locks.request(key, () => {});
  assert.equal(JSON.parse(a.storage.get(key)).removeHin, "excluded");
  assert.doesNotMatch(b.csv().split("\n\n")[0], /Cem Test/);
  assert.match(b.element("storage-warning").textContent, /anderen Tab/);
});

test("rapid edits queued under a lock survive event navigation and supersede the earlier save", async () => {
  const locks = browserLocks();
  const key = contextKey("a");
  const app = browser("event=a", {}, people, null, false, locks);
  await app.ready;
  let release;
  const gate = locks.request(key, () => new Promise((resolve) => { release = resolve; }));
  app.exclude("excluded");
  app.exclude("rider");
  app.element("event").value = "b";
  await app.element("event").onchange();
  release();
  await gate;
  await locks.request(key, () => {});
  assert.equal(app.location.searchParams.get("event"), "b");
  assert.equal(app.location.searchParams.has("removeHin"), false);
  assert.equal(JSON.parse(app.storage.get(key)).removeHin, "excluded,rider");
});

test("reloading during a queued write retains both edits without letting the old page save", async () => {
  const locks = browserLocks();
  const key = contextKey("a");
  let app = browser("event=a", {}, people, null, false, locks);
  await app.ready;
  let release;
  const gate = locks.request(key, () => new Promise((resolve) => { release = resolve; }));
  app.exclude("excluded");
  app = app.reload();
  await app.ready;
  app.exclude("rider");
  release();
  await gate;
  await locks.request(key, () => {});
  assert.equal(JSON.parse(app.storage.get(key)).removeHin, "excluded,rider");
});

test("unavailable locks keep a tab draft and leave shared storage unchanged", async () => {
  for (const locks of [null, { request: async () => { throw new Error("Lock denied"); } }]) {
    const key = contextKey("a");
    const saved = { removeHin: "rider" };
    let app = browser("event=a", { [key]: saved }, people, null, false, locks);
    await app.ready;
    app.exclude("excluded");
    app = app.reload();
    await app.ready;
    assert.deepEqual(JSON.parse(app.storage.get(key)), saved);
    assert.doesNotMatch(app.csv().split("\n\n")[0], /Dora Test|Cem Test/);
  }
});

test("only the tab whose field mapping wins the event binding imports legacy moves", async () => {
  const locks = browserLocks();
  const bindingKey = "carpool-legacy-context:a";
  const winnerKey = contextKey("a", "alternative");
  const otherKey = contextKey("a");
  let release;
  const gate = locks.request(bindingKey, () => new Promise((resolve) => { release = resolve; }));
  const winner = browser("event=a&hinCol=alternative", {
    "carpool-moves:a": { movesHin: "rider:l" },
  }, people, null, false, locks);
  await winner.ready;
  const other = winner.tab("event=a");
  await other.ready;
  assert.equal(winner.storage.has(winnerKey), false);
  assert.equal(winner.storage.has(otherKey), false);
  release();
  await gate;
  await locks.request(bindingKey, () => {});
  await locks.request(winnerKey, () => {});
  await locks.request(otherKey, () => {});
  assert.deepEqual(JSON.parse(winner.storage.get(bindingKey)), { context: winnerKey });
  assert.equal(JSON.parse(winner.storage.get(winnerKey)).movesHin, "rider:l");
  assert.equal(other.storage.has(otherKey), false);
  assert.match(winner.element("unassigned").innerHTML, /Cem Test/);
  assert.doesNotMatch(other.element("unassigned").innerHTML, /Cem Test/);
});

test("waiting for a legacy binding blocks edits and CSV until exclusions are available", async () => {
  const locks = browserLocks();
  const bindingKey = "carpool-legacy-context:a";
  const key = contextKey("a");
  let release;
  const gate = locks.request(bindingKey, () => new Promise((resolve) => { release = resolve; }));
  const app = browser("event=a", { "carpool-moves:a": { removeHin: "excluded" } }, people, null, false, locks);
  await app.ready;
  try {
    assert.equal(app.element("copy").disabled, true);
    assert.equal(app.element("download").disabled, true);
    assert.equal(app.element("reset-moves").disabled, true);
    app.exclude("rider");
    app.element("reset-moves").onclick();
    app.element("download").onclick();
    assert.equal(app.storage.has(key), false);
  } finally {
    release();
    await gate;
    await locks.request(bindingKey, () => {});
  }
  await new Promise(setImmediate);
  assert.equal(app.element("copy").disabled, false);
  app.exclude("rider");
  await locks.request(key, () => {});
  assert.equal(JSON.parse(app.storage.get(key)).removeHin, "excluded,rider");
});

test("a failed legacy lock keeps the plan blocked and offers a working sync retry", async () => {
  const available = browserLocks();
  let denied = true;
  const locks = {
    request(name, callback) {
      if (denied && name === "carpool-legacy-context:a") return Promise.reject(new Error("Lock denied"));
      return available.request(name, callback);
    },
  };
  const app = browser("event=a", { "carpool-moves:a": { removeHin: "excluded" } }, people, null, false, locks);
  await app.ready;
  await new Promise(setImmediate);
  assert.equal(app.element("download").disabled, true);
  assert.match(app.element("legacy-status").textContent, /Synchronisieren/);
  assert.equal(app.element("sync").disabled, false);
  denied = false;
  await app.element("sync").onclick();
  await locks.request("carpool-legacy-context:a", () => {});
  await new Promise(setImmediate);
  assert.equal(app.element("download").disabled, false);
  assert.doesNotMatch(app.csv().split("\n\n")[0], /Dora Test/);
});

test("a legacy plan binds to the first validated custom fields after an event switch", async () => {
  const peopleInBothEvents = [...people];
  const app = browser("event=a", { "carpool-moves:b": { removeHin: "excluded" } });
  app.setResponse((params, previous) => {
    if (params.get("event") !== "b") return previous(params);
    if (params.get("action") === "columns") return [{ id: "b-hin" }, { id: "b-rueck" }];
    return peopleInBothEvents;
  });
  await app.ready;
  app.element("event").value = "b";
  await app.element("event").onchange();
  app.element("hin-col").value = "b-hin";
  await app.element("hin-col").onchange();
  assert.equal(app.element("download").disabled, true);
  app.element("rueck-col").value = "b-rueck";
  await app.element("rueck-col").onchange();
  await new Promise(setImmediate);
  assert.deepEqual(JSON.parse(app.storage.get("carpool-legacy-context:b")), {
    context: "carpool:b:b-hin:b-rueck",
  });
  assert.equal(app.element("download").disabled, false);
  assert.match(app.element("excluded-people").innerHTML, /Dora Test/);
  const checkCsv = () => {
    const [outbound, inbound] = app.csv().split("\n\n");
    assert.doesNotMatch(outbound, /Dora Test/);
    assert.match(inbound, /Dora Test/);
  };
  checkCsv();
  await app.element("sync").onclick();
  checkCsv();
});

test("direct start uses valid custom fields and sync retains an existing binding", async () => {
  const hint = "carpool-legacy-context:a";
  const custom = contextKey("a", "alternative");
  const app = browser("event=a&hinCol=alternative", { "carpool-moves:a": { removeHin: "excluded" } });
  await app.ready;
  await new Promise(setImmediate);
  assert.deepEqual(JSON.parse(app.storage.get(hint)), { context: custom });
  assert.doesNotMatch(app.csv().split("\n\n")[0], /Dora Test/);

  const other = app.tab("event=a");
  await other.ready;
  await other.element("sync").onclick();
  assert.deepEqual(JSON.parse(other.storage.get(hint)), { context: custom });
  assert.match(other.csv().split("\n\n")[0], /Dora Test/);
});

test("inferred lists cannot validate missing implicit defaults or bind the legacy plan", async () => {
  for (const ids of [[], [hin], ["b-hin", "b-rueck"]]) {
    const app = browser("event=b", { "carpool-moves:b": { removeHin: "excluded" } });
    let offered = ids;
    app.setResponse((params, previous) => params.get("action") === "columns"
      ? Object.assign(offered.map((id) => ({ id })), { inferred: true })
      : params.get("action") === "participants" ? people : previous(params));
    await app.ready;
    assert.equal(app.element("download").disabled, true, ids.join(","));
    assert.equal(app.storage.has("carpool-legacy-context:b"), false);
    assert.equal(app.requests.filter((p) => p.get("action") === "participants").length, 0);
    offered = ["b-hin", "b-rueck"];
    await app.element("sync").onclick();
    app.element("hin-col").value = "b-hin";
    await app.element("hin-col").onchange();
    assert.equal(app.element("download").disabled, true);
    app.element("rueck-col").value = "b-rueck";
    await app.element("rueck-col").onchange();
    await new Promise(setImmediate);
    assert.equal(app.element("download").disabled, false);
    assert.equal(JSON.parse(app.storage.get("carpool-legacy-context:b")).context, "carpool:b:b-hin:b-rueck");
    assert.match(app.element("excluded-people").innerHTML, /Dora Test/);
    const [outbound, inbound] = app.csv().split("\n\n");
    assert.doesNotMatch(outbound, /Dora Test/);
    assert.match(inbound, /Dora Test/);
    offered = [];
    await app.element("sync").onclick();
    assert.equal(app.element("download").disabled, false);
    assert.doesNotMatch(app.csv().split("\n\n")[0], /Dora Test/);
  }
});

test("a configured shared link loads despite incomplete inference without binding a local legacy plan", async () => {
  const local = { "carpool-moves:a": { removeHin: "excluded" } };
  const app = browser("event=a&hinCol=col_custom_hin&rueckCol=col_custom_rueck&plan=1", local);
  app.setResponse((params, previous) => params.get("action") === "columns"
    ? Object.assign([], { inferred: true }) : previous(params));
  await app.ready;
  assert.equal(app.element("download").disabled, false);
  assert.match(app.csv().split("\n\n")[0], /Dora Test/);
  assert.equal(app.storage.has("carpool-legacy-context:a"), false);
});

test("an older shared link with implicit default fields survives incomplete inference", async () => {
  const app = browser("event=a&removeHin=excluded&movesHin=rider:1", {
    "carpool-moves:a": { removeHin: "other" },
  });
  app.setResponse((params, previous) => params.get("action") === "columns"
    ? Object.assign([{ id: hin }], { inferred: true }) : previous(params));
  await app.ready;
  assert.equal(app.element("download").disabled, false);
  assert.equal(app.location.searchParams.get("movesHin"), "rider:1");
  const outbound = app.csv().split("\n\n")[0];
  assert.doesNotMatch(outbound, /Dora Test/);
  assert.match(outbound, /Bea Test/);
  assert.equal(app.storage.has("carpool-legacy-context:a"), false);
  assert.equal(app.requests.find((p) => p.get("action") === "participants").get("rueckCol"), rueck);
});

test("copy and download export the displayed plan after another tab saves an exclusion", async () => {
  const local = browser("event=a");
  await local.ready;
  const other = local.tab("event=a");
  await other.ready;
  const displayedCsv = local.csv();
  assert.match(local.element("cars").innerHTML, /Dora Test/);
  other.exclude("excluded");
  assert.doesNotMatch(other.csv().split("\n\n")[0], /Dora Test/);

  await local.element("copy").onclick();
  local.element("download").onclick();
  assert.deepEqual(await Promise.all(local.exports), [displayedCsv, displayedCsv]);
  assert.match(local.element("cars").innerHTML, /Dora Test/);
  assert.equal(JSON.parse(local.storage.get(contextKey("a"))).removeHin, "excluded");

  await local.element("sync").onclick();
  assert.doesNotMatch(local.csv().split("\n\n")[0], /Dora Test/);
});

test("legacy moves recover after sync when one direction initially has incomplete car data", async () => {
  for (const [direction, suffix, otherSuffix, observedField] of [
    ["Hinfahrt", "Hin", "Rueck", rueck],
    ["Rückfahrt", "Rueck", "Hin", hin],
  ]) {
    const query = new URLSearchParams({
      event: "a",
      ["force" + suffix]: "other,leader",
      ["remove" + suffix]: "excluded",
      ["moves" + suffix]: "rider:1",
      ["moves" + otherSuffix]: "rider:l",
      ["carOrder" + otherSuffix]: "parent,leader",
    });
    for (const [missingCars, missingField] of [["all", true], ["leader", true], ["leader", false], ["none", true]]) {
      let incomplete = true;
      const app = browser(query);
      app.setResponse((params, previous) => {
        if (!incomplete) return previous(params);
        if (params.get("action") === "columns" && missingField) return Object.assign([{ id: observedField }], { inferred: true });
        if (params.get("action") === "participants") return people.map((person) =>
          missingCars === "all" || person.id === missingCars ? { ...person, [direction]: 0 } : person);
        return previous(params);
      });
      await app.ready;
      assert.equal(app.location.searchParams.has("carOrder" + suffix), false);
      assert.equal(app.location.searchParams.get("carOrder" + otherSuffix), "parent,leader");
      if (direction === "Hinfahrt") assert.equal(app.element("move-warning").classList.hidden, false);
      incomplete = false;
      await app.element("sync").onclick();
      assert.match(app.csv(), new RegExp(`${direction},Mitfahrend,Cem Test,Wölflinge,Eltern von Bea Test`));
      assert.equal(app.location.searchParams.get("carOrder" + suffix), "leader,other");
      assert.equal(app.location.searchParams.get("carOrder" + otherSuffix), "parent,leader");
    }
  }
});

test("links with the old empty car-order marker can restore a real target", async () => {
  const app = browser("event=a&forceHin=other,leader&removeHin=excluded&movesHin=rider:1&carOrderHin=%2C");
  await app.ready;
  assert.equal(app.location.searchParams.get("carOrderHin"), "leader,other");
  assert.match(app.csv(), /Hinfahrt,Mitfahrend,Cem Test,Wölflinge,Eltern von Bea Test/);
});
