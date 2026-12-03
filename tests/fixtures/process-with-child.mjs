// A process that starts a child of its own, reports the child's pid, and then idles with it.
import { spawn } from "node:child_process";

const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
  stdio: "ignore",
  // On Windows, Node ties an ordinary child to its parent: the system ends it when the parent
  // dies, so it would vanish even if only the parent were stopped. A detached child has no
  // such tie, like a process started by a program other than Node. Elsewhere a detached child
  // would leave the parent's process group, which is exactly what must not happen here.
  detached: process.platform === "win32"
});
process.send?.({ child: child.pid });
setInterval(() => {}, 1_000);
