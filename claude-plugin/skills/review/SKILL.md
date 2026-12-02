---
description: Start a native read-only Codex review
argument-hint: '[base branch, otherwise working tree]'
allowed-tools: mcp__codex__review
---

Call `mcp__codex__review` for the current working directory. If `$ARGUMENTS` names a base branch, use `baseBranch`; otherwise use `uncommittedChanges`. Return the job ID and tell the user to use `/codex-mcp:status` or `/codex-mcp:result`. Do not modify files.
