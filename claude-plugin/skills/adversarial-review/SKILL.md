---
name: adversarial-review
description: Start a strict read-only Codex adversarial review
argument-hint: '[focus]'
allowed-tools: mcp__plugin_codex-mcp_codex__adversarial_review
disable-model-invocation: true
---

Call `mcp__plugin_codex-mcp_codex__adversarial_review` for the current working directory and pass `$ARGUMENTS` as focus. Return the job ID only; do not fix findings.
