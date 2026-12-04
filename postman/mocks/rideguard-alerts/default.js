// Synthetic contract fixtures: rideguard-node/docs/v1-alert-notification-routes.md.
// No live account data. Test controls exist only in this local stand-in.
const http = require("node:http");
http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const send = (status, data) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ success: status < 400, message: "Local Alerts fixture", data, timestamp: new Date().toISOString() }));
  };
  if (url.pathname === "/__test/mode") {
    await pm.state.set("rideguard-alerts-mode", url.searchParams.get("value"));
    return send(200, null);
  }
  if (req.method !== "GET" || url.pathname !== "/v1/alerts") return send(501, null);
  if (req.headers.authorization !== "Bearer fixture") return send(401, null);
  const mode = await pm.state.get("rideguard-alerts-mode") || "normal";
  if (mode === "outage") return send(503, null);
  const status = url.searchParams.get("status");
  if (status && !["active", "archived"].includes(status)) return send(400, null);
  const limit = Number(url.searchParams.get("limit") || 10);
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) return send(400, null);
  const rows = mode === "empty" ? [] : Array.from({ length: 30 }, (_, index) => ({
    alertId: `fixture-${index}`, deviceId: "CAM-FIXTURE", message: "Weapon detected",
    timeStamp: new Date(Date.UTC(2026, 11, 5) - index * 60_000).toISOString(),
    isArchived: index % 2 === 1, isFalseAlarm: false, isSeen: index < 20,
  })).filter((row) => !status || row.isArchived === (status === "archived"));
  const cursor = url.searchParams.get("cursor");
  const index = cursor ? rows.findIndex((row) => row.alertId === cursor) : -1;
  if (cursor && index === -1) return send(400, null);
  const page = rows.slice(index + 1, index + 1 + limit);
  return send(200, {
    data: page.map((alertFields) => ({ alertFields })),
    nextCursor: index + 1 + limit < rows.length ? page.at(-1).alertId : null,
  });
}).listen(process.env.PORT);
