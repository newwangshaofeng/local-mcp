import { spawnSync } from "node:child_process";
import path from "node:path";

const rootDir = path.resolve(import.meta.dirname, "..");

// Ensure fresh dist/content.js before running DOM Playwright tests
const buildRes = spawnSync(process.execPath, [path.join(rootDir, "scripts/build.mjs")], {
  cwd: rootDir,
  stdio: "inherit",
});
if (buildRes.status !== 0) {
  process.exit(buildRes.status ?? 1);
}

const vitestBin = path.join(rootDir, "node_modules", "vitest", "vitest.mjs");
const testRes = spawnSync(process.execPath, [vitestBin, "run", "tests/dom/aistudio-apps.spec.ts"], {
  cwd: rootDir,
  stdio: "inherit",
});
process.exit(testRes.status ?? 1);
