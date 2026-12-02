---
name: rescue
description: Delegate an investigation, fix, or implementation to host Codex
argument-hint: '[request]'
allowed-tools: mcp__plugin_codex-mcp_codex__task
disable-model-invocation: true
---

Call `mcp__plugin_codex-mcp_codex__task` with the current working directory and `$ARGUMENTS` as the prompt. It is write-capable inside the mounted workspace. If the call hands back the finished result itself, present it; otherwise return the durable job ID.
