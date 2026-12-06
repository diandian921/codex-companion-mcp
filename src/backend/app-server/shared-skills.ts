import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, renameSync, statSync, symlinkSync, unlinkSync } from "node:fs";
import path from "node:path";

/**
 * Make the skills under `roots` the user skills of the isolated Codex: one link per skill in
 * `<runtimeHome>/.agents/skills`, a directory Codex reads as user skills when HOME is
 * `runtimeHome`. The directory belongs to the daemon. A link that names no shared skill any more
 * is removed; anything that is not a link is left alone, as is anything whose name starts with a
 * dot, such as the `.system` skills Codex writes for itself. A skill reached through a link is
 * shared too, so a root may itself be a link, as `~/.codex/skills` often is.
 *
 * Jobs start side by side and each one runs this, so every change is one rename or unlink, and a
 * change another job made first is not an error.
 */
export function linkSharedSkills(runtimeHome: string, roots: readonly string[]): void {
  const directory = path.join(runtimeHome, ".agents", "skills");
  if (roots.length === 0 && !existsSync(directory)) return;
  mkdirSync(directory, { recursive: true, mode: 0o700 });

  const wanted = new Map<string, string>();
  for (const root of roots) {
    for (const [name, target] of skillsIn(root)) {
      // The first root that has a skill of a name provides it.
      if (!wanted.has(name)) wanted.set(name, target);
    }
  }

  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || !entry.isSymbolicLink()) continue;
    if (wanted.get(entry.name) === linkTarget(path.join(directory, entry.name))) {
      wanted.delete(entry.name);
    } else if (!wanted.has(entry.name)) {
      ignoreMissing(() => unlinkSync(path.join(directory, entry.name)));
    }
  }

  for (const [name, target] of wanted) {
    const link = path.join(directory, name);
    const current = lstatOrUndefined(link);
    // Something the daemon did not make: it is not replaced.
    if (current && !current.isSymbolicLink()) continue;
    const staged = path.join(directory, `.${name}.${process.pid}.${randomBytes(4).toString("hex")}`);
    symlinkSync(target, staged, "dir");
    try {
      renameSync(staged, link);
    } catch (error) {
      ignoreMissing(() => unlinkSync(staged));
      throw error;
    }
  }
}

/** The skills directly under `root`: each directory, or link to one, that holds a SKILL.md. */
function skillsIn(root: string): Array<[string, string]> {
  let real: string;
  try {
    real = realpathSync(root);
  } catch {
    // A root that is not there shares nothing; it may be created later.
    return [];
  }
  const skills: Array<[string, string]> = [];
  for (const entry of readdirSync(real, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const target = path.join(real, entry.name);
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    try {
      if (!statSync(target).isDirectory() || !statSync(path.join(target, "SKILL.md")).isFile()) continue;
    } catch {
      continue;
    }
    skills.push([entry.name, target]);
  }
  return skills;
}

function linkTarget(link: string): string | undefined {
  try {
    return readlinkSync(link);
  } catch {
    return undefined;
  }
}

function lstatOrUndefined(file: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function ignoreMissing(action: () => void): void {
  try {
    action();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
