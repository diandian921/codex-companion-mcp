#!/usr/bin/env node
// Minimal stdio MCP server that answers one question: does the connected client support MCP
// native Tasks? It logs (1) the client's declared capabilities at initialize (look for `tasks`)
// and (2) whether each tools/call carries a `task` field (task augmentation). It advertises a
// `tasks` server capability and a tool with execution.taskSupport = "optional", so a capable
// client is free to augment.
//
// Run it as a standalone MCP server in your real client, then call the `probe_task` tool once:
//
//   claude mcp add tasks-probe -- node /ABSOLUTE/PATH/scripts/probe-mcp-tasks.mjs
//   # then in a session: "call the probe_task tool"
//   cat ./tasks-probe.log            # (or $PROBE_LOG)
//
// Everything meaningful is written to the log file AND stderr; stdout is JSON-RPC only.

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const logPath = path.resolve(process.env.PROBE_LOG ?? "tasks-probe.log");
function log(line) {
  const stamped = `${new Date().toISOString()} ${line}\n`;
  fs.appendFileSync(logPath, stamped);
  process.stderr.write(stamped);
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}
function reply(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

log(`--- probe started, logging to ${logPath} ---`);

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }

  switch (msg.method) {
    case "initialize": {
      const caps = msg.params?.capabilities ?? {};
      const hasTasks = Object.prototype.hasOwnProperty.call(caps, "tasks");
      log(`initialize: client=${JSON.stringify(msg.params?.clientInfo ?? {})}`);
      log(`initialize: client capabilities = ${JSON.stringify(caps)}`);
      log(`==> CLIENT DECLARES tasks capability: ${hasTasks ? "YES" : "NO"}`);
      reply(msg.id, {
        protocolVersion: msg.params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {}, tasks: { list: true, cancel: true } },
        serverInfo: { name: "tasks-probe", version: "0.1.0" }
      });
      break;
    }
    case "notifications/initialized":
      break;
    case "tools/list":
      reply(msg.id, {
        tools: [
          {
            name: "probe_task",
            description: "Call this once so the probe can observe whether your client augments the request with a task.",
            inputSchema: { type: "object", properties: {}, additionalProperties: false },
            // Advertise that this tool can run as a task; a Tasks-capable client may augment.
            execution: { taskSupport: "optional" }
          }
        ]
      });
      break;
    case "tools/call": {
      const augmented = msg.params?.task !== undefined;
      log(`tools/call name=${msg.params?.name} task field present = ${augmented ? "YES" : "NO"}`);
      if (augmented) log(`tools/call task = ${JSON.stringify(msg.params.task)}`);
      log(`==> THIS CLIENT SENDS TASK-AUGMENTED REQUESTS: ${augmented ? "YES (native async works)" : "NO (plain request — blocking/auto-poll path)"}`);
      reply(msg.id, {
        content: [{
          type: "text",
          text: augmented
            ? "Task-augmented request received: your client supports MCP native Tasks."
            : "Plain request received: your client does not augment with tasks. See tasks-probe.log."
        }]
      });
      break;
    }
    case "ping":
      reply(msg.id, {});
      break;
    default:
      if (msg.id !== undefined) reply(msg.id, {});
      break;
  }
});
