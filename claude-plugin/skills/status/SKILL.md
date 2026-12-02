---
name: status
description: Wait for a Codex Companion job and show its status
argument-hint: '<job-id>'
allowed-tools: mcp__plugin_codex-mcp_codex__status, mcp__plugin_codex-mcp_codex__result
disable-model-invocation: true
---

Call `mcp__plugin_codex-mcp_codex__status` once with `$ARGUMENTS` as `jobId`. This call blocks until the job
finishes (streaming progress meanwhile), so wait for it to return — do not call it again in a
tight loop. If it returns while the job is still running (the wait window elapsed), call it once
more. When it reports a terminal status with `resultAvailable: true`, call `mcp__plugin_codex-mcp_codex__result`
with the same job ID and present that complete result. Never claim to have the result from
`status` alone.
