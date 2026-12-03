// Runs doctor-report as a program. The library has no effect on import; this file is what
// `node` starts, and it re-exports the library for the code that imported it from here.
import { doctor } from "./doctor-report.js";
import { isMainModule } from "./main-module.js";
export * from "./doctor-report.js";

if (isMainModule(import.meta.url)) {
  doctor().then((result) => {
    console.log(JSON.stringify(result, null, 2));
    if (!result.ready) process.exitCode = 1;
  }).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
