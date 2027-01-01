// FLEET leg contract tests (no network by default).
// Guards the opensea-data-x402 bundle leg: it used to POST /api, which no longer
// exists (404 "Cannot POST /api", live probe 2027-01-01), so every opensea-data
// bundle leg returned 404 HTML. The live paid surface is GET /api/collection/:slug.
// Run: node test_fleet_legs.cjs        (offline)
//      FLEET_LIVE=1 node test_fleet_legs.cjs   (also probes each leg for a 402 challenge)
process.env.X402_PAY_TO = process.env.X402_PAY_TO || "0x0000000000000000000000000000000000000001";
process.env.ROUTER_KEY = process.env.ROUTER_KEY || "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"; // public Hardhat test key #0

const { FLEET, legBody } = require("./index.js");

let failures = 0;
function check(name, cond, detail) {
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
  if (!cond) failures++;
}

for (const [name, svc] of Object.entries(FLEET)) {
  check(`${name}: has url + numeric price`, typeof svc.url === "string" && svc.url.startsWith("https://") && typeof svc.price === "number", `${svc.url} @ ${svc.price}`);
}

const od = FLEET["opensea-data-x402"];
check("opensea-data-x402: GET method", od && od.method === "GET", od && od.method);
check("opensea-data-x402: buildUrl uses /api/collection/:slug",
  od && typeof od.buildUrl === "function" && od.buildUrl({ collection: "azuki" }) === "https://opensea-data-x402.fly.dev/api/collection/azuki",
  od && typeof od.buildUrl === "function" ? od.buildUrl({ collection: "azuki" }) : "no buildUrl");
check("opensea-data-x402: buildUrl falls back to a default slug",
  od && typeof od.buildUrl === "function" && od.buildUrl({}) === "https://opensea-data-x402.fly.dev/api/collection/pudgypenguins",
  od && typeof od.buildUrl === "function" ? od.buildUrl({}) : "no buildUrl");
check("opensea-data-x402: no POST /api leg left",
  od && !/\.fly\.dev\/api$/.test(od.url));

// legBody: valid JSON is returned whole (no mid-string truncation), non-JSON is capped.
const bigJson = JSON.stringify({ ok: true, rows: Array.from({ length: 200 }, (_, i) => ({ i, name: "x".repeat(40) })) });
check("legBody: keeps >1000-char JSON parseable",
  bigJson.length > 1000 && legBody(bigJson) === bigJson && JSON.parse(legBody(bigJson)).rows.length === 200,
  `${bigJson.length} chars`);
check("legBody: caps non-JSON text at 1000 chars",
  legBody("not json ".repeat(500)).length === 1000);

async function liveProbe() {
  const payload = { collection: "pudgypenguins", topic: "Azuki", creditor: "Acme", text: "The agreement auto-renews unless cancelled sixty days prior." };
  for (const [name, svc] of Object.entries(FLEET)) {
    const method = svc.method || "POST";
    const url = typeof svc.buildUrl === "function" ? svc.buildUrl(payload) : svc.url;
    try {
      const res = await fetch(url, method === "GET" ? { method } : { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
      const pr = res.headers.get("payment-required");
      let payTo = null, amount = null;
      if (pr) {
        const o = JSON.parse(Buffer.from(pr, "base64").toString("utf8"));
        const acc = (o.accepts || [])[0] || {};
        payTo = acc.payTo; amount = acc.amount;
      }
      check(`live ${name}: 402 + PAYMENT-REQUIRED`, res.status === 402 && !!pr, `${method} ${url} -> ${res.status} amount=${amount} payTo=${payTo}`);
    } catch (e) {
      check(`live ${name}: reachable`, false, `${method} ${url} -> ${e.message}`);
    }
  }
}

(async () => {
  if (process.env.FLEET_LIVE === "1") await liveProbe();
  console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL PASS (fleet legs)");
  process.exit(failures ? 1 : 0);
})();
