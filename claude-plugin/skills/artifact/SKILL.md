---
name: artifact
description: Read a chunk of a large Codex Companion result artifact
argument-hint: '<artifact-id> [offset]'
allowed-tools: mcp__plugin_codex-mcp_codex__artifact
disable-model-invocation: true
---

Parse `$ARGUMENTS` as an artifact ID and optional byte offset. Call `mcp__plugin_codex-mcp_codex__artifact` with `encoding` set to `utf8`. The returned `data` is a piece of the result's JSON text; present it to the user and report `nextOffset` when `eof` is false.
