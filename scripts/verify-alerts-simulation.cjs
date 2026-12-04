// Start: postman simulation run postman/simulations/alerts-mobile.sim.yaml --port 4971 --no-history
// Run: node scripts/verify-alerts-simulation.cjs http://127.0.0.1:4971/rideguard <temporary-report-data.json>
const assert = require("node:assert/strict");
const { writeFileSync } = require("node:fs");
const { load, mount } = require("./fixtures/alerts-list-harness.cjs");
const base = process.argv[2], output = process.argv[3];
assert.ok(/^http:\/\/(localhost|127\.0\.0\.1):\d+\/rideguard$/.test(base), "A local simulation URL is required");
assert.ok(output, "A report data path is required");
const report = {
  title: "Bounded mobile Alerts refresh",
  context: { environment: "local Postman simulation", targetType: "mock", baseUrl: base,
    build: "working tree based on 136fe4a", startedAt: new Date().toISOString(), postmanVersion: "1.73.0" },
  limitations: ["Synthetic fixtures from the backend contract; no live account data or cloud writes.",
    "React/native lifecycle and time are controlled. This is not an emulator measurement or Firestore billing result.",
    "Native layout and the independent global Ably history reconciliation are outside this HTTP simulation."],
  scenarios: [],
};
let captures = [];
async function capturedFetch(url, options = {}) {
  const started = Date.now();
  const attempt = { label: "Mobile HTTP client request", requestSource: "captured", capturedAt: new Date().toISOString(),
    request: { method: options.method ?? "GET", url, headers: { ...options.headers, Authorization: "[REDACTED]" }, body: null } };
  captures.push(attempt);
  try {
    const response = await fetch(url, options);
    attempt.response = { status: response.status, durationMs: Date.now() - started,
      headers: Object.fromEntries(response.headers), body: await response.clone().json() };
    return response;
  } catch (error) { attempt.error = error.message; throw error; }
}
const globals = { fetch: capturedFetch, AbortController, setTimeout, clearTimeout,
  process: { env: { EXPO_PUBLIC_API_BASE_URL: `${base}/v1` } } };
const errors = load("src/shared/api/errors.ts", {});
const api = load("src/shared/api/client.ts", { "./errors": errors }, globals);
const adapter = load("src/modules/alerts/services/alerts.api.ts", {
  "@/shared/api": api, "./alerts.mapper": load("src/modules/alerts/services/alerts.mapper.ts", {}),
});
async function idle(app) {
  for (let i = 0; i < 500; i++) {
    await app.flush();
    if (!app.list.isRefreshing && !app.list.isLoadingMore) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Local HTTP request did not settle");
}
async function mode(value) {
  const response = await capturedFetch(`${base}/__test/mode?value=${value}`);
  assert.equal(response.status, 200);
}
async function scenario(name, expected, run) {
  captures = [];
  const result = { name, expected: { behavior: expected }, attempts: captures,
    assessmentSource: "Assertions on real mobile hook, store and HTTP adapter against the local Postman fixture" };
  report.scenarios.push(result);
  try { await run(); result.verdict = "Pass"; result.actual = { behavior: "All stated assertions passed" }; }
  catch (error) { result.verdict = "Fail"; result.actual = { error: error.message }; process.exitCode = 1; }
  console.log(`${result.verdict}: ${name}`);
}
(async () => {
  await scenario("Active refresh and manual older page", "One GET per action; status=active; unique rows; older unread rows remain reachable.", async () => {
    await mode("normal");
    const app = mount(adapter.getSavedAlerts);
    try {
      await idle(app);
      assert.equal(app.calls.length, 1); assert.equal(app.list.visibleAlerts.length, 10);
      assert.ok(app.list.visibleAlerts.every((row) => !row.isArchived && row.isSeen));
      app.list.loadMore(); await idle(app);
      assert.equal(app.calls.length, 2); assert.equal(app.list.visibleAlerts.length, 15);
      assert.equal(new Set(app.list.visibleAlerts.map((row) => row.alertId)).size, 15);
      assert.ok(app.list.visibleAlerts.some((row) => !row.isSeen)); assert.equal(app.list.hasMore, false);
      assert.equal(captures.filter((attempt) => attempt.request.url.includes("/v1/alerts")).length, 2);
    } finally { app.cleanup(); }
  });
  await scenario("Archived pagination", "Two filtered GETs return only archived rows with no duplicates or automatic extra pages.", async () => {
    const app = mount(adapter.getSavedAlerts, { status: "archived" });
    try {
      await idle(app); assert.equal(app.calls.length, 1); assert.equal(app.list.visibleAlerts.length, 10);
      app.list.loadMore(); await idle(app);
      assert.equal(app.calls.length, 2); assert.equal(app.list.visibleAlerts.length, 15);
      assert.ok(app.list.visibleAlerts.every((row) => row.isArchived)); assert.equal(app.list.hasMore, false);
    } finally { app.cleanup(); }
  });
  await scenario("HTTP 503 and recovery", "A failed refresh retains rows and cursor; a later explicit refresh recovers without an automatic retry.", async () => {
    const app = mount(adapter.getSavedAlerts);
    try {
      await idle(app); await mode("outage"); app.list.refresh(); await idle(app);
      assert.equal(app.calls.length, 2); assert.ok(app.list.error);
      assert.equal(app.list.visibleAlerts.length, 10); assert.equal(app.list.hasMore, true);
      assert.equal(captures.filter((attempt) => attempt.response.status === 503).length, 1);
      await mode("normal"); app.list.refresh(); await idle(app);
      assert.equal(app.calls.length, 3); assert.equal(app.list.error, null);
    } finally { app.cleanup(); }
  });
  await scenario("Missed realtime recovered by fallback", "An empty screen receives saved alerts from one five-minute fallback GET without an Ably event.", async () => {
    await mode("empty"); const app = mount(adapter.getSavedAlerts);
    try {
      await idle(app); assert.equal(app.list.visibleAlerts.length, 0);
      await mode("normal"); await app.advance(300_000); await idle(app);
      assert.equal(app.calls.length, 2); assert.equal(app.list.visibleAlerts.length, 10);
    } finally { app.cleanup(); }
  });
})().catch((error) => { process.exitCode = 1; report.limitations.push(error.message); }).finally(() => {
  report.context.finishedAt = new Date().toISOString(); report.context.exitCode = process.exitCode || 0;
  writeFileSync(output, JSON.stringify(report, null, 2));
});
