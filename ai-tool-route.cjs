// ERC-8257 ai-tool manifests: serves ./ai-tool/<slug>.json at
// /.well-known/ai-tool/<slug>.json on the SAME origin as the paid endpoint
// (origin binding is enforced by the registry at registration time).
// Mount BEFORE payment middleware so discovery is free (never 402).
// Registration is onchain (ToolRegistry on Base) and needs a signing wallet:
// owner-gated. This file only serves the manifests.
const fs = require("fs");
const path = require("path");

module.exports = function mountAiToolRoutes(app, dir) {
  const d = dir || path.join(__dirname, "ai-tool");
  if (!fs.existsSync(d)) return [];
  const slugs = [];
  for (const f of fs.readdirSync(d)) {
    if (!f.endsWith(".json")) continue;
    const slug = f.slice(0, -5);
    const body = fs.readFileSync(path.join(d, f));
    app.get(`/.well-known/ai-tool/${slug}.json`, (_req, res) => {
      res.set({
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "public, max-age=300",
        "Access-Control-Allow-Origin": "*",
      });
      res.send(body);
    });
    slugs.push(slug);
  }
  return slugs;
};
