import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { processCommandLine, stopProcessTree } from "../../src/platform/process-tree.js";

const MARKER = "--companion-job=process-tree-test";

// A detached process, as the daemon starts its workers, with one child of its own.
async function tree(t: TestContext): Promise<{ parent: ChildProcess; pid: number; childPid: number; exited: Promise<void> }> {
  const parent = fork(path.join(process.cwd(), "tests/fixtures/process-with-child.mjs"), [MARKER], {
    detached: true,
    stdio: ["ignore", "ignore", "ignore", "ipc"]
  });
  const exited = new Promise<void>((resolve) => parent.once("exit", () => resolve()));
  const childPid = await new Promise<number>((resolve) => {
    parent.once("message", (message: { child: number }) => resolve(message.child));
  });
  t.after(() => {
    for (const pid of [parent.pid!, childPid]) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone, as it should be.
      }
    }
  });
  return { parent, pid: parent.pid!, childPid, exited };
}

for (const force of [false, true]) {
  test(`stopping a process tree${force ? " by force" : ""} ends the process and what it started`, async (t) => {
    const { pid, childPid, exited } = await tree(t);
    assert.equal(isAlive(pid) && isAlive(childPid), true);

    assert.equal(stopProcessTree(pid, force), true);
    await exited;
    await eventually(() => !isAlive(childPid));
    // With the tree gone there is nothing to stop, and the caller is told so.
    assert.equal(stopProcessTree(pid, force), false);
  });
}

test("a process is identified by the command line it was started with", async (t) => {
  const { pid, exited } = await tree(t);
  const commandLine = processCommandLine(pid);
  assert.ok(commandLine.includes("process-with-child.mjs") && commandLine.includes(MARKER), commandLine);

  stopProcessTree(pid, true);
  await exited;
  // A pid nothing runs under has no command line, so it can never pass for a known process.
  assert.equal(processCommandLine(pid), "");
});

async function eventually(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition not reached");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}
