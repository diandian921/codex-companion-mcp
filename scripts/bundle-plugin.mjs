// Builds the daemon into the Claude plugin, so that installing the plugin is enough to run it.
//
// claude-plugin/runtime/ is laid out like the repository as the daemon sees it from its project
// root: the entry points under dist/, the vendored Codex client under vendor/, the skills it
// serves under skills/, and a package.json that gives its version. Each entry point is bundled
// with its dependencies, so the plugin needs no node_modules of its own.
//
// Usage: node scripts/bundle-plugin.mjs [--check]
//   --check  build into a temporary directory and fail if it differs from the committed output.
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { build } from "esbuild";

const repo = path.resolve(import.meta.dirname, "..");
const target = path.join(repo, "claude-plugin", "runtime");
const check = process.argv.includes("--check");
const out = check ? mkdtempSync(path.join(tmpdir(), "companion-runtime-")) : target;

// The daemon's entry points, each where the daemon and its install command look for it.
const entryPoints = {
  "server/main": "src/server/main.ts",
  "jobs/worker-main": "src/jobs/worker-main.ts",
  "cli/main": "src/cli/main.ts"
};
// What the daemon loads by path at run time rather than by import: the vendored Codex client
// (which reads its plugin manifest for the version it reports) with its licence, and the skills.
const vendored = "vendor/openai-codex-plugin-cc/plugins/codex";
const copied = [
  `${vendored}/scripts/lib`,
  `${vendored}/.claude-plugin/plugin.json`,
  `${vendored}/LICENSE`,
  `${vendored}/NOTICE`,
  "skills"
];

requireOneVersion();

if (!check) rmSync(target, { recursive: true, force: true });
const built = await build({
  absWorkingDir: repo,
  entryPoints: Object.fromEntries(Object.entries(entryPoints).map(([name, file]) => [name, path.join(repo, file)])),
  outdir: path.join(out, "dist"),
  bundle: true,
  splitting: true,
  format: "esm",
  platform: "node",
  target: "node22.13",
  outExtension: { ".js": ".js" },
  chunkNames: "chunks/[name]-[hash]",
  // Bundled CommonJS dependencies may call require for Node's own modules.
  banner: { js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);' },
  legalComments: "none",
  logLevel: "warning",
  metafile: true
});
requireOwnMainSections(built.metafile);
for (const directory of copied) {
  cpSync(path.join(repo, directory), path.join(out, directory), { recursive: true });
}
const pkg = JSON.parse(readFileSync(path.join(repo, "package.json"), "utf8"));
writeFileSync(
  path.join(out, "package.json"),
  `${JSON.stringify({ name: `${pkg.name}-runtime`, version: pkg.version, private: true, type: "module", engines: pkg.engines }, null, 2)}\n`
);

if (check) {
  const differences = compare(out, target);
  rmSync(out, { recursive: true, force: true });
  if (differences.length > 0) {
    console.error(`claude-plugin/runtime is not what the sources build; run npm run bundle.\n${differences.slice(0, 20).join("\n")}`);
    process.exit(1);
  }
  console.log("claude-plugin/runtime matches the sources.");
} else {
  console.log(`Built ${path.relative(repo, target)} (${(size(target) / 1024).toFixed(0)} KiB).`);
}

/**
 * The daemon reports the version in package.json; `plugin update` decides by the plugin's. They
 * are one release, so they are one number, raised together.
 */
function requireOneVersion() {
  const read = (file) => JSON.parse(readFileSync(path.join(repo, file), "utf8"));
  const marketplace = read(".claude-plugin/marketplace.json");
  const versions = {
    "package.json": read("package.json").version,
    "claude-plugin/.claude-plugin/plugin.json": read("claude-plugin/.claude-plugin/plugin.json").version,
    ".claude-plugin/marketplace.json metadata": marketplace.metadata?.version,
    ".claude-plugin/marketplace.json codex-mcp": marketplace.plugins?.find((plugin) => plugin.name === "codex-mcp")?.version
  };
  if (new Set(Object.values(versions)).size !== 1) {
    console.error(`Release versions differ; raise them together:\n${Object.entries(versions).map(([file, version]) => `  ${file}: ${version}`).join("\n")}`);
    process.exit(1);
  }
}

/**
 * A module that runs as a program when it is the script node started (its main section) is
 * right only as an entry point whose code goes nowhere else. Inlined into another entry, it
 * would also run when that entry starts; moved into a shared chunk, it would never run.
 */
function requireOwnMainSections(metafile) {
  const MAIN_SECTION = "isMainModule(import.meta.url)";
  const withMain = Object.keys(metafile.inputs)
    .filter((input) => input.startsWith("src/") && readFileSync(path.join(repo, input), "utf8").includes(MAIN_SECTION));
  const problems = [];
  for (const [output, { entryPoint, inputs }] of Object.entries(metafile.outputs)) {
    for (const input of withMain) {
      if (input in inputs && input !== entryPoint) problems.push(`${input} is bundled into ${output}`);
    }
  }
  if (problems.length > 0) {
    throw new Error(`A module with a main section must be bundled only as its own entry point:\n${problems.join("\n")}`);
  }
}

/** The relative paths that differ between two trees, line endings aside. */
function compare(left, right) {
  const files = (root) => {
    const found = new Map();
    const walk = (directory) => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) walk(full);
        else found.set(path.relative(root, full).split(path.sep).join("/"), readFileSync(full, "utf8").replaceAll("\r\n", "\n"));
      }
    };
    try {
      walk(root);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    return found;
  };
  const a = files(left);
  const b = files(right);
  return [...new Set([...a.keys(), ...b.keys()])].sort().filter((file) => a.get(file) !== b.get(file));
}

function size(root) {
  return readdirSync(root, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile())
    .reduce((total, entry) => total + statSync(path.join(entry.parentPath, entry.name)).size, 0);
}
