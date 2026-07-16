process.once("message", () => {
  process.send?.({ type: "error", code: "CODEX_UNAVAILABLE", message: "Codex turn failed." });
  process.disconnect();
});
