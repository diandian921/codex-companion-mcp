import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { linkSharedSkills } from "../../src/backend/app-server/shared-skills.js";
import { canSymlink, removeAfterTests, SYMLINKS_UNAVAILABLE } from "../support/cleanup.js";

function skill(root: string, name: string): string {
  const directory = path.join(root, name);
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, "SKILL.md"), `---\nname: ${name}\ndescription: test\n---\n`);
  return directory;
}

function setup() {
  const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), "companion-shared-skills-")));
  removeAfterTests(base);
  const runtimeHome = path.join(base, "runtime-home");
  const linked = path.join(runtimeHome, ".agents", "skills");
  // What the isolated Codex would find: each name and where its link leads.
  const shared = () => Object.fromEntries(
    readdirSync(linked).filter((name) => !name.startsWith(".")).sort()
      .map((name) => [name, lstatSync(path.join(linked, name)).isSymbolicLink() ? readlinkSync(path.join(linked, name)) : "not a link"])
  );
  return { base, runtimeHome, linked, shared };
}

test("the skills under each root are linked for the isolated Codex, and the first root wins a name", (t) => {
  if (!canSymlink) return t.skip(SYMLINKS_UNAVAILABLE);
  const { base, runtimeHome, shared } = setup();
  const first = path.join(base, "first");
  const second = path.join(base, "second");
  skill(first, "alpha");
  skill(first, "both");
  skill(second, "both");
  skill(second, "beta");
  // Not skills: Codex's own system skills, a directory without SKILL.md, and a plain file.
  skill(first, ".system");
  mkdirSync(path.join(first, "notes"));
  writeFileSync(path.join(first, "README.md"), "");

  linkSharedSkills(runtimeHome, [first, second]);
  assert.deepEqual(shared(), {
    alpha: path.join(first, "alpha"),
    beta: path.join(second, "beta"),
    both: path.join(first, "both")
  });
  // Running again, as every job does, changes nothing.
  linkSharedSkills(runtimeHome, [first, second]);
  assert.deepEqual(Object.keys(shared()), ["alpha", "beta", "both"]);
});

test("a root reached through a link, and skills that are links themselves, are shared", (t) => {
  if (!canSymlink) return t.skip(SYMLINKS_UNAVAILABLE);
  const { base, runtimeHome, linked, shared } = setup();
  const real = path.join(base, "agents-skills");
  skill(real, "plain");
  const elsewhere = skill(path.join(base, "elsewhere"), "chained");
  symlinkSync(elsewhere, path.join(real, "chained"), "dir");
  // The way ~/.codex/skills often leads to ~/.agents/skills.
  const root = path.join(base, "codex-skills");
  symlinkSync(real, root, "dir");

  linkSharedSkills(runtimeHome, [root]);
  assert.deepEqual(shared(), { chained: path.join(real, "chained"), plain: path.join(real, "plain") });
  assert.equal(realpathSync.native(path.join(linked, "chained")), elsewhere);
});

test("a skill no longer shared loses its link; what the daemon did not make stays", (t) => {
  if (!canSymlink) return t.skip(SYMLINKS_UNAVAILABLE);
  const { base, runtimeHome, linked, shared } = setup();
  const root = path.join(base, "skills");
  skill(root, "keep");
  skill(root, "drop");
  linkSharedSkills(runtimeHome, [root]);
  // Put there by hand.
  skill(linked, "own");

  linkSharedSkills(runtimeHome, [root]);
  assert.deepEqual(Object.keys(shared()), ["drop", "keep", "own"]);
  // Removed from the root.
  rmSync(path.join(root, "drop"), { recursive: true });
  linkSharedSkills(runtimeHome, [root]);
  assert.deepEqual(shared(), { keep: path.join(root, "keep"), own: "not a link" });
  // Sharing turned off.
  linkSharedSkills(runtimeHome, []);
  assert.deepEqual(shared(), { own: "not a link" });
});

test("a root that does not exist shares nothing and stops nothing", (t) => {
  const { base, runtimeHome } = setup();
  assert.doesNotThrow(() => linkSharedSkills(runtimeHome, [path.join(base, "missing")]));
  // With nothing to share and nothing shared before, no directory is made.
  assert.doesNotThrow(() => linkSharedSkills(path.join(base, "other-home"), []));
});
