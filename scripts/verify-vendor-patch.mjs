import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const upstream = path.resolve(process.argv[2] ?? "");
if (!process.argv[2]) throw new Error("Usage: node scripts/verify-vendor-patch.mjs <openai-codex-checkout>");
const root = path.resolve(import.meta.dirname, "..");
const temporary = mkdtempSync(path.join(tmpdir(), "codex-companion-patch-"));
try {
  cpSync(path.join(upstream, "plugins"), path.join(temporary, "plugins"), { recursive: true });
  const result = spawnSync("patch", [
    "-p1",
    "-d", temporary,
    "-i", path.join(root, "patches", "0001-codex-companion-runtime.patch")
  ], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`${result.stdout}\n${result.stderr}`.trim());
  for (const relative of [
    "plugins/codex/scripts/lib/app-server.mjs",
    "plugins/codex/scripts/lib/codex.mjs"
  ]) {
    assert.equal(
      readFileSync(path.join(temporary, relative), "utf8"),
      readFileSync(path.join(root, "vendor", "openai-codex-plugin-cc", relative), "utf8"),
      `${relative} differs from the replayed patch`
    );
  }
  console.log("Vendor patch applies cleanly and reproduces the vendored runtime.");
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
