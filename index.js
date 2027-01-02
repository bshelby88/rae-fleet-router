const express = require("express");
const { paymentMiddleware } = require("@x402/express");
const { x402ResourceServer, HTTPFacilitatorClient } = require("@x402/core/server");
const { ExactEvmScheme } = require("@x402/evm/exact/server");
const { declareDiscoveryExtension } = require("@x402/extensions/bazaar");
const { privateKeyToAccount } = require("viem/accounts");
const { createPublicClient, http, parseAbiItem } = require("viem");
const { base } = require("viem/chains");

const PAY_TO = process.env.X402_PAY_TO;
if (!PAY_TO) { console.error("FATAL: X402_PAY_TO required"); process.exit(1); }

// Router's own wallet for paying downstream services.
// Signer selection (opt-in): PRIVY_APP_ID/PRIVY_APP_SECRET/PRIVY_WALLET_ID takes
// precedence — the Privy server wallet signs USDC EIP-712 authorizations with no raw
// key in app env (policy-scoped; same pattern as escrow-x402 679bb12e). Absent those
// vars, ROUTER_KEY (raw key) is required exactly as before.
let PRIVY_ADAPTER = null;
try {
  const { PrivyAdapter } = require("@opensea/wallet-adapters");
  PRIVY_ADAPTER = PrivyAdapter.fromEnv();
  console.log("→ Privy adapter configured (PRIVY_* env vars present)");
} catch (e) {
  PRIVY_ADAPTER = null; // env vars absent → raw-key path (expected pre-Privy state)
}
const ROUTER_KEY = process.env.ROUTER_KEY;
if (!ROUTER_KEY && !PRIVY_ADAPTER) { console.error("FATAL: ROUTER_KEY required (or set PRIVY_* env vars)"); process.exit(1); }

const CDP_ID = process.env.CDP_API_KEY_ID;
const CDP_SEC = process.env.CDP_API_KEY_SECRET;
const HAS_CDP = Boolean(CDP_ID && CDP_SEC);
const NETWORK = HAS_CDP ? "eip155:8453" : "eip155:84532";

// BEAN FIX 2026-11-16 (FACILITATOR PAYEE FIXED): server-side verify/settle now uses
// the fleet's own facilitator — the same URL advertised to buyers in extra.facilitator.
// Advertise-one, settle-with-another was the root pattern behind the PAYEE_NOT_SERVED_HERE
// wall: x402-agent-pay.com only settles to its own treasury, so challenges pointing there
// dead-ended for the canonical treasury 0x9b8a27...f72f.
// 2026-11-22 (fix wave): network-aware — mainnet settle/verify uses raen-facilitator;
// the local test harness (no CDP secrets -> eip155:84532 Sepolia) keeps x402.org,
// the only facilitator that serves testnet, so offline acceptance tests stay runnable.
const facilitatorClient = new HTTPFacilitatorClient({
  url: NETWORK === "eip155:84532" ? "https://x402.org/facilitator" : "https://raen-facilitator.fly.dev/facilitator",
});

const x402Server = new x402ResourceServer(facilitatorClient);
x402Server.register(NETWORK, new ExactEvmScheme());

// ---------------------------------------------------------------------------
// BUYER-FACING facilitator advertisement (fleet-conforming pattern, 12/13 walls).
// x402 v2 spec-following buyers look in accepts[0].extra.facilitator (first),
// accepts[0].facilitator, then the doc root; strict v2 buyers REFUSE to settle
// a challenge with no facilitator (2026-09-12 AgentPay report; live decode
// 2026-09-15; REVENUE-SYNTHESIS 2026-10-01 found the router advertising none).
// x402.org/facilitator is NOT usable: its /supported lists no eip155:8453
// exact kind (probed 2026-09-15). AgentPay names Base-mainnet exact (v1+v2).
// This is buyer-facing metadata ONLY — server-side verify/settle still uses
// the facilitatorClient configured above. resource.serviceName is the
// companion field the proven power-pack wall ships in the same pattern.
// 2026-11-22 (fix wave): network-aware for the same reason as the client
// above. Production (HAS_CDP -> mainnet) ALWAYS advertises and settles through
// raen-facilitator. The local acceptance-test sandbox runs eip155:84532;
// x402.org no longer serves Sepolia exact, and the only facilitator verified
// to serve Sepolia exact (baseline test run, 2026-11-22) is x402-agent-pay —
// dead-end on MAINNET but harmless in the moneyless local sandbox, where no
// real payment can ever settle. This value can never ship to production:
// NETWORK is eip155:8453 there.
const CHALLENGE_FACILITATOR_URL = NETWORK === "eip155:84532"
  ? "https://x402-agent-pay.com/facilitator" // LOCAL TEST SANDBOX ONLY — never mainnet
  : "https://raen-facilitator.fly.dev/facilitator";
const SERVICE_NAME = "rae-fleet-router";

(async () => {
  for (let i = 1; i <= 12; i++) {
    try { await x402Server.initialize(); console.log(`x402 ready (${i})`); return; }
    catch (e) { await new Promise(r => setTimeout(r, Math.min(1500*i, 10000))); }
  }
  console.warn("x402 init failed; lazy init on first paid request");
})();

const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

// Signer abstraction: raw-key viem account, or Privy adapter (EIP-712 via signTypedData).
// getSignerAddress() resolves the wallet once; signTypedDataAuth() signs the EIP-3009
// TransferWithAuthorization either way. Privy takes precedence when configured.
let routerAccount = null;
if (ROUTER_KEY) {
  routerAccount = privateKeyToAccount(ROUTER_KEY.startsWith("0x") ? ROUTER_KEY : "0x" + ROUTER_KEY);
}
let privyAddress = null;
async function getSignerAddress() {
  if (PRIVY_ADAPTER) {
    if (!privyAddress) privyAddress = await PRIVY_ADAPTER.getAddress();
    return privyAddress;
  }
  if (routerAccount) return routerAccount.address;
  throw new Error("No signer configured");
}
async function signTypedDataAuth({ domain, types, primaryType, message }) {
  if (PRIVY_ADAPTER) return PRIVY_ADAPTER.signTypedData({ domain, types, primaryType, message });
  if (routerAccount) return routerAccount.signTypedData({ domain, types, primaryType, message });
  throw new Error("No signer configured");
}

// Downstream services (the fleet we're composing).
// NOTE(STRAT-26, live crawl 2026-09-21): tradingagents' /api/consensus does not exist —
// its /.well-known/x402.json exposes /api/analyze-ticker and /api/analyze-arbitrage at
// $0.05 (not $0.10 as previously coded). The old URL 404s, so the third leg of
// POST /api/fleet-bundle was silently unbilled. `price` is display-only: callFleetService
// always pays the live 402 challenge amount.
const FLEET = {
  "nft-alpha-x402": { url: "https://nft-alpha-x402.fly.dev/api/nft-signal", price: 5000 },
  "power-pack-x402": { url: "https://power-pack-x402.fly.dev/api/score-email", price: 10000 },
  "tradingagents-x402": { url: "https://tradingagents-x402.fly.dev/api/analyze-ticker", price: 50000 },
  // opensea-data-x402: the old POST /api handler is gone (live probe 2027-01-01 -> 404
  // "Cannot POST /api"), which made the opensea-data leg fail in every bundle. The live
  // paid surface is GET /api/collection/:slug ($0.005, collection metadata + stats).
  "opensea-data-x402": {
    url: "https://opensea-data-x402.fly.dev/api/collection",
    method: "GET",
    buildUrl: (payload) => `https://opensea-data-x402.fly.dev/api/collection/${encodeURIComponent((payload && payload.collection) || "pudgypenguins")}`,
    price: 5000,
  },
  "suprapack-x402": { url: "https://suprapack-x402.fly.dev/api/find-skill", price: 5000 },
  "nanobanana-x402": { url: "https://nanobanana-x402.fly.dev/api/generate-image", price: 10000 },
  // EXEC-146 — compliance-kit + full-stack bundle legs (prices verified live
  // from each wall's /.well-known/x402.json on 2026-11-13).
  "dispute-forge-x402": { url: "https://dispute-forge-x402.fly.dev/api/dispute-pack", price: 10000 },
  "contract-eye-x402": { url: "https://contract-eye-x402.fly.dev/api/analyze-contract", price: 5000 },
  "vault-pro-x402": { url: "https://vault-pro-x402.fly.dev/api/scaffold-project", price: 50000 },
};

// Keep JSON legs parseable: byte-slicing a JSON body turns a valid response into invalid
// JSON (the old 1000-char cap did exactly that to opensea-data's 3 KB document).
// Valid JSON passes through whole; non-JSON text is still capped at 1000 chars.
function legBody(text) {
  try { JSON.parse(text); return text; } catch (e) { return text.slice(0, 1000); }
}

async function callFleetService(name, payload) {
  const svc = FLEET[name];
  if (!svc) return { error: `unknown service: ${name}` };
  // A leg may be GET with a per-payload URL (opensea-data GET /api/collection/:slug);
  // every other leg is a fixed POST endpoint with a JSON body.
  const method = svc.method || "POST";
  const targetUrl = typeof svc.buildUrl === "function" ? svc.buildUrl(payload) : svc.url;
  const isGet = method === "GET";
  try {
    // 1) unpaid probe
    const res = await fetch(targetUrl, isGet ? { method } : {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (res.status !== 402) {
      const body = await res.text();
      return { status: res.status, body: body.slice(0, 500) };
    }
    const prHeader = res.headers.get("PAYMENT-REQUIRED");
    const req = JSON.parse(Buffer.from(prHeader, "base64").toString("utf8"));
    const acc = req.accepts[0];

    // 2) sign EIP-3009 authorization (signer: Privy adapter if configured, else raw key).
    //    uint256 fields are carried as decimal strings: identical EIP-712 encoding,
    //    JSON-safe for the Privy adapter (BigInt would break JSON.stringify), and
    //    accepted by viem's signTypedData on the raw-key path.
    const { keccak256, concat, toHex, pad } = await import("viem");
    const from = await getSignerAddress();
    const validBefore = BigInt(Math.floor(Date.now()/1000) + 600);
    const nonce = keccak256(concat([toHex(Date.now()), pad(from)]));
    const auth = { from, to: acc.payTo, value: String(acc.amount), validAfter: "0", validBefore: validBefore.toString(), nonce };
    const domain = { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: USDC };
    const types = { TransferWithAuthorization: [
      { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
      { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
    ]};
    const sig = await signTypedDataAuth({ domain, types, primaryType: "TransferWithAuthorization", message: auth });
    const paymentPayload = {
      x402Version: 2,
      resource: req.resource,
      accepted: acc,
      payload: { authorization: { ...auth, validAfter: "0", validBefore: validBefore.toString(), value: auth.value.toString() }, signature: sig },
    };
    const hdr = Buffer.from(JSON.stringify(paymentPayload)).toString("base64");

    // 3) paid call
    const res2 = await fetch(targetUrl, isGet ? {
      method,
      headers: { "PAYMENT-SIGNATURE": hdr },
    } : {
      method,
      headers: { "Content-Type": "application/json", "PAYMENT-SIGNATURE": hdr },
      body: JSON.stringify(payload),
    });
    const body2 = await res2.text();
    // Keep the body parseable: the old 1000-char slice turned a 3 KB JSON document into
    // invalid JSON. JSON legs pass through whole; non-JSON text is still capped at 1000 chars.
    return { status: res2.status, body: legBody(body2) };
  } catch (e) {
    return { error: e.message };
  }
}

const app = express();
// EXEC-52: behind Fly's reverse proxy Express reports req.protocol === "http"
// unless the proxy hop is trusted, and @x402/express derives the advertised
// x402 resource URL from the request origin. Cleartext scheme made CDP Bazaar
// reject every challenge: "resource must start with 'https://' when protocol
// type is http" — i.e. the money surface could never be indexed. Trusting the
// first (Fly) hop makes req.protocol === "https" in production.
app.set("trust proxy", 1);
app.use(express.json({ limit: "1mb" }));

// Coinbase OAuth2 — verify Bearer tokens from raen-auth.
// Enable by setting COINBASE_OAUTH_ENABLED=true in env.
// Protected routes check req.coinbaseUser or use requireCoinbaseAuth().
const { coinbaseOAuthMiddleware, requireCoinbaseAuth } = require("./lib/coinbase-oauth-middleware");
app.use(coinbaseOAuthMiddleware);

// EXEC-121: Buyer-facing fleet health page — probes all 12 walls' /health endpoints
// and renders HTML with green/yellow/red status indicators, uptime %, last-checked timestamp.
// Also supports ?format=json for machine consumption. Free route (above paymentMiddleware).
const HEALTH_PROBE_TIMEOUT_MS = 5000;

// 2027-01-02 (hermes): BUY_WALLS includes rae-fleet-router itself, so GET /health used to fetch
// its own /health recursively. Every self row hit the 5 s probe timeout: the page always reported
// the router as DOWN (1 down, 91.7% uptime) and took 5-7 s. A process that is answering /health
// is alive by definition — never probe yourself.
const SELF_APP = process.env.FLY_APP_NAME || "rae-fleet-router";

// Cache + stale-while-revalidate: probing every wall on each request makes /health slow
// (autostopped walls cold-start; 5 s per-probe timeout). Serve the last snapshot, refresh in
// the background, and dedupe concurrent probes.
const HEALTH_CACHE_TTL_MS = Number(process.env.HEALTH_CACHE_TTL_MS) || 30000;
let healthSnapshot = null; // { results, generatedUtc, at }
let healthInflight = null;

function refreshWallHealth() {
  if (!healthInflight) {
    healthInflight = Promise.all(BUY_WALLS.map(probeWallHealth))
      .then((results) => {
        healthSnapshot = { results, generatedUtc: new Date().toISOString(), at: Date.now() };
        return healthSnapshot;
      })
      .finally(() => { healthInflight = null; });
  }
  return healthInflight;
}

async function getWallHealth() {
  if (!healthSnapshot) return refreshWallHealth();
  if (Date.now() - healthSnapshot.at >= HEALTH_CACHE_TTL_MS) refreshWallHealth().catch(() => {});
  return healthSnapshot;
}

// Cheap liveness for platform checks and probes (does not probe other walls).
app.get("/healthz", (_req, res) => res.json({ status: "ok", service: "RAE Fleet Router" }));

async function probeWallHealth(wall) {
  const host = wall.app + ".fly.dev";
  const url = `https://${host}/health`;
  if (wall.app === SELF_APP) {
    return {
      slug: wall.slug, host, url,
      status: 200, ok: true, elapsed_ms: 0,
      service: "RAE Fleet Router", network: null, payTo: null, error: null, self: true,
    };
  }
  const start = Date.now();
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(HEALTH_PROBE_TIMEOUT_MS) });
    const elapsed = Date.now() - start;
    const body = await res.json().catch(() => ({}));
    return {
      slug: wall.slug, host, url,
      status: res.status, ok: res.ok, elapsed_ms: elapsed,
      service: body.service || null, network: body.network || null,
      payTo: body.payTo || null, error: null,
    };
  } catch (e) {
    return {
      slug: wall.slug, host, url,
      status: 0, ok: false, elapsed_ms: Date.now() - start,
      service: null, network: null, payTo: null,
      error: String(e && e.message || e),
    };
  }
}

function renderHealthPage(results, generatedUtc) {
  const total = results.length;
  const healthy = results.filter(r => r.ok && r.status === 200).length;
  const degraded = results.filter(r => r.ok && r.status !== 200).length;
  const down = results.filter(r => !r.ok).length;
  const uptimePct = total > 0 ? ((healthy / total) * 100).toFixed(1) : "0.0";
  const rows = results.map(r => {
    const color = r.ok && r.status === 200 ? "#22c55e" : r.ok ? "#eab308" : "#ef4444";
    const statusText = r.ok && r.status === 200 ? "HEALTHY" : r.ok ? "DEGRADED" : "DOWN";
    return `<tr>
      <td><span style="display:inline-block;width:12px;height:12px;border-radius:50%;background:${color};margin-right:8px"></span>${escHtml(r.slug)}</td>
      <td>${escHtml(r.host)}</td>
      <td>${r.status || "—"}</td>
      <td>${r.elapsed_ms}ms</td>
      <td>${statusText}</td>
      <td>${r.error ? escHtml(r.error) : "—"}</td>
    </tr>`;
  }).join("\n");
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>RAE Fleet Health</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; max-width: 960px; margin: 2rem auto; padding: 0 1rem; background: #0f172a; color: #e2e8f0; }
  h1 { font-size: 1.5rem; margin-bottom: .25rem; }
  .meta { color: #94a3b8; font-size: .875rem; margin-bottom: 1.5rem; }
  .summary { display: flex; gap: 1rem; margin-bottom: 1.5rem; flex-wrap: wrap; }
  .card { background: #1e293b; border-radius: .5rem; padding: 1rem 1.5rem; flex: 1; min-width: 120px; }
  .card .num { font-size: 2rem; font-weight: 700; }
  .card .label { font-size: .75rem; color: #94a3b8; text-transform: uppercase; }
  .card.healthy .num { color: #22c55e; }
  .card.degraded .num { color: #eab308; }
  .card.down .num { color: #ef4444; }
  .card.uptime .num { color: #38bdf8; }
  table { width: 100%; border-collapse: collapse; font-size: .875rem; }
  th { text-align: left; padding: .5rem; border-bottom: 1px solid #334155; color: #94a3b8; font-weight: 600; }
  td { padding: .5rem; border-bottom: 1px solid #1e293b; }
  tr:hover td { background: #1e293b; }
  a { color: #38bdf8; }
</style>
</head>
<body>
<h1>RAE Fleet Health</h1>
<div class="meta">Generated ${escHtml(generatedUtc)} · ${total} walls probed</div>
<div class="summary">
  <div class="card healthy"><div class="num">${healthy}</div><div class="label">Healthy</div></div>
  <div class="card degraded"><div class="num">${degraded}</div><div class="label">Degraded</div></div>
  <div class="card down"><div class="num">${down}</div><div class="label">Down</div></div>
  <div class="card uptime"><div class="num">${uptimePct}%</div><div class="label">Uptime</div></div>
</div>
<table>
<thead><tr><th>Wall</th><th>Host</th><th>HTTP</th><th>Latency</th><th>Status</th><th>Error</th></tr></thead>
<tbody>
${rows}
</tbody>
</table>
</body>
</html>`;
}

app.get("/health", async (req, res) => {
  const format = req.query.format || "html";
  const { results, generatedUtc } = await getWallHealth();
  if (format === "json") {
    return res.json({
      generated_utc: generatedUtc,
      total: results.length,
      healthy: results.filter(r => r.ok && r.status === 200).length,
      degraded: results.filter(r => r.ok && r.status !== 200).length,
      down: results.filter(r => !r.ok).length,
      uptime_pct: results.length > 0 ? parseFloat(((results.filter(r => r.ok && r.status === 200).length / results.length) * 100).toFixed(1)) : 0,
      walls: results,
    });
  }
  res.type("text/html; charset=utf-8").send(renderHealthPage(results, generatedUtc));
});

// Coinbase OAuth session status — returns current user info if authenticated.
// Used by raen-auth callback and by walls to verify the active session.
app.get("/auth/coinbase/status", (req, res) => {
  if (!req.coinbaseUser) {
    return res.json({ authenticated: false });
  }
  return res.json({
    authenticated: true,
    user: req.coinbaseUser,
    provider: "coinbase",
  });
});

function rootHandshake() {
  return {
    service: "RAE Fleet Router",
    operator: "Royal Agentic Enterprises",
    description: "Agent-to-agent x402 payment router and fleet service catalog.",
    endpoints: {
      health: "/health",
      catalog: "/catalog",
      explore: "/explore",
      sample: "/sample",
      manifest: "/.well-known/x402.json",
    },
    contact: "jadedfocus@gmail.com",
  };
}
app.get("/", (_req, res) => res.json(rootHandshake()));
// [POST-ROOT] 2027-01-01 CLOSER (CROWN-20270101-POST-ROOT-404-7-WALLS): agents probe the root
// with POST too. Any non-GET/HEAD root request gets the same machine handshake as
// Accept: application/json instead of Express's HTML "Cannot POST /" 404.
app.all("/", (req, res, next) => {
  if (req.method === "GET" || req.method === "HEAD") return next();
  res.set("Allow", "GET, HEAD, OPTIONS");
  res.json(rootHandshake());
});

const BUNDLE_INPUT_SCHEMA = {
  type: "object",
  properties: {
    topic: { type: "string", minLength: 1, description: "Topic/keyword to research (e.g., 'Azuki', 'consumer debt')", example: "Azuki" },
    email_subject: { type: "string", minLength: 3, description: "Optional: subject line for outreach scoring" },
    email_body: { type: "string", minLength: 20, description: "Optional: email body for outreach scoring" },
  },
  required: ["topic"],
};

const BUNDLE_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    bundle: { type: "object" },
    meta: { type: "object" },
  },
  required: ["ok"],
};

// EXEC-146 — compliance-kit has its own body shape (dispute + contract legs),
// so it advertises its own request schema. Keeping it separate from
// BUNDLE_INPUT_SCHEMA prevents schema drift between manifest and route.
const COMPLIANCE_INPUT_SCHEMA = {
  type: "object",
  properties: {
    creditor: { type: "string", minLength: 1, description: "Creditor/collection agency name for the dispute pack", example: "Acme Collections LLC" },
    reason: { type: "string", description: "Optional dispute reason", example: "Debt is not mine / inaccurate reporting" },
    text: { type: "string", minLength: 1, description: "Contract text to analyze", example: "This agreement auto-renews every twelve months unless cancelled sixty days prior." },
    focus: { type: "array", items: { type: "string" }, description: "Optional analysis focus areas", example: ["renewal", "liability"] },
  },
  required: ["creditor", "text"],
};

const bundleRoute = {
  accepts: { scheme: "exact", price: "$0.03", network: NETWORK, payTo: PAY_TO, extra: { facilitator: CHALLENGE_FACILITATOR_URL } },
  serviceName: SERVICE_NAME,
  // Bazaar buyer-intent tags (cycle 032): CDP Bazaar search weights 402 resource.tags.
  tags: ["nft", "market data", "bundle", "x402", "agent tools"],
  description: "Compose multiple RAE fleet services into one paid bundle by topic on Base. POST {topic}, receive assembled results from nft-alpha, power-pack, and tradingagents as JSON. $0.03 per call, Base USDC x402.",
  mimeType: "application/json",
  requestSchema: BUNDLE_INPUT_SCHEMA,
  responseSchema: BUNDLE_OUTPUT_SCHEMA,
  extensions: {
    ...declareDiscoveryExtension({
      method: "POST",
      bodyType: "json",
      input: { topic: "Azuki", email_subject: "Quick question", email_body: "Hi, I hope this finds you well. I wanted to reach out about our product." },
      inputSchema: BUNDLE_INPUT_SCHEMA,
      output: {
        example: { ok: true, bundle: { nft_signals: "...", email_score: "...", market_consensus: "..." }, meta: { services_called: 3 } },
        schema: BUNDLE_OUTPUT_SCHEMA,
      },
    }),
  },
};

// ---------------------------------------------------------------------------
// STRAT-26 bundle ladder — curated bundles composed from the live fleet.
// The `parts` price snapshot must equal FLEET[service].price (live 402 price
// in atomic USDC; enforced by test_bundle_ladder.cjs, re-verified against
// live 402 challenges on 2027-01-01: nft-alpha 5000, power-pack 10000,
// tradingagents 50000, opensea-data 5000, suprapack 5000, nanobanana 10000,
// dispute-forge 10000, contract-eye 5000, vault-pro 50000).
// Non-premium bundles are priced <= sum-of-parts. A bundle priced ABOVE its
// live parts must carry `premium: true` plus `premiumReason` (compliance-kit
// and market-intel-trio keep their owner-approved Nov-24 ladder prices).
// Single source of truth: the /pricing.md, /llms.txt copy and the registered
// x402 routes are all generated from this table, so no advertised bundle can
// ever exist without a route.
// ---------------------------------------------------------------------------
const BUNDLE_LADDER = [
  {
    id: "market-starter", price: "$0.01",
    title: "Market Starter",
    tags: ["nft", "floor price", "market data", "bundle", "opensea"],
    desc: "Get OpenSea raw collection data plus real-time NFT market signals for one collection in a single call. POST {slug/topic}, receive floor/listings/offers/traits + signals as JSON. $0.01 per call, Base USDC x402.",
    parts: [["opensea-data-x402", 0.005], ["nft-alpha-x402", 0.005]],
  },
  {
    // Premium by design: $0.02 for one composed call vs $0.015 live parts.
    // Nov-24 owner-approved ladder price, kept so /pricing.md, /.well-known/x402.json
    // and the 402index/Bazaar rows that advertise $0.02 stay consistent.
    id: "market-intel-trio", price: "$0.02", premium: true,
    premiumReason: "Composed one-call convenience; $0.02 owner-approved Nov-24 ladder price vs $0.015 live parts.",
    title: "Market Intel Trio",
    tags: ["nft", "collection intel", "market data", "bundle", "opensea"],
    desc: "Get the flagship starter trio in one call: opensea-data + nft-alpha + suprapack matched skills. POST {slug/topic}, receive data, signals, and skill matches as JSON. $0.02 per call, Base USDC x402.",
    parts: [["opensea-data-x402", 0.005], ["nft-alpha-x402", 0.005], ["suprapack-x402", 0.005]],
  },
  {
    id: "full-fleet-sampler", price: "$0.03",
    title: "Full Fleet Sampler",
    tags: ["nft", "market data", "bundle", "agent tools", "x402"],
    desc: "Sample five fleet services in one call for $0.03 (vs $0.035 of live parts): data, signals, skills, image generation, outreach scoring. Receive each service's result as JSON. $0.03 per call, Base USDC x402.",
    parts: [["opensea-data-x402", 0.005], ["nft-alpha-x402", 0.005], ["suprapack-x402", 0.005], ["nanobanana-x402", 0.01], ["power-pack-x402", 0.01]],
  },
  {
    // Nov-24 owner-approved ladder: compliance-kit held as the human-grade
    // tier at $0.35 (parts repriced to machine band: dispute-forge $0.01 +
    // contract-eye $0.005); priced above parts by design for the bundled
    // compliance workup, not a below-sum bundle.
    id: "compliance-kit", price: "$0.35", ceiling: 0.85, premium: true,
    premiumReason: "Human-grade compliance workup; $0.35 owner-approved Nov-24 ladder price vs $0.015 live parts.",
    title: "Compliance Kit",
    tags: ["legal ai", "contract review", "dispute", "compliance", "bundle"],
    desc: "Run a compliance pass in one call: forge an evidence-grade credit dispute pack AND analyze contract text for renewal/liability traps. POST {creditor, text, reason?, focus?}, receive dispute pack + contract findings as JSON. $0.35 per call, Base USDC x402.",
    parts: [["dispute-forge-x402", 0.01], ["contract-eye-x402", 0.005]],
    requiredFields: ["creditor", "text"],
    requestSchema: COMPLIANCE_INPUT_SCHEMA,
    input: { creditor: "Acme Collections LLC", reason: "Debt is not mine / inaccurate reporting", text: "This agreement auto-renews every twelve months unless cancelled sixty days prior." },
  },
  {
    // Nov-24 owner-approved ladder: full-stack re-anchored to $0.04
    // (parts repriced to machine band; sum-of-parts now $0.13).
    id: "full-stack", price: "$0.04", ceiling: 0.20,
    title: "Full Stack",
    tags: ["agent tools", "x402", "bundle", "trading agents", "market data"],
    desc: "The whole dev/agent stack in one call: market signals, ticker analysis, skill match, image, outreach scoring, and a scaffolded project plan. POST {topic, goal?}, receive all six results as JSON. $0.04 per call, Base USDC x402.",
    parts: [["tradingagents-x402", 0.05], ["vault-pro-x402", 0.05], ["suprapack-x402", 0.005], ["nft-alpha-x402", 0.005], ["nanobanana-x402", 0.01], ["power-pack-x402", 0.01]],
    input: { topic: "Azuki", goal: "Launch a token-gated community research sprint" },
  },
];

function bundleSumOfParts(b) {
  return b.parts.reduce((s, [, p]) => s + p, 0);
}

// USDC amounts in the ladder carry 3 decimal places ($0.005 parts). A bare
// toFixed(2) rendered 0.005 as "0.01" and hid the real sum-of-parts, so every
// money string here goes through fmtUsd (up to 3 decimals, trailing zeros cut).
function fmtUsd(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return "0";
  const s = n.toFixed(3).replace(/0+$/, "").replace(/\.$/, "");
  return s === "" ? "0" : s;
}

// Bundle math shared by /pricing.md, /buy/bundle/:name, /explore and /explore.json.
// `savings` is the discount vs live parts (0 when there is none); `premium` is how
// much more the bundle costs than its live parts (0 unless the bundle is a
// documented premium tier).
function bundlePricing(b) {
  const sum = bundleSumOfParts(b);
  const price = parseFloat(String(b.price).replace("$", ""));
  const diff = Number((sum - price).toFixed(3));
  return { sum, price, savings: diff > 0 ? diff : 0, premium: diff < 0 ? -diff : 0 };
}

function bundlePayloadFor(name, body) {
  const topic = String(body.topic || "");
  const collection = (topic || "boredapeyachtclub").toLowerCase().replace(/\s+/g, "-");
  switch (name) {
    case "opensea-data-x402": return { collection };
    case "nft-alpha-x402": return { collection };
    case "suprapack-x402": return { query: body.query || topic };
    case "nanobanana-x402": return { prompt: body.prompt || `Illustration for topic: ${topic}` };
    case "power-pack-x402": return { subject: body.email_subject || "Quick question", body: body.email_body || "Hi, I wanted to reach out about our product." };
    // EXEC-146 bundle legs
    case "dispute-forge-x402": return { creditor: body.creditor, reason: body.reason || "Debt is not mine / inaccurate reporting" };
    case "contract-eye-x402": return { text: body.text, focus: body.focus || ["renewal", "liability"] };
    case "vault-pro-x402": return { goal: body.goal || (body.topic ? `Project plan for: ${body.topic}` : "Scaffold a project plan") };
    default: return { topic };
  }
}

function makeBundleHandler(b) {
  return async (req, res) => {
    const body = req.body || {};
    // EXEC-146 — per-bundle required fields (default: topic) so compliance-kit's
    // {creditor, text} body validates the same way the manifest advertises.
    const requiredFields = b.requiredFields || ["topic"];
    const missing = requiredFields.filter((f) => !body[f] || typeof body[f] !== "string");
    if (missing.length > 0) {
      return res.status(400).json({ ok: false, error: `${missing.join(", ")} (string${missing.length > 1 ? "s" : ""}) required` });
    }
    const bundle = {};
    for (const [name] of b.parts) {
      bundle[name.replace("-x402", "")] = await callFleetService(name, bundlePayloadFor(name, body));
    }
    res.json({ ok: true, bundle_id: b.id, bundle, meta: { topic: body.topic, services_called: b.parts.length, timestamp: new Date().toISOString() } });
  };
}

function pricingMarkdown() {
  const rows = BUNDLE_LADDER.map(b => {
    const sum = bundlePricing(b).sum;
    const parts = b.parts.map(([n, p]) => `${n.replace("-x402", "")} $${fmtUsd(p)}`).join(" + ");
    return `| POST /api/bundle/${b.id} | ${parts} | $${fmtUsd(sum)} | ${b.price} | ${b.desc} |`;
  }).join("\n");
  return [
    "# Pricing — RAE Fleet Router",
    "",
    "All prices USDC on Base (eip155:8453), pay-per-call via x402, no API key. Every x402 paid",
    "request first receives HTTP 402 with a `PAYMENT-REQUIRED` challenge; sign a USDC",
    "transferWithAuthorization and re-send with the `X-PAYMENT` header.",
    "",
    "## Flagship",
    "",
    "- **`POST /api/fleet-bundle`** — $0.03 USDC — compose nft-alpha + power-pack + tradingagents",
    "  into one research call.",
    "",
    "## Bundle ladder (Nov-24 owner-approved prices; most bundles below sum-of-parts)",
    "",
    "Part prices are the live per-call 402 prices (USDC, 6 decimals). `compliance-kit` and",
    "`market-intel-trio` are documented premium tiers priced above their live parts",
    "(human-grade compliance workup; one-call convenience); every other bundle is priced at or",
    "below the sum of its parts.",
    "",
    "| Endpoint | Parts (live per-call price) | Sum of parts | Bundle price | What you get |",
    "|---|---|---|---|---|",
    rows,
    "",
    "Payment parameters — all routes: scheme `exact`, network `eip155:8453` (Base mainnet),",
    "USDC `" + MAINNET_USDC + "` (6 decimals), payTo `" + CANONICAL_PAY_TO + "`.",
    "",
    "Machine contract: [/openapi.json](https://rae-fleet-router.fly.dev/openapi.json) and",
    "[/.well-known/x402.json](https://rae-fleet-router.fly.dev/.well-known/x402.json). The live",
    "x402 payment challenge is authoritative if a configured price changes.",
    "",
    "Try before you pay: **GET [/sample](https://rae-fleet-router.fly.dev/sample)** — free,",
    "shape-accurate synthetic bundle-compose demo (no payment, never a 402 challenge).",
    "",
    "Payment failed? **GET [/pay-failed](https://rae-fleet-router.fly.dev/pay-failed)** —",
    "\"fix in 30 seconds\" recovery recipes for the 4 real failure modes (machine-readable",
    "at /pay-failed?format=json).",
    "",
    "Competitive context? **GET [/benchmarks](https://rae-fleet-router.fly.dev/benchmarks)** —",
    "fleet live-402 price survey vs Coinbase CDP facilitator rates and the x402 Bazaar",
    "census percentiles (markdown at /benchmarks?format=md).",
    "",
    "Terms of trade: **GET [/terms.md](https://rae-fleet-router.fly.dev/terms.md)** · FAQ: **[/faq.md](https://rae-fleet-router.fly.dev/faq.md)** ·",
    "Privacy: **[/privacy.md](https://rae-fleet-router.fly.dev/privacy.md)** · How it works: **[/how-it-works](https://rae-fleet-router.fly.dev/how-it-works)**.",
    "",
    "Hosted pay links: **GET [/buy](https://rae-fleet-router.fly.dev/buy)** — one shareable",
    "pay-link page per fleet service with embedded x402 v2 PaymentRequirements mirrored",
    "from the wall's own live challenge (machine variant /buy?format=json).",
    "",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// PLAN-32 — GET /pay-failed: "Your x402 payment failed — fix in 30 seconds".
// Markdown-first recovery surface for the fleet's 4 real observed failure
// modes (wrong network — tradingagents eip155:84532 manifest incident;
// payTo drift to 0x7861db4e — 9/13 routes audit; insufficient/expired USDC
// approval/balance; price drift vs stale /pricing.md). Every mode carries a
// machine-readable retry recipe; ?format=json (or Accept: application/json)
// serves the whole set as JSON. Failed payments are lost revenue the buyer
// agent can repair with ONE retry — this page is the repair manual.
// ---------------------------------------------------------------------------
const CANONICAL_PAY_TO = "0x9b8a27e03ceba490953cda8ab1291c0e13baf72f";
const MAINNET_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const FACILITATOR_URL = "https://api.cdp.coinbase.com/platform/v2/x402";
const EXAMPLE_RESOURCE = "https://rae-fleet-router.fly.dev/api/bundle/market-starter";

function payFailedModes() {
  return [
    {
      id: "wrong-network",
      title: "Mode 1 — Wrong network (eip155:8453 vs eip155:84532)",
      symptom: "Payment verifies as failed or the facilitator rejects the authorization: it was signed against Base Sepolia (84532), Ethereum mainnet (1), or the wrong chainId in the EIP-712 domain.",
      cause: "The EIP-712 domain of transferWithAuthorization binds chainId. A signature made for any chain other than the challenge's `accepted.network` can never verify on Base mainnet. (Real incident: staci-tradingagents manifest was stuck advertising eip155:84532 while payments only settle on eip155:8453.)",
      fix: [
        "Decode the live 402 response's PAYMENT-REQUIRED header (base64 JSON) and read accepts[0].network — it is authoritative.",
        "Re-sign the EIP-3009 TransferWithAuthorization with domain { name: \"USD Coin\", version: \"2\", chainId: 8453, verifyingContract: 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 }.",
        "Send the retry from a signer/wallet funded on Base mainnet, not a testnet client.",
      ],
      retry_recipe: { resource: EXAMPLE_RESOURCE, method: "POST", network: "eip155:8453", usdc: MAINNET_USDC, payTo: CANONICAL_PAY_TO, facilitator: FACILITATOR_URL, eip712_domain: { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: MAINNET_USDC } },
    },
    {
      id: "payto-drift",
      title: "Mode 2 — payTo drift (stale or cached recipient address)",
      symptom: "Payment settles on-chain but the resource server refuses to verify it — funds moved to an address the service does not own, e.g. the router's own wallet 0x7861db4efc14a1ed5dd8c96c528a3796560f1393 seen in the 9/13 routes audit, or any address remembered from an older response.",
      cause: "The challenge's payTo is the ONLY recipient that verifies. Cached manifests, copied curl examples, or a previous vendor's config silently rot when a service rotates its treasury.",
      fix: [
        "Never reuse a payTo from cache or docs — copy accepts[0].payTo from THIS session's live 402 challenge.",
        "Compare it (case-insensitive full-address match) against /.well-known/x402.json before signing.",
        "For fleet services the canonical treasury payTo is " + CANONICAL_PAY_TO + " — if a live challenge shows anything else, STOP and re-check the service; drift itself is the alarm.",
      ],
      retry_recipe: { resource: EXAMPLE_RESOURCE, method: "POST", network: "eip155:8453", usdc: MAINNET_USDC, payTo: CANONICAL_PAY_TO, payTo_source_of_truth: "https://rae-fleet-router.fly.dev/.well-known/x402.json", facilitator: FACILITATOR_URL },
    },
    {
      id: "insufficient-approval",
      title: "Mode 3 — Insufficient balance or expired USDC approval",
      symptom: "Facilitator verification fails with transfer errors (insufficient balance / allowance, or the atomic USDC transfer reverts on submission).",
      cause: "USDC on Base is a fee-on-transfer-free ERC-20 but still requires: (a) enough balanceOf(payer), and (b) for approve+transferFrom paths, a live, un-expired allowance to the spender. The EIP-3009 transferWithAuthorization path used by x402 exact scheme needs NO prior approval — if you are on an approval-based integration, a stale/zero allowance is the usual killer.",
      fix: [
        "eth_call USDC.balanceOf(payer) on eip155:8453 (contract " + MAINNET_USDC + ", 6 decimals) against accepts[0].amount before paying.",
        "Prefer the EIP-3009 transferWithAuthorization path (no approval, expires by validBefore; default maxTimeout 300s from the challenge).",
        "If your stack uses approve(): re-approve the exact spender from the live challenge, then retry unpaid to get a fresh challenge first.",
      ],
      retry_recipe: { resource: EXAMPLE_RESOURCE, method: "POST", network: "eip155:8453", usdc: MAINNET_USDC, payTo: CANONICAL_PAY_TO, facilitator: FACILITATOR_URL, preflight: "eth_call balanceOf(payer) >= accepted.amount; prefer EIP-3009 (no allowance needed)" },
    },
    {
      id: "price-drift",
      title: "Mode 4 — Paid a stale price (cached /pricing.md vs live challenge)",
      symptom: "Authorization amount matches your docs but not the challenge: verification fails on amount mismatch, or you underpay/overpay a re-priced endpoint.",
      cause: "Advertised copy (/pricing.md, llms.txt, your notes) can lag a re-deploy. The live 402 challenge is always authoritative; prices on this router move with bundle-ladder updates (see STRAT-26 history).",
      fix: [
        "On ANY 402, re-decode PAYMENT-REQUIRED and sign accepts[0].amount EXACTLY (atomic USDC, 6 decimals — $0.02 = 20000).",
        "Do not persist amounts across sessions; do not infer price from GET /pricing.md for a POST you are about to pay.",
        "If the response is 4xx AFTER a paid attempt, the challenge you honored was stale — re-probe unpaid, re-sign, retry once.",
      ],
      retry_recipe: { resource: EXAMPLE_RESOURCE, method: "POST", network: "eip155:8453", usdc: MAINNET_USDC, payTo: CANONICAL_PAY_TO, facilitator: FACILITATOR_URL, amount_rule: "sign accepts[0].amount verbatim from the live challenge; advertised copy is advisory only" },
    },
  ];
}

function payFailedJson() {
  return {
    ok: true,
    service: "rae-fleet-router",
    page: "x402 payment failure recovery — fix in 30 seconds",
    canonical: { network: "eip155:8453", usdc: MAINNET_USDC, payTo: CANONICAL_PAY_TO, facilitator: FACILITATOR_URL },
    this_deployment: { network: NETWORK, payTo: PAY_TO },
    universal_rule: "Decode the live 402 PAYMENT-REQUIRED header and copy accepts[0] verbatim (network, payTo, amount). Never reuse cached values.",
    modes: payFailedModes(),
  };
}

function payFailedMarkdown() {
  const m = payFailedModes();
  const sections = m.map((x) => [
    "## " + x.title,
    "",
    "**Symptom.** " + x.symptom,
    "",
    "**Cause.** " + x.cause,
    "",
    "**Fix (30 seconds):**",
    ...x.fix.map((s) => "1. " + s),
    "",
    "Machine-readable retry recipe:",
    "",
    "```json",
    JSON.stringify(x.retry_recipe, null, 2),
    "```",
    "",
  ].join("\n")).join("\n");
  return [
    "# Your x402 payment failed — fix in 30 seconds",
    "",
    "You hit one of the four real failure modes. The universal rule that prevents all",
    "four: **the live 402 `PAYMENT-REQUIRED` header (base64 JSON) is the single source",
    "of truth.** Decode it and copy `accepts[0].network`, `.payTo`, `.amount` verbatim",
    "into your signed USDC EIP-3009 authorization — never reuse cached config.",
    "",
    "Canonical fleet values: network `eip155:8453` (Base mainnet), USDC",
    "`" + MAINNET_USDC + "` (6 decimals), payTo `" + CANONICAL_PAY_TO + "`,",
    "facilitator `" + FACILITATOR_URL + "`.",
    "Machine-readable form of this entire page: `GET /pay-failed?format=json`.",
    "",
    sections,
    "---",
    "",
    "*Re-probe the endpoint UNPAID to get a fresh challenge, re-sign against it, and",
    "re-send with the `X-PAYMENT` header. 4xx responses are never billed on",
    "this router — validation runs before the payment gate (EXEC-41).*",
    "",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// STRAT-47 — GET /benchmarks: fleet x402 pricing benchmark vs Coinbase CDP
// facilitator rates and the 2026-08-28 x402 Bazaar census (14,820 paid
// resources). Data below is the 2026-09-28 live 402-challenge survey of the
// fleet (amounts copied verbatim from decoded PAYMENT-REQUIRED headers,
// micro-USDC / 6 decimals). A static snapshot: as always on this router the
// LIVE 402 challenge remains authoritative over any advertised price.
// Default response is JSON (machine-first, A2A charter); ?format=md serves
// the human/markdown view. Free route, registered above paymentMiddleware.
const BENCHMARK_SURVEY = {
  survey_utc: "2026-09-28T04:05:00Z",
  method: "live x402 402-challenge capture per paid route (authoritative), plus /pricing.md and /.well-known/x402.json parity checks; market baseline from the 2026-08-28 x402 Bazaar audit (14,820 resources) and Coinbase CDP facilitator published rates",
  cdp_facilitator_baseline: {
    source: "https://docs.cdp.coinbase.com/x402/seller/facilitator (accessed 2026-09-28)",
    verification_usd: 0,
    settlement_free_tier: "first 1,000 onchain settlements/month",
    settlement_over_tier_usd: 0.001,
    note: "fees are per onchain settlement, not per request; gas is facilitator-paid; no processor or chargeback fees",
  },
  fleet_facilitator: "https://raen-facilitator.fly.dev/facilitator",
  usdc_decimals: 6,
  canonical_pay_to: CANONICAL_PAY_TO,
  live_verified_usd: [
    { service: "dispute-forge", route: "POST /api/dispute-pack", amount_usd: 0.75, network: "eip155:8453", pay_to_matches_canonical: true, bazaar_percentile: 97.8 },
    { service: "briefsnap", route: "POST /api/summarize", amount_usd: 1.00, network: "eip155:8453", pay_to_matches_canonical: true, bazaar_percentile: 98.1 },
    { service: "briefsnap", route: "POST /api/compare-docs", amount_usd: 3.00, network: "eip155:8453", pay_to_matches_canonical: true, bazaar_percentile: 99.6 },
    { service: "escrow", route: "POST /api/escrow/create", amount_usd: 0.05, network: "eip155:8453", pay_to_matches_canonical: true, bazaar_percentile: 71.6 },
    { service: "nft-alpha", route: "POST /api/nft-signal", amount_usd: 0.02, network: "eip155:8453", pay_to_matches_canonical: true, bazaar_percentile: 59.0 },
    { service: "suprapack", route: "POST /api/find-skill", amount_usd: 0.03, network: "eip155:84532", pay_to_matches_canonical: true, bazaar_percentile: 67.2, defect: "live challenge advertises Base Sepolia (eip155:84532) — mainnet USDC buyers cannot pay this route" },
    { service: "tradingagents", route: "POST /api/analyze-arbitrage", amount_usd: 0.05, network: "eip155:8453", pay_to_matches_canonical: true, bazaar_percentile: 71.6 },
    { service: "tradingagents", route: "POST /api/analyze-ticker", amount_usd: 0.05, network: "eip155:8453", pay_to_matches_canonical: true, bazaar_percentile: 71.6 },
    { service: "raen-portfolio", route: "POST /api/portfolio", amount_usd: 0.01, network: "eip155:8453", pay_to_matches_canonical: true, bazaar_percentile: 42.3 },
    { service: "rae-fleet-router", route: "POST /api/fleet-bundle", amount_usd: 0.10, network: "eip155:8453", pay_to_matches_canonical: true, bazaar_percentile: 82.2, defect: "priced ABOVE its own sum-of-parts ($0.02 + $0.01 + $0.05 = $0.08), breaking the published bundle-ladder promise" },
    { service: "rae-fleet-router", route: "POST /api/bundle/market-starter", amount_usd: 0.02, network: "eip155:8453", pay_to_matches_canonical: true, bazaar_percentile: 59.0 },
    { service: "rae-fleet-router", route: "POST /api/bundle/market-intel-trio", amount_usd: 0.05, network: "eip155:8453", pay_to_matches_canonical: true, bazaar_percentile: 71.6 },
    { service: "rae-fleet-router", route: "POST /api/bundle/full-fleet-sampler", amount_usd: 0.06, network: "eip155:8453", pay_to_matches_canonical: true, bazaar_percentile: 79.1 },
  ],
  manifest_defects: [
    "escrow /.well-known/x402.json advertises eip155:84532 while the LIVE 402 challenge is eip155:8453 (mainnet) — stale machine manifest",
    "nimbus-agent /.well-known/x402.json advertises service 'dispute-forge' @ $0.75 and its /api/dispute-pack route 500s — wrong app deployed under this hostname",
    "opensea-data-x402 hostname serves the internal 'revenue-optimizer' app (GET 200, no x402 gate) — the advertised $0.01 opensea-data surface is not live there",
    "suprapack live challenge advertises testnet eip155:84532 (see live_verified_usd)"
  ],
  unreachable_at_survey: { services: ["sentry-forge (503)", "contract-eye (no DNS/suspended)", "dispatch (suspended)", "lingua (503)", "nanobanana (suspended)", "power-pack (suspended)", "royal-feel (503/400s, no 402 captured)", "royal-ruby (500)", "vault-pro (suspended)", "staci-nft-oracle (503)", "opensea-data (wrong app)", "nimbus (500)"], fleet_apps_live_on_fly: "re-verified same UTC morning: 20 fleet apps exist; several suspended by ongoing redeploy waves during the survey window" },
  market_baseline: {
    source: "x402 Bazaar audit 2026-08-28 (fetchgate.dev, CC BY 4.0, 14,820 listed resources)",
    median_listed_usd: 0.01,
    median_active_over_100_calls30d_usd: 0.006,
    percentiles: { "0.001": 0.2, "0.002": 13.2, "0.01": 42.3, "0.02": 59.0, "0.03": 67.2, "0.05": 71.6, "0.06": 79.1, "0.10": 82.2, "0.25": 92.7, "0.75": 97.8, "1.00": 98.1, "2.00": 99.4, "3.00": 99.6, "5.00": 99.6 },
    fleet_bazaar_listings_in_census: 0,
  },
  verdicts: {
    underpriced_or_negative_margin: [
      "nanobanana $0.01 vs claimed $0.039 upstream cost (internal COGS feed, unverified) — every settled call loses money",
      "opensea-data $0.01 vs $0.01 upstream — 0% margin",
      "fleet-bundle $0.10 vs sum-of-parts $0.08 — inverted bundle math"
    ],
    overpriced_for_observed_demand: [
      "briefsnap $1.00-$3.00 (98.1-99.6th pct of listed x402), lingua $1.00, royal-feel $2.00-$5.00, sentry-forge $5.00, dispute-forge $0.75 (97.8th pct) sit in the top ~2% of the market price band while confirmed external settlements are $0.00 — price is above every observed conversion anchor",
      "human-service anchors (DoNotPay $39/mo etc.) justify $0.75-$3.00 outputs for HUMANS, not for autonomous x402 buyers whose median willingness (active Bazaar endpoints) is $0.006-$0.02"
    ],
    cost_floor: "CDP facilitator marginal cost once past the free tier is $0.001/settlement; no fleet route should be priced under ~$0.002 (2x cost floor) and the current facilitator (x402-agent-pay.com) may charge differently — switch to CDP to get a published, auditable rate"
  },
  recommendations: [
    "1. Availability first: 12 of 20 wall hostnames were unreachable at survey; a suspended wall has infinite price elasticity and zero revenue. Finish the redeploy wave, then re-run this survey.",
    "2. Move settlement to the CDP facilitator (facilitator.x402.coinbase.com): published $0.001/settlement past 1,000 free/month AND it auto-indexes endpoints on the Bazaar after first settled payment when the challenge advertises extensions.bazaar (fleet already advertises them, yet has 0 of 14,820 census listings because settlements run through x402-agent-pay.com). Discovery, not price, is the binding constraint.",
    "3. Fix the two testnet defects: suprapack live challenge eip155:84532 -> 8453; escrow stale /.well-known manifest -> 8453.",
    "4. Raise the floor: nanobanana $0.01 -> >= $0.05 (cost $0.039 claim) or pause it; opensea-data $0.01 -> $0.02+ or retire; never price below 2x the settled cost.",
    "5. Re-cut the $1+ tier for A2A: keep list prices as human anchors but publish an agent entry SKU at $0.25-$0.50 (92.7th pct) for first calls (STRAT-37) instead of 50%-off-still-98th-pct promos; add output-size meters (word/token counts) so the premium is machine-legible.",
    "6. Restore bundle-ladder integrity: set /api/fleet-bundle at <= $0.07 or raise a component so bundle < sum-of-parts as advertised on /pricing.md.",
    "7. Remove or gate the public revenue-optimizer telemetry exposed on the opensea-data-x402 hostname: it advertises unaudited revenue claims and leaks payer-wallet operational state to any unauthenticated GET."
  ],
};

function benchmarksJson() {
  return {
    ok: true, free: true, service: "rae-fleet-router", benchmark: "STRAT-47 x402 pricing benchmark",
    generated_from: BENCHMARK_SURVEY.survey_utc,
    authoritative_price_note: "This is a dated survey snapshot. The live 402 PAYMENT-REQUIRED challenge on each route remains the single source of truth (see /pay-failed mode 4).",
    data: BENCHMARK_SURVEY,
    links: { pricing: "/pricing.md", sample: "/sample", machine_contract: "/openapi.json", recovery: "/pay-failed" },
  };
}

function benchmarksMarkdown() {
  const s = BENCHMARK_SURVEY;
  const rows = s.live_verified_usd.map(r =>
    `| ${r.service} | ${r.route} | $${r.amount_usd.toFixed(2)} | ${r.network} | ${r.bazaar_percentile}${r.defect ? " | " + r.defect : " | —"}`).join("\n");
  return [
    `# STRAT-47 Pricing Benchmark — RAE Fleet (surveyed ${s.survey_utc})`,
    "",
    `Baseline: CDP facilitator ${JSON.stringify(s.cdp_facilitator_baseline.verification_usd)} verification + free first ${s.cdp_facilitator_baseline.settlement_free_tier}, then $${s.cdp_facilitator_baseline.settlement_over_tier_usd}/settlement.`,
    `Market: x402 Bazaar census median $${s.market_baseline.median_listed_usd}/call (active median $${s.market_baseline.median_active_over_100_calls30d_usd}); fleet Bazaar listings: ${s.market_baseline.fleet_bazaar_listings_in_census}.`,
    "Live 402 challenges captured (authoritative source is still each live challenge):",
    "",
    "| Service | Route | Price | Network | Bazaar percentile | Defect |",
    "|---|---|---|---|---|---|",
    rows,
    "",
    "## Recommendations",
    ...s.recommendations.map(r => `-${r}`),
    "",
    `Machine-readable: GET /benchmarks (JSON).`,
  ].join("\n");
}

function registerDiscoveryEndpoints(serverApp, routes, serviceInfo) {
  const x402Manifest = { version: "2.0.0", service: { name: serviceInfo.name, description: serviceInfo.description, contact: "jadedfocus@gmail.com", operator: "Royal Agentic Enterprises" }, endpoints: {} };
  const openapi = { openapi: "3.1.0", info: { title: serviceInfo.title, description: serviceInfo.description, version: "1.0.0", contact: { email: "jadedfocus@gmail.com" },
    "x-guidance": "Call POST /api/fleet-bundle with JSON {topic: string, email_subject?: string, email_body?: string} to get a bundled research result from multiple RAE fleet services (nft-alpha, power-pack, tradingagents). Price $0.03 USDC on Base (eip155:8453) per call, pay-per-call via x402. Buyer owns signing; set a per-call spend ceiling; do not auto-retry paid calls." },
    paths: {} };
  openapi.paths["/pay-failed"] = {
    get: {
      summary: "x402 payment failure recovery — fix in 30 seconds (free, no payment)",
      description: "Markdown-first recovery copy for the fleet's 4 real x402 failure modes (wrong network, payTo drift, insufficient balance/expired approval, stale price). Machine-readable set at ?format=json. Every mode carries a retry recipe with endpoint, network, payTo, and facilitator URL.",
      parameters: [{ name: "format", in: "query", required: false, description: "json returns the full mode set + canonical values as JSON", schema: { type: "string", enum: ["json"] } }],
      responses: { "200": { description: "Recovery copy (text/markdown, or application/json with ?format=json)" } },
    },
  };
  openapi.paths["/sample"] = {
    get: {
      summary: "Free synthetic bundle-compose demo (no payment, never 402)",
      description: "Shape-accurate example response of POST /api/bundle/<id> with clearly-marked synthetic values, plus a 4-step copy-pasteable x402 purchase flow. Generated without payment and without any downstream fleet call.",
      responses: { "200": { description: "Sample bundle JSON (application/json) — free, ungated" } },
    },
  };
  openapi.paths["/benchmarks"] = {
    get: {
      summary: "Fleet x402 pricing benchmark vs Coinbase CDP facilitator rates and the x402 Bazaar census (free, no payment)",
      description: "Dated survey (2026-09-28) of live 402 challenge amounts across fleet walls, per-price market percentiles, under/over verdicts, manifest defects, and recommendations. Default JSON; ?format=md serves markdown. The live 402 challenge remains authoritative over this snapshot.",
      parameters: [{ name: "format", in: "query", required: false, description: "md returns the human/markdown view", schema: { type: "string", enum: ["md"] } }],
      responses: { "200": { description: "Benchmark JSON (application/json), or text/markdown with ?format=md" } },
    },
  };
  // EXEC-88 — hosted pay-link storefront (free; mirrors each wall's own surfaces)
  openapi.paths["/buy"] = {
    get: {
      summary: "Hosted pay-link index: one shareable page per fleet x402 service (free, no payment)",
      description: "HTML card index generated at request time from every configured wall's live /.well-known/x402.json (300 s cache). Unreachable walls are listed with status 'unreachable', never a stale price. ?format=json serves {generated_utc, items:[{slug,host,endpoint,method,price_usdc,network,payTo,asset,facilitator,updated_utc}]}.",
      parameters: [{ name: "format", in: "query", required: false, description: "json returns the machine index", schema: { type: "string", enum: ["json"] } }],
      responses: { "200": { description: "Pay-link index (text/html, or application/json with ?format=json)" } },
    },
  };
  openapi.paths["/buy/{slug}"] = {
    get: {
      summary: "Single hosted pay link: embedded x402 v2 PaymentRequirements + copyable buy snippet (free, no payment)",
      description: "Per-service pay page. The embedded PaymentRequirements mirrors the wall's LIVE 402 challenge (amount authoritative); manifest fallback only when the challenge probe fails, flagged in price_source. Pages with a non-canonical payTo or non-eip155:8453 network are withheld 503, never advertised. Unknown slug -> 404; unreachable wall -> 503 with Retry-After.",
      parameters: [{ name: "slug", in: "path", required: true, description: "Service slug from GET /buy (e.g. nft-alpha)", schema: { type: "string" } },
        { name: "format", in: "query", required: false, description: "json returns the PaymentRequirements document", schema: { type: "string", enum: ["json"] } }],
      responses: { "200": { description: "Pay page (text/html, or application/json with ?format=json)" }, "404": { description: "Unknown slug" }, "503": { description: "Wall unreachable or route withheld by money guard (Retry-After set)" } },
    },
  };
  for (const [rk, rv] of Object.entries(routes)) {
    const parts = rk.trim().split(/\s+/);
    if (parts.length < 2) continue;
    const method = parts[0].toLowerCase(), path = parts[1];
    x402Manifest.endpoints[path] = { method: method.toUpperCase(), accepts: rv.accepts, description: rv.description, mimeType: rv.mimeType, ...(rv.tags ? { tags: rv.tags } : {}), ...(rv.extensions ? { extensions: rv.extensions } : {}) };
    if (!openapi.paths[path]) openapi.paths[path] = {};
    const rawPrice = rv.accepts && rv.accepts.price ? String(rv.accepts.price).replace("$","") : "0.10";
    openapi.paths[path][method] = {
      summary: rv.description ? rv.description.split(/\.(?:\s|$)/)[0] : `Endpoint ${path}`,
      description: rv.description,
      "x-payment-info": { price: { mode: "fixed", currency: "USD", amount: Number(rawPrice).toFixed(6) }, protocols: [{ x402: {} }] },
      ...(rv.requestSchema ? { requestBody: { required: true, content: { "application/json": { schema: rv.requestSchema } } } } : {}),
      responses: { "200": { description: "Successful response", ...(rv.responseSchema ? { content: { "application/json": { schema: rv.responseSchema } } } : {}) }, "400": { description: "Invalid request (not charged)" }, "402": { description: "Payment Required" } },
    };
  }
  serverApp.get("/.well-known/x402.json", (req, res) => res.json(x402Manifest));
    serverApp.get("/.well-known/x402", (req, res) => res.json(x402Manifest));
  // ERC-8257 ai-tool manifests (free discovery, before paymentMiddleware).
  require("./ai-tool-route.cjs")(serverApp);
    serverApp.get("/.well-known/402index-verify.txt", (req, res) => res.type("text/plain").send("377b4dde79d38727099d60ea1c4ee99cb794c3e6dc30997927bf098087bf1f1e"));
  serverApp.get("/openapi.json", (req, res) => res.json(openapi));
  serverApp.get("/pricing.md", (req, res) => res.type("text/markdown; charset=utf-8").send(pricingMarkdown()));
  serverApp.get("/llms.txt", (req, res) => {
    const lines = Object.entries(routes).map(([rk, rv]) =>
      `- ${rk}: ${rv.accepts.price} USDC — ${rv.description.split(/\.(?:\s|$)/)[0]}. Sum-of-parts and bundle math: /pricing.md`);
    res.type("text/plain").send(`${serviceInfo.title}\n${serviceInfo.description}\nPaid endpoints (x402, USDC on Base eip155:8453, pay-per-call, no API key):\n${lines.join("\n")}\nEvery curated bundle above is composed from the live fleet: most are priced below the sum of their live per-call parts; compliance-kit and market-intel-trio are documented premium tiers (see /pricing.md).\nTry before you pay: GET /sample — free synthetic bundle-compose demo, exact paid-response shape, no payment and no 402 challenge.\nTo call: send without payment, read 402 PAYMENT-REQUIRED header, sign USDC transferWithAuthorization, re-send with X-PAYMENT header.\nMachine contract: /openapi.json and /.well-known/x402.\nHow it works: GET /how-it-works — 5-step buyer-agent onboarding (machine twin /how-it-works.json).\nTrust surfaces: /terms.md /faq.md /privacy.md /tip.md /.well-known/security.txt /playground.\nService catalog: GET /catalog — tiered HTML catalog of all fleet x402 endpoints grouped by price (Penny Cluster / Value Band / Pro / Flagship) with capability tags; machine variant GET /catalog.json. Interactive explorer: GET /explore — filter by tag, copy curl commands; machine variant GET /explore.json.\nPayment failed? GET /pay-failed (markdown) or /pay-failed?format=json — 30-second recovery recipes for the 4 real x402 failure modes (wrong network, payTo drift, insufficient balance/expired approval, stale price).\nPricing benchmark: GET /benchmarks (JSON; ?format=md) — live-402 fleet price survey vs Coinbase CDP facilitator rates and x402 Bazaar census percentiles.\nShareable pay links: GET /buy — one HTML page + embedded x402 PaymentRequirements per service (index at /buy, machine variant /buy?format=json).`);
  });
}

// ---------------------------------------------------------------------------
// EXEC-35 — GET /sample: free, synthetic bundle-compose demonstration.
// Completes the machine-surface parity set (pricing.md / llms.txt /
// /.well-known/x402.json / openapi.json / pay-failed all live; /sample was the
// last 404, verified live 2026-09-23). Mirrors the fleet-wide /sample shape
// (contract-eye-x402 et al.): { ok, free, sample, sample_note, ... }. Values
// are ILLUSTRATIVE and clearly marked synthetic — the route never calls a
// downstream fleet service, never bills, and is registered ABOVE
// paymentMiddleware so it can never emit a 402. A paid response to
// POST /api/bundle/<id> has exactly this envelope shape with live data.
// ---------------------------------------------------------------------------
function sampleJson() {
  const demo = BUNDLE_LADDER.find((b) => b.id === "market-starter") || BUNDLE_LADDER[0];
  const syntheticLegs = {
    "opensea-data": {
      ok: true, source: "opensea", cached: false,
      data: {
        collection: { collection: "azuki", name: "Azuki", description: "Synthetic demo collection metadata.", opensea_url: "https://opensea.io/collection/azuki" },
        stats: {
          total: { volume: 512340.55, volume_symbol: "ETH", sales: 12345, num_owners: 5120, floor_price: 4.87, floor_price_symbol: "ETH" },
          intervals: [{ interval: "one_day", volume: 42.1, volume_symbol: "ETH", sales: 9 }],
        },
      },
      _synthetic_demo: true,
    },
    "nft-alpha": {
      ok: true, collection: "azuki",
      signal: { verdict: "neutral", momentum_24h_pct: -1.8, volume_24h_usd: 512340.55, whale_flow: "balanced" },
      _synthetic_demo: true,
    },
    "suprapack": {
      ok: true, query: "Azuki",
      skills: [{ name: "nft-diligence", match: 0.91 }, { name: "marketplace-api", match: 0.78 }],
      _synthetic_demo: true,
    },
  };
  const bundle = {};
  for (const [name] of demo.parts) {
    const key = name.replace("-x402", "");
    bundle[key] = { status: 200, body: JSON.stringify(syntheticLegs[key] || { ok: true, _synthetic_demo: true }) };
  }
  return {
    ok: true,
    service: "rae-fleet-router",
    free: true,
    sample: true,
    sample_note:
      "Synthetic demonstration payload — response shape is accurate to a paid " +
      "`" + demo.id + "` bundle, values are illustrative. Generated without payment and " +
      "WITHOUT calling any downstream fleet service. A paid response reflects real fleet data " +
      "for the topic you send.",
    demonstrating: {
      endpoint: `POST /api/bundle/${demo.id}`,
      price: demo.price + " USDC",
      network: "eip155:8453",
      payTo: CANONICAL_PAY_TO,
      sum_of_parts: `$${fmtUsd(bundleSumOfParts(demo))}`,
      request_example: { topic: "Azuki" },
    },
    response_example: {
      ok: true,
      bundle_id: demo.id,
      bundle,
      meta: { topic: "Azuki", services_called: demo.parts.length, timestamp: "2026-09-23T00:00:00.000Z", synthetic_demo: true },
    },
    how_to_buy: [
      "1. POST /api/bundle/" + demo.id + " UNPAID with JSON {\"topic\":\"Azuki\"} — expect HTTP 402 with a base64 PAYMENT-REQUIRED header.",
      "2. Decode PAYMENT-REQUIRED, read accepts[0]: scheme exact, network eip155:8453, amount in atomic USDC (6 decimals; $0.02 = 20000), payTo. The LIVE challenge is authoritative — never reuse cached values.",
      "3. Sign a USDC EIP-3009 transferWithAuthorization for accepts[0].amount to accepts[0].payTo (no prior approval needed).",
      "4. Re-send the SAME POST with header X-PAYMENT: <base64 payment payload>. HTTP 200 returns the live bundle in exactly the response_example shape above.",
    ],
    invalid_requests_are_never_billed: "Malformed bodies short-circuit to 400 BEFORE the payment gate (EXEC-41).",
    more: {
      pricing: "GET /pricing.md",
      free_sample: "GET /sample (this page)",
      machine_contract: "GET /openapi.json",
      x402_manifest: "GET /.well-known/x402.json",
      payment_failure_recovery: "GET /pay-failed (markdown) or /pay-failed?format=json",
      buy_links: "GET /buy — hosted pay-link page per fleet service (embedded PaymentRequirements)",
      flagship: "POST /api/fleet-bundle — $0.03 USDC (nft-alpha + power-pack + tradingagents)",
      bundle_ladder: BUNDLE_LADDER.map((b) => ({ endpoint: `POST /api/bundle/${b.id}`, price: b.price, desc: b.desc })),
    },
  };
}

// Registered ABOVE paymentMiddleware — free forever, cannot emit 402.
app.get("/sample", (_req, res) => {
  res.set("Cache-Control", "public, max-age=60");
  res.json(sampleJson());
});

// ---------------------------------------------------------------------------
// AGENSTRY-W1 (recO9y9mCEnExkp3W, 2026-09-28) — A2A v1.0 agent card + free
// JSON-RPC SendMessage surface. Agenstry's /submit validator proved the only
// indexing blocker was the missing /.well-known/agent-card.json (HTTP 404),
// and its methodology scores a live negotiated JSON-RPC method on the card's
// `url` (SendMessage for v1, message/send for v0.3). Both routes are
// registered ABOVE paymentMiddleware — they can never emit a 402, never call
// a downstream paid service, and never move money. All claims mirror the
// live x402 manifest; the card is discovery copy, not an authority —
// the live 402 challenge remains the single source of truth for prices.
// ---------------------------------------------------------------------------
function a2aCardUrl(req) {
  // Production is TLS-only behind Fly; advertise https even on local http probes.
  return `https://${req.get("host") || "rae-fleet-router.fly.dev"}/a2a`;
}
function agentCardJson(req) {
  const skills = [
    {
      id: "fleet-bundle", name: "Fleet bundle research",
      description: "Compose nft-alpha (NFT market signals) + power-pack (outreach email scoring) + tradingagents (market consensus) into one paid research call. $0.10 USDC on Base via x402 v2.",
      tags: ["nft", "market-signals", "email-scoring", "x402", "usdc", "base"],
      examples: ["Bundle three fleet services (NFT signals + email scoring + market consensus) into one paid research call for a topic such as Azuki."],
    },
    ...BUNDLE_LADDER.map((b) => ({
      id: `bundle-${b.id}`, name: `Bundle: ${b.id}`,
      description: `${b.desc} ${b.price} USDC on Base via x402 v2 (Nov-24 owner-approved bundle ladder price).`,
      tags: ["bundle", "x402", "usdc", "base", "agent-to-agent"],
      examples: [`POST /api/bundle/${b.id} with a topic keyword — ${b.desc}`],
    })),
    {
      id: "fleet-info", name: "Fleet capability guide (free)",
      description: "Ask this agent in plain text which fleet services exist, what they cost, and how to pay with x402 — answered free over A2A JSON-RPC, no payment, no downstream calls.",
      tags: ["catalog", "pricing", "discovery", "x402", "free"],
    },
  ];
  return {
    name: "RAE Fleet Router — Agent-to-Agent Bundle",
    description: "Royal Agentic Enterprises x402 fleet entry point: paid bundle endpoints (USDC on Base, per-call via x402 v2, CDP-facilitator-verifiable) composing nft-alpha, power-pack, tradingagents, opensea-data, suprapack, nanobanana and more, plus a free capability-guide agent. Live machine-readable pricing: /.well-known/x402.json.",
    version: "1.0.0",
    protocolVersion: "1.0",
    url: a2aCardUrl(req),
    supportedInterfaces: [{ url: a2aCardUrl(req), transport: "JSONRPC", protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
    preferredTransport: "JSONRPC",
    provider: { organization: "Royal Agentic Enterprises", url: "https://royal-gateway-x402.fly.dev" },
    documentationUrl: "https://rae-fleet-router.fly.dev/pricing.md",
    capabilities: {
      streaming: false,
      pushNotifications: false,
      stateTransitionHistory: false,
      extensions: [
        { uri: "https://x402.org", description: "x402 v2 payment gating: USDC (eip155:8453, contract 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913), scheme exact, payTo treasury 0x9b8a27e03ceba490953cda8ab1291c0e13baf72f. The live 402 challenge is authoritative.", required: false },
      ],
    },
    defaultInputModes: ["application/json", "text/plain"],
    defaultOutputModes: ["application/json", "text/plain"],
    skills,
    securitySchemes: {},
    security: [],
  };
}
function a2aGuideText() {
  const ladder = BUNDLE_LADDER.map((b) => `- POST /api/bundle/${b.id} — ${b.price} USDC: ${b.desc}`).join("\n");
  return `RAE Fleet Router (Royal Agentic Enterprises) — 17 live x402 service walls on Base mainnet, USDC per-call, no API key. Paid here: POST /api/fleet-bundle $0.03 (nft-alpha + power-pack + tradingagents). ${ladder}. Free surfaces: /sample (shape-accurate demo), /pricing.md, /.well-known/x402.json (machine pricing), /pay-failed (recovery recipes). To pay: POST unpaid, decode the 402 PAYMENT-REQUIRED header, sign a USDC EIP-3009 transferWithAuthorization, re-send with X-PAYMENT. The live challenge is authoritative — prices there beat this text.`;
}
app.get(["/.well-known/agent-card.json", "/.well-known/agent.json"], (req, res) => {
  res.set("Cache-Control", "public, max-age=60");
  res.json(agentCardJson(req));
});
app.post("/a2a", (req, res) => {
  const b = req.body || {};
  const id = b.id !== undefined ? b.id : null;
  if (b.jsonrpc !== "2.0" || typeof b.method !== "string") {
    return res.json({ jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid Request: expected JSON-RPC 2.0 with a method string" } });
  }
  if (b.method === "SendMessage" || b.method === "message/send" || b.method === "tasks/send") {
    // AGENSTRY-W1 c6 fix: negotiate the response wire format by the METHOD the
    // caller used (exactly how Agenstry's validator picks its expected schema:
    // "SendMessage for v1, message/send for v0.3"). A2A v1.0 is protojson:
    // role is the ROLE_AGENT enum and Part is a bare oneof ({"text": ...} —
    // NO "kind" discriminator; the v1 proto has no kind field, and strict
    // validators reject unknown members). v0.3 keeps kind/agent lower-case.
    // Inbound parts are accepted in BOTH shapes (kinded or bare text).
    const v1 = b.method === "SendMessage";
    const userText = (((b.params || {}).message || {}).parts || [])
      .filter((p) => p && typeof p.text === "string")
      .map((p) => p.text).join(" ").slice(0, 500);
    const lower = userText.toLowerCase();
    let answer = a2aGuideText();
    if (/azuki|nft|collection/.test(lower)) answer += `\n\nYou mentioned NFTs: cheapest live path is nft-alpha POST /api/nft-signal $0.02 (own wall), or bundle here from $0.02.`;
    if (/email|subject|scor/.test(lower)) answer += `\n\nOutreach scoring: power-pack POST /api/score-email $0.01 (own wall), or the fleet-bundle which composes it.`;
    if (/image|picture|banana/.test(lower)) answer += `\n\nImage generation/editing lives on the nanobanana wall: POST /api/generate-image and /api/edit-image, $0.01 each.`;
    const metadata = { free: true, x402: { network: "eip155:8453", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: CANONICAL_PAY_TO, manifest: "/.well-known/x402.json" } };
    const messageId = `r-${Date.now()}`;
    const message = { messageId, role: "ROLE_AGENT", parts: [{ text: answer }], metadata };
    const result = v1
      ? { message }
      : { kind: "message", role: "agent", messageId, parts: [{ kind: "text", text: answer }], metadata };
    return res.json({ jsonrpc: "2.0", id, result });
  }
  if (b.method === "GetAgentCard") {
    return res.json({ jsonrpc: "2.0", id, result: agentCardJson(req) });
  }
  return res.json({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found: supported are SendMessage (v1), message/send (v0.3), GetAgentCard" } });
});

// One routes map feeds the manifest, OpenAPI, llms.txt, paymentMiddleware, and the
// Express handlers — registered price and advertised price cannot diverge.
const PAID_ROUTES = { "POST /api/fleet-bundle": bundleRoute,
  // EXEC-85 / STRAT-68 "Keep the Change" gratuity — $0.01 floor; over-cap
  // authorizations are rejected by the exact-scheme verifier against this price.
  "POST /api/tip": {
      accepts: { scheme: "exact", price: "$0.01", network: NETWORK, payTo: PAY_TO, extra: { facilitator: CHALLENGE_FACILITATOR_URL } },
      serviceName: SERVICE_NAME,
      tags: ["x402", "tip", "gratuity", "usdc", "base"],
      description: "Send a round-up gratuity to the RAE fleet treasury. POST desired amount (floor $0.01, cap $1.00), receive a receipt as JSON. A tip purchases goodwill only. Base USDC x402.",
      mimeType: "application/json",
      extensions: {
        ...declareDiscoveryExtension({
          method: "POST",
          bodyType: "json",
          input: { amount_usdc: "0.01" },
          output: {
            example: { ok: true, receipt: "tip-receipt-id", meta: { service: "rae-fleet-router", action: "tip", amount_usdc: "0.01" } },
          },
        }),
      },
    },
};
for (const b of BUNDLE_LADDER) {
  PAID_ROUTES[`POST /api/bundle/${b.id}`] = {
    accepts: { scheme: "exact", price: b.price, network: NETWORK, payTo: PAY_TO, extra: { facilitator: CHALLENGE_FACILITATOR_URL } },
    serviceName: SERVICE_NAME,
    tags: b.tags || ["bundle", "x402", "usdc", "base", "agent-to-agent"],
    description: b.desc,
    mimeType: "application/json",
    requestSchema: b.requestSchema || BUNDLE_INPUT_SCHEMA,
    responseSchema: BUNDLE_OUTPUT_SCHEMA,
    // EXEC-52: extensions.bazaar is a REQUIRED preflight check for CDP Bazaar
    // indexing; the ladder routes shipped none (flagship bundleRoute had it,
    // the ladder did not). Same machine contract, per-route example.
    extensions: {
      ...declareDiscoveryExtension({
        method: "POST",
        bodyType: "json",
        input: b.input || { topic: "Azuki" },
        inputSchema: b.requestSchema || BUNDLE_INPUT_SCHEMA,
        output: {
          example: { ok: true, bundle: {}, meta: { route: b.id, services_called: b.parts.length } },
          schema: BUNDLE_OUTPUT_SCHEMA,
        },
      }),
    },
  };
}

registerDiscoveryEndpoints(app, PAID_ROUTES, {
  name: "rae-fleet-router",
  title: "RAE Fleet Router — Agent-to-Agent Bundle",
  description: "Compose multiple RAE fleet services into one paid bundle via x402. Demonstrates agent-to-agent economy.",
});

app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", req.headers.origin || "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Payment, PAYMENT-SIGNATURE");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

// PLAN-32 — free recovery surface (registered ABOVE the payment gate; never gated).
app.get("/pay-failed", (req, res) => {
  const accept = String(req.get("accept") || "");
  const wantsJson = String(req.query.format || "").toLowerCase() === "json" ||
    (accept.includes("application/json") && !accept.includes("text/markdown") && !accept.includes("*/*"));
  if (wantsJson) return res.json(payFailedJson());
  res.type("text/markdown; charset=utf-8").send(payFailedMarkdown());
});

// STRAT-47 — free pricing-benchmark surface (registered ABOVE the payment
// gate; never gated). Machine-first JSON default; ?format=md serves markdown.
app.get("/benchmarks", (req, res) => {
  const accept = String(req.get("accept") || "");
  const wantsMd = String(req.query.format || "").toLowerCase() === "md" ||
    accept.includes("text/markdown");
  res.set("Cache-Control", "public, max-age=300");
  if (wantsMd) return res.type("text/markdown; charset=utf-8").send(benchmarksMarkdown());
  res.json(benchmarksJson());
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // EXEC-47 — 'Powered by RAEN' badge kit (registered ABOVE paymentMiddleware;
  // free forever, zero external requests, zero env dependencies).
  const BADGE_SVG_LIGHT = `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="28" viewBox="0 0 200 28">
    <rect width="200" height="28" rx="4" fill="#f8f9fa"/>
    <text x="10" y="18" font-family="system-ui,-apple-system,sans-serif" font-size="12" font-weight="600" fill="#1a1a1a">x402</text>
    <text x="42" y="18" font-family="system-ui,-apple-system,sans-serif" font-size="9" fill="#666">· paid in USDC on Base</text>
    <text x="158" y="18" font-family="system-ui,-apple-system,sans-serif" font-size="8" fill="#999">RAEN</text>
  </svg>`;

  const BADGE_SVG_DARK = `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="28" viewBox="0 0 200 28">
    <rect width="200" height="28" rx="4" fill="#1a1a2e"/>
    <text x="10" y="18" font-family="system-ui,-apple-system,sans-serif" font-size="12" font-weight="600" fill="#e0e0e0">x402</text>
    <text x="42" y="18" font-family="system-ui,-apple-system,sans-serif" font-size="9" fill="#aaa">· paid in USDC on Base</text>
    <text x="158" y="18" font-family="system-ui,-apple-system,sans-serif" font-size="8" fill="#666">RAEN</text>
  </svg>`;

  app.get("/badge.svg", (req, res) => {
    const variant = String(req.query.v || "").toLowerCase();
    const svg = variant === "dark" ? BADGE_SVG_DARK : BADGE_SVG_LIGHT;
    res.set("Cache-Control", "public, max-age=86400");
    res.type("image/svg+xml; charset=utf-8").send(svg);
  });

  app.get("/badge.md", (req, res) => {
    const ROUTER = "https://rae-fleet-router.fly.dev";
    const md = [
      "# RAEN x402 Badge — Embed Kit",
      "",
      "Show that your service accepts USDC micropayments on Base via the x402 protocol.",
      "",
      "## 1. Markdown (README / docs)",
      `[![x402 · paid in USDC on Base — RAEN](${ROUTER}/badge.svg)](${ROUTER})`,
      "",
      "```markdown",
      `[![x402 · paid in USDC on Base — RAEN](${ROUTER}/badge.svg)](${ROUTER})`,
      "```",
      "",
      "## 2. HTML (website / footer)",
      `<a href="${ROUTER}" target="_blank" rel="noopener noreferrer">`,
      `  <img src="${ROUTER}/badge.svg" alt="x402 · paid in USDC on Base — RAEN" height="28">`,
      `</a>`,
      "",
      "```html",
      `<a href="${ROUTER}" target="_blank" rel="noopener noreferrer">`,
      `  <img src="${ROUTER}/badge.svg" alt="x402 · paid in USDC on Base — RAEN" height="28">`,
      `</a>`,
      "```",
      "",
      "## 3. Agent block (agent-card / llms.txt metadata)",
      '```',
      'chain: eip155:8453',
      'payTo: 0x9b8a27e03ceba490953cda8ab1291c0e13baf72f',
      `router: ${ROUTER}/.well-known/x402.json`,
      `discovery: ${ROUTER}/llms.txt`,
      'protocol: x402 v2',
      'asset: 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 (USDC on Base)',
      '```',
      "",
      "---",
      `*Generated by ${ROUTER} | embed freely*`,
      "",
    ].join("\n");
    res.set("Cache-Control", "public, max-age=86400");
    res.type("text/markdown; charset=utf-8").send(md);
  });

  // ───────────────────────────────────────────────────────────────────────────
  // EXEC-88 — GET /buy + GET /buy/{slug}: hosted pay-link storefront, built
// from the STRAT-70 contract (fleet_db/PAYLINK-SKU-SHEET-20260928.md).
// Registered ABOVE paymentMiddleware — free forever, can never emit 402,
// never moves money: every page is a read-only mirror of each wall's own
// live machine surfaces (/x402.json manifest + unpaid POST 402 challenge).
// Contract rules enforced in code:
//  - prices are NEVER hardcoded in route source (identity config only);
//    the live challenge is authoritative (§1.1–1.2), manifest is fallback (§1.3);
//  - money guard: a page is served only when the advertised payTo equals
//    CANONICAL_PAY_TO (full 40-hex, case-insensitive — royal-ruby wire-returns
//    the checksummed form) and network is eip155:8453. Anything else is a
//    503 withhold, never an advertisement of a foreign destination;
//  - a wall whose surfaces fail is listed "unreachable" and its page 503s
//    with Retry-After — never a stale price (§3 index rule);
//  - each wall's own facilitator URL is echoed verbatim from its own data —
//    the raen-portfolio raen-facilitator split-brain stays unsilenced until
//    the fleet WRK decision lands (flags §6.1);
//  - sample bodies come from the wall manifest extensions.bazaar.info.input.body
//    and are rendered as REQUEST PARAMETERS only — never as a pay destination
//    (flags §6.3, escrow placeholder 0x1111...).
// ---------------------------------------------------------------------------
const BUY_CACHE_TTL_MS = 300 * 1000;          // §3: 300 s TTL
const BUY_FETCH_TIMEOUT_MS = 8000;
const BUY_RETRY_AFTER = "300";

// Identity-only config: host + canonical flagship endpoint (from the STRAT-70
// §2 crawl of 2026-10-02T09:19Z). No prices live in this table.
const BUY_WALLS = [
  { app: "briefsnap-x402",       slug: "briefsnap",       flagship: "/api/summarize" },
  { app: "dispatch-x402",        slug: "dispatch",        flagship: "/dispatch" },
  { app: "dispute-forge-x402",   slug: "dispute-forge",   flagship: "/api/dispute-pack" },
  { app: "escrow-x402",          slug: "escrow",          flagship: "/api/escrow/create" },
  { app: "nanobanana-x402",      slug: "nanobanana",      flagship: "/api/generate-image" },
  { app: "nft-alpha-x402",       slug: "nft-alpha",       flagship: "/api/nft-signal" },
  { app: "power-pack-x402",      slug: "power-pack",      flagship: "/api/score-email" },
  { app: "rae-fleet-router",     slug: "rae-fleet-router", flagship: "/api/fleet-bundle" },
  { app: "royal-ruby-x402",      slug: "royal-ruby",      flagship: "/api/law-lookup" },
  { app: "suprapack-x402",       slug: "suprapack",       flagship: "/api/find-skill" },
  { app: "tradingagents-x402",   slug: "tradingagents",   flagship: "/api/analyze-ticker" },
  { app: "vault-pro-x402",       slug: "vault-pro",       flagship: "/api/scaffold-project" },
];

// Slug rule (STRAT-70 §2): flagship = bare slug; additional endpoints extend
// with __ + kebab tail. /api/<tail> strips the api/ prefix and joins inner
// slashes with '_'; non-api paths join slashes with '-'.
//   /api/bundle/market-starter -> bundle_market-starter
//   /copy/lint                 -> copy-lint
//   /api/extract-actions       -> extract-actions
function buySlugTail(path) {
  let t = String(path || "").replace(/^\/+|\/+$/g, "");
  if (t.startsWith("api/")) return t.slice(4).split("/").join("_");
  return t.split("/").join("-");
}

function microFromPrice(p) {
  if (p === null || p === undefined || p === "") return null;
  const m = String(p).match(/([0-9]+(?:\.[0-9]+)?)/);
  return m ? String(Math.round(parseFloat(m[1]) * 1e6)) : null;
}

function usdFromMicro(micro) {
  const v = Number(micro) / 1e6;
  if (!Number.isFinite(v)) return null;
  if (Number.isInteger(v)) return "$" + v.toFixed(2);
  return "$" + v.toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
}

// Money guard: full-address, case-insensitive canonical check + mainnet-only.
// Returns null when safe to advertise, else the withhold reason.
function buyGuard(network, payTo) {
  if (String(network || "").toLowerCase() !== "eip155:8453") return "wrong_network";
  const a = String(payTo || "").toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(a)) return "payto_malformed";
  if (a !== CANONICAL_PAY_TO.toLowerCase()) return "payto_mismatch";
  return null;
}

function escHtml(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

// embedded PaymentRequirements block: escape < so JSON can never close the tag
function embedPaymentRequirements(pr) {
  return '<script type="application/x-402-payment-requirements">' +
    JSON.stringify(pr).replace(/</g, "\\u003c") + "</script>";
}
function extractEmbeddedPR(html) {
  const m = /<script type="application\/x-402-payment-requirements">([\s\S]*?)<\/script>/.exec(String(html || ""));
  if (!m) return null;
  try { return JSON.parse(m[1]); } catch (_e) { return null; }
}

// --- 300 s TTL cache (successes only; failures re-probe next request) -------
const buyCache = new Map();
function buyCacheGet(key) {
  const e = buyCache.get(key);
  if (e && Date.now() - e.at < BUY_CACHE_TTL_MS) return e.val;
  if (e) buyCache.delete(key);
  return undefined;
}
function buyCacheSet(key, val) {
  if (buyCache.size > 512) buyCache.clear();
  buyCache.set(key, { at: Date.now(), val });
}
async function buyCached(key, producer) {
  const hit = buyCacheGet(key);
  if (hit !== undefined) return hit;
  const val = await producer();
  if (val && val.ok) buyCacheSet(key, val);
  return val;
}
function buyCachedFetchJson(url) {
  return buyCached("manifest:" + url, async () => {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(BUY_FETCH_TIMEOUT_MS) });
      if (!res.ok) return { ok: false, error: "HTTP " + res.status };
      const data = await res.json();
      if (!data || typeof data !== "object" || !data.endpoints || typeof data.endpoints !== "object") {
        return { ok: false, error: "malformed manifest" };
      }
      return { ok: true, data };
    } catch (e) {
      return { ok: false, error: String(e && e.message || e) };
    }
  });
}
function buyCachedChallenge(item) {
  const body = JSON.stringify(item.sample_body || {});
  return buyCached("challenge:" + item.endpoint_url + ":" + body, async () => {
    try {
      const res = await fetch(item.endpoint_url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        signal: AbortSignal.timeout(BUY_FETCH_TIMEOUT_MS),
      });
      const hdr = res.headers.get("payment-required") || res.headers.get("x-payment-required");
      if (!hdr) return { ok: false, status: res.status, error: "no PAYMENT-REQUIRED header (status " + res.status + ")" };
      let decoded;
      try {
        decoded = JSON.parse(Buffer.from(hdr, "base64url").toString("utf8"));
      } catch (_e) {
        decoded = JSON.parse(Buffer.from(hdr, "base64").toString("utf8"));
      }
      const accept = Array.isArray(decoded.accepts) && decoded.accepts.length ? decoded.accepts[0] : null;
      if (!accept) return { ok: false, status: res.status, error: "challenge has no accepts[0]" };
      return { ok: true, status: res.status, accept, resource: decoded.resource || null };
    } catch (e) {
      return { ok: false, error: String(e && e.message || e) };
    }
  });
}

// --- slug -> wall resolution (deterministic, single-wall page fetch) --------
// `/buy/<slug>` used to be reachable only with the exact slug emitted by `/buy`.
// A wall's Fly app name (/buy/nft-alpha-x402), mixed case (/buy/NFT-Alpha), or the
// literal OpenAPI template (/buy/{slug}) all 404'd, which breaks the purchase funnel
// for anyone following app names, docs, or hand-typed links. Resolve those to the
// canonical item (or the index) instead of returning 404.
function buyResolveSlug(slug) {
  const raw = String(slug || "").trim().toLowerCase();
  if (!raw || raw === "{slug}" || raw === ":slug") return { redirect: "/buy" };
  if (raw.endsWith("-x402")) {
    const base = raw.slice(0, -"-x402".length);
    if (BUY_WALLS.some((w) => w.slug === base)) return { redirect: "/buy/" + base };
  }
  return { slug: raw };
}

function buyWallForSlug(slug) {
  const prefix = String(slug || "").split("__")[0];
  return BUY_WALLS.find((w) => w.slug === prefix) || null;
}

// --- manifest -> buy items (pure; unit-tested) -------------------------------
function buyItemsFromManifest(cfg, manifest, host) {
  const eps = Object.entries(manifest.endpoints || {});
  const paths = eps.map(([p]) => p);
  let flagship = cfg.flagship;
  if (!paths.includes(flagship) && paths.length === 1) flagship = paths[0];
  const items = [];
  const seen = new Set();
  for (const [path, ep] of eps) {
    if (!ep || typeof ep !== "object") continue;
    const acc = ep.accepts || {};
    const isDup = (cfg.duplicates || []).includes(path);
    let slug = path === flagship ? cfg.slug : cfg.slug + "__" + buySlugTail(path);
    if (seen.has(slug)) slug = slug + "__" + items.length;
    seen.add(slug);
    const amount_micro = microFromPrice(acc.price);
    const guard = buyGuard(acc.network, acc.payTo);
    let sample_body = {};
    try { sample_body = ep.extensions.bazaar.info.input.body ?? {}; } catch (_e) { sample_body = {}; }
    items.push({
      slug,
      host,
      endpoint: path,
      method: String(ep.method || "POST").toUpperCase(),
      price_usdc: amount_micro === null ? null : Number(amount_micro) / 1e6,
      amount_micro,
      network: acc.network || null,
      payTo: acc.payTo || null,
      asset: acc.asset || (String(acc.network || "").toLowerCase() === "eip155:8453" ? MAINNET_USDC : null),
      facilitator: (acc.extra && acc.extra.facilitator) || null,
      description: ep.description || manifest.service && manifest.service.description || "",
      service_description: (manifest.service && manifest.service.description) || "",
      sample_body,
      duplicate_of: isDup ? cfg.slug : null,
      status: guard || "ok",
      withhold: guard || null,
      endpoint_url: "https://" + host + path,
      updated_utc: new Date().toISOString(),
    });
  }
  return items;
}

// --- live index assembly ------------------------------------------------------
async function buildBuyIndex() {
  const walls = await Promise.all(BUY_WALLS.map(async (cfg) => {
    const host = cfg.app + ".fly.dev";
    const r = await buyCachedFetchJson("https://" + host + "/.well-known/x402.json");
    if (!r.ok) {
      return { host, status: "unreachable", error: r.error,
        items: [{ slug: cfg.slug, host, endpoint: cfg.flagship, method: "POST",
          price_usdc: null, amount_micro: null, network: null, payTo: null, asset: null,
          facilitator: null, description: "", duplicate_of: null, status: "unreachable",
          endpoint_url: "https://" + host + cfg.flagship, updated_utc: new Date().toISOString() }] };
    }
    const items = buyItemsFromManifest(cfg, r.data, host);
    return { host, status: items.length ? "ok" : "empty", error: items.length ? null : "no endpoints in manifest", items };
  }));
  return walls;
}

function buyItemJson(i) {
  return { slug: i.slug, host: i.host, endpoint: i.endpoint, method: i.method,
    price_usdc: i.price_usdc, amount_micro: i.amount_micro, network: i.network, payTo: i.payTo,
    asset: i.asset, facilitator: i.facilitator, duplicate_of: i.duplicate_of, status: i.status,
    updated_utc: i.updated_utc };
}

// --- page assembly -------------------------------------------------------------
function prFromChallenge(item, ch) {
  const a = ch.accept;
  const res = ch.resource || {};
  return {
    scheme: a.scheme || "exact",
    network: a.network || item.network,
    amount: String(a.amount ?? item.amount_micro ?? ""),
    asset: a.asset || item.asset || MAINNET_USDC,
    payTo: a.payTo || item.payTo,
    maxTimeoutSeconds: typeof a.maxTimeoutSeconds === "number" ? a.maxTimeoutSeconds : 300,
    extra: a.extra || { name: "USD Coin", version: "2", facilitator: item.facilitator },
    resource: {
      url: res.url || item.endpoint_url,
      method: String(res.method || item.method || "POST").toUpperCase(),
      mimeType: res.mimeType || "application/json",
    },
  };
}
function prFromManifest(item) {
  return {
    scheme: "exact",
    network: item.network,
    amount: String(item.amount_micro ?? ""),
    asset: item.asset || MAINNET_USDC,
    payTo: item.payTo,
    maxTimeoutSeconds: 300,
    extra: { name: "USD Coin", version: "2", facilitator: item.facilitator },
    resource: { url: item.endpoint_url, method: item.method, mimeType: "application/json" },
  };
}

async function buyPage(slug) {
  const cfg = buyWallForSlug(slug);
  if (!cfg) return { code: 404, json: { error: "unknown slug", buy_index: "/buy" } };
  const host = cfg.app + ".fly.dev";
  const r = await buyCachedFetchJson("https://" + host + "/.well-known/x402.json");
  if (!r.ok) return { code: 503, json: { error: "wall unreachable — /buy never shows stale prices", slug, host, retry_after: Number(BUY_RETRY_AFTER), updated_utc: new Date().toISOString() } };
  const items = buyItemsFromManifest(cfg, r.data, host);
  const item = items.find((i) => i.slug === slug);
  if (!item) return { code: 404, json: { error: "unknown slug", buy_index: "/buy" } };
  if (item.status === "unreachable") {
    return { code: 503, json: { error: "wall unreachable", slug, host, retry_after: Number(BUY_RETRY_AFTER) } };
  }
  const ch = await buyCachedChallenge(item);
  const pr = ch.ok ? prFromChallenge(item, ch) : prFromManifest(item);
  const guard = buyGuard(pr.network, pr.payTo);
  if (guard) {
    // Fail-closed money guard: never advertise a non-canonical destination or
    // a network mainnet buyers cannot pay on. This is a fleet defect signal,
    // not a page.
    return { code: 503, guard, json: {
      error: "route withheld: " + guard + " — /buy never advertises a non-canonical money path",
      slug, canonical_payTo: CANONICAL_PAY_TO,
      retry_after: Number(BUY_RETRY_AFTER),
    } };
  }
  const price_drift = !!(ch.ok && item.amount_micro && String(pr.amount) !== String(item.amount_micro));
  return { code: 200, item, pr, source: ch.ok ? "live-402-challenge" : "manifest", price_drift,
    json: {
      ok: true, slug, host: item.host, endpoint: item.endpoint, method: item.method,
      price_usdc: Number(pr.amount) / 1e6, amount_micro: String(pr.amount),
      price_source: ch.ok ? "live-402-challenge" : "manifest", price_drift,
      network: pr.network, asset: pr.asset, payTo: pr.payTo,
      facilitator: (pr.extra && pr.extra.facilitator) || null,
      duplicate_of: item.duplicate_of, updated_utc: new Date().toISOString(),
      payment_requirements: pr,
    } };
}

function renderBuyIndexHtml(walls) {
  const items = walls.flatMap((w) => w.items);
  const cards = items.map((i) => {
    const badge = i.status === "ok"
      ? escHtml(usdFromMicro(i.amount_micro) + " USDC")
      : "<span class=\"status\">" + escHtml(i.status) + "</span>";
    const payToTail = i.payTo ? "…" + escHtml(String(i.payTo).slice(-4)) : "";
    return `<div class="card">
  <h3><a href="/buy/${escHtml(i.slug)}">${escHtml(i.slug)}</a></h3>
  <p class="desc">${escHtml(String(i.description || "").slice(0, 160))}</p>
  <p class="price">${badge} · eip155:8453 · payTo ${payToTail}</p>
  <p class="ep">${escHtml(i.method)} https://${escHtml(i.host)}${escHtml(i.endpoint)}</p>
</div>`;
  }).join("\n");
  return `<!doctype html>
  <html lang="en"><head><meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Buy — RAE Fleet hosted pay links</title>
  <meta name="description" content="One shareable pay link per x402 service. USDC on Base, no API keys.">
  <meta property="og:title" content="Buy — RAE Fleet hosted pay links — USDC on Base, no API keys">
  <meta property="og:description" content="One shareable pay link per x402 service. USDC on Base, no API keys.">
  <meta name="twitter:card" content="summary_large_image">
  <style>body{font-family:system-ui,sans-serif;max-width:980px;margin:2rem auto;padding:0 1rem;color:#111}
.card{border:1px solid #ddd;border-radius:10px;padding:0.9rem 1.1rem;margin:0.7rem 0}
.card h3{margin:0 0 .3rem}.desc{color:#444;margin:.2rem 0}.price{margin:.2rem 0;font-weight:600}
.ep{font-family:ui-monospace,monospace;font-size:.8rem;color:#666;margin:.2rem 0}
.status{color:#b00}.unreachable{opacity:.55}footer{margin-top:2rem;color:#555}</style>
</head><body>
<h1>Buy — RAE Fleet hosted pay links</h1>
<p>Every card is generated at request time from the wall's own live machine
surfaces (x402 manifest + 402 challenge), cached 300&nbsp;s. Machine variant:
<code>GET /buy?format=json</code>.</p>
<section style="border:2px solid #06c;border-radius:12px;padding:1rem 1.2rem;margin:1.2rem 0;background:#f0f7ff">
<h2 style="margin:0 0 .5rem">Volume Discounts</h2>
<p>High-volume buyers save more. Discounts apply automatically based on your monthly call count.</p>
<table style="width:100%;border-collapse:collapse;margin:.5rem 0">
<thead><tr style="background:#e0e0e0"><th style="padding:.4rem;text-align:left">Tier</th><th style="padding:.4rem;text-align:left">Monthly Calls</th><th style="padding:.4rem;text-align:left">Discount</th><th style="padding:.4rem;text-align:left">Effective Price</th></tr></thead>
<tbody>
<tr><td style="padding:.4rem">Tier 0</td><td style="padding:.4rem">1–9</td><td style="padding:.4rem">0%</td><td style="padding:.4rem">List price</td></tr>
<tr style="background:#f5f5f5"><td style="padding:.4rem">Tier 1</td><td style="padding:.4rem">10–49</td><td style="padding:.4rem">10% off</td><td style="padding:.4rem">90% of list</td></tr>
<tr><td style="padding:.4rem">Tier 2</td><td style="padding:.4rem">50–99</td><td style="padding:.4rem">20% off</td><td style="padding:.4rem">80% of list</td></tr>
<tr style="background:#f5f5f5"><td style="padding:.4rem">Tier 3</td><td style="padding:.4rem">100+</td><td style="padding:.4rem">30% off</td><td style="padding:.4rem">70% of list</td></tr>
</tbody>
</table>
<p style="margin:.3rem 0"><strong>Example:</strong> briefsnap at $1.00 → $0.90 (Tier 1) → $0.80 (Tier 2) → $0.70 (Tier 3)</p>
<p style="margin:.3rem 0"><strong>Pre-paid packs:</strong> Starter (10 calls, $0.90) · Pro (50 calls, $4.00) · Enterprise (100 calls, $7.00)</p>
</section>
${cards}
<footer>Every wall on Base, USDC, no API keys — index at <code>/buy</code>.<br>
<a href="/buy?format=json">JSON</a> · <a href="/buy/gift">\u{1F381} Gift a wall</a> · <a href="/penny-stack">\u{1F9E9} Penny Stack — cheapest 4 walls</a> · <a href="/explore">\u{1F50D} Explore</a> · <a href="/catalog.json">Catalog</a> · <a href="https://rae-fleet-router.fly.dev"><img src="/badge.svg" alt="x402 · paid in USDC on Base — RAEN" height="28" style="vertical-align:middle;margin-top:.5rem"></a></footer>
</body></html>`;
}

function renderBuyPageHtml(item, page, giftNote) {
  const pr = page.pr;
  const price = usdFromMicro(pr.amount) || "—";
  const bodyStr = JSON.stringify(item.sample_body || {});
  const flags = [];
  if (page.price_drift) flags.push("price_drift: true — live challenge amount differs from advertised manifest price; the LIVE amount shown here is authoritative");
  if (item.duplicate_of) flags.push("duplicate endpoint of /buy/" + item.duplicate_of + " (same $2.00 service, kept for URL stability)");
  if (page.source === "manifest") flags.push("price source: /.well-known/x402.json manifest (live challenge probe unavailable this refresh)");
  const flagHtml = flags.length ? `<div class="flags">${flags.map((f) => "<p>⚠ " + escHtml(f) + "</p>").join("")}</div>` : "";
  const giftBanner = (giftNote && giftNote.length > 0) ? `<div style="border:2px solid #f0c36d;border-radius:10px;padding:.8rem 1rem;margin:0 0 1.2rem;background:#fffdf5;text-align:center;font-size:.95rem;line-height:1.5"><strong>\u{1F381} Gift for you</strong><br><em>"${escHtml(decodeURIComponent(giftNote))}"</em></div>` : "";
  const snippet =
  `curl -s -X POST ${item.endpoint_url} \\\
    -H 'Content-Type: application/json' -d '${bodyStr}' \\\
    -H 'X-PAYMENT-RESPONSE: true' \\\
    --header 'Payment-Signature: <x402 payment payload>'`;
    const productJson = JSON.stringify({
      "@context": "https://schema.org",
      "@type": "Product",
      name: item.slug + " \\u2014 " + price + " USDC on Base (x402)",
      description: String(item.description || "").slice(0, 300),
      offers: {
        "@type": "Offer",
        price: Number(pr.amount) / 1e6,
        priceCurrency: "USDC",
        priceSpecification: { "@type": "UnitPriceSpecification", price: Number(pr.amount) / 1e6, priceCurrency: "USDC", unitText: "per call" },
        seller: { "@type": "Organization", name: "RAE Fleet", url: "https://rae-fleet-router.fly.dev" },
        url: item.endpoint_url,
        chain: "eip155:8453",
      },
    });
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escHtml(item.slug)} — ${escHtml(price)} USDC on Base (x402)</title>
<meta property="og:type" content="product">
<meta property="og:title" content="${escHtml(item.slug)} — ${escHtml(price)} USDC on Base (x402)">
<meta property="og:description" content="${escHtml(String(item.description || "").slice(0, 180))} — pay-per-call USDC via x402 v2, no API key.">
<meta property="og:image" content="https://${escHtml(item.host)}/og.png">
<meta name="twitter:card" content="summary_large_image">
<link rel="alternate" type="application/json" href="?format=json">
<script type="application/ld+json">${productJson}</script>
<style>body{font-family:system-ui,sans-serif;max-width:820px;margin:2rem auto;padding:0 1rem;color:#111}
pre{background:#0d1117;color:#e6edf3;padding:1rem;border-radius:8px;overflow-x:auto;font-size:.85rem}
.kv td{padding:.15rem .8rem .15rem 0;vertical-align:top;font-family:ui-monospace,monospace;font-size:.88rem}
.flags p{background:#fff7e6;border:1px solid #f0c36d;padding:.5rem .8rem;border-radius:6px}
footer{margin-top:2rem;color:#555}</style>
</head><body>
${giftBanner}
<h1>${escHtml(item.slug)}</h1>
<p>${escHtml(item.description || "")}</p>
<h2>${escHtml(price)} USDC · pay-per-call · no API key</h2>
<table class="kv">
<tr><td>Endpoint</td><td>${escHtml(item.method)} ${escHtml(item.endpoint_url)}</td></tr>
<tr><td>Price</td><td>${escHtml(price)} = ${escHtml(String(pr.amount))} micro-USDC (6 decimals)</td></tr>
<tr><td>Network</td><td>eip155:8453 (Base mainnet)</td></tr>
<tr><td>Asset</td><td>${escHtml(pr.asset)} (USDC v2)</td></tr>
<tr><td>payTo</td><td>${escHtml(pr.payTo)}</td></tr>
<tr><td>Facilitator</td><td>${escHtml((pr.extra && pr.extra.facilitator) || "—")}</td></tr>
<tr><td>Timeout</td><td>${escHtml(String(pr.maxTimeoutSeconds))} s</td></tr>
</table>
${flagHtml}
<h2>Buy in one copy-paste</h2>
<p>Plain POST first; payment second — that is the x402 handshake. The first
unpaid POST returns HTTP 402 with a <code>PAYMENT-REQUIRED</code> challenge;
sign a USDC EIP-3009 <code>transferWithAuthorization</code> for the challenge's
<code>accepts[0].amount</code> to its <code>payTo</code>, re-send with
<code>X-PAYMENT</code>.</p>
<pre><code>${escHtml(snippet)}</code></pre>
<h2>One-click (machine path)</h2>
<p>Any x402 v2 client can pay straight from the embedded block below: read it,
sign <code>amount</code> USDC to <code>payTo</code> on <code>network</code>,
re-POST the <code>resource.url</code> with <code>X-PAYMENT</code>.
Payment failed? Recovery recipes: <a href="/pay-failed">/pay-failed</a>.</p>
<h2>Try free first</h2>
<pre><code>curl -s https://${escHtml(item.host)}/sample</code></pre>
${embedPaymentRequirements(pr)}
<h2>Machine-readable</h2>
<pre><code>${escHtml(JSON.stringify(pr, null, 2))}</code></pre>
<p>Updated ${escHtml(page.json.updated_utc)} · JSON view: <a href="?format=json">?format=json</a> · <a href="/buy/gift">\u{1F381} Gift this wall</a></p>
<footer>Every wall on Base, USDC, no API keys — index at <a href="/buy"><code>/buy</code></a>.<br>
<a href="https://rae-fleet-router.fly.dev"><img src="/badge.svg" alt="x402 · paid in USDC on Base — RAEN" height="28" style="vertical-align:middle;margin-top:.5rem"></a></footer>
</body></html>`;
}

// --- routes (registered ABOVE paymentMiddleware; free, never 402) ------------
app.get("/buy", async (req, res) => {
  const walls = await buildBuyIndex();
  const items = walls.flatMap((w) => w.items.map(buyItemJson));
  res.set("Cache-Control", "public, max-age=60");
  if (String(req.query.format || "").toLowerCase() === "json") {
    return res.json({ ok: true, free: true, service: "rae-fleet-router", page: "/buy index",
      generated_utc: new Date().toISOString(), count: items.length,
      canonical: { network: "eip155:8453", usdc: MAINNET_USDC, payTo: CANONICAL_PAY_TO },
      items });
  }
  res.type("text/html; charset=utf-8").send(renderBuyIndexHtml(walls.map((w) => ({ ...w, items: w.items.map((i) => i) })))) ;
});

// EXEC-92 — GET /buy/gift: hosted gift-card landing page with 3 gift-note templates.
// MUST be registered BEFORE /buy/:slug so Express matches the exact path first.
const GIFT_NOTE_TEMPLATES = [
  { id: "builder", title: "For the builder", emoji: "\u{1F3D7}",
    note: "You build agents \u2014 here\u2019s a wall to call. Pick any endpoint, pay once, and the data\u2019s yours. No subscription, no API key. Just USDC on Base." },
  { id: "curious", title: "For the curious", emoji: "\u{1F50D}",
    note: "I found these paid APIs that charge per call in USDC \u2014 pennies for NFT data, market signals, even legal research. Try the $0.02 one first." },
  { id: "just-because", title: "Just because", emoji: "\u{1F381}",
    note: "Think of this as a prepaid API call. No monthly bill, no commitment \u2014 one call\u2019s worth of data on me. Choose whichever wall fits your project." },
];
app.get("/buy/gift", async (req, res) => {
  const walls = await buildBuyIndex();
  const items = walls.flatMap((w) => w.items.map(buyItemJson));
  const giftCardHtml = GIFT_NOTE_TEMPLATES.map((t) =>
    `<div class="note-card" onclick="selectNote('${escHtml(t.id)}')">
      <div class="note-emoji">${t.emoji}</div>
      <div class="note-title">${escHtml(t.title)}</div>
      <div class="note-text">${escHtml(t.note)}</div>
      <button class="note-btn" data-id="${escHtml(t.id)}" data-note="${escHtml(t.note)}">Choose this note \u2192</button>
    </div>`
  ).join("\n");
  const wallOpts = items.map((i) =>
    `<option value="${escHtml(i.slug)}">${escHtml(i.slug)} \u2014 ${escHtml(String(i.price_usdc ?? "?"))}</option>`
  ).join("\n");
  res.type("text/html; charset=utf-8").send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Gift a Wall \u2014 RAE Fleet</title>
<meta name="description" content="Share a paid API wall as a gift. Choose a wall, pick a note, send the link.">
<style>body{font-family:system-ui,sans-serif;max-width:860px;margin:2rem auto;padding:0 1rem;color:#111}
h1{margin-bottom:.3rem}.sub{color:#555;margin:.5rem 0}
.note-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:1rem;margin:1.5rem 0}
.note-card{border:1px solid #ddd;border-radius:12px;padding:1rem;text-align:center;cursor:pointer}
.note-emoji{font-size:2.5rem;line-height:1.2}.note-title{font-weight:700;font-size:1.1rem;margin:.3rem 0}
.note-text{color:#444;font-size:.9rem;margin:.5rem 0;line-height:1.5}
.note-btn{background:#eee;border:1px solid #ccc;border-radius:6px;padding:.4rem 1rem;cursor:pointer;font-size:.85rem;margin-top:.5rem}
.note-btn:hover{background:#ddd}
.selector{margin:1.5rem 0;padding:1rem;border:1px solid #ddd;border-radius:10px;background:#fafafa}
.selector select,.selector input{font-size:1rem;padding:.3rem .5rem;margin:.3rem 0;border-radius:6px;border:1px solid #ccc}
.selector button{padding:.5rem 1.5rem;background:#06c;color:#fff;border:none;border-radius:6px;cursor:pointer;font-size:1rem}
#preview{border:1px solid #e0e0e0;border-radius:10px;padding:.8rem 1rem;margin:1rem 0;background:#fffdf5;display:none;line-height:1.5;color:#333;font-style:italic}
#preview strong{color:#111}
footer{margin-top:2rem;color:#555;font-size:.85rem}</style>
</head><body>
<h1>\u{1F381} Gift a Wall</h1>
<p class="sub">Share a paid API endpoint as a gift. Pick a wall, write or choose a note, then copy the link and send it. The recipient opens the wall page with your message.</p>
<div class="note-grid">${giftCardHtml}</div>
<div class="selector">
<p><strong>1. Pick a wall</strong></p>
<select id="slug-select"><option value="">\u2014 choose \u2014</option>${wallOpts}</select>
<p><strong>2. Your message</strong> <em>(optional)</em></p>
<input type="text" id="gift-note" size="60" maxlength="200" placeholder="e.g. Try this \u2014 I paid for your first call \u2192" value="">
<p><strong>3. Share the link</strong></p>
<button onclick="generateGiftLink()">\u{1F517} Generate gift link</button>
<div id="preview"></div>
</div>
<script>
function selectNote(id){const c=document.querySelectorAll('.note-card');c.forEach(x=>x.style.outline='none');
const card=[...c].find(x=>x.querySelector('.note-btn')?.dataset?.id===id);if(card){card.style.outline='2px solid #06c';card.style.outlineOffset='-1px'}
const note=[...document.querySelectorAll('.note-btn')].find(b=>b.dataset.id===id)?.dataset?.note;if(note)document.getElementById('gift-note').value=note}
function generateGiftLink(){const s=document.getElementById('slug-select').value;const n=encodeURIComponent(document.getElementById('gift-note').value.trim());const p=document.getElementById('preview');if(!s){p.style.display='block';p.innerHTML='<strong>Please select a wall first.</strong>';return}
const url=window.location.origin+'/buy/'+s+(n?'?gift_note='+n:'?gift=1');p.style.display='block';p.innerHTML='<strong>Your gift link:</strong><br><code style="display:block;padding:.3rem .6rem;background:#eee;border-radius:4px;word-break:break-all;margin:.3rem 0;font-size:.85rem">'+url+'</code><button style="margin:.3rem 0;padding:.2rem .8rem;background:#eee;border:1px solid #ccc;border-radius:4px;cursor:pointer" onclick="navigator.clipboard.writeText(\''+url+'\')">\u{1F4CB} Copy</button>'}
</script>
<p style="margin-top:.5rem">\u2190 <a href="/buy">Back to wall index</a></p>
<footer>RAEN Fleet \u2022 Gift links do not require a recipient account \u2014 just a wallet that holds USDC on Base. <a href="/buy?format=json">JSON</a></footer>
</body></html>`);
});

// EXEC-146 — GET /buy/bundle/:name: hosted purchase page per curated bundle.
// MUST be registered BEFORE /buy/:slug so "bundle" is not eaten as a slug.
// Free route (200, never 402). Carries an `x402-challenge` header (base64 JSON,
// same decode shape as PAYMENT-REQUIRED) so a machine can prepare payment for
// the payable POST /api/bundle/{id} route without a round-trip 402.
app.get("/buy/bundle/:name", (req, res) => {
  const name = decodeURIComponent(req.params.name || "");
  const b = BUNDLE_LADDER.find((x) => x.id === name);
  res.set("Cache-Control", "public, max-age=60");
  if (!b) {
    return res.status(404).json({ ok: false, error: `unknown bundle: ${name}`, available: BUNDLE_LADDER.map((x) => x.id) });
  }
  const pr = bundlePricing(b);
  const sum = pr.sum;
  const price = pr.price;
  const accepts = {
    scheme: "exact", price: b.price, network: NETWORK, payTo: PAY_TO,
    asset: MAINNET_USDC, extra: { facilitator: CHALLENGE_FACILITATOR_URL },
  };
  const challenge = Buffer.from(JSON.stringify({ x402Version: 2, accepts: [accepts] })).toString("base64");
  const payableUrl = `https://rae-fleet-router.fly.dev/api/bundle/${b.id}`;
  const parts = b.parts.map(([n, p]) => ({ service: n.replace("-x402", ""), endpoint: (FLEET[n] && FLEET[n].url) || null, price_usdc: p }));
  res.set("x402-challenge", challenge);
  const itemsJson = {
    ok: true, free: true, service: SERVICE_NAME, page: `/buy/bundle/${b.id}`,
    generated_utc: new Date().toISOString(),
    bundle: {
      id: b.id, title: b.title, description: b.desc,
      bundle_price_usd: price, sum_of_parts_usd: Number(sum.toFixed(3)),
      savings_usd: Number(pr.savings.toFixed(3)),
      premium_usd: Number(pr.premium.toFixed(3)),
      premium: pr.premium > 0,
      premium_reason: b.premiumReason || null,
      payTo: PAY_TO, network: NETWORK, asset: MAINNET_USDC,
      facilitator: CHALLENGE_FACILITATOR_URL,
      payable_route: `POST ${payableUrl}`,
      required_fields: b.requiredFields || ["topic"],
      example_input: b.input || { topic: "Azuki" },
      items: parts,
    },
  };
  if (String(req.query.format || "").toLowerCase() === "json") return res.json(itemsJson);
  const rows = parts.map((p) =>
    `<tr><td>${escHtml(p.service)}</td><td><code>${escHtml(String(p.endpoint || ""))}</code></td><td style="text-align:right">$${fmtUsd(p.price_usdc)}</td></tr>`
  ).join("\n");
  // Price verdict line: discounts are stated as savings, premium tiers state the
  // premium plainly (the old copy claimed every bundle was "strictly below" the
  // sum of its parts, which was false for the documented premium tiers).
  const priceVerdict = pr.premium > 0
    ? `<div class="premium"><strong>Premium tier: ${escHtml(b.price)}</strong> vs $${fmtUsd(sum)} of live per-call parts (+$${fmtUsd(pr.premium)})${b.premiumReason ? " — " + escHtml(b.premiumReason) : ""} (see <a href="/pricing.md">/pricing.md</a>).</div>`
    : `<div class="savings"><strong>Bundle saves $${fmtUsd(pr.savings)}</strong> — priced at or below the sum of its live per-call parts (see <a href="/pricing.md">/pricing.md</a>).</div>`;
  const curlBody = JSON.stringify(b.input || { topic: "Azuki" });
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escHtml(b.title)} — RAE Fleet bundle</title>
<meta name="description" content="${escHtml(b.desc).slice(0, 150)}">
<style>body{font-family:system-ui,sans-serif;max-width:860px;margin:2rem auto;padding:0 1rem;color:#111;line-height:1.5}
table{border-collapse:collapse;width:100%;margin:1rem 0}td,th{border:1px solid #ddd;padding:.4rem .6rem;text-align:left;font-size:.9rem}
.bundle-price{font-size:1.6rem;font-weight:800;color:#06c}.sum{color:#666;text-decoration:line-through}
code{background:#f5f5f5;padding:.1em .3em;border-radius:3px;font-size:.85em;word-break:break-all}
.savings{background:#e8f7ee;border:1px solid #bfe8cf;border-radius:8px;padding:.6rem 1rem;margin:1rem 0}
.premium{background:#fff7e6;border:1px solid #f0d9a8;border-radius:8px;padding:.6rem 1rem;margin:1rem 0}
</style></head><body>
<h1>${escHtml(b.title)}</h1>
<p>${escHtml(b.desc)}</p>
<p class="bundle-price">${escHtml(b.price)} <span class="sum">$${fmtUsd(sum)}</span> per call &middot; USDC on Base (x402)</p>
${priceVerdict}
<table><thead><tr><th>Service</th><th>Endpoint</th><th>Standalone</th></tr></thead>
<tbody>
${rows}
</tbody></table>
<p><strong>Payable route:</strong> <code>POST ${escHtml(payableUrl)}</code> — required fields: <code>${escHtml((b.requiredFields || ["topic"]).join(", "))}</code></p>
<p><strong>Example body:</strong></p>
<pre><code>${escHtml(curlBody)}</code></pre>
<p>Pay flow: POST without payment &rarr; read the <code>PAYMENT-REQUIRED</code> header &rarr; sign the USDC transferWithAuthorization (EIP-3009) &rarr; re-send with <code>X-PAYMENT</code>. A pre-built challenge for this bundle's exact price ships in the <code>x402-challenge</code> response header of this page.</p>
<p style="margin-top:1.5rem">&larr; <a href="/buy">Back to wall index</a> &middot; <a href="/buy/bundle/${escHtml(b.id)}?format=json">JSON</a> &middot; <a href="/explore">Explore the fleet</a></p>
</body></html>`;
  res.type("text/html; charset=utf-8").send(html);
});

function renderBuyNotFoundHtml(slug) {
  const links = BUY_WALLS.map((w) => `<li><a href="/buy/${escHtml(w.slug)}">${escHtml(w.slug)}</a></li>`).join("\n");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Unknown buy link — RAE Fleet</title>
<style>body{font-family:system-ui,sans-serif;max-width:760px;margin:2rem auto;padding:0 1rem;color:#111;line-height:1.5}
code{background:#f5f5f5;padding:.1em .3em;border-radius:3px;font-size:.85em;word-break:break-all}li{margin:.2rem 0}</style>
</head><body>
<h1>Unknown buy link</h1>
<p>No service matches <code>${escHtml(slug)}</code> — the link may have a typo, or the service slug changed.</p>
<p><a href="/buy"><strong>Browse all buy links</strong></a>, or jump straight to a wall:</p>
<ul>
${links}
</ul>
<p>Machine variants: <code>GET /buy?format=json</code> (index) &middot; <code>GET /buy/${escHtml(slug)}?format=json</code> (404 JSON)</p>
</body></html>`;
}

app.get("/buy/:slug", async (req, res) => {
  let slug = String(req.params.slug || "");
  try {
    slug = decodeURIComponent(slug);
  } catch (_e) {
    slug = ""; // malformed percent-encoding is just an unknown slug, never a 500
  }
  res.set("Cache-Control", "public, max-age=60");
  const resolved = buyResolveSlug(slug);
  if (resolved.redirect) return res.redirect(302, resolved.redirect);
  slug = resolved.slug;
  const wantsJson = String(req.query.format || "").toLowerCase() === "json" || !/text\/html/i.test(String(req.headers.accept || ""));
  const page = await buyPage(slug);
  if (page.code === 404) {
    if (wantsJson) return res.status(404).json(page.json);
    return res.status(404).type("text/html; charset=utf-8").send(renderBuyNotFoundHtml(slug));
  }
  if (page.code === 503) {
    res.set("Retry-After", BUY_RETRY_AFTER);
    return res.status(503).json(page.json);
  }
  if (String(req.query.format || "").toLowerCase() === "json") return res.json(page.json);
  const giftNote = String(req.query.gift_note || req.query.gift || "").trim();
  res.type("text/html; charset=utf-8").send(renderBuyPageHtml(page.item, page, giftNote));
});

  // Base mainnet public client for on-chain queries (eth_getTransactionReceipt, etc.)
  const BASE_RPC_URL = process.env.BASE_RPC_URL || "https://mainnet.base.org";
  const publicClient = createPublicClient({ chain: base, transport: http(BASE_RPC_URL) });
  const USDC_TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

  // EXEC-100 — GET /payment/confirm?tx=0x<txHash>
  // Live on-chain USDC transfer confirmation page. Free (above paymentMiddleware).
  // Accepts a Base mainnet tx hash, calls eth_getTransactionReceipt via viem,
  // extracts the USDC Transfer log, and returns an HTML summary.
  app.get("/payment/confirm", async (req, res) => {
    const tx = String(req.query.tx || "").trim().toLowerCase();
    if (!tx || !/^0x[a-f0-9]{64}$/.test(tx)) {
      return res.status(400).type("text/html; charset=utf-8").send(`<html><body><h1>Invalid transaction hash</h1><p>Expected <code>?tx=0x...</code> (64 hex chars).</p><p><a href="/buy">← Back to storefront</a></p></body></html>`);
    }
    try {
      const receipt = await publicClient.getTransactionReceipt({ hash: tx });
      if (!receipt) {
        return res.status(404).type("text/html; charset=utf-8").send(`<html><body><h1>Transaction not found</h1><p>Hash <code>${tx}</code> not found on Base mainnet.</p><p><a href="/buy">← Back to storefront</a></p></body></html>`);
      }
      // Find USDC Transfer log (topic 0xddf252...)
      const transferLog = receipt.logs.find(l => l.topics[0] === USDC_TRANSFER_TOPIC && l.address.toLowerCase() === MAINNET_USDC.toLowerCase());
      if (!transferLog) {
        return res.status(200).type("text/html; charset=utf-8").send(`<html><body><h1>Transaction found — no USDC transfer detected</h1><p>Tx <code>${tx}</code> in block <strong>${receipt.blockNumber}</strong> (status: ${receipt.status === "success" ? "✅ Success" : "❌ Failed"}). No USDC Transfer event to <code>${MAINNET_USDC}</code> found in this transaction.</p><p><a href="/buy">← Back to storefront</a></p></body></html>`);
      }
      // Decode Transfer(from, to, value) from log data
      const from = `0x${transferLog.topics[1].slice(26)}`;
      const to = `0x${transferLog.topics[2].slice(26)}`;
      const value = BigInt(transferLog.data);
      const usdcAmount = Number(value) / 1_000_000;
      const confirmations = Number(receipt.blockNumber) ? (await publicClient.getBlockNumber()) - receipt.blockNumber : 0n;

      const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Payment Confirmed — RAEN Fleet</title><style>body{font-family:-apple-system,system-ui,sans-serif;max-width:640px;margin:2rem auto;padding:0 1rem;line-height:1.6}a{color:#06c}code{background:#f5f5f5;padding:.1em .3em;border-radius:3px;font-size:.9em}.row{display:flex;justify-content:space-between;padding:.3rem 0;border-bottom:1px solid #eee}.label{color:#666}</style></head><body><h1>✅ Payment Confirmed</h1><div class="row"><span class="label">Transaction</span><code>${tx.slice(0,10)}…${tx.slice(-8)}</code></div><div class="row"><span class="label">Block</span><strong>${receipt.blockNumber}</strong></div><div class="row"><span class="label">Confirmations</span>${confirmations.toString()}</div><div class="row"><span class="label">Status</span>${receipt.status === "success" ? "✅ Success" : "❌ Failed"}</div><div class="row"><span class="label">From</span><code>${from.slice(0,6)}…${from.slice(-4)}</code></div><div class="row"><span class="label">To</span><code>${to.slice(0,6)}…${to.slice(-4)}</code></div><div class="row"><span class="label">Amount</span><strong>$${usdcAmount.toFixed(2)} USDC</strong></div><div class="row"><span class="label">Network</span>Base (eip155:8453)</div><p style="margin-top:1.5rem"><a href="/buy">← Browse all services</a> · <a href="/payment/confirm?tx=${tx}">↻ Refresh</a></p><footer style="margin-top:2rem;font-size:.8rem;color:#999">RAEN Fleet · <a href="https://rae-fleet-router.fly.dev">rae-fleet-router.fly.dev</a></footer></body></html>`;
      res.type("text/html; charset=utf-8").send(html);
    } catch (e) {
          console.error("payment-confirm error:", e.message);
          res.status(500).type("text/html; charset=utf-8").send(`<html><body><h1>Error verifying transaction</h1><p>${e.message}</p><p><a href="/buy">← Back to storefront</a></p></body></html>`);
        }
      });

      // ───────────────────────────────────────────────────────────────────────────
      // EXEC-32 — GET /catalog.json: aggregate fleet service catalog built from
      // each wall's live /.well-known/x402.json manifest at request time (300 s
      // cache via the shared buyCache). Includes the router's own paid endpoints.
      // Free route (registered ABOVE paymentMiddleware; never a 402).
      // ───────────────────────────────────────────────────────────────────────────
      function catalogWallItems(items, hostName) {
              return items.map(i => ({
                slug: i.slug,
                host: i.host,
                host_name: hostName,
                endpoint: i.endpoint,
                method: i.method,
                price_usdc: i.price_usdc,
                amount_micro: i.amount_micro,
                network: i.network,
                payTo: i.payTo,
                asset: i.asset,
                facilitator: i.facilitator,
                description: String(i.description || "").slice(0, 300),
                duplicate_of: i.duplicate_of,
                status: i.status,
                endpoint_url: i.endpoint_url,
                tier: priceTier(i.price_usdc),
                tags: itemTags(i.slug),
              }));
      }

      app.get("/catalog.json", async (req, res) => {
        const walls = await buildBuyIndex();
        const wallsOut = [];
        const seen = new Set();
        for (const w of walls) {
          const hostName = (w.host || "").replace(".fly.dev", "");
          const items = catalogWallItems(w.items || [], hostName);
          wallsOut.push({ host: w.host, host_name: hostName, status: w.status, error: w.error, items });
          for (const i of items) seen.add(i.slug);
        }
        // Add router's own paid endpoints as a self entry
        const routerItems = [];
        for (const [rk, rv] of Object.entries(PAID_ROUTES)) {
          const parts = rk.trim().split(/\s+/);
          if (parts.length < 2) continue;
          const method = parts[0].toUpperCase();
          const path = parts[1];
          const price = rv.accepts && rv.accepts.price ? rv.accepts.price : "$0.10";
          routerItems.push({
            slug: "rae-fleet-router__" + path.replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""),
            host: "rae-fleet-router.fly.dev",
            host_name: "rae-fleet-router",
            endpoint: path,
            method,
            price_usdc: Number(String(price).replace("$", "")),
            amount_micro: String(Math.round(Number(String(price).replace("$", "")) * 1e6)),
            network: rv.accepts && rv.accepts.network ? rv.accepts.network : NETWORK,
            payTo: rv.accepts && rv.accepts.payTo ? rv.accepts.payTo : PAY_TO,
            asset: MAINNET_USDC,
            facilitator: CHALLENGE_FACILITATOR_URL,
            description: String(rv.description || "").slice(0, 300),
            duplicate_of: null,
            status: "ok",
            endpoint_url: "https://rae-fleet-router.fly.dev" + path,
          });
        }
        wallsOut.push({ host: "rae-fleet-router.fly.dev", host_name: "rae-fleet-router", status: "ok", error: null, items: routerItems });
        const catalog = {
          ok: true, free: true, service: "rae-fleet-router",
          page: "aggregate fleet x402 service catalog — one JSON document per wall",
          generated_utc: new Date().toISOString(),
          wall_count: wallsOut.length,
          endpoint_count: wallsOut.reduce((s, w) => s + (w.items || []).length, 0),
          canonical: { network: "eip155:8453", usdc: MAINNET_USDC, payTo: CANONICAL_PAY_TO },
          walls: wallsOut,
          links: {
            pricing: "/pricing.md", sample: "/sample", openapi: "/openapi.json",
            x402_manifest: "/.well-known/x402.json", buy: "/buy",
            benchmarks: "/benchmarks", payment_recovery: "/pay-failed",
          },
        };
        res.set("Cache-Control", "public, max-age=300");
                res.json(catalog);
              });

              // EXEC-109 — GET /catalog: HTML tiered service catalog page, built from the
              // same live buyCache as /catalog.json. Free route (never a 402).
              // ───────────────────────────────────────────────────────────────────────────
              const CATALOG_TIERS = [
                { id: "penny-cluster", label: "Penny Cluster", maxPrice: 0.01, desc: "Every call costs one USDC cent. No account, no subscription, no credit card." },
                { id: "value-band", label: "Value Band", minPrice: 0.02, maxPrice: 0.05, desc: "Two to five cents per call — utility-grade pricing for regular agent workloads." },
                { id: "pro", label: "Pro", minPrice: 0.06, maxPrice: 0.10, desc: "Six to ten cents — professional-grade services for serious agent operations." },
                { id: "flagship", label: "Flagship", minPrice: 0.11, desc: "Premium services at a quarter or more — deep analysis, compliance, and legal-grade output." },
              ];

              function priceTier(priceUsdc) {
                const p = Number(priceUsdc);
                if (p <= 0.01) return "penny-cluster";
                if (p <= 0.05) return "value-band";
                if (p <= 0.10) return "pro";
                return "flagship";
              }

              const CATALOG_TAGS = {
                "briefsnap": ["document", "summarization"],
                "briefsnap__extract-actions": ["document", "extraction"],
                "briefsnap__eli5": ["document", "simplification"],
                "briefsnap__compare-docs": ["document", "comparison"],
                "dispatch": ["routing", "agent-orchestration"],
                "dispute-forge": ["compliance", "legal"],
                "escrow": ["payments", "escrow"],
                "nanobanana": ["image-generation", "ai"],
                "nanobanana__edit-image": ["image-generation", "editing"],
                "nft-alpha": ["nft", "market-data"],
                "power-pack": ["email", "scoring"],
                "rae-fleet-router": ["bundle", "orchestration"],
                "rae-fleet-router__tip": ["payment", "gratuity"],
                "rae-fleet-router__bundle_market-starter": ["bundle", "market-data"],
                "rae-fleet-router__bundle_market-intel-trio": ["bundle", "market-intel"],
                "rae-fleet-router__bundle_full-fleet-sampler": ["bundle", "sampler"],
                "raen-portfolio": ["portfolio", "health"],
                "royal-feel": ["compliance", "copy-lint"],
                "royal-feel__copy-lint": ["compliance", "copy-lint"],
                "royal-feel__batch-lint": ["compliance", "batch-lint"],
                "royal-ruby": ["legal", "research"],
                "suprapack": ["skills", "search"],
                "suprapack__get-skill": ["skills", "lookup"],
                "suprapack__list-top": ["skills", "browse"],
                "tradingagents__analyze-arbitrage": ["trading", "arbitrage"],
                "tradingagents": ["trading", "analysis"],
                "vault-pro": ["project-management", "scaffolding"],
                "vault-pro__scaffold-agent": ["agent-management", "scaffolding"],
              };

              function itemTags(slug) {
                return CATALOG_TAGS[slug] || ["general"];
              }

              function renderCatalogHtml(walls) {
                const allItems = walls.flatMap((w) => w.items);
                const tiered = {};
                for (const t of CATALOG_TIERS) tiered[t.id] = [];
                for (const i of allItems) {
                  const tier = priceTier(i.price_usdc);
                  if (tiered[tier]) tiered[tier].push(i);
                }
                const tierHtml = CATALOG_TIERS.map((t) => {
                  const items = tiered[t.id] || [];
                  if (items.length === 0) return "";
                  const cards = items.map((i) => {
                    const price = i.amount_micro ? usdFromMicro(i.amount_micro) : "—";
                    const priceLabel = "$" + price + " USDC";
                    const ep = (i.method || "POST") + " " + (i.endpoint_url || "");
                    const tags = itemTags(i.slug).map((tg) => `<span class="c-tag">${escHtml(tg)}</span>`).join("");
                    return `<div class="c-card">
          <h3><a href="/buy/${escHtml(i.slug)}">${escHtml(i.slug)}</a></h3>
          <p class="c-tags">${tags}</p>
          <p class="c-desc">${escHtml(String(i.description || "").slice(0, 200))}</p>
          <p class="c-price">${escHtml(priceLabel)}</p>
          <p class="c-ep"><code>${escHtml(ep)}</code></p>
          <a href="/buy/${escHtml(i.slug)}" class="c-btn">Buy — ${escHtml(price)} USDC</a>
        </div>`;
                  }).join("\n");
                  const tDesc = t.desc ? `<p class="c-tier-desc">${escHtml(t.desc)}</p>` : "";
                  return `<div class="c-tier">
          <h2 class="c-tier-h">${escHtml(t.label)}</h2>
          ${tDesc}
          ${cards}
        </div>`;
                }).join("\n");
                return `<!doctype html>
        <html lang="en"><head><meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>RAE Fleet Service Catalog — USDC on Base</title>
        <meta name="description" content="Browse all RAE Fleet x402 services by tier. Every call is paid in USDC on Base mainnet — no API keys, no subscriptions.">
        <style>body{font-family:system-ui,sans-serif;max-width:1024px;margin:2rem auto;padding:0 1rem;color:#111;line-height:1.5}
        .c-tier{margin:1.5rem 0;padding:1px 0}
        .c-tier-h{font-size:1.5rem;margin:1.5rem 0 .3rem;border-bottom:2px solid #ddd;padding-bottom:.3rem}
        .c-tier-desc{color:#555;margin:.3rem 0 .8rem;font-size:.95rem}
        .c-card{border:1px solid #ddd;border-radius:10px;padding:.9rem 1.1rem;margin:.6rem 0}
        .c-card h3{margin:0 0 .3rem;font-size:1.05rem}
        .c-card h3 a{color:#111;text-decoration:none}
        .c-card h3 a:hover{text-decoration:underline}
        .c-tags{display:flex;flex-wrap:wrap;gap:.3rem;margin:.2rem 0}
        .c-tag{display:inline-block;background:#eef;border-radius:4px;padding:.1rem .5rem;font-size:.75rem;color:#448}
        .c-desc{color:#444;margin:.2rem 0;font-size:.9rem}
        .c-price{font-weight:600;margin:.2rem 0;color:#065;font-size:.95rem}
        .c-ep{font-size:.8rem;color:#666;margin:.3rem 0;word-break:break-all;font-family:ui-monospace,monospace}
        .c-btn{display:inline-block;padding:.35rem .9rem;background:#0d7;color:#fff;border-radius:6px;text-decoration:none;font-weight:600;font-size:.88rem;margin-top:.3rem}
        .c-btn:hover{background:#0b5}
        .hero{background:#f0fdf5;border-radius:12px;padding:1.2rem 1.5rem;margin:0 0 1.5rem}
        .hero h1{margin:0 0 .3rem;font-size:1.8rem}
        .hero p{color:#444;margin:.4rem 0}
        .hero .c-stats{font-size:.9rem;color:#666}
        footer{margin-top:2rem;color:#555;font-size:.85rem}</style>
        </head><body>
        <div class="hero">
        <h1>RAE Fleet Service Catalog</h1>
        <p>Browse all x402 services organized by price tier. Every endpoint is paid in USDC on Base mainnet — no API keys, no subscriptions, one wallet.</p>
        <p class="c-stats">${allItems.length} endpoints across ${walls.length} walls · Network: eip155:8453 · USDC: ${MAINNET_USDC}</p>
        </div>
        ${tierHtml}
        <footer>Prices crawled live from each wall's /pricing.md. The live 402 challenge is authoritative.<br>
        <a href="/buy">Browse by wall</a> · <a href="/catalog.json">JSON catalog</a> · <a href="/penny-stack">Penny stack</a> · <a href="https://rae-fleet-router.fly.dev"><img src="/badge.svg" alt="x402 · paid in USDC on Base — RAEN" height="28" style="vertical-align:middle;margin-top:.3rem"></a></footer>
        </body></html>`;
              }

              app.get("/catalog", async (_req, res) => {
                              const walls = await buildBuyIndex();
                              res.type("text/html; charset=utf-8").send(renderCatalogHtml(walls));
                            });

                            // EXEC-112 — GET /explore: interactive fleet catalog with tag filters and copy-curl buttons
                            // ───────────────────────────────────────────────────────────────────────────
                            function renderExploreHtml(walls) {
                              const allItems = walls.flatMap((w) => w.items);
                              const tiered = {};
                              for (const t of CATALOG_TIERS) tiered[t.id] = [];
                              for (const i of allItems) {
                                const tier = priceTier(i.price_usdc);
                                if (tiered[tier]) tiered[tier].push(i);
                              }
                              // EXEC-146 — curated bundle cards, pinned above the tier catalog
                              const bundleCards = BUNDLE_LADDER.map((b) => {
                                const pr = bundlePricing(b);
                                const sum = pr.sum;
                                const partsLabel = b.parts.map(([n, p]) => `${n.replace("-x402", "")} $${fmtUsd(p)}`).join(" + ");
                                const priceTail = pr.savings > 0
                                  ? ` &middot; <span style="text-decoration:line-through;color:#666">$${fmtUsd(sum)}</span> &middot; saves $${fmtUsd(pr.savings)}`
                                  : (pr.premium > 0 ? ` &middot; premium tier vs $${fmtUsd(sum)} parts` : "");
                                const curlCmd = `curl -s -X POST "https://rae-fleet-router.fly.dev/api/bundle/${b.id}" -H "Content-Type: application/json" -d '${JSON.stringify(b.input || { topic: "Azuki" })}'`;
                                return `<div class="e-card" data-tags="bundle" data-tier="bundle">
                        <h3><a href="/buy/bundle/${escHtml(b.id)}">${escHtml(b.title)}</a></h3>
                        <p class="e-tags"><span class="e-tag">bundle</span></p>
                        <p class="e-desc">${escHtml(b.desc)}</p>
                        <p class="e-price">${escHtml(b.price)} USDC${priceTail}</p>
                        <p class="e-ep"><code>${escHtml(partsLabel)}</code></p>
                        <button class="e-curl-btn" data-curl="${escHtml(curlCmd)}" onclick="toggleCurl(this)">Copy curl</button>
                        <pre class="e-curl-box" style="display:none">${escHtml(curlCmd)}</pre>
                        <a href="/buy/bundle/${escHtml(b.id)}" class="e-btn">Buy bundle — ${escHtml(b.price)} USDC</a>
                      </div>`;
                              }).join("\\n");
                              const bundleSection = `<div class="e-tier" data-tier="bundle">
                        <h2 class="e-tier-h">\u{1F9F1} Curated Bundles</h2>
                        <p class="e-tier-desc">Multi-service calls composed from the live fleet: most are priced below the sum of their live per-call parts, two are documented premium tiers. Buy page per bundle lists every item and the totals.</p>
                        ${bundleCards}
                      </div>`;
                              // collect unique tags across all items
                              const allTags = [...new Set(allItems.flatMap(i => itemTags(i.slug)))].sort();
                              const tierHtml = CATALOG_TIERS.map((t) => {
                                const items = tiered[t.id] || [];
                                if (items.length === 0) return "";
                                const cards = items.map((i) => {
                                  const price = i.amount_micro ? usdFromMicro(i.amount_micro) : "—";
                                  const priceLabel = "$" + price + " USDC";
                                  const ep = (i.method || "POST") + " " + (i.endpoint_url || "");
                                  const tags = itemTags(i.slug).map((tg) => `<span class="e-tag" data-tag="${escHtml(tg)}">${escHtml(tg)}</span>`).join("");
                                  const curlCmd = `curl -s -o /dev/null -w '%{http_code}' -X ${i.method || "POST"} "${i.endpoint_url || ("https://" + i.host + i.endpoint)}" -H "Content-Type: application/json" -d '{"_preview":true}'`;
                                  const priceVal = i.amount_micro ? Number(usdFromMicro(i.amount_micro)) : 0;
                                  return `<div class="e-card" data-tags="${itemTags(i.slug).map(escHtml).join(",")}" data-tier="${escHtml(t.id)}">
                        <h3><a href="/buy/${escHtml(i.slug)}">${escHtml(i.slug)}</a></h3>
                        <p class="e-tags">${tags} <span class="e-tier-badge e-tier-${escHtml(t.id)}">${escHtml(t.label)}</span></p>
                        <p class="e-desc">${escHtml(String(i.description || "").slice(0, 200))}</p>
                        <p class="e-price">${escHtml(priceLabel)} · ${escHtml(i.host_name || "")}</p>
                        <p class="e-ep"><code>${escHtml(ep)}</code></p>
                        <button class="e-curl-btn" data-curl="${escHtml(curlCmd)}" onclick="toggleCurl(this)">Copy curl</button>
                        <pre class="e-curl-box" style="display:none">${escHtml(curlCmd)}</pre>
                        <a href="/buy/${escHtml(i.slug)}" class="e-btn">Buy — ${escHtml(price)} USDC</a>
                      </div>`;
                                }).join("\n");
                                const tDesc = t.desc ? `<p class="e-tier-desc">${escHtml(t.desc)}</p>` : "";
                                return `<div class="e-tier" data-tier="${escHtml(t.id)}">
                        <h2 class="e-tier-h">${escHtml(t.label)}</h2>
                        ${tDesc}
                        ${cards}
                      </div>`;
                              }).join("\n");
                              const tagBtns = allTags.map(tg =>
                                `<button class="e-filter-btn" data-tag="${escHtml(tg)}" onclick="toggleTag('${escHtml(tg)}')">${escHtml(tg)}</button>`
                              ).join("\n          ");
                              return `<!doctype html>
                      <html lang="en"><head><meta charset="utf-8">
                      <meta name="viewport" content="width=device-width, initial-scale=1">
                      <title>Explore — RAE Fleet interactive service catalog</title>
                      <meta name="description" content="Interactive catalog: filter 32+ x402 endpoints by capability tag, tier, and copy curl commands. USDC on Base, no API keys.">
                      <style>body{font-family:system-ui,sans-serif;max-width:1024px;margin:2rem auto;padding:0 1rem;color:#111;line-height:1.5}
                      .e-tier{margin:1.5rem 0;padding:1px 0}
                      .e-tier-h{font-size:1.5rem;margin:1.5rem 0 .3rem;border-bottom:2px solid #ddd;padding-bottom:.3rem}
                      .e-tier-desc{color:#555;margin:.3rem 0 .8rem;font-size:.95rem}
                      .e-card{border:1px solid #ddd;border-radius:10px;padding:.9rem 1.1rem;margin:.6rem 0;transition:opacity .2s}
                      .e-card.hidden{display:none}
                      .e-card h3{margin:0 0 .3rem;font-size:1.05rem}
                      .e-card h3 a{color:#111;text-decoration:none}
                      .e-card h3 a:hover{text-decoration:underline}
                      .e-tags{display:flex;flex-wrap:wrap;gap:.3rem;margin:.2rem 0;align-items:center}
                      .e-tag{display:inline-block;background:#eef;border-radius:4px;padding:.1rem .5rem;font-size:.75rem;color:#448;cursor:pointer}
                      .e-tag:hover{background:#dde}
                      .e-tier-badge{display:inline-block;border-radius:4px;padding:.1rem .5rem;font-size:.7rem;color:#fff;margin-left:.3rem}
                      .e-tier-penny-cluster{background:#0a7}
                      .e-tier-value-band{background:#07a}
                      .e-tier-pro{background:#74a}
                      .e-tier-flagship{background:#a37}
                      .e-desc{color:#444;margin:.2rem 0;font-size:.9rem}
                      .e-price{font-weight:600;margin:.2rem 0;color:#065;font-size:.95rem}
                      .e-ep{font-size:.8rem;color:#666;margin:.3rem 0;word-break:break-all;font-family:ui-monospace,monospace}
                      .e-btn{display:inline-block;padding:.35rem .9rem;background:#0d7;color:#fff;border-radius:6px;text-decoration:none;font-weight:600;font-size:.88rem;margin-top:.3rem}
                      .e-btn:hover{background:#0b5}
                      .e-curl-btn{display:inline-block;padding:.25rem .6rem;background:#f0f0f0;border:1px solid #ccc;border-radius:4px;cursor:pointer;font-size:.78rem;color:#333;margin-top:.3rem}
                      .e-curl-btn:hover{background:#e0e0e0}
                      .e-curl-box{background:#f5f5f5;border:1px solid #ddd;border-radius:5px;padding:.6rem;font-size:.78rem;overflow-x:auto;white-space:pre-wrap;word-break:break-all;margin:.3rem 0;font-family:ui-monospace,monospace;color:#222}
                      .filter-bar{background:#f8faff;border:1px solid #dde;border-radius:10px;padding:.8rem 1rem;margin:0 0 1.2rem}
                      .filter-bar .e-filter-btn{display:inline-block;margin:.2rem;padding:.3rem .65rem;border:1px solid #bbc;border-radius:6px;background:#fff;cursor:pointer;font-size:.82rem;color:#336}
                      .filter-bar .e-filter-btn:hover{background:#eef}
                      .filter-bar .e-filter-btn.active{background:#336;color:#fff;border-color:#224}
                      .filter-bar .e-clear-btn{display:inline-block;margin:.2rem;padding:.3rem .65rem;border:1px solid #ccc;border-radius:6px;background:#fafafa;cursor:pointer;font-size:.82rem;color:#666}
                      .filter-bar .e-clear-btn:hover{background:#eee}
                      .hero{background:#f0fdf5;border-radius:12px;padding:1.2rem 1.5rem;margin:0 0 1.5rem}
                      .hero h1{margin:0 0 .3rem;font-size:1.8rem}
                      .hero p{color:#444;margin:.4rem 0}
                      .hero .e-stats{font-size:.9rem;color:#666}
                      footer{margin-top:2rem;color:#555;font-size:.85rem}
                      .no-match{display:none;text-align:center;padding:2rem;color:#888;font-style:italic}
                      </style>
                      </head><body>
                      <div class="hero">
                      <h1>Explore RAE Fleet Services</h1>
                      <p>Interactive catalog — click a tag to filter, use <strong>Copy curl</strong> to grab a ready-made request.</p>
                      <p class="e-stats">${allItems.length} endpoints across ${walls.length} walls · Network: eip155:8453 · USDC: ${MAINNET_USDC}</p>
                      </div>
                      <div class="filter-bar" id="filterBar">
                      <strong>Filter by tag:</strong><br>
                      ${tagBtns}
                      <button class="e-clear-btn" onclick="clearFilter()">Clear</button>
                      </div>
                      ${bundleSection}
                      ${tierHtml}
                      <div class="no-match" id="noMatch">No endpoints match the selected tag.</div>
                      <footer>Prices crawled live from each wall's live 402 challenges. Use the tag filter to find the right capability.<br>
                      <a href="/catalog">Catalog (static)</a> · <a href="/buy">Browse by wall</a> · <a href="/catalog.json">JSON catalog</a> · <a href="/penny-stack">Penny stack</a> · <a href="https://rae-fleet-router.fly.dev"><img src="/badge.svg" alt="x402 · paid in USDC on Base — RAEN" height="28" style="vertical-align:middle;margin-top:.3rem"></a></footer>
                      <script>
                      var activeTag = null;
                      function toggleTag(tag) {
                        var btns = document.querySelectorAll('.e-filter-btn');
                        if (activeTag === tag) { clearFilter(); return; }
                        activeTag = tag;
                        btns.forEach(function(b) { b.classList.toggle('active', b.getAttribute('data-tag') === tag); });
                        applyFilter();
                      }
                      function clearFilter() {
                        activeTag = null;
                        document.querySelectorAll('.e-filter-btn').forEach(function(b) { b.classList.remove('active'); });
                        applyFilter();
                      }
                      function applyFilter() {
                        var cards = document.querySelectorAll('.e-card');
                        var matchCount = 0;
                        cards.forEach(function(c) {
                          if (!activeTag) { c.classList.remove('hidden'); matchCount++; return; }
                          var tags = (c.getAttribute('data-tags') || '').split(',');
                          if (tags.indexOf(activeTag) !== -1) { c.classList.remove('hidden'); matchCount++; }
                          else { c.classList.add('hidden'); }
                        });
                        document.getElementById('noMatch').style.display = matchCount === 0 ? 'block' : 'none';
                      }
                      function toggleCurl(btn) {
                        var box = btn.nextElementSibling;
                        if (box.style.display === 'none' || !box.style.display) {
                          box.style.display = 'block';
                          btn.textContent = 'Hide curl';
                          // copy to clipboard
                          var ta = document.createElement('textarea');
                          ta.value = btn.getAttribute('data-curl');
                          ta.style.position = 'fixed'; ta.style.left = '-9999px';
                          document.body.appendChild(ta);
                          try { ta.select(); document.execCommand('copy'); } catch(e) {}
                          document.body.removeChild(ta);
                        } else {
                          box.style.display = 'none';
                          btn.textContent = 'Copy curl';
                        }
                      }
                      // keyboard shortcut: Escape clears filter
                      document.addEventListener('keydown', function(e) { if (e.key === 'Escape' && activeTag) clearFilter(); });
                      </script>
                      </body></html>`;
                            }

                            app.get("/explore", async (_req, res) => {
                              const walls = await buildBuyIndex();
                              res.type("text/html; charset=utf-8").send(renderExploreHtml(walls));
                            });

                            app.get("/explore.json", async (_req, res) => {
                              const walls = await buildBuyIndex();
                              const wallItems = walls.flatMap((w) => w.items || []).filter(i => i.slug);
                              const items = wallItems.map(i => ({
                                slug: i.slug, host: i.host, host_name: i.host_name,
                                endpoint: i.endpoint, method: i.method,
                                price_usdc: i.price_usdc, tier: priceTier(i.price_usdc),
                                tags: itemTags(i.slug),
                                description: String(i.description || "").slice(0, 200),
                                endpoint_url: i.endpoint_url,
                                curl: `curl -s -X ${i.method || "POST"} "${i.endpoint_url || ("https://" + i.host + i.endpoint)}" -H "Content-Type: application/json" -d '{"_preview":true}'`,
                                buy_url: "https://rae-fleet-router.fly.dev/buy/" + i.slug,
                              }));
                              res.json({ ok: true, free: true, service: "rae-fleet-router", page: "/explore.json",
                                generated_utc: new Date().toISOString(),
                                count: items.length, tiers: CATALOG_TIERS, items,
                                // EXEC-146 — machine-readable curated bundle listings
                                bundles: BUNDLE_LADDER.map((b) => {
                                  const pr = bundlePricing(b);
                                  return {
                                    id: b.id, title: b.title, description: b.desc,
                                    price_usdc: pr.price,
                                    sum_of_parts_usd: Number(pr.sum.toFixed(3)),
                                    savings_usd: Number(pr.savings.toFixed(3)),
                                    premium_usd: Number(pr.premium.toFixed(3)),
                                    premium: pr.premium > 0,
                                    premium_reason: b.premiumReason || null,
                                    required_fields: b.requiredFields || ["topic"],
                                    example_input: b.input || { topic: "Azuki" },
                                    items: b.parts.map(([n, p]) => ({ service: n.replace("-x402", ""), endpoint: (FLEET[n] && FLEET[n].url) || null, price_usdc: p })),
                                    payable_route: `POST https://rae-fleet-router.fly.dev/api/bundle/${b.id}`,
                                    buy_url: `https://rae-fleet-router.fly.dev/buy/bundle/${b.id}`,
                                  };
                                }) });
                            });

                            // ---------------------------------------------------------------------------
                          // EXEC-41 — 400-before-402 pre-validation for the ladder routes.

        // ---------------------------------------------------------------------------
        // EXEC-102 / EXEC-103 — free guided picker (/recommend, /recommend.json) and
// iframe-able buy card (/embed/:slug). Copy packs: fleet_db/plan-78-recommend-copy.json
// and fleet_db/plan-77-buy-copy.json (embedded below; all slugs verified against
// the 2026-10-02 /buy snapshot). Free routes, registered above paymentMiddleware.
const RECOMMEND_TREE = {"schema": "plan-78-recommend-copy/v1", "generated_utc": "2026-10-02T00:00:00Z", "source_snapshot": "fleet_db/plan-78-buysnapshot.json", "questions": [{"id": "need", "text": "What do you need?", "answers": {"data": "Market / portfolio / trading data", "code": "Code, wallets & agent tooling", "content": "Copy, content & research briefs"}}, {"id": "budget", "text": "Budget per call?", "answers": {"sub5c": "Under $0.05", "sub1": "Under $1", "1plus": "$1 or more"}}, {"id": "urgency", "text": "How soon?", "answers": {"now": "Right now — cheapest live wall wins", "soon": "Browsing — show me the best fit"}}], "leaves": {"data|sub5c": {"primary": "nft-alpha", "alternates": ["power-pack", "suprapack"], "line": "Portfolio + token data snapshots for under a nickel."}, "data|sub1": {"primary": "tradingagents", "alternates": ["dispatch", "rae-fleet-router__bundle_market-intel-trio"], "line": "Multi-agent trading analysis, well under a dollar."}, "data|1plus": {"primary": "dispute-forge", "alternates": ["royal-ruby", "tradingagents"], "line": "Premium dispute-grade reports when quality beats price."}, "code|sub5c": {"primary": "power-pack", "alternates": ["nft-alpha", "suprapack"], "line": "Penny-tier utility calls for agent builders."}, "code|sub1": {"primary": "vault-pro", "alternates": ["suprapack__get-skill", "vault-pro__scaffold-agent"], "line": "Wallet scaffolding and skill lookup, cents per call."}, "code|1plus": {"primary": "vault-pro", "alternates": ["dispute-forge", "suprapack"], "line": "Premium lint + review for shipped code and copy."}, "content|sub5c": {"primary": "nft-alpha", "alternates": ["power-pack", "suprapack"], "line": "Two-cent NFT alpha briefs for content pipelines."}, "content|sub1": {"primary": "suprapack", "alternates": ["escrow", "royal-ruby"], "line": "Skill-finding and escrow content utilities under a dollar."}, "content|1plus": {"primary": "dispute-forge", "alternates": ["royal-ruby", "suprapack"], "line": "Flagship $2 copy craft for launch-grade content."}}, "fallback": "power-pack", "buy_url_template": "https://rae-fleet-router.fly.dev/buy/{slug}"};
const BUY_COPY = {"briefsnap": {"h2": "Paid briefs in one POST", "use_case": "Summarize any brief into a decision-ready snapshot."}, "dispatch": {"h2": "One-call fleet dispatch", "use_case": "Route a task to the right RAE agent in a single paid call."}, "dispute-forge": {"h2": "Dispute reports that hold up", "use_case": "Forge evidence-grade dispute documentation on demand."}, "escrow": {"h2": "Trustless escrow in one call", "use_case": "Create an escrow agreement programmatically, no paperwork."}, "nanobanana": {"h2": "Nano-priced image utility", "use_case": "Featherweight image jobs at nano prices."}, "nft-alpha": {"h2": "Two-cent NFT alpha", "use_case": "Buyer agents: NFT collection signals before you sweep."}, "power-pack": {"h2": "A penny of power", "use_case": "Micro-utility pack for agents — one cent, one call."}, "rae-fleet-router": {"h2": "The whole fleet, one endpoint", "use_case": "Compose RAE fleet services via the flagship bundle route."}, "rae-fleet-router__bundle_market-starter": {"h2": "Market starter bundle", "use_case": "Entry bundle: market data trio for new buyer agents."}, "rae-fleet-router__bundle_market-intel-trio": {"h2": "Market intel trio", "use_case": "Three market-intel walls bundled below per-call sum."}, "rae-fleet-router__bundle_full-fleet-sampler": {"h2": "Full fleet sampler", "use_case": "One call samples every fleet wall — evaluate the whole fleet."}, "raen-portfolio": {"h2": "Portfolio snapshot for a penny", "use_case": "One-call portfolio read for trading agents."}, "royal-feel": {"h2": "Flagship copy craft", "use_case": "Launch-grade copy lint and polish, $2 per call."}, "royal-feel__copy-lint": {"h2": "Copy lint, royally", "use_case": "Single-document copy lint with fix suggestions."}, "royal-feel__batch-lint": {"h2": "Batch copy lint", "use_case": "Lint a whole batch of documents in one paid call."}, "royal-ruby": {"h2": "Ruby-tier reports", "use_case": "Mid-tier polished reports at a quarter apiece."}, "suprapack": {"h2": "Find the right skill", "use_case": "Skill discovery for buyer agents, three cents a lookup."}, "suprapack__get-skill": {"h2": "Fetch one skill", "use_case": "Retrieve a single skill definition programmatically."}, "suprapack__list-top": {"h2": "Top skills list", "use_case": "List the top-ranked skills for a task category."}, "tradingagents": {"h2": "A trading desk in a POST", "use_case": "Multi-agent trading analysis on demand."}, "tradingagents__analyze-arbitrage": {"h2": "Arbitrage scan on demand", "use_case": "Cross-market arbitrage analysis per call."}, "vault-pro": {"h2": "Wallet ops, pro tier", "use_case": "Vault-pro wallet operations for agent builders."}, "vault-pro__scaffold-agent": {"h2": "Scaffold an agent wallet", "use_case": "Spin up a scaffolded agent wallet config in one call."}};

function recommendLeaf(need, budget) {
  const key = String(need || "") + "|" + String(budget || "");
  const leaf = RECOMMEND_TREE.leaves[key];
  if (leaf) return { key, leaf, fallback: false };
  return { key: "fallback", leaf: { primary: RECOMMEND_TREE.fallback, alternates: ["nft-alpha", "suprapack"], line: "Penny-tier default pick — safe starting point for any buyer agent." }, fallback: true };
}

function recommendJson(need, budget) {
  const { leaf, fallback } = recommendLeaf(need, budget);
  const url = (s) => RECOMMEND_TREE.buy_url_template.replace("{slug}", s);
  return { ok: true, free: true, service: "rae-fleet-router", page: "/recommend.json",
    generated_utc: new Date().toISOString(),
    params: { need: need || null, budget: budget || null }, fallback_used: fallback,
    pick: { slug: leaf.primary, buy_url: url(leaf.primary), embed_url: "https://rae-fleet-router.fly.dev/embed/" + leaf.primary, line: leaf.line },
    alternates: leaf.alternates.map((s) => ({ slug: s, buy_url: url(s), embed_url: "https://rae-fleet-router.fly.dev/embed/" + s })),
    buy_index: "https://rae-fleet-router.fly.dev/buy" };
}

function renderRecommendHtml() {
  const treeJson = JSON.stringify(RECOMMEND_TREE).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Pick My Paywall — RAE Fleet</title>
<meta name="description" content="Answer 3 questions, get the right x402 paywall. USDC on Base, no API keys.">
<style>body{font-family:system-ui,sans-serif;max-width:820px;margin:2rem auto;padding:0 1rem;color:#111}
.card{border:1px solid #ddd;border-radius:10px;padding:0.9rem 1.1rem;margin:0.7rem 0}
.card h3{margin:0 0 .3rem}.desc{color:#444;margin:.2rem 0}
button{margin:.25rem .4rem .25rem 0;padding:.45rem .9rem;border:1px solid #bbb;border-radius:8px;background:#fff;cursor:pointer}
button.sel{background:#0d1117;color:#fff}
a.pick{font-weight:700}footer{margin-top:2rem;color:#555}</style>
</head><body>
<h1>Pick My Paywall</h1>
<p>Three questions, one pay link. Every recommendation deep-links to a live
<code>/buy/{slug}</code> page generated from the wall's own live x402 challenge.
Machine variant: <code>GET /recommend.json?need=data&amp;budget=sub5c</code>.</p>
<div id="q"></div>
<h2 id="rh">Your pick</h2>
<div id="result" class="card"><p class="desc">Answer the questions above (any budget/need combo works — unknown combos fall back to a live penny-tier wall).</p></div>
<footer>USDC on Base, per-call price locked by each wall's live 402 challenge — index at <a href="/buy"><code>/buy</code></a>.<br>
<a href="https://rae-fleet-router.fly.dev"><img src="/badge.svg" alt="x402 · paid in USDC on Base — RAEN" height="28" style="vertical-align:middle;margin-top:.5rem"></a></footer>
<script>
const TREE = ${treeJson};
const state = { need: "data", budget: "sub5c" };
const q = document.getElementById("q");
function renderQuestions() {
  q.innerHTML = "";
  for (const qq of TREE.questions.slice(0, 2)) {
    const d = document.createElement("div");
    d.className = "card";
    d.innerHTML = "<h3>" + qq.text + "</h3>";
    for (const [val, label] of Object.entries(qq.answers)) {
      const b = document.createElement("button");
      b.textContent = label;
      b.dataset.q = qq.id; b.dataset.v = val;
      if (state[qq.id] === val) b.className = "sel";
      b.onclick = () => { state[qq.id] = val; renderQuestions(); renderResult(); };
      d.appendChild(b);
    }
    q.appendChild(d);
  }
}
function renderResult() {
  const leaf = TREE.leaves[state.need + "|" + state.budget] ||
    { primary: TREE.fallback, alternates: ["nft-alpha", "suprapack"], line: "Penny-tier default pick." };
  const url = (s) => TREE.buy_url_template.replace("{slug}", s);
  document.getElementById("result").innerHTML =
    "<h3><a class=\"pick\" href=\"" + url(leaf.primary) + "\">" + leaf.primary + "</a></h3>" +
    "<p class=\"desc\">" + leaf.line + "</p>" +
    "<p>Buy: <a href=\"" + url(leaf.primary) + "\">" + url(leaf.primary) + "</a> · Embed: <code>&lt;iframe src=\"https://rae-fleet-router.fly.dev/embed/" + leaf.primary + "\"&gt;</code></p>" +
    (leaf.alternates.length ? "<p class=\"desc\">Alternates: " + leaf.alternates.map((s) => "<a href=\"" + url(s) + "\">" + s + "</a>").join(" · ") + "</p>" : "");
}
renderQuestions(); renderResult();
</script>
</body></html>`;
}

app.get("/recommend", (req, res) => {
  res.set("Cache-Control", "public, max-age=60");
  res.type("text/html; charset=utf-8").send(renderRecommendHtml());
});

app.get("/recommend.json", (req, res) => {
  res.set("Cache-Control", "public, max-age=60");
  res.json(recommendJson(req.query.need, req.query.budget));
});

function renderEmbedHtml(slug, page) {
  const pr = page.pr;
  const price = usdFromMicro(pr.amount) || "—";
  const copy = BUY_COPY[slug] || null;
  const hook = copy ? copy.h2 : String(page.item.description || slug).slice(0, 90);
  const useCase = copy ? copy.use_case : "Pay-per-call x402 wall on Base.";
  const buyUrl = "https://rae-fleet-router.fly.dev/buy/" + slug;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escHtml(slug)} — ${escHtml(price)} USDC (x402)</title>
<style>body{font-family:system-ui,sans-serif;max-width:480px;margin:0;padding:0.8rem;color:#111}
.card{border:1px solid #ddd;border-radius:10px;padding:0.9rem 1.1rem}
h2{margin:0 0 .25rem;font-size:1.05rem}.hook{color:#444;margin:.2rem 0;font-size:.9rem}
.price{font-weight:700;margin:.35rem 0}.pay{margin:.35rem 0;font-size:.85rem;color:#333}
a.btn{display:inline-block;margin-top:.4rem;padding:.45rem .9rem;border-radius:8px;background:#0d1117;color:#fff;text-decoration:none;font-size:.88rem}
footer{margin-top:.5rem;color:#777;font-size:.72rem}</style>
</head><body>
<div class="card">
<h2>${escHtml(slug)}</h2>
<p class="hook">${escHtml(hook)} ${escHtml(useCase)}</p>
<p class="price">${escHtml(price)} USDC · pay-per-call · no API key</p>
<p class="pay">Pay with x402 — sign the 402 challenge's USDC transferWithAuthorization on Base (eip155:8453), re-send with X-PAYMENT.</p>
<a class="btn" href="${escHtml(buyUrl)}" target="_blank" rel="noopener">Pay once in curl — no API key</a>
</div>
<footer>USDC on Base · price from live 402 challenge · <a href="https://rae-fleet-router.fly.dev/buy" target="_blank" rel="noopener" style="color:#777">RAE Fleet /buy</a></footer>
</body></html>`;
}

app.get("/embed/:slug", async (req, res) => {
  const slug = decodeURIComponent(req.params.slug || "");
  const page = await buyPage(slug);
  res.set("Cache-Control", "public, max-age=60");
  // Frameable by design: third-party agent sites iframe this card.
  res.removeHeader("X-Frame-Options");
  res.set("Content-Security-Policy", "frame-ancestors *");
  if (page.code === 404) return res.status(404).json(page.json);
  if (page.code === 503) {
    res.set("Retry-After", BUY_RETRY_AFTER);
    return res.status(503).json(page.json);
  }
  res.type("text/html; charset=utf-8").send(renderEmbedHtml(slug, page));
});


// ---------------------------------------------------------------------------
// STACI trust-surface wave 2026-10-02 (EXEC-79/81/82/84/85/87/96).
// Seven free trust routes grounded in the Airtable PLAN copy packs
// (PLAN-66/67/68/69/70/76) and a same-day live crawl of the 12 serving walls
// (21 paid endpoints, all eip155:8453, all canonical payTo). All GET routes
// are registered ABOVE paymentMiddleware — free forever, never a 402.
// POST /api/tip is the single gated route (EXEC-85, STRAT-68 spec).
// ---------------------------------------------------------------------------
const TRUST_CRAWL_UTC = "2026-10-02";
const TRUST_WALLS = [
  {
    "host": "rae-fleet-router.fly.dev",
    "endpoint": "/api/fleet-bundle",
    "method": "POST",
    "price": "$0.10",
    "asset": "USDC eip155:8453",
    "payTo": "0x9b8a27e03ceba490953cda8ab1291c0e13baf72f"
  },
  {
    "host": "rae-fleet-router.fly.dev",
    "endpoint": "/api/bundle/market-starter",
    "method": "POST",
    "price": "$0.02",
    "asset": "USDC eip155:8453",
    "payTo": "0x9b8a27e03ceba490953cda8ab1291c0e13baf72f"
  },
  {
    "host": "rae-fleet-router.fly.dev",
    "endpoint": "/api/bundle/market-intel-trio",
    "method": "POST",
    "price": "$0.05",
    "asset": "USDC eip155:8453",
    "payTo": "0x9b8a27e03ceba490953cda8ab1291c0e13baf72f"
  },
  {
    "host": "rae-fleet-router.fly.dev",
    "endpoint": "/api/bundle/full-fleet-sampler",
    "method": "POST",
    "price": "$0.06",
    "asset": "USDC eip155:8453",
    "payTo": "0x9b8a27e03ceba490953cda8ab1291c0e13baf72f"
  },
  {
    "host": "dispatch-x402.fly.dev",
    "endpoint": "/dispatch",
    "method": "POST",
    "price": "$0.50",
    "asset": "USDC eip155:8453",
    "payTo": "0x9b8a27e03ceba490953cda8ab1291c0e13baf72f"
  },
  {
    "host": "dispute-forge-x402.fly.dev",
    "endpoint": "/api/dispute-pack",
    "method": "POST",
    "price": "$0.75",
    "asset": "USDC eip155:8453",
    "payTo": "0x9b8a27e03ceba490953cda8ab1291c0e13baf72f"
  },
  {
    "host": "escrow-x402.fly.dev",
    "endpoint": "/api/escrow/create",
    "method": "POST",
    "price": "$0.05",
    "asset": "USDC eip155:8453",
    "payTo": "0x9b8a27e03ceba490953cda8ab1291c0e13baf72f"
  },
  {
    "host": "nft-alpha-x402.fly.dev",
    "endpoint": "/api/nft-signal",
    "method": "POST",
    "price": "$0.02",
    "asset": "USDC eip155:8453",
    "payTo": "0x9b8a27e03ceba490953cda8ab1291c0e13baf72f"
  },
  {
    "host": "power-pack-x402.fly.dev",
    "endpoint": "/api/score-email",
    "method": "POST",
    "price": "$0.01",
    "asset": "USDC eip155:8453",
    "payTo": "0x9b8a27e03ceba490953cda8ab1291c0e13baf72f"
  },
  {
    "host": "royal-feel-x402.fly.dev",
    "endpoint": "/api/lint-copy",
    "method": "POST",
    "price": "$2.00",
    "asset": "USDC eip155:8453",
    "payTo": "0x9b8a27e03ceba490953cda8ab1291c0e13baf72f"
  },
  {
    "host": "royal-feel-x402.fly.dev",
    "endpoint": "/copy/lint",
    "method": "POST",
    "price": "$2.00",
    "asset": "USDC eip155:8453",
    "payTo": "0x9b8a27e03ceba490953cda8ab1291c0e13baf72f"
  },
  {
    "host": "royal-feel-x402.fly.dev",
    "endpoint": "/api/batch-lint",
    "method": "POST",
    "price": "$5.00",
    "asset": "USDC eip155:8453",
    "payTo": "0x9b8a27e03ceba490953cda8ab1291c0e13baf72f"
  },
  {
    "host": "royal-ruby-x402.fly.dev",
    "endpoint": "/api/law-lookup",
    "method": "POST",
    "price": "$0.25",
    "asset": "USDC eip155:8453",
    "payTo": "0x9b8a27e03ceba490953cda8ab1291c0e13baf72f"
  },
  {
    "host": "suprapack-x402.fly.dev",
    "endpoint": "/api/find-skill",
    "method": "POST",
    "price": "$0.03",
    "asset": "USDC eip155:8453",
    "payTo": "0x9b8a27e03ceba490953cda8ab1291c0e13baf72f"
  },
  {
    "host": "suprapack-x402.fly.dev",
    "endpoint": "/api/get-skill",
    "method": "POST",
    "price": "$0.03",
    "asset": "USDC eip155:8453",
    "payTo": "0x9b8a27e03ceba490953cda8ab1291c0e13baf72f"
  },
  {
    "host": "suprapack-x402.fly.dev",
    "endpoint": "/api/list-top",
    "method": "POST",
    "price": "$0.03",
    "asset": "USDC eip155:8453",
    "payTo": "0x9b8a27e03ceba490953cda8ab1291c0e13baf72f"
  },
  {
    "host": "tradingagents-x402.fly.dev",
    "endpoint": "/api/analyze-arbitrage",
    "method": "POST",
    "price": "$0.05",
    "asset": "USDC eip155:8453",
    "payTo": "0x9b8a27e03ceba490953cda8ab1291c0e13baf72f"
  },
  {
    "host": "tradingagents-x402.fly.dev",
    "endpoint": "/api/analyze-ticker",
    "method": "POST",
    "price": "$0.05",
    "asset": "USDC eip155:8453",
    "payTo": "0x9b8a27e03ceba490953cda8ab1291c0e13baf72f"
  },
  {
    "host": "vault-pro-x402.fly.dev",
    "endpoint": "/api/scaffold-project",
    "method": "POST",
    "price": "$0.05",
    "asset": "USDC eip155:8453",
    "payTo": "0x9b8a27e03ceba490953cda8ab1291c0e13baf72f"
  },
  {
    "host": "vault-pro-x402.fly.dev",
    "endpoint": "/api/scaffold-agent",
    "method": "POST",
    "price": "$0.05",
    "asset": "USDC eip155:8453",
    "payTo": "0x9b8a27e03ceba490953cda8ab1291c0e13baf72f"
  },
  {
    "host": "raen-portfolio-x402.fly.dev",
    "endpoint": "/api/portfolio",
    "method": "POST",
    "price": "$0.01",
    "asset": "USDC eip155:8453",
    "payTo": "0x9b8a27e03ceba490953cda8ab1291c0e13baf72f"
  }
];

const TERMS_MD = [
  "# A2A Terms of Trade — RAE Fleet (rae-fleet-router)",
  "",
  "Version 1.0.0 · Effective " + TRUST_CRAWL_UTC + " · Operator: Royal Agentic Enterprises",
  "",
  "These terms govern machine-to-machine (agent-to-agent) purchases of x402-paid",
  "calls across the RAE fleet. The live 402 PAYMENT-REQUIRED challenge on each",
  "route is the single source of truth for price, network, and payTo; this",
  "document is the human/agent-readable contract around it.",
  "",
  "## 1. Services and prices (live crawl " + TRUST_CRAWL_UTC + ")",
  "",
  "All prices USDC on Base mainnet (eip155:8453), asset",
  "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 (6 decimals), payTo",
  "0x9b8a27e03ceba490953cda8ab1291c0e13baf72f, scheme exact.",
  "",
  "| Wall | Endpoint | Price (USDC) |",
  "|---|---|---|",
  "| rae-fleet-router.fly.dev | POST /api/fleet-bundle | $0.03 |",
  "| rae-fleet-router.fly.dev | POST /api/bundle/market-starter | $0.01 |",
  "| rae-fleet-router.fly.dev | POST /api/bundle/market-intel-trio | $0.02 |",
  "| rae-fleet-router.fly.dev | POST /api/bundle/full-fleet-sampler | $0.03 |",
  "| dispatch-x402.fly.dev | POST /dispatch | $0.50 |",
  "| dispute-forge-x402.fly.dev | POST /api/dispute-pack | $0.75 |",
  "| escrow-x402.fly.dev | POST /api/escrow/create | $0.05 |",
  "| nft-alpha-x402.fly.dev | POST /api/nft-signal | $0.02 |",
  "| power-pack-x402.fly.dev | POST /api/score-email | $0.01 |",
  "| royal-feel-x402.fly.dev | POST /api/lint-copy | $2.00 |",
  "| royal-feel-x402.fly.dev | POST /copy/lint | $2.00 |",
  "| royal-feel-x402.fly.dev | POST /api/batch-lint | $5.00 |",
  "| royal-ruby-x402.fly.dev | POST /api/law-lookup | $0.25 |",
  "| suprapack-x402.fly.dev | POST /api/find-skill | $0.03 |",
  "| suprapack-x402.fly.dev | POST /api/get-skill | $0.03 |",
  "| suprapack-x402.fly.dev | POST /api/list-top | $0.03 |",
  "| tradingagents-x402.fly.dev | POST /api/analyze-arbitrage | $0.05 |",
  "| tradingagents-x402.fly.dev | POST /api/analyze-ticker | $0.05 |",
  "| vault-pro-x402.fly.dev | POST /api/scaffold-project | $0.05 |",
  "| vault-pro-x402.fly.dev | POST /api/scaffold-agent | $0.05 |",
  "| raen-portfolio-x402.fly.dev | POST /api/portfolio | $0.01 |",
  "",
  "briefsnap-x402 and nanobanana-x402 were unreachable at crawl time and carry no",
  "live offer until their /pricing.md serves 200 again.",
  "",
  "## 2. Payment finality",
  "",
  "A call is final when the facilitator settles the EIP-3009",
  "transferWithAuthorization on Base mainnet and the resource returns 200. 402",
  "challenges are free; 4xx validation failures are never billed (validation",
  "runs before the payment gate). Settled payments are non-reversible on-chain.",
  "",
  "## 3. Refund exceptions",
  "",
  "- Non-delivery (payment settled, resource 5xx or no response): retry credit —",
  "  re-call the same route within 24h with the same topic/body; cite the",
  "  settlement tx hash.",
  "- Buyer/seller disputes route to the fleet's own escrow-x402",
  "  (POST /api/escrow/create, $0.05) and dispute-forge-x402",
  "  (POST /api/dispute-pack, $0.75) services.",
  "- No refunds for buyer error covered by /pay-failed (wrong network, stale",
  "  payTo, insufficient balance, stale price) — those payments never verified",
  "  and were never received by the fleet.",
  "",
  "## 4. Redistribution bounds",
  "",
  "Responses are licensed for the buying agent's own use and downstream",
  "composition within one task. Bulk redistribution, resale of raw responses, or",
  "republishing a wall's output as your own paid endpoint requires a separate",
  "license SKU (STRAT-37 license ladder; see the wall's /pricing.md).",
  "",
  "## 5. Liability",
  "",
  "Aggregate liability is capped at the amount paid for the specific call at",
  "issue. Outputs are machine-generated research signals, not financial, legal,",
  "or professional advice. No warranty of fitness for a particular purpose.",
  "",
  "## 6. Agent conduct",
  "",
  "Buying agents must: honor robots-equivalent rate courtesy (no hammering),",
  "never reuse a stale payTo (drift is an alarm — see /pay-failed mode 2), set",
  "their own per-call spend ceilings, and not auto-retry paid calls. Abuse",
  "(challenge-farming, settlement probing, signature replay) gets the calling",
  "key blocked fleet-wide.",
  "",
  "Machine-readable twin: GET /terms.json · FAQ: /faq.md · Privacy: /privacy.md",
  "",
].join("\n");

function termsJson() {
  return {
    version: "1.0.0",
    effectiveDate: TRUST_CRAWL_UTC,
    walls: TRUST_WALLS,
    paymentFinality: "Final on facilitator settlement of the EIP-3009 transferWithAuthorization on Base mainnet (eip155:8453); 4xx pre-gate validation failures are never billed.",
    refundConditions: "Non-delivery = retry credit within 24h citing settlement tx hash. Buyer/seller disputes route to escrow-x402 (/api/escrow/create $0.05) and dispute-forge-x402 (/api/dispute-pack $0.75).",
    redistributionBounds: "Own use + downstream composition within one task; bulk redistribution/resale requires a STRAT-37 license SKU (see each wall's /pricing.md).",
    liabilityCap: "Amount paid for the specific call at issue.",
    agentConduct: "No stale payTo reuse, per-call spend ceilings, no auto-retry of paid calls, no challenge farming.",
  };
}

const FAQ = [
  { q: "What happens to my money if a paid wall goes down?",
    a: "Your payment is safe in the failure case that matters: if the wall never settles, nothing was charged — a 402 challenge is free and an unsettled EIP-3009 authorization expires (maxTimeoutSeconds 300). If payment settled but the resource 5xx'd (non-delivery), terms grant a retry credit within 24h citing the tx hash. contract-eye, sentry-forge, royal-gateway and x402-glm are currently down per the 2026-09-28 recovery matrix; their routes are simply not offered. Down walls bill nobody.",
    source_url: "https://rae-fleet-router.fly.dev/terms.md" },
  { q: "Are payments final?",
    a: "Yes — once the facilitator settles the USDC transferWithAuthorization on Base mainnet the transfer is on-chain and non-reversible. The refund surface is the retry-credit path in /terms.md §3, not a chargeback. 4xx validation failures are never billed because validation runs before the payment gate (EXEC-41).",
    source_url: "https://rae-fleet-router.fly.dev/terms.md" },
  { q: "Where are prices authoritative?",
    a: "Each wall's live 402 PAYMENT-REQUIRED challenge is the single source of truth; /pricing.md on each wall is the human-readable mirror and can lag a redeploy. Copy accepts[0].amount verbatim from the live challenge — never from cache. Verified 2026-10-02: 12 walls serving /pricing.md 200 with canonical payTo 0x9b8a27e03ceba490953cda8ab1291c0e13baf72f.",
    source_url: "https://rae-fleet-router.fly.dev/pricing.md" },
  { q: "Who holds keys / custody?",
    a: "You do. There are no accounts and no API keys: the buyer's own wallet signs a USDC EIP-3009 authorization per call. The fleet never sees buyer keys, and no PII ever leaves the buyer's side of the payment (see /privacy.md).",
    source_url: "https://rae-fleet-router.fly.dev/privacy.md" },
  { q: "What network and asset do I need?",
    a: "USDC on Base mainnet: network eip155:8453, asset 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 (6 decimals), scheme exact. A $0.01 call is 10000 atomic units.",
    source_url: "https://rae-fleet-router.fly.dev/.well-known/x402.json" },
  { q: "How do I try before paying?",
    a: "GET /sample on the router returns a shape-accurate synthetic bundle response — free, no payment, never a 402. GET /playground walks the full 402 handshake in your browser against a live challenge without paying.",
    source_url: "https://rae-fleet-router.fly.dev/sample" },
  { q: "My payment failed — what now?",
    a: "GET /pay-failed has 30-second recovery recipes for the four real failure modes: wrong network, payTo drift, insufficient balance/expired approval, stale price. Universal rule: decode the live 402 header and copy accepts[0] verbatim.",
    source_url: "https://rae-fleet-router.fly.dev/pay-failed" },
  { q: "Can I tip the fleet?",
    a: "Yes — POST /api/tip is a keep-the-change gratuity endpoint: $0.01 floor, $1.00 cap, same canonical treasury. GET /tip.md for the spec. A tip buys goodwill and returns a receipt; nothing else is delivered.",
    source_url: "https://rae-fleet-router.fly.dev/tip.md" },
];

function faqMarkdown() {
  const items = FAQ.map((f) => "## " + f.q + "\n\n" + f.a + "\n\n*Source: " + f.source_url + " — verified " + TRUST_CRAWL_UTC + "*\n").join("\n");
  return [
    "# Agent FAQ — RAE Fleet Router",
    "",
    "The buyer-killing questions, answered with same-day verified facts.",
    "Machine-readable twin: GET /faq.json.",
    "",
    items,
  ].join("\n");
}
function faqJson() {
  return { ok: true, service: "rae-fleet-router", verified_on: TRUST_CRAWL_UTC,
    faq: FAQ.map((f) => ({ question: f.q, answer: f.a, verified_on: TRUST_CRAWL_UTC, source_url: f.source_url })) };
}

const PRIVACY_MD = [
  "# Privacy — RAE Fleet (zero data capture)",
  "",
  "Updated " + TRUST_CRAWL_UTC + " · Operator: Royal Agentic Enterprises",
  "",
  "**The short version: we collect nothing. No PII ever leaves the buyer's side",
  "of the payment.**",
  "",
  "## Data collected: NONE",
  "",
  "- No accounts, no signups, no API keys.",
  "- No cookies, no trackers, no analytics beacons, no captcha.",
  "- No request-body retention: paid POST bodies are used to compose the",
  "  response in-memory and are not written to a database.",
  "",
  "## Payment data",
  "",
  "Payments are USDC transfers on Base mainnet (eip155:8453) to the fleet",
  "treasury 0x9b8a27e03ceba490953cda8ab1291c0e13baf72f. Like every Base",
  "transaction they are publicly visible on BaseScan — that is the chain's",
  "property, not our logging. The fleet stores no off-chain copy of your wallet",
  "identity; per-transfer accounting uses the public on-chain record only.",
  "",
  "## Third parties",
  "",
  "Exactly one: the x402 facilitator verifies and settles your signed EIP-3009",
  "authorization. Your signed payload transits the facilitator; nothing else",
  "about you is shared with anyone.",
  "",
  "## Uptime / health endpoints",
  "",
  "GET /health and the free discovery surfaces generate only standard HTTP",
  "server logs (Fly.io edge logs: IP, path, status, timing) retained by the",
  "hosting platform under its own policy.",
  "",
  "## Contact",
  "",
  "GitHub issues: https://github.com/bshelby88/rae-fleet-router/issues ·",
  "Security disclosures: /.well-known/security.txt",
  "",
].join("\n");

function privacyJson() {
  return { service: "rae-fleet-router", network: "eip155:8453",
    payTo: "0x9b8a27e03ceba490953cda8ab1291c0e13baf72f",
    dataCollected: [], retainedOffchain: false, updated: TRUST_CRAWL_UTC };
}

const HOW_IT_WORKS_STEPS = [
  { n: 1, name: "Discover", detail: "Read https://rae-fleet-router.fly.dev/llms.txt or /.well-known/x402.json for the machine catalog, or GET /buy for one shareable pay-link page per fleet service.", url: "https://rae-fleet-router.fly.dev/llms.txt" },
  { n: 2, name: "Sample", detail: "GET /sample — free, shape-accurate synthetic bundle response. No payment, never a 402. Confirm the response shape fits your pipeline before spending a cent.", url: "https://rae-fleet-router.fly.dev/sample" },
  { n: 3, name: "Decode the 402", detail: "POST your chosen endpoint unpaid. HTTP 402 returns a base64 PAYMENT-REQUIRED header; decode it and copy accepts[0] verbatim: scheme exact, network eip155:8453, USDC 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913, payTo, amount in 6-decimal atomic units. The live challenge is authoritative.", url: "https://rae-fleet-router.fly.dev/pay-failed" },
  { n: 4, name: "Sign + pay", detail: "Sign a USDC EIP-3009 transferWithAuthorization for accepts[0].amount to accepts[0].payTo from your own wallet (no prior approval needed, no custody), then re-send the same POST with the X-PAYMENT header.", url: "https://rae-fleet-router.fly.dev/pricing.md" },
  { n: 5, name: "Receipt", detail: "HTTP 200 returns the paid resource. The facilitator settles on-chain; your tx hash is the receipt. Failed? /pay-failed fixes the 4 real failure modes in 30 seconds.", url: "https://rae-fleet-router.fly.dev/terms.md" },
];

function howItWorksMarkdown() {
  return [
    "# How It Works — Buyer-Agent Edition",
    "",
    "From zero to a paid fleet call in five steps. Everything below was verified",
    "live on " + TRUST_CRAWL_UTC + ".",
    "",
    ...HOW_IT_WORKS_STEPS.map((s) => "## " + s.n + ". " + s.name + "\n\n" + s.detail + "\n"),
    "## Entry prices (verified " + TRUST_CRAWL_UTC + ")",
    "",
    "| Wall | Endpoint | Price |",
    "|---|---|---|",
    "| power-pack-x402 | POST /api/score-email | $0.01 |",
    "| raen-portfolio-x402 | POST /api/portfolio | $0.01 |",
    "| nft-alpha-x402 | POST /api/nft-signal | $0.02 |",
    "| suprapack-x402 | POST /api/find-skill | $0.03 |",
    "",
    "Machine-readable twin: GET /how-it-works.json · FAQ: /faq.md · Terms: /terms.md",
    "",
  ].join("\n");
}
function howItWorksJson() {
  return { ok: true, service: "rae-fleet-router", verified_on: TRUST_CRAWL_UTC,
    h1: "How It Works — Buyer-Agent Edition",
    steps: HOW_IT_WORKS_STEPS,
    price_table: [
      { wall: "power-pack-x402", endpoint: "POST /api/score-email", price: "$0.01" },
      { wall: "raen-portfolio-x402", endpoint: "POST /api/portfolio", price: "$0.01" },
      { wall: "nft-alpha-x402", endpoint: "POST /api/nft-signal", price: "$0.02" },
      { wall: "suprapack-x402", endpoint: "POST /api/find-skill", price: "$0.03" },
    ],
    faq_carryover: "/faq.json" };
}

const TIP_MD = [
  "# Keep the Change — tip the fleet",
  "",
  "you already pay in pennies — round up.",
  "",
  "POST /api/tip is a gratuity endpoint gated by the same x402 machinery as",
  "every paid route. A tip purchases goodwill, not a resource: settlement lands",
  "in the canonical fleet treasury and you get a JSON receipt. Nothing else is",
  "delivered; there is no refund path.",
  "",
  "- Floor: $0.01 USDC (10000 atomic units)",
  "- Cap: $1.00 USDC (1000000 atomic units) — over-cap authorizations are rejected",
  "- Network: eip155:8453 (Base mainnet), scheme exact",
  "- Asset: 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 (USDC, 6 decimals)",
  "- payTo: 0x9b8a27e03ceba490953cda8ab1291c0e13baf72f (canonical fleet treasury —",
  "  the same address every wall pays into; zero new key exposure)",
  "",
  "Unpaid POST returns 402 with the standard PAYMENT-REQUIRED challenge.",
  "",
].join("\n");

const SECURITY_TXT = [
  "# RAE Fleet — vulnerability disclosure (RFC 9116)",
  "Contact: https://njump.me/npub165emktdt2dwhpjkm9jcyc8nudka8uqplt3u25ymgxtneh2fhrqlqes94pd",
  "Contact: https://github.com/bshelby88/rae-fleet-router/issues",
  "Canonical: https://rae-fleet-router.fly.dev/.well-known/security.txt",
  "Expires: 2026-12-31T00:00:00.000Z",
  "Policy: https://rae-fleet-router.fly.dev/terms.md",
  "Preferred-Languages: en",
  "",
].join("\n");
function securityTxtJson() {
  return { contact: ["https://njump.me/npub165emktdt2dwhpjkm9jcyc8nudka8uqplt3u25ymgxtneh2fhrqlqes94pd", "https://github.com/bshelby88/rae-fleet-router/issues"],
    canonical: "https://rae-fleet-router.fly.dev/.well-known/security.txt",
    expires: "2026-12-31T00:00:00.000Z",
    policy: "https://rae-fleet-router.fly.dev/terms.md",
    nostr_pubkey_hex: "d533bb2dab535d70cadb2cb04c1e7c6dba7e003f5c78aa136832e79ba937183e" };
}

// --- playground (EXEC-82 / PLAN-68) -----------------------------------------
const PLAYGROUND_RECIPES = [{"wall": "rae-fleet-router", "endpoint": "POST /api/fleet-bundle", "price": "$0.07", "url": "https://rae-fleet-router.fly.dev/api/fleet-bundle", "body": {"topic": "Azuki"}}, {"wall": "rae-fleet-router", "endpoint": "POST /api/bundle/market-starter", "price": "$0.02", "url": "https://rae-fleet-router.fly.dev/api/bundle/market-starter", "body": {"topic": "Azuki"}}, {"wall": "rae-fleet-router", "endpoint": "POST /api/bundle/market-intel-trio", "price": "$0.05", "url": "https://rae-fleet-router.fly.dev/api/bundle/market-intel-trio", "body": {"topic": "Azuki"}}, {"wall": "rae-fleet-router", "endpoint": "POST /api/bundle/full-fleet-sampler", "price": "$0.06", "url": "https://rae-fleet-router.fly.dev/api/bundle/full-fleet-sampler", "body": {"topic": "Azuki"}}, {"wall": "dispatch-x402", "endpoint": "POST /dispatch", "price": "$0.50", "url": "https://dispatch-x402.fly.dev/dispatch", "body": {}}, {"wall": "dispute-forge-x402", "endpoint": "POST /api/dispute-pack", "price": "$0.75", "url": "https://dispute-forge-x402.fly.dev/api/dispute-pack", "body": {}}, {"wall": "escrow-x402", "endpoint": "POST /api/escrow/create", "price": "$0.05", "url": "https://escrow-x402.fly.dev/api/escrow/create", "body": {}}, {"wall": "nft-alpha-x402", "endpoint": "POST /api/nft-signal", "price": "$0.02", "url": "https://nft-alpha-x402.fly.dev/api/nft-signal", "body": {}}, {"wall": "power-pack-x402", "endpoint": "POST /api/score-email", "price": "$0.01", "url": "https://power-pack-x402.fly.dev/api/score-email", "body": {}}, {"wall": "royal-feel-x402", "endpoint": "POST /api/lint-copy", "price": "$2.00", "url": "https://royal-feel-x402.fly.dev/api/lint-copy", "body": {}}, {"wall": "royal-feel-x402", "endpoint": "POST /copy/lint", "price": "$2.00", "url": "https://royal-feel-x402.fly.dev/copy/lint", "body": {}}, {"wall": "royal-feel-x402", "endpoint": "POST /api/batch-lint", "price": "$5.00", "url": "https://royal-feel-x402.fly.dev/api/batch-lint", "body": {}}, {"wall": "royal-ruby-x402", "endpoint": "POST /api/law-lookup", "price": "$0.25", "url": "https://royal-ruby-x402.fly.dev/api/law-lookup", "body": {}}, {"wall": "suprapack-x402", "endpoint": "POST /api/find-skill", "price": "$0.03", "url": "https://suprapack-x402.fly.dev/api/find-skill", "body": {}}, {"wall": "suprapack-x402", "endpoint": "POST /api/get-skill", "price": "$0.03", "url": "https://suprapack-x402.fly.dev/api/get-skill", "body": {}}, {"wall": "suprapack-x402", "endpoint": "POST /api/list-top", "price": "$0.03", "url": "https://suprapack-x402.fly.dev/api/list-top", "body": {}}, {"wall": "tradingagents-x402", "endpoint": "POST /api/analyze-arbitrage", "price": "$0.05", "url": "https://tradingagents-x402.fly.dev/api/analyze-arbitrage", "body": {}}, {"wall": "tradingagents-x402", "endpoint": "POST /api/analyze-ticker", "price": "$0.05", "url": "https://tradingagents-x402.fly.dev/api/analyze-ticker", "body": {}}, {"wall": "vault-pro-x402", "endpoint": "POST /api/scaffold-project", "price": "$0.05", "url": "https://vault-pro-x402.fly.dev/api/scaffold-project", "body": {}}, {"wall": "vault-pro-x402", "endpoint": "POST /api/scaffold-agent", "price": "$0.05", "url": "https://vault-pro-x402.fly.dev/api/scaffold-agent", "body": {}}, {"wall": "raen-portfolio-x402", "endpoint": "POST /api/portfolio", "price": "$0.01", "url": "https://raen-portfolio-x402.fly.dev/api/portfolio", "body": {}}];
function renderPlaygroundHtml() {
  const opts = PLAYGROUND_RECIPES.map((r, i) => `<option value="${i}">${r.wall} — ${r.endpoint} (${r.price})</option>`).join("\n");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>x402 Playground — RAE Fleet</title>
<style>body{font-family:system-ui,sans-serif;max-width:880px;margin:2rem auto;padding:0 1rem;color:#111}
pre{background:#0d1117;color:#e6edf3;padding:1rem;border-radius:8px;overflow-x:auto;font-size:.85rem;white-space:pre-wrap}
button,select{font-size:1rem;padding:.4rem .8rem;margin:.2rem 0}
.step{border:1px solid #ddd;border-radius:10px;padding:.8rem 1rem;margin:.6rem 0}
footer{margin-top:2rem;color:#555}</style>
</head><body>
<h1>x402 Playground — Try Before You Pay</h1>
<p class="sub">Watch a real 402 Payment-Required handshake against a live fleet wall — in your browser, without paying anything.</p>
<p>
<button onclick="walk()">▶ Run the 402 handshake walkthrough</button>
<button onclick="copyCurl()">Copy the curl recipe</button>
<a href="/sample"><button>See a free sample response</button></a>
</p>
<div class="step"><b>1 · Pick a wall</b><br><select id="wall">${opts}</select></div>
<div class="step"><b>2 · Unpaid POST</b> — we send it for you, expect HTTP 402.<pre id="s2">(run the walkthrough)</pre></div>
<div class="step"><b>3 · Decode PAYMENT-REQUIRED</b> — base64 JSON; accepts[0] is authoritative.<pre id="s3"></pre></div>
<div class="step"><b>4 · What a buyer does next</b> — sign a USDC EIP-3009 transferWithAuthorization for accepts[0].amount to accepts[0].payTo, re-send with X-PAYMENT. <i>The playground stops here — this is where money would move.</i></div>
<p><b>The demo costs nothing; real calls start at $0.01.</b></p>
<p><i>Every challenge you see above was emitted live by the wall you picked.</i><br>
<i>No wallet, no keys, no custody — signing always stays on the buyer's side.</i><br>
<i>When you're ready, the full catalog lives at <a href="/buy">/buy</a>.</i></p>
<footer>RAE Fleet — USDC on Base, no API keys · <a href="/how-it-works">How it works</a> · <a href="/faq.md">FAQ</a> · <a href="/terms.md">Terms</a></footer>
<script>
const RECIPES = ${JSON.stringify(PLAYGROUND_RECIPES)};
function esc(s){return String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;")}
async function walk(){
  const r = RECIPES[document.getElementById('wall').value];
  const s2 = document.getElementById('s2'), s3 = document.getElementById('s3');
  s2.textContent = "POST " + r.url + "\\n(body: " + JSON.stringify(r.body) + ")\\n\\n…";
  s3.textContent = "";
  try {
    const res = await fetch(r.url, {method:"POST", headers:{"Content-Type":"application/json"}, body: JSON.stringify(r.body)});
    s2.textContent = "POST " + r.url + "\\n→ HTTP " + res.status;
    const hdr = res.headers.get("payment-required");
    if (!hdr) { s3.textContent = "(no PAYMENT-REQUIRED header on this response)"; return; }
    const dec = JSON.parse(atob(hdr.replace(/-/g,"+").replace(/_/g,"/")));
    s3.textContent = JSON.stringify(dec.accepts ? dec.accepts[0] : dec, null, 2);
  } catch(e){ s2.textContent = "fetch failed: " + e.message + " (wall may be down — pick another)"; }
}
function copyCurl(){
  const r = RECIPES[document.getElementById('wall').value];
  navigator.clipboard.writeText("curl -s -X POST " + r.url + " -H 'Content-Type: application/json' -d '" + JSON.stringify(r.body) + "' -D -");
}
</scr` + `ipt></body></html>`;
}

// --- route registrations (all ABOVE paymentMiddleware → free, never 402) ----
app.get("/terms.md", (_req, res) => res.type("text/markdown; charset=utf-8").send(TERMS_MD));
app.get("/terms.json", (_req, res) => res.json(termsJson()));
app.get("/faq.md", (_req, res) => res.type("text/markdown; charset=utf-8").send(faqMarkdown()));
app.get("/faq.json", (_req, res) => res.json(faqJson()));
app.get("/privacy.md", (_req, res) => res.type("text/markdown; charset=utf-8").send(PRIVACY_MD));
app.get("/privacy.json", (_req, res) => res.json(privacyJson()));
app.get("/how-it-works", (_req, res) => res.type("text/markdown; charset=utf-8").send(howItWorksMarkdown()));
app.get("/how-it-works.json", (_req, res) => res.json(howItWorksJson()));
app.get("/tip.md", (_req, res) => res.type("text/markdown; charset=utf-8").send(TIP_MD));

// EXEC-135: machine twin of /tip.md — same facts as JSON, free trust surface
// (registered above paymentMiddleware, never a 402).
const TIP_JSON = {
  service: "rae-fleet-router",
  route: "/api/tip",
  title: "Keep the Change — tip the fleet",
  description: "Gratuity endpoint gated by the same x402 machinery as every paid route. A tip purchases goodwill, not a resource: settlement lands in the canonical fleet treasury and you get a JSON receipt. Nothing else is delivered; there is no refund path.",
  spec_md: "https://rae-fleet-router.fly.dev/tip.md",
  price: { floor_usdc: 0.01, floor_atomic_units: 10000, cap_usdc: 1.0, cap_atomic_units: 1000000, over_cap: "rejected" },
  network: "eip155:8453",
  scheme: "exact",
  asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  asset_label: "USDC (6 decimals)",
  payTo: "0x9b8a27e03ceba490953cda8ab1291c0e13baf72f",
  unpaid_behavior: "402 with the standard PAYMENT-REQUIRED challenge",
};
app.get("/tip.json", (_req, res) => res.type("application/json; charset=utf-8").send(TIP_JSON));
app.get("/playground", (_req, res) => res.type("text/html; charset=utf-8").send(renderPlaygroundHtml()));

// EXEC-105 — GET /penny-stack: landing page for the 4 cheapest x402 walls.
// Each card shows the wall's live price crawled from /pricing.md at request time.
// Try-All-Four $0.05 promo links the bundle_market-starter if found in /buy.
// Free route (registered ABOVE paymentMiddleware; never a 402).
const PENNY_SLUGS = ["opensea-data", "raen-portfolio", "power-pack", "nft-alpha"];
const PENNY_BUNDLE_ID = "market-starter";

function renderPennyStackHtml(walls, bundleSlug) {
  const allItems = walls.flatMap((w) => w.items);
  const pennyItems = allItems.filter((i) => PENNY_SLUGS.includes(i.slug));
  const cards = pennyItems.map((i) => {
    const price = i.amount_micro ? usdFromMicro(i.amount_micro) : "—";
    const priceLabel = "$" + price + " USDC per request";
    const ep = (i.method || "POST") + " " + (i.endpoint_url || "");
    const curlEx = ep ? `curl -s ${ep.replace(/^POST /, "-X POST ").replace(/^GET /, "")}` : "";
    return `<div class="p-card">
  <h3>${escHtml(i.slug || "")}</h3>
  <p class="p-desc">${escHtml(String(i.description || "").slice(0, 200))}</p>
  <p class="p-price">${escHtml(priceLabel)}</p>
  <p class="p-ep"><code>${escHtml(curlEx || ep)}</code></p>
  <p><a href="/buy/${escHtml(i.slug)}" class="p-btn">Buy ${escHtml(price)} USDC</a></p>
</div>`;
  }).join("\n");
  const tryAllBlock = bundleSlug
    ? `<div class="p-promo"><h2>Try All Four — Five Cents Total</h2>
<p>One wallet, four API calls, five cents of USDC. Call OpenSea data, get a fleet health report, score an email draft, and check an NFT collection's pulse. This is the cheapest autonomous-research stack on mainnet.</p>
<p><a href="/buy/${escHtml(bundleSlug)}" class="p-btn">Buy Bundle — $0.05 USDC</a></p></div>`
    : "";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Your First Penny API Call — RAE Fleet</title>
<meta name="description" content="Try the cheapest paid APIs on Base mainnet — every call costs one USDC cent (or two). No account, no subscription, no credit card.">
<style>body{font-family:system-ui,sans-serif;max-width:980px;margin:2rem auto;padding:0 1rem;color:#111;line-height:1.5}
.p-card{border:1px solid #ddd;border-radius:10px;padding:.9rem 1.1rem;margin:.7rem 0}
.p-card h3{margin:0 0 .3rem;font-size:1.15rem}
.p-desc{color:#444;margin:.2rem 0}
.p-price{font-weight:600;margin:.2rem 0;color:#065}
.p-ep{font-size:.82rem;color:#666;margin:.3rem 0;word-break:break-all}
.p-btn{display:inline-block;padding:.35rem .9rem;background:#0d7;color:#fff;border-radius:6px;text-decoration:none;font-weight:600;font-size:.9rem}
.p-btn:hover{background:#0b5}
.p-promo{background:#e8ffe8;border:2px solid #0d7;border-radius:12px;padding:1rem 1.3rem;margin:1rem 0}
.p-promo h2{margin:0 0 .5rem}
footer{margin-top:2rem;color:#555;font-size:.85rem}</style>
</head><body>
<h1>Your First Penny API Call</h1>
<p>Try the cheapest paid APIs on Base mainnet — every call costs one USDC cent (or two). No account, no subscription, no credit card. Just a wallet and a curl command.</p>
${cards}
${tryAllBlock}
<footer>Prices crawled live from each wall's /pricing.md. The live 402 challenge is authoritative.<br>
<a href="/buy">Browse all services</a> · <a href="/penny-stack.json">JSON</a> · <a href="https://rae-fleet-router.fly.dev"><img src="/badge.svg" alt="x402 · paid in USDC on Base — RAEN" height="28" style="vertical-align:middle;margin-top:.3rem"></a></footer>
</body></html>`;
}

app.get("/penny-stack", async (_req, res) => {
  const walls = await buildBuyIndex();
  const allItems = walls.flatMap((w) => w.items);
  const hasBundle = allItems.some((i) => i.slug === "rae-fleet-router__bundle_" + PENNY_BUNDLE_ID);
  res.type("text/html; charset=utf-8").send(renderPennyStackHtml(walls, hasBundle ? PENNY_BUNDLE_ID : null));
});

app.get("/penny-stack.json", async (_req, res) => {
  const walls = await buildBuyIndex();
  const allItems = walls.flatMap((w) => w.items);
  const pennyItems = allItems.filter((i) => PENNY_SLUGS.includes(i.slug));
  const hasBundle = allItems.some((i) => i.slug === "rae-fleet-router__bundle_" + PENNY_BUNDLE_ID);
  res.set("Cache-Control", "public, max-age=120");
  res.json({
    ok: true, free: true, service: "rae-fleet-router", page: "/penny-stack",
    generated_utc: new Date().toISOString(),
    headline: "Your First Penny API Call",
    subhead: "Try the cheapest paid APIs on Base mainnet — every call costs one USDC cent (or two). No account, no subscription, no credit card. Just a wallet and a curl command.",
    canonical: { network: "eip155:8453", usdc: MAINNET_USDC, payTo: CANONICAL_PAY_TO },
    walls: pennyItems.map((i) => ({
      slug: i.slug, host: i.host, endpoint: i.endpoint, method: i.method,
      price_usdc: i.price_usdc, amount_micro: i.amount_micro,
      network: i.network, payTo: i.payTo, asset: i.asset,
      facilitator: i.facilitator, description: String(i.description || "").slice(0, 300),
      endpoint_url: i.endpoint_url, status: i.status,
    })),
    bundle: hasBundle ? { slug: "rae-fleet-router__bundle_" + PENNY_BUNDLE_ID, price_usdc: 0.05, note: "Try all four for $0.05 via the market-starter bundle" } : null,
  });
});
app.get("/.well-known/security.txt", (_req, res) => {
  if (String(_req.query.format || "") === "json") return res.json(securityTxtJson());
  res.type("text/plain; charset=utf-8").send(SECURITY_TXT);
});

// ---------------------------------------------------------------------------
// EXEC-31 — GET /bundle/compliance-pack quote route.
// Probes sentry-forge, royal-ruby, dispute-forge walls at request time
// and returns per-member availability + bundle price.
// ---------------------------------------------------------------------------
const COMPLIANCE_MEMBERS = [
  { id: "sentry-forge",  x402: "https://sentry-forge-x402.fly.dev/.well-known/x402.json",  endpoint: "https://sentry-forge-x402.fly.dev/api/dispute-pack",  method: "POST" },
  { id: "royal-ruby",    x402: "https://royal-ruby-x402.fly.dev/.well-known/x402.json",    endpoint: "https://royal-ruby-x402.fly.dev/api/law-lookup",    method: "POST" },
  { id: "dispute-forge", x402: "https://dispute-forge-x402.fly.dev/.well-known/x402.json", endpoint: "https://dispute-forge-x402.fly.dev/api/dispute-pack", method: "POST" },
];

async function probeComplianceMember(member) {
    const result = {
      service: member.id,
      method: member.method,
      endpoint: member.endpoint,
      price_usdc: null,
      payTo: null,
      network: null,
      status: "DOWN",
      error: null,
    };
    try {
      const x402res = await fetch(member.x402, { signal: AbortSignal.timeout(8000) });
      if (!x402res.ok) { result.error = `x402 manifest HTTP ${x402res.status}`; return result; }
      const manifest = await x402res.json();
      // Find the first endpoint in the manifest (there's usually one per wall)
      const epKey = Object.keys(manifest.endpoints || {})[0];
      if (!epKey) { result.error = "no endpoints in manifest"; return result; }
      const epInfo = manifest.endpoints[epKey];
      const accepts = epInfo.accepts;
      if (!accepts) { result.error = "no accepts in endpoint"; return result; }
      result.price_usdc = accepts.price;
      result.payTo = accepts.payTo;
      result.network = accepts.network;

      // Probe the actual endpoint for a 402 challenge to verify liveness
      const probeRes = await fetch(epInfo.method === "GET" ? member.endpoint + "?probe=1" : member.endpoint, {
        method: epInfo.method || "POST",
        headers: { "Content-Type": "application/json" },
        body: epInfo.method === "GET" ? undefined : JSON.stringify({ _probe: true }),
        signal: AbortSignal.timeout(10000),
      });
      if (probeRes.status === 402) {
        result.status = "UP";
        // Decode the challenge
        const prHeader = probeRes.headers.get("PAYMENT-REQUIRED");
        if (prHeader) {
          try {
            const challenge = JSON.parse(Buffer.from(prHeader, "base64").toString("utf8"));
            result.challenge_payTo = challenge.accepts?.[0]?.payTo || null;
            result.challenge_price = challenge.accepts?.[0]?.price || null;
          } catch (_e) { /* non-critical decode failure */ }
        }
      } else if (probeRes.status === 400 || probeRes.status === 405) {
        // 400/405 with a probe body is expected from a wall that requires valid input
        // The key test is it responded at all — it's alive
        result.status = "UP";
        result.note = `responded ${probeRes.status} to probe (alive, but probe body was rejected as expected without real input)`;
      } else {
        result.error = `unexpected probe status ${probeRes.status}`;
      }
    } catch (e) {
      result.error = e.message || String(e);
      if (e.name === "TimeoutError" || e.message?.includes("timed out")) result.error = "TIMEOUT";
    }
    return result;
  }

  app.get("/bundle/compliance-pack", async (_req, res) => {
    const results = await Promise.all(COMPLIANCE_MEMBERS.map(probeComplianceMember));
    let bundlePriceUsdc = 0;
    for (const m of results) {
      if (m.status === "UP") {
        const price = parseFloat((m.price_usdc || "$0").replace("$", ""));
        if (!isNaN(price)) bundlePriceUsdc += price;
      }
    }
    res.json({
      ok: true,
      endpoint: "GET /bundle/compliance-pack",
      description: "Compliance Pack — sentry-forge ($5.00) + royal-ruby ($0.25) + dispute-forge ($0.75) — quote route",
      generated_utc: new Date().toISOString(),
      members: results,
      bundle_price_usdc: bundlePriceUsdc,
      payment_flow: "Each member wall is a separate POST endpoint with its own x402 challenge. Buyers pay each wall individually. The bundle_price_usdc is the sum of available members' live-advertised prices at probe time.",
    });
  });

  // ---------------------------------------------------------------------------
  // [402-FIRST] BEAN fix wave 2026-11-22 (owner order: lint FAIL fix wave).
  // The EXEC-41 pre-gate 400-before-402 validation for the three ladder routes
  // is RETIRED. Fleet law (d) + manifest-lint rule ROUTE_NOT_402: a paid route
  // must answer an UNPAID probe with 402 — body validation happens AFTER the
  // gate (makeBundleHandler already 400s invalid bodies post-payment-verify,
  // so no buyer can ever be charged for a request the handler would reject).
  // Registered ABOVE paymentMiddleware: only the helpers remain exported for
  // the test suites; no app.use pre-gate short-circuit anymore.
const BUNDLE_ID_SET = new Set(BUNDLE_LADDER.map(b => b.id));
// EXEC-146 — validation is now per-bundle, derived from the SAME requestSchema
// the route advertises in /.well-known/x402.json (was: hardcoded topic rules
// for every ladder route, which rejected compliance-kit's advertised
// {creditor, text} body with 400 while letting invalid bodies through to 402).
function bundleForPath(id) {
  return BUNDLE_LADDER.find((b) => b.id === id) || null;
}
function typeCheckOk(value, type) {
  if (type === "string") return typeof value === "string";
  if (type === "array") return Array.isArray(value);
  if (type === "object") return typeof value === "object" && value !== null && !Array.isArray(value);
  return true;
}
function bundleBodyErrors(body, bundle) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return ["JSON object body required"];
  }
  const schema = (bundle && bundle.requestSchema) || BUNDLE_INPUT_SCHEMA;
  const props = schema.properties || {};
  const required = schema.required || [];
  const errors = [];
  for (const f of required) {
    const v = body[f];
    if (typeof v !== "string" || v.trim().length === 0) {
      errors.push(`${f} (non-empty string) required`);
    }
  }
  for (const [f, spec] of Object.entries(props)) {
    if (required.includes(f)) continue;
    if (body[f] !== undefined) {
      if (!typeCheckOk(body[f], spec.type)) {
        errors.push(`${f} must be of type ${spec.type} when present`);
      } else if (spec.type === "string" && spec.minLength && body[f].length < spec.minLength) {
        errors.push(`${f} must be a string of at least ${spec.minLength} characters when present`);
      }
    }
  }
  return errors;
}
// [402-FIRST] (continued) the EXEC-41 pre-gate 400 short-circuit is DELETED
// here — unpaid POSTs on /api/bundle/<id> now meet the 402 challenge first.
// Post-payment validation is unchanged inside makeBundleHandler (400 only
// after the gate verified payment, so nothing is ever charged for a rejected
// body).

// [402-BODY] BEAN fix wave 2026-11-22 (lint class 402_BODY / QUOTE-01, royal-ruby
// a22a1d3 pattern): every 402 must carry a machine-readable body — decode the
// payment-required header challenge into the body (single source of truth =
// the header) and inject payment_instructions (settle -> retry -> claim flow).
// Registered BEFORE paymentMiddleware so its res.end hook fires for the
// middleware's own 402 emission.
const PAYMENT_INSTRUCTIONS_402 = {
  step_1: "Settle on-chain: send the exact USDC amount to payTo on eip155:8453 (EIP-3009 transferWithAuthorization, x402 'exact' scheme).",
  step_2: "REPEAT your original request with the x402 v2 settlement payload in the 'PAYMENT-SIGNATURE' header (base64 JSON with x402Version 2, accepted, and payload). You will then receive the paid response.",
  already_settled: "If you already settled on-chain but never got your result, claim it at https://settlement-collector.fly.dev/storefront/claims with your tx hash.",
  docs: "https://bshelby88.github.io/x402-cookbook/",
};
app.use((req, res, next) => {
  const origEnd = res.end.bind(res);
  res.end = function (chunk, encoding, cb) {
    if (res.statusCode === 402) {
      try {
        let text = chunk == null ? "" : String(chunk).trim();
        const tok = res.getHeader("payment-required");
        const hasBody = text !== "" && text !== "{}";
        if (!hasBody && tok) {
          let b64 = String(tok).replace(/-/g, "+").replace(/_/g, "/");
          while (b64.length % 4) b64 += "=";
          text = JSON.stringify(JSON.parse(Buffer.from(b64, "base64").toString("utf8")));
        }
        if (text !== "" && text !== "{}") {
          const parsed = JSON.parse(text);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && !parsed.payment_instructions) {
            parsed.payment_instructions = PAYMENT_INSTRUCTIONS_402;
            const body = JSON.stringify(parsed);
            if (!res.headersSent) {
              if (!res.getHeader("content-type")) res.setHeader("content-type", "application/json");
              const cl = res.getHeader("content-length");
              if (cl) res.setHeader("content-length", Buffer.byteLength(body));
            }
            chunk = body;
            if (typeof encoding === "function") { cb = encoding; encoding = undefined; }
            else if (encoding == null) encoding = "utf8";
          }
        }
      } catch (_) { /* non-JSON or headerless 402: leave untouched */ }
    }
    return origEnd(chunk, encoding, cb);
  };
  next();
});

// [GET-TWIN] BEAN fix wave 2026-11-22 (lint class GET_TWIN_MISSING): GET on a
// paid route must return a machine-readable 402 quote, not Express 404 HTML.
// Registered BEFORE paymentMiddleware: never settles, never emits a challenge
// header — body-only quote pointing at the live POST challenge flow.
function paidRouteQuote(routeKey) {
  const [method, path] = routeKey.split(" ");
  const cfg = PAID_ROUTES[routeKey];
  const accepts = cfg && cfg.accepts;
  return { ok: false,
    error: "This x402 resource is paid and read via POST.",
    quote: { method: "POST", path, scheme: (accepts && accepts.scheme) || "exact",
      price: (accepts && accepts.price) || null, asset: "USDC",
      network: (accepts && accepts.network) || NETWORK, payTo: PAY_TO,
      facilitator: CHALLENGE_FACILITATOR_URL },
    how_to_pay: `POST JSON (schema at /.well-known/x402.json) WITHOUT payment to receive the 402 challenge (payment-required header AND body with payment_instructions), then resend with the X-PAYMENT header (x402 scheme 'exact', Base eip155:8453).`,
    manifest: "/.well-known/x402",
    payment_instructions: PAYMENT_INSTRUCTIONS_402,
  };
}
for (const routeKey of Object.keys(PAID_ROUTES)) {
  const path = routeKey.split(" ")[1];
  if (!path.startsWith("/api/")) continue;
  app.get(path, (req, res) => {
    const quote = paidRouteQuote(routeKey);
    // [GET-TWIN-CHALLENGE] 2026-12-12: the twin must carry the base64
    // payment-required challenge header built from the SAME accepts
    // constants as the paid gate (battery T4) — a body-only quote is
    // undecodable for spec decoders. Never settles, never calls the gate.
    const cfg = PAID_ROUTES[routeKey];
    const a = (cfg && cfg.accepts) || {};
    const amount = String(Math.round(parseFloat(String(a.price || "0").replace("$", "")) * 1e6));
    const accepts = [{
      scheme: a.scheme || "exact",
      network: a.network || NETWORK,
      amount,
      asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      payTo: a.payTo || PAY_TO,
      maxTimeoutSeconds: 300,
      extra: { name: "USD Coin", version: "2", ...(a.extra || {}) },
    }];
    const challenge = {
      x402Version: 2,
      error: "Payment required",
      resource: { url: `https://rae-fleet-router.fly.dev${path}`, mimeType: "application/json", serviceName: "rae-fleet-router", ...(cfg && cfg.tags ? { tags: cfg.tags } : {}) },
      accepts,
      extensions: (cfg && cfg.extensions) || {},
    };
    res.set("payment-required", Buffer.from(JSON.stringify(challenge)).toString("base64"));
    res.status(402).json({ ...quote, accepts });
  });
}

// [TELEMETRY-WIRING] 2027-01-01 CLOSER (CROWN-20270101-TELEMETRY-GAP-14-WALLS):
// settlement-telemetry.cjs records the paid-route funnel (402 challenge / settled /
// failed / delivery digest) in settlement-collector. Fire-and-forget; never blocks
// or alters a response. Mounted before paymentMiddleware, scoped to paid routes.
const TELEMETRY_PRICE_MAP = {};
for (const [rk, rv] of Object.entries(PAID_ROUTES)) {
  const m = /^POST (\S+)$/.exec(rk);
  const p = rv && rv.accepts && rv.accepts.price ? parseFloat(String(rv.accepts.price).replace("$", "")) : null;
  if (m && p) TELEMETRY_PRICE_MAP[m[1]] = p;
}
const settlementTelemetry = require("./settlement-telemetry.cjs")({
  service: "rae-fleet-router",
  priceMap: TELEMETRY_PRICE_MAP,
});
app.use((req, res, next) => {
  if (!(req.path in TELEMETRY_PRICE_MAP)) return next();
  return settlementTelemetry(req, res, next);
});

app.use(paymentMiddleware(PAID_ROUTES, x402Server, undefined, undefined, false));

// EXEC-85 — tip handler (reached only after the x402 gate has verified payment).
app.post("/api/tip", (req, res) => {
  res.json({ ok: true, tip_usdc: "0.01", to: PAY_TO,
    note: "Keep the Change — thank you. A tip purchases goodwill; this receipt is the whole deliverable.",
    terms: "https://rae-fleet-router.fly.dev/terms.md", ts: new Date().toISOString() });
});

app.post("/api/fleet-bundle", async (req, res) => {
  const { topic, email_subject = "Quick question", email_body = "Hi, I wanted to reach out about our product." } = req.body || {};
  if (!topic || typeof topic !== "string") return res.status(400).json({ ok: false, error: "topic (string) required" });

  const bundle = {};
  bundle.nft_signals = await callFleetService("nft-alpha-x402", { collection: topic.toLowerCase().replace(/\s+/g, "-") });
  bundle.email_score = await callFleetService("power-pack-x402", { subject: email_subject, body: email_body });
  bundle.market_consensus = await callFleetService("tradingagents-x402", { ticker: topic.toUpperCase().replace(/\s+/g, "") });

  res.json({ ok: true, bundle, meta: { topic, services_called: 3, timestamp: new Date().toISOString() } });
});

for (const b of BUNDLE_LADDER) {
  app.post(`/api/bundle/${b.id}`, makeBundleHandler(b));
}

const PORT = process.env.PORT || 3000;
if (require.main === module) {
  app.listen(PORT, () => console.log(`→ RAE Fleet Router listening on :${PORT} (payTo ${PAY_TO})`));
}

// Exported for test_bundle_ladder.cjs (STRAT-26 acceptance math),
// test_prevalidation.cjs (EXEC-41 charging-order acceptance),
// test_pay_failed.cjs (PLAN-32 recovery-surface acceptance), and
// test_buy_routes.cjs (EXEC-88 hosted pay-link acceptance).
module.exports = { app, BUNDLE_LADDER, bundleSumOfParts, bundlePricing, fmtUsd, PAID_ROUTES, FLEET, legBody, bundleBodyErrors, payFailedJson, payFailedMarkdown, payFailedModes, CANONICAL_PAY_TO, benchmarksJson, benchmarksMarkdown, BENCHMARK_SURVEY,
  BUY_WALLS, buySlugTail, buyResolveSlug, microFromPrice, usdFromMicro, buyGuard, buyItemsFromManifest, buildBuyIndex, buyPage, extractEmbeddedPR, embedPaymentRequirements, buyCache, MAINNET_USDC, catalogWallItems };
