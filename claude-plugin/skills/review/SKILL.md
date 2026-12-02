---
name: review
description: Start a native read-only Codex review
argument-hint: '[base branch, otherwise working tree]'
allowed-tools: mcp__plugin_codex-mcp_codex__review
disable-model-invocation: true
---

Call `mcp__plugin_codex-mcp_codex__review` for the current working directory. If `$ARGUMENTS` names a base branch, use `baseBranch`; otherwise use `uncommittedChanges`. If the call hands back the finished review itself, present it. Otherwise return the job ID and tell the user to use `/codex-mcp:status` or `/codex-mcp:result`. Do not modify files.
