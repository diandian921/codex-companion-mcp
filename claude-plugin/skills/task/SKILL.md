---
description: Delegate an investigation, fix, or implementation to host Codex
argument-hint: '[request]'
allowed-tools: mcp__codex__task, mcp__codex__status, mcp__codex__result
---

Call `mcp__codex__task` with the current working directory and `$ARGUMENTS` as the prompt. It is
write-capable only inside the mounted workspace and returns a durable job ID immediately.

Then call `mcp__codex__status` ONCE with that job ID to wait for completion — that call blocks and
streams progress until the job finishes, so do not poll it repeatedly. When it reports a terminal
status with `resultAvailable: true`, call `mcp__codex__result` with the same job ID and present that
complete result. Never claim to have the result from `status` alone.
