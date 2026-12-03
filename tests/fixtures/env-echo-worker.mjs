// Reports which of the probed environment variables reached the worker process, so a test
// can observe the supervisor's environment whitelist from the worker's side.
const probed = ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY", "COMPANION_TEST_SECRET"];
// Lower-case spellings are distinct variables everywhere except Windows.
if (process.platform !== "win32") probed.push("https_proxy", "http_proxy", "all_proxy", "no_proxy");

process.once("message", () => {
  const seen = Object.fromEntries(
    probed.flatMap((key) => (process.env[key] === undefined ? [] : [[key, process.env[key]]]))
  );
  process.send?.({ type: "result", execution: { result: { env: seen } } }, () => {
    if (process.connected) process.disconnect();
  });
});
