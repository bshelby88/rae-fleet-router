// Nov-24 owner-approved ladder acceptance math: bundles priced at/below
// sum-of-parts (compliance-kit is the owner-approved $0.35 human-tier exception).
// the sum of its live per-call parts, and every ladder bundle must be registered
// as a payable route at exactly the advertised price.
// Run: node test_bundle_ladder.cjs   (no secrets needed — dummy env only)
process.env.X402_PAY_TO = process.env.X402_PAY_TO || "0x0000000000000000000000000000000000000001";
process.env.ROUTER_KEY = process.env.ROUTER_KEY || "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"; // public Hardhat test key #0

const { BUNDLE_LADDER, bundleSumOfParts, PAID_ROUTES } = require("./index.js");

let failures = 0;
function check(name, cond, detail) {
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
  if (!cond) failures++;
}

for (const b of BUNDLE_LADDER) {
  const sum = bundleSumOfParts(b);
  const price = parseFloat(b.price.replace("$", ""));
  // Nov-24 owner-approved ladder: bundles at/below sum-of-parts, EXCEPT
  // compliance-kit — held at $0.35 as the human-grade tier by owner decision
  // (parts repriced to machine band $0.01 + $0.005; above-sum by design).
  if (b.id === "compliance-kit") {
    check(`${b.id}: $0.35 owner-approved compliance tier`, b.price === "$0.35",
      `${b.price} vs owner ladder`);
  }
  // one line per bundle: bundle_price <= sum_of_parts (compliance-kit exempted above)
  check(`${b.id}: ${b.price} <= sum-of-parts $${sum.toFixed(2)}`, b.id === "compliance-kit" || price <= sum,
    b.parts.map(([n, p]) => `${n} $${p.toFixed(2)}`).join(" + "));
  // EXEC-146 — bundles may declare an explicit ceiling when their real parts
  // cost more than the historical sub-$0.10 sample band (e.g. compliance-kit).
  const ceiling = b.ceiling || 0.10;
  check(`${b.id}: sub-$${ceiling.toFixed(2)} ceiling`, price < ceiling);
  const route = PAID_ROUTES[`POST /api/bundle/${b.id}`];
  check(`${b.id}: registered payable route at advertised price`, !!route && route.accepts.price === b.price);
}
check("fleet-bundle route still registered", !!PAID_ROUTES["POST /api/fleet-bundle"]);

// Cycle 032: Bazaar search metadata — every paid route carries 1-5 printable-ASCII tags (<=32 chars)
for (const [rk, rv] of Object.entries(PAID_ROUTES)) {
  const tags = rv.tags;
  check(`${rk}: has 1-5 valid Bazaar tags`, Array.isArray(tags) && tags.length >= 1 && tags.length <= 5 &&
    tags.every((t) => typeof t === "string" && t.length >= 1 && t.length <= 32 && /^[ -~]+$/.test(t)),
    JSON.stringify(tags));
}

console.log(failures === 0 ? "\nALL TESTS PASSED" : `\n${failures} TEST(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
