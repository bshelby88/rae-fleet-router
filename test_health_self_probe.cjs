// 2027-01-02 (hermes): GET /health must never probe itself, and it must be cached + fast.
//
// Regression: BUY_WALLS includes rae-fleet-router itself, so GET /health fetched its own
// /health recursively until the 5 s probe timeout. The router always reported itself DOWN
// (1 down, 91.7% uptime) and the page took 5-7 s.
//
// Mocks global fetch for *.fly.dev wall probes only; no network calls to walls.
process.env.X402_PAY_TO = "0xfBC0eb7811d477e55261d956df39f0046e192240";
process.env.ROUTER_KEY = "0x" + "11".repeat(32); // dummy test key, built at runtime
process.env.HEALTH_CACHE_TTL_MS = "400";

const http = require("http");
const origFetch = global.fetch;
let probes = 0;
const probedUrls = [];
global.fetch = async (url, opts) => {
  const u = String(url);
  if (u.includes("fly.dev")) {
    probes++;
    probedUrls.push(u);
    await new Promise((r) => setTimeout(r, 250)); // slow wall
    return { ok: true, status: 200, json: async () => ({ status: "ok", service: "wall" }) };
  }
  return origFetch(url, opts);
};

let passed = 0;
let failed = 0;
function check(cond, msg) {
  if (cond) { passed++; console.log(`  PASS: ${msg}`); }
  else { failed++; console.log(`  FAIL: ${msg}`); }
}

(async () => {
  console.log("GET /health: self-probe short-circuit + cache\n");
  const { app, BUY_WALLS } = require("./index.js");
  const expectedProbes = BUY_WALLS.length - 1; // every wall except self
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // 1. cold: two concurrent requests share one probe round; self is never probed
    const t0 = Date.now();
    const [a, b] = await Promise.all([
      origFetch(base + "/health?format=json"),
      origFetch(base + "/health?format=json"),
    ]);
    const ja = await a.json();
    await b.json();
    const coldMs = Date.now() - t0;
    check(a.status === 200 && b.status === 200, `cold concurrent /health -> 200 (${coldMs}ms)`);
    check(probes === expectedProbes, `cold probes = walls minus self (${probes} of ${BUY_WALLS.length})`);
    check(!probedUrls.includes("https://rae-fleet-router.fly.dev/health"), "router never probes its own /health");
    check(probedUrls.every((u) => u !== "https://rae-fleet-router.fly.dev/health"), "no self URL in probed list");
    const selfRow = ja.walls.find((w) => w.slug === "rae-fleet-router");
    check(Boolean(selfRow), "self row is present in walls");
    check(selfRow && selfRow.ok === true && selfRow.status === 200, "self row is healthy (200)");
    check(selfRow && selfRow.self === true && selfRow.elapsed_ms === 0, "self row is marked self with elapsed_ms 0");
    check(ja.healthy === BUY_WALLS.length && ja.down === 0 && ja.uptime_pct === 100,
      `all walls healthy, 0 down, 100% uptime (healthy=${ja.healthy} down=${ja.down} uptime=${ja.uptime_pct})`);
    check(coldMs < 2000, `cold /health stays well under the 5 s probe timeout (${coldMs}ms)`);

    // 2. cached within TTL: no new probes, fast
    const n1 = probes;
    const t1 = Date.now();
    const c = await origFetch(base + "/health?format=json");
    const jc = await c.json();
    const cachedMs = Date.now() - t1;
    check(c.status === 200 && jc.walls.length === BUY_WALLS.length, "cached /health -> 200 with all walls");
    check(probes === n1, "no new probes within the TTL");
    check(cachedMs < 150, `cached /health is fast (${cachedMs}ms)`);

    // 3. /healthz is cheap and never probes
    const z = await origFetch(base + "/healthz");
    const zj = await z.json();
    check(z.status === 200 && zj.status === "ok" && zj.service === "RAE Fleet Router", "/healthz -> 200 {status:ok, service:RAE Fleet Router}");
    check(probes === n1, "/healthz does not probe walls");

    // 4. stale-while-revalidate after the TTL: answer immediately, refresh in the background
    await new Promise((r) => setTimeout(r, 450));
    const t2 = Date.now();
    const d = await origFetch(base + "/health?format=json");
    const jd = await d.json();
    const staleMs = Date.now() - t2;
    check(d.status === 200 && jd.walls.length === BUY_WALLS.length, "expired snapshot is served 200");
    check(staleMs < 150, `stale snapshot answers immediately (${staleMs}ms)`);
    await new Promise((r) => setTimeout(r, 400)); // let the background refresh finish
    check(probes === n1 + expectedProbes, `background refresh probed each non-self wall once (${probes - n1})`);

    // 5. HTML page: self is healthy and no probe timeout is reported
    const h = await origFetch(base + "/health");
    const html = await h.text();
    const ct = h.headers.get("content-type") || "";
    check(h.status === 200 && ct.includes("text/html"), `GET /health -> 200 HTML page (${ct})`);
    check(!html.includes("aborted due to timeout"), "HTML page has no probe timeout error");
    const selfCell = /<td><span[^>]*><\/span>rae-fleet-router<\/td>\s*<td>rae-fleet-router\.fly\.dev<\/td>\s*<td>200<\/td>\s*<td>0ms<\/td>\s*<td>HEALTHY<\/td>/.test(html);
    check(selfCell, "HTML self row shows 200 / 0ms / HEALTHY");
  } finally {
    server.close();
    global.fetch = origFetch;
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  console.log(failed ? `FAILED ${failed}` : "ALL PASS");
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error("Test runner error:", err);
  process.exit(1);
});
