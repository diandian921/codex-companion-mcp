// Stands in for a daemon: takes the lock of the state root given as argument, says so, and
// stays alive until it is killed. It never releases the lock itself.
import { DaemonLock } from "../../src/server/daemon-lock.js";

const lock = DaemonLock.acquire(process.argv[2]!);
process.send?.("held");
// The lock lives as long as something refers to it.
setInterval(() => void lock, 1_000);
