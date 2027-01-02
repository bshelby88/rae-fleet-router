// Bundle-ladder invariants.
//
// 1. SNAPSHOT TRUTH: every BUNDLE_LADDER part price must equal the FLEET price
//    for that service (atomic USDC / 1e6). The FLEET prices are the live 402
//    amounts re-verified on 2027-01-01 (nft-alpha 5000, power-pack 10000,
//    tradingagents 50000, opensea-data 5000, suprapack 5000, nanobanana 10000,
//    dispute-forge 10000, contract-eye 5000, vault-pro 50000). A stale snapshot
//    makes /pricing.md lie (it once listed opensea-data at $0.01 instead of
//    $0.005 and hid the real sum-of-parts).
// 2. PRICE POLICY: a bundle priced at or below its sum-of-parts is a discount
//    bundle. A bundle priced ABOVE its parts must be a documented premium tier:
//    `premium: true` plus a non-empty `premiumReason` (compliance-kit and
//    market-intel-trio keep their Nov-24 owner-approved ladder prices).
// 3. Every ladder bundle is a registered payable route at exactly the
//    advertised price and carries 1-5 valid Bazaar tags.
//
// Run: node test_bundle_ladder.cjs   (no secrets needed — dummy env only)
process.env.X402_PAY_TO = process.env.X402_PAY_TO || "0x0000000000000000000000000000000000000001";
process.env.ROUTER_KEY = process.env.ROUTER_KEY || "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"; // public Hardhat test key #0

const { BUNDLE_LADDER, bundleSumOfParts, bundlePricing, fmtUsd, PAID_ROUTES, FLEET } = require("./index.js");

let failures = 0;
function check(name, cond, detail) {
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
  if (!cond) failures++;
}

// 0. fmtUsd keeps 3 decimals for sub-cent prices and trims trailing zeros.
check("fmtUsd(0.005) === '0.005'", fmtUsd(0.005) === "0.005", fmtUsd(0.005));
check("fmtUsd(0.01) === '0.01'", fmtUsd(0.01) === "0.01", fmtUsd(0.01));
check("fmtUsd(0.015) === '0.015'", fmtUsd(0.015) === "0.015", fmtUsd(0.015));
check("fmtUsd(0.35) === '0.35'", fmtUsd(0.35) === "0.35", fmtUsd(0.35));

for (const b of BUNDLE_LADDER) {
  const pr = bundlePricing(b);
  const sum = bundleSumOfParts(b);
  const price = parseFloat(b.price.replace("$", ""));
  const partsDetail = b.parts.map(([n, p]) => `${n} $${fmtUsd(p)}`).join(" + ");

  // 1. snapshot truth against the FLEET price map
  for (const [n, p] of b.parts) {
    const f = FLEET[n];
    check(`${b.id}: part ${n} uses FLEET price ${f ? f.price / 1e6 : "?"}`,
      !!f && Math.abs(f.price / 1e6 - p) < 1e-9,
      `ladder $${fmtUsd(p)} vs FLEET ${f ? "$" + fmtUsd(f.price / 1e6) : "missing"}`);
  }

  // 2. price policy: discount or documented premium
  if (price <= sum) {
    check(`${b.id}: ${b.price} <= sum-of-parts $${fmtUsd(sum)}`, true, partsDetail);
  } else {
    check(`${b.id}: ${b.price} > sum-of-parts $${fmtUsd(sum)} is a documented premium tier`,
      b.premium === true && typeof b.premiumReason === "string" && b.premiumReason.length > 10,
      `${partsDetail} | premium=${b.premium} reason=${b.premiumReason || "(none)"}`);
    check(`${b.id}: premium math matches (premium $${fmtUsd(pr.premium)})`,
      Math.abs(pr.premium - (price - sum)) < 1e-9 && pr.savings === 0,
      `price ${price} sum ${sum}`);
  }

  // 3. ceiling + registered route at the advertised price
  const ceiling = b.ceiling || 0.10;
  check(`${b.id}: sub-$${ceiling.toFixed(2)} ceiling`, price < ceiling);
  const route = PAID_ROUTES[`POST /api/bundle/${b.id}`];
  check(`${b.id}: registered payable route at advertised price`, !!route && route.accepts.price === b.price);
}
check("fleet-bundle route still registered", !!PAID_ROUTES["POST /api/fleet-bundle"]);

// Every paid route carries 1-5 printable-ASCII tags (<=32 chars) for Bazaar search.
for (const [rk, rv] of Object.entries(PAID_ROUTES)) {
  const tags = rv.tags;
  check(`${rk}: has 1-5 valid Bazaar tags`, Array.isArray(tags) && tags.length >= 1 && tags.length <= 5 &&
    tags.every((t) => typeof t === "string" && t.length >= 1 && t.length <= 32 && /^[ -~]+$/.test(t)),
    JSON.stringify(tags));
}

console.log(failures === 0 ? "\nALL TESTS PASSED" : `\n${failures} TEST(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
