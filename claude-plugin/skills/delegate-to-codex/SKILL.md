---
name: delegate-to-codex
description: Hand coding work to the Codex CLI on the host through the Codex Companion tools and report what it produced. Use when the user asks for Codex, wants a second opinion or an independent review of changes, or wants an investigation or implementation carried out by Codex.
allowed-tools: mcp__plugin_codex-mcp_codex__status, mcp__plugin_codex-mcp_codex__result, mcp__plugin_codex-mcp_codex__artifact, mcp__plugin_codex-mcp_codex__recent_jobs
---

# Delegating work to Codex

Codex runs on the host, outside this session, through this plugin's `codex` MCP server. Each
request becomes a job that keeps running after the tool call returns. The tools that only
observe a job are pre-approved above; starting or changing one asks for permission as usual.

## Choose the tool

- Review of local changes: `review`, with target `uncommittedChanges`, `baseBranch` or `commit`.
  For a deliberately hostile second look, `adversarial_review` with a `focus`.
- Diagnosis, research or implementation: `task`. Pass `readOnly: true` unless the user wants
  Codex to change files.
- A follow-up on work Codex already did: `resume` with the earlier `jobId`, sending only the
  new instruction.

Pass the current working directory as `cwd`, as an absolute path.

## Write the task prompt

Codex starts with none of this conversation. State the goal and what done looks like; the
files, errors or commands that matter; what must not change; and the shape of the answer you
need, such as findings with file and line or a summary of the edits. Give one job one task.

## Wait and report

If the tool call hands back the finished result itself, the job was followed for you: report
that result and skip the steps below. Otherwise the call returns a `jobId`:

1. Call `status` once with the `jobId`. It waits and streams progress; call it again only if it
   returns while the job is still running.
2. When the job is terminal and `resultAvailable` is true, call `result` with the same `jobId`.
   `status` never contains the answer.
3. If `result` returns an artifact reference, read it with `artifact` and `encoding: "utf8"`, or
   save it into the workspace with `export_result` and read the file.

Report Codex's answer as it stands: keep its findings, file paths and line numbers, and keep
what Codex marked as uncertain marked that way. After a review, present the findings and ask
which ones to act on before changing anything. If the job failed, report its `errorCode` and
message instead of doing the work in its place.
