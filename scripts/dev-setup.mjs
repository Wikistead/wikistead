#!/usr/bin/env node
// Idempotent dev bootstrap. OpenFGA persists in postgres, so this only does work on a fresh volume
// (first setup or after `docker compose down -v`): it migrates and seeds the app database, bootstraps
// the FGA store and model, writes their ids to .env, and seeds the demo tuples. Otherwise it exits early.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const envPath = join(root, ".env");

const readEnvValue = (key) => {
  const m = readFileSync(envPath, "utf8").match(new RegExp(`^${key}=(.*)$`, "m"));
  return m ? m[1].trim() : undefined;
};

const apiUrl = readEnvValue("OPENFGA_API_URL") || "http://localhost:8080";
const storeId = readEnvValue("OPENFGA_STORE_ID");

async function storeExists(id) {
  if (!id) return false;
  try {
    const res = await fetch(`${apiUrl}/stores/${id}`);
    return res.ok; // 200 → exists; 404 (store_id_not_found) → wiped
  } catch {
    console.error(`[dev:setup] cannot reach OpenFGA at ${apiUrl}. Run \`docker compose up -d\` first.`);
    process.exit(1);
  }
}

// Build the workspace packages before the early exit below: `db:seed` and `pnpm dev` import
// `@wikistead/authz`, whose gitignored `dist/` a fresh clone lacks. Turbo caches the build.
console.log("[dev:setup] building workspace packages…");
execFileSync("pnpm", ["turbo", "run", "build", "--filter=./packages/*"], { cwd: root, stdio: "inherit" });

if (await storeExists(storeId)) {
  console.log(`[dev:setup] OpenFGA store ${storeId} exists — authz OK, nothing to do.`);
  process.exit(0);
}

console.log("[dev:setup] OpenFGA store missing (fresh volume) — bootstrapping…");

// A fresh volume also has an empty app database. Migrate and seed it first so the FGA tuples below refer
// to rows that exist. Both steps are idempotent.
console.log("[dev:setup] applying app DB migrations…");
execFileSync("pnpm", ["--filter", "@wikistead/server", "migrate"], { cwd: root, stdio: "inherit" });
console.log("[dev:setup] seeding the app DB (demo tenant/space/page)…");
execFileSync("pnpm", ["--filter", "@wikistead/server", "db:seed"], { cwd: root, stdio: "inherit" });

// fga:bootstrap creates the store + model and prints OPENFGA_STORE_ID=… / OPENFGA_MODEL_ID=… to stdout.
const out = execFileSync("pnpm", ["--filter", "@wikistead/server", "fga:bootstrap"], { cwd: root, encoding: "utf8" });
const newStore = (out.match(/^OPENFGA_STORE_ID=(.*)$/m) || [])[1]?.trim();
const newModel = (out.match(/^OPENFGA_MODEL_ID=(.*)$/m) || [])[1]?.trim();
if (!newStore || !newModel) {
  console.error("[dev:setup] fga:bootstrap did not print the store/model IDs:\n" + out);
  process.exit(1);
}

// Rewrite only the two id lines in .env.
const updated = readFileSync(envPath, "utf8")
  .replace(/^OPENFGA_STORE_ID=.*$/m, `OPENFGA_STORE_ID=${newStore}`)
  .replace(/^OPENFGA_MODEL_ID=.*$/m, `OPENFGA_MODEL_ID=${newModel}`);
writeFileSync(envPath, updated);
console.log(`[dev:setup] .env updated → store ${newStore}, model ${newModel}`);

// Seed the demo tenant/space/page tuples (fga:seed reads the fresh .env via --env-file).
execFileSync("pnpm", ["--filter", "@wikistead/server", "fga:seed"], { cwd: root, stdio: "inherit" });
// `tsx watch` does not re-read `--env-file` on respawn, so an already-running dev server keeps the old
// model id until it is fully restarted.
console.log("[dev:setup] done — app DB + authz store provisioned. Start (or fully restart) the app: pnpm dev");
