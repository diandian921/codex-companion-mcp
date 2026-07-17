---
description: Check a Codex Companion job once; designed to be run on an interval
argument-hint: '<job-id>'
allowed-tools: mcp__codex__status, mcp__codex__result
---

Check job `$ARGUMENTS` exactly once and return quickly — this command is meant to be run on a
timer (e.g. wrapped in `/loop`), so it must not block:

1. Call `mcp__codex__status` with `jobId=$ARGUMENTS` and `waitMs: 0` (a non-blocking snapshot).
2. If the job status is terminal (`completed`, `failed`, `cancelled`, or `interrupted`), call
   `mcp__codex__result`, present the complete result, and tell me the job is finished so the
   watch loop can be stopped.
3. If it is still `queued` or `running`, report one concise line only — the status, roughly how
   long it has been running, and the `typicalDurationMs` hint if present (so I know about how much
   longer to expect) — and stop. Do not dump progress events or re-check in a loop yourself.

Use the `typicalDurationMs` hint (median duration of past jobs of this kind) to suggest a sensible
interval: check near that value first, and widen the interval if the job keeps running.
