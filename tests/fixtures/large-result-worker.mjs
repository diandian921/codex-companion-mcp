// Mirrors the fixed worker's final-send contract: emit a multi-megabyte result and only
// disconnect after the IPC channel confirms the flush. The old code disconnected immediately,
// which silently dropped large messages.
const bytes = Number(process.env.LARGE_RESULT_BYTES ?? 20_000_000);

process.once("message", () => {
  const message = {
    type: "result",
    execution: {
      result: { finalMessage: "x".repeat(bytes) },
      threadId: "11111111-1111-4111-8111-111111111111"
    }
  };
  process.send?.(message, (error) => {
    if (error) console.error(`send failed: ${error.message}`);
    if (process.connected) process.disconnect();
  });
});
