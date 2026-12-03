process.once("message", (message) => {
  // Readiness completes normally; only the job execution hangs.
  if (message?.type === "probe") {
    process.send?.({
      type: "probe",
      probe: { available: true, authenticated: true, codexVersion: "0.144.1", backend: "app-server" }
    }, () => process.disconnect());
    return;
  }
  process.send?.({ type: "progress", phase: "running", summary: `pid:${process.pid}` });
  setInterval(() => {}, 1000);
});
