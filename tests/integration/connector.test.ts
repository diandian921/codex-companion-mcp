import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { once } from "node:events";
import type { AddressInfo } from "node:net";

const connectorPath = path.join(process.cwd(), "claude-plugin", "scripts", "connector.mjs");

type Line = { at: number; text: string };

async function withConnector(
  t: import("node:test").TestContext,
  handler: (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => void,
  env: Record<string, string>,
  onLine: (line: Line) => void
): Promise<{ stdin: NodeJS.WritableStream; done: Promise<void> }> {
  const root = mkdtempSync(path.join(tmpdir(), "connector-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tokenFile = path.join(root, "token");
  writeFileSync(tokenFile, "y".repeat(40), { mode: 0o600 });

  const server: Server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const port = (server.address() as AddressInfo).port;

  const child = spawn(process.execPath, [connectorPath], {
    env: {
      ...process.env,
      CODEX_COMPANION_URL: `http://127.0.0.1:${port}/mcp`,
      CODEX_COMPANION_TOKEN_FILE: tokenFile,
      ...env
    },
    stdio: ["pipe", "pipe", "inherit"]
  });
  t.after(() => child.kill("SIGKILL"));

  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const text = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (text) onLine({ at: Date.now(), text });
    }
  });
  const done = once(child, "exit").then(() => undefined);
  return { stdin: child.stdin, done };
}

test("connector forwards SSE events incrementally, not buffered until the stream ends", async (t) => {
  const lines: Line[] = [];
  const gapMs = 250;
  const { stdin } = await withConnector(
    t,
    (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { first: true } })}\n\n`);
      setTimeout(() => {
        res.write(`data: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } })}\n\n`);
        res.end();
      }, gapMs);
    },
    {},
    (line) => lines.push(line)
  );
  stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call" })}\n`);

  await waitFor(() => lines.length >= 2, 5_000);
  assert.equal(lines.length, 2);
  assert.match(lines[0]!.text, /"first":true/);
  assert.match(lines[1]!.text, /"ok":true/);
  // The two events were written ~gapMs apart on the wire; incremental forwarding must preserve
  // that gap. A buffered (response.text) connector would deliver both lines at once.
  assert.ok(lines[1]!.at - lines[0]!.at >= gapMs - 80, `events arrived too close: ${lines[1]!.at - lines[0]!.at}ms`);
});

test("connector aborts on the inactivity timeout while headers arrived promptly", async (t) => {
  const lines: Line[] = [];
  const { stdin } = await withConnector(
    t,
    (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: {} })}\n\n`);
      // then go silent forever — the inactivity timer must fire.
    },
    { CODEX_COMPANION_INACTIVITY_TIMEOUT_MS: "200", CODEX_COMPANION_CONNECT_TIMEOUT_MS: "2000" },
    (line) => lines.push(line)
  );
  stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call" })}\n`);

  await waitFor(() => lines.some((line) => /inactivity timeout/.test(line.text)), 5_000);
  const error = lines.find((line) => /inactivity timeout/.test(line.text));
  assert.ok(error, `expected an inactivity error, got ${JSON.stringify(lines)}`);
  assert.match(error!.text, /"id":7/);
});

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition not reached");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
