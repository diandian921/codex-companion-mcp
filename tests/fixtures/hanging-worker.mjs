process.once("message", () => {
  process.send?.({ type: "progress", phase: "running", summary: `pid:${process.pid}` });
  setInterval(() => {}, 1000);
});
