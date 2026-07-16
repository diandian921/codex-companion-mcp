---
description: Read a chunk of a large Codex Companion result artifact
argument-hint: '<artifact-id> [offset]'
allowed-tools: mcp__codex__artifact
---

Parse `$ARGUMENTS` as an artifact ID and optional byte offset. Call `mcp__codex__artifact` with a maximum chunk size of 65536. The returned data is base64-encoded UTF-8 JSON; decode it for the user and report `nextOffset` when `eof` is false.
