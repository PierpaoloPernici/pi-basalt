// Verifies the npm tarball contents without installing anything.
// Runs `npm pack --dry-run --json` and checks required and forbidden files.
import { execFileSync } from "node:child_process";

const REQUIRED = [
  "index.ts",
  "package.json",
  "README.md",
  "CHANGELOG.md",
  "LICENSE",
  "assets/pi-basalt-banner.png",
  "src/cache.ts",
  "src/client.ts",
  "src/commands.ts",
  "src/commands/diagnostics.ts",
  "src/commands/models.ts",
  "src/commands/servers.ts",
  "src/commands/shared.ts",
  "src/completions.ts",
  "src/config.ts",
  "src/lifecycle.ts",
  "src/mapper.ts",
  "src/register.ts",
  "src/sanitize.ts",
  "src/status.ts",
  "src/sync.ts",
  "src/types.ts",
  "src/ui.ts",
  "schema/basalt.schema.json",
];

const FORBIDDEN = [
  /^tests\//,
  /^scripts\//,
  /^\.github\//,
  /^node_modules\//,
  /^package-lock\.json$/,
  /^PLAN\.md$/,
  /^fix\.md$/,
  /^AGENTS\.md$/,
  /^tsconfig\.json$/,
  // Only the PNG banner ships; the SVG brand assets stay in the repository.
  /^assets\/pi-basalt-banner\.svg$/,
  /^assets\/pi-basalt-logo\.svg$/,
  /\.test\.ts$/,
  /\.tmp$/,
];

let raw;
try {
  raw = execFileSync("npm", ["pack", "--dry-run", "--json"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
} catch {
  console.error("pack check failed: npm pack --dry-run --json did not run");
  process.exit(1);
}

let parsed;
try {
  parsed = JSON.parse(raw);
} catch {
  console.error("pack check failed: could not parse npm pack JSON output");
  process.exit(1);
}

const entry = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0];
const files = entry?.files;
if (!Array.isArray(files)) {
  console.error("pack check failed: npm pack JSON has no files array");
  process.exit(1);
}

const paths = new Set(files.map((file) => file.path));
const missing = REQUIRED.filter((path) => !paths.has(path));
const extra = [...paths].filter((path) => FORBIDDEN.some((pattern) => pattern.test(path)));

let failed = false;
if (missing.length > 0) {
  console.error(`pack check failed: missing required files: ${missing.join(", ")}`);
  failed = true;
}
if (extra.length > 0) {
  console.error(`pack check failed: forbidden files in tarball: ${extra.join(", ")}`);
  failed = true;
}
if (failed) {
  process.exit(1);
}

console.log(`pack check ok: ${paths.size} files, required present, forbidden absent`);
