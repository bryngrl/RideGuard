const assert = require("node:assert/strict");
const { test } = require("node:test");
const { mount } = require("./fixtures/alerts-list-harness.cjs");
const alert = (id, overrides = {}) => ({ alertId: id, deviceId: "CAM-FIXTURE", message: "Weapon detected",
  timeStamp: "2026-12-05T00:00:00Z", isSeen: false, isFalseAlarm: false, isArchived: false, ...overrides });
const page = (alerts = [], nextCursor = null) => ({ alerts, nextCursor });

test("ten simulated idle minutes produce one opening request and two single-page fallback requests", async (t) => {
  const app = mount(async () => page([alert("latest")], "older")); t.after(app.cleanup);
  await app.flush();
  assert.equal(app.calls.length, 1);
  await app.advance(299_999); assert.equal(app.calls.length, 1);
  await app.advance(300_001); assert.equal(app.calls.length, 3);
  assert.ok(app.calls.every((request) => request.limit === 10 && request.status === "active" && !request.cursor));
});

test("hidden screens and background apps do not poll; repeated active events do not refresh", async (t) => {
  const app = mount(async () => page(), { focused: false }); t.after(app.cleanup);
  await app.flush(); await app.advance(600_000); assert.equal(app.calls.length, 0);
  app.store.getState().bumpListRefresh(); await app.flush(); assert.equal(app.calls.length, 0);
  app.focus(true); await app.flush(); assert.equal(app.calls.length, 1);
  app.appState("active"); await app.flush(); assert.equal(app.calls.length, 1);
  app.appState("background"); await app.advance(600_000); assert.equal(app.calls.length, 1);
  app.appState("active"); await app.flush(); assert.equal(app.calls.length, 2);
  app.focus(false); app.appState("background"); app.appState("active");
  await app.advance(600_000); assert.equal(app.calls.length, 2);
});

test("overlapping refreshes share a request; each older-page action fetches one cursor", async (t) => {
  let resolve;
  const app = mount(() => new Promise((done) => { resolve = done; })); t.after(app.cleanup);
  await app.flush(); app.list.refresh(); app.list.refresh(); await app.flush();
  assert.equal(app.calls.length, 1);
  resolve(page([alert("a")], "cursor a")); await app.flush();
  app.list.loadMore(); app.list.loadMore(); await app.flush(); assert.equal(app.calls.length, 2);
  assert.equal(app.calls[1].cursor, "cursor a");
  resolve(page([alert("a"), alert("b")], "cursor a")); await app.flush();
  assert.equal(app.list.visibleAlerts.length, 2);
  assert.equal(app.list.hasMore, false, "a repeated cursor must terminate pagination");
});

test("failed refresh preserves rows and cursor; retry and older-page recovery remain available", async (t) => {
  let fail = false;
  const app = mount(async (_token, options) => {
    if (fail) throw new Error("fixture outage");
    return options.cursor ? page([alert("older")]) : page([alert("latest")], "cursor");
  }); t.after(app.cleanup);
  await app.flush(); fail = true; app.list.refresh(); await app.flush();
  assert.ok(app.list.error); assert.equal(app.list.visibleAlerts.length, 1); assert.equal(app.list.hasMore, true);
  app.list.loadMore(); await app.flush(); assert.equal(app.calls.at(-1).cursor, "cursor");
  fail = false; app.list.loadMore(); await app.flush();
  assert.equal(app.list.error, null); assert.equal(app.list.visibleAlerts.length, 2);
});

test("switching filters ignores the previous response and starts a new first page", async (t) => {
  const pending = [];
  const app = mount((_token, options) => new Promise((resolve) => pending.push({ options, resolve }))); t.after(app.cleanup);
  await app.flush(); app.status("archived"); await app.flush();
  assert.equal(pending.length, 2); assert.equal(pending[1].options.status, "archived");
  pending[0].resolve(page([alert("stale")], "wrong"));
  pending[1].resolve(page([alert("archived", { isArchived: true })], "archived cursor"));
  await app.flush();
  assert.equal(app.store.getState().alerts.length, 1);
  assert.equal(app.list.visibleAlerts[0].alertId, "archived");
  app.list.loadMore(); await app.flush(); assert.equal(app.calls.at(-1).cursor, "archived cursor");
  pending[2].resolve(page()); await app.flush();
});

test("fallback recovers a missed realtime alert and store updates retain seen/archive filtering", async (t) => {
  let history = [];
  const app = mount(async () => page(history)); t.after(app.cleanup);
  await app.flush(); history = [alert("missed")]; await app.advance(300_000);
  assert.equal(app.list.visibleAlerts[0].isSeen, false);
  app.store.getState().upsertAlert(alert("missed", { isSeen: true })); await app.flush();
  assert.equal(app.list.visibleAlerts[0].isSeen, true);
  app.store.getState().upsertAlert(alert("missed", { isArchived: true })); await app.flush();
  assert.equal(app.list.visibleAlerts.length, 0);
  app.store.getState().upsertAlert(alert("realtime")); await app.flush();
  assert.equal(app.list.visibleAlerts[0].alertId, "realtime");
});

test("disabling or signing out invalidates pending responses and stops timers", async (t) => {
  let resolve;
  const app = mount(() => new Promise((done) => { resolve = done; })); t.after(app.cleanup);
  await app.flush(); app.enable(false); resolve(page([alert("disabled")])); await app.flush();
  assert.equal(app.store.getState().alerts.length, 0); assert.equal(app.timers.size, 0);
  app.enable(true); await app.flush(); app.auth.user = null; app.render();
  resolve(page([alert("signed-out")])); await app.flush();
  assert.equal(app.store.getState().alerts.length, 0); assert.equal(app.timers.size, 0);
});

test("filtered refresh drops cached rows missing from the server view while keeping realtime arrivals", async (t) => {
  let history = page([alert("archived-remotely")]);
  const app = mount(async () => history); t.after(app.cleanup);
  await app.flush(); assert.equal(app.list.visibleAlerts.length, 1);
  history = page(); app.list.refresh(); await app.flush();
  assert.equal(app.list.visibleAlerts.length, 0, "a stale cached active flag cannot restore a missing server row");
  app.store.getState().upsertAlert(alert("realtime")); await app.flush();
  assert.equal(app.list.visibleAlerts[0].alertId, "realtime");
});

test("a realtime arrival during an in-flight filtered refresh stays visible", async (t) => {
  let resolve;
  const app = mount(() => new Promise((done) => { resolve = done; })); t.after(app.cleanup);
  await app.flush(); app.store.getState().upsertAlert(alert("during-request")); await app.flush();
  resolve(page()); await app.flush();
  assert.equal(app.list.visibleAlerts[0].alertId, "during-request");
});
