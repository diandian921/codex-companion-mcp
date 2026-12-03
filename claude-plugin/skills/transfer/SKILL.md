---
name: transfer
description: Transfer the current Claude session into a resumable host Codex thread
argument-hint: ''
allowed-tools: Bash(node:*), mcp__plugin_codex-mcp_codex__transfer
disable-model-invocation: true
---

Run `node "${CLAUDE_PLUGIN_ROOT}/scripts/upload-transcript.mjs"` exactly once. Read only its JSON `uploadId`, then call `mcp__plugin_codex-mcp_codex__transfer` with that upload ID and the current working directory. If the call hands back the finished result itself, present it; otherwise return the durable job ID. Never place transcript content in an MCP tool argument or output.
