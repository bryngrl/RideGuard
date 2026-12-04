const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("typescript");

function load(file, imports, globals = {}) {
  const context = { exports: {}, console, ...globals, require(name) {
    assert.ok(name in imports, `Unexpected import: ${name}`);
    return imports[name];
  } };
  vm.runInNewContext(ts.transpileModule(readFileSync(path.join(__dirname, "../..", file), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText, context);
  return context.exports;
}

// Run the real list hook and store, controlling only React/native lifecycle and
// time. A supplied API can use the real HTTP adapter against a local simulation.
function mount(getSavedAlerts, { focused = true, status = "active" } = {}) {
  const slots = [], effects = [], timers = new Map(), listeners = new Set(), calls = [];
  let index = 0, clock = 0, enabled = true, list;
  const auth = { user: { uid: "fixture-owner", getIdToken: async () => "fixture" } };
  const store = load("src/modules/alerts/store/alerts.store.ts", { zustand: require("zustand") }).useAlertsStore;
  const same = (a, b) => a && b && a.length === b.length && a.every((value, i) => Object.is(value, b[i]));
  const effect = (fn, deps) => {
    const position = index++;
    if (same(slots[position]?.deps, deps)) return;
    effects.push(() => {
      slots[position]?.cleanup?.();
      slots[position] = { deps, cleanup: fn() };
    });
  };
  const memo = (fn, deps) => {
    const position = index++;
    if (!same(slots[position]?.deps, deps)) slots[position] = { deps, value: fn() };
    return slots[position].value;
  };
  const AppState = { currentState: "active", addEventListener(_name, handler) {
    listeners.add(handler);
    return { remove: () => listeners.delete(handler) };
  } };
  const hook = load("src/modules/alerts/hooks/use-alerts.ts", {
    react: {
      useState(value) {
        const position = index++;
        slots[position] ??= { value };
        return [slots[position].value, (next) => {
          slots[position].value = typeof next === "function" ? next(slots[position].value) : next;
        }];
      },
      useRef(value) { const position = index++; return slots[position] ??= { current: value }; },
      useMemo: memo, useCallback: (fn, deps) => memo(() => fn, deps), useEffect: effect,
    },
    "expo-router": { useFocusEffect: (fn) => effect(() => focused ? fn() : undefined, [focused, fn]) },
    "react-native": { AppState },
    "@/modules/auth/store/auth.store": { useAuthStore: (select) => select(auth) },
    "../store/alerts.store": { useAlertsStore: (select) => select(store.getState()) },
    "../constants": { ALERTS_PAGE_SIZE: 10 },
    "../services/alerts.mapper": load("src/modules/alerts/services/alerts.mapper.ts", {}),
    "../services/alerts.api": { getSavedAlerts: async (token, options) => {
      calls.push({ ...options });
      return getSavedAlerts(token, options);
    } },
  }, {
    setInterval(fn, ms) { const id = {}; timers.set(id, { fn, ms, due: clock + ms }); return id; },
    clearInterval(id) { timers.delete(id); },
  });
  const render = () => {
    index = 0;
    list = hook.useAlertsList(status, enabled);
    effects.splice(0).forEach((fn) => fn());
    return list;
  };
  const flush = async () => {
    for (let i = 0; i < 5; i++) { await new Promise(setImmediate); render(); }
    return list;
  };
  render();
  return {
    calls, auth, store, timers, render, flush,
    get list() { return list; },
    focus(value) { focused = value; render(); },
    status(value) { status = value; render(); },
    enable(value) { enabled = value; render(); },
    appState(value) { AppState.currentState = value; listeners.forEach((fn) => fn(value)); },
    async advance(ms) {
      const end = clock + ms;
      while (true) {
        const next = [...timers.values()].sort((a, b) => a.due - b.due)[0];
        if (!next || next.due > end) break;
        clock = next.due; next.due += next.ms; next.fn(); await flush();
      }
      clock = end;
    },
    cleanup() { slots.forEach((slot) => slot?.cleanup?.()); },
  };
}

module.exports = { load, mount };
