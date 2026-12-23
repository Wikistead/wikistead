// teardown:server-test: remove the isolated server-test middleware and its volumes, so the
// next run starts from a clean data layer.
import { execSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { serverTestComposeEnv } from "./test-stack-ports.mjs";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
// Tear down the server-test compose project.
execSync("docker compose -f docker-compose.server-test.yml down -v", {
  cwd: repo, stdio: "inherit", env: { ...process.env, ...serverTestComposeEnv() },
});
