import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { loadSkills } from "@modelcontextprotocol/server/ext/skills/node";
import * as z from "zod/v4";

import {
  TokenAuthenticator,
  hashToken,
  parseCapabilities,
  type ClientCapability
} from "../../src/auth/token-authenticator.js";
import type { CodexBackend } from "../../src/backend/codex-backend.js";
import { JobStore } from "../../src/jobs/job-store.js";
import { createCompanionMcpServer } from "../../src/mcp/create-server.js";
import { WorkspacePolicy } from "../../src/policy/workspace-policy.js";
import { createHttpGateway } from "../../src/server/http-gateway.js";
import { startDaemon } from "../../src/server/main.js";
import { generateClientToken } from "../../src/server/token-cli.js";
import { CompanionService } from "../../src/service/companion-service.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tokens = { skilled: "s".repeat(48), plain: "t".repeat(48) };
const SKILLS = "io.modelcontextprotocol/skills";
const TASKS = "io.modelcontextprotocol/tasks";
const SKILL_URI = "skill://delegate-to-codex/SKILL.md";

const backend: CodexBackend = {
  async probe() {
    return { available: true, authenticated: true, codexVersion: "test", backend: "app-server" };
  },
  async review() { throw new Error("unused"); },
  async task() { throw new Error("unused"); },
  async transfer() { throw new Error("unused"); }
};

/** A client of the handshake revisions, connected to `url` with `token`. */
async function connect(url: URL, token: string): Promise<Client> {
  const client = new Client({ name: "skills-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { Authorization: `Bearer ${token}` } }
  }));
  return client;
}

// One request of the 2026-07-28 revision, which has no connection: the request says who is
// asking and what it supports.
async function stateless(url: URL, token: string, method: string, params: Record<string, unknown>) {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": method,
      ...(typeof params.uri === "string" ? { "mcp-name": params.uri } : {})
    },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "skills-test", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {}
        }
      }
    })
  });
  const text = await response.text();
  const payload = (response.headers.get("content-type") ?? "").includes("text/event-stream")
    ? text.split(/\r?\n/).filter((line) => line.startsWith("data:")).at(-1)!.slice(5)
    : text;
  return JSON.parse(payload) as { result?: Record<string, unknown>; error?: { code: number } };
}

// A gateway over a real service that offers the skills this repository ships: the catalog is
// loaded once and handed to the server built for each request.
async function gateway(t: TestContext) {
  const skills = await loadSkills(path.join(repoRoot, "skills"), { strict: true });
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "companion-mcp-skills-")));
  const store = new JobStore(path.join(root, "jobs.sqlite3"));
  const service = new CompanionService({
    backend,
    store,
    policy: new WorkspacePolicy({ hostRoot: root, clientRoots: [root] })
  });
  const capabilities: Record<string, ClientCapability[]> = {
    skilled: ["review", "write", "skills"],
    plain: ["review", "write"]
  };
  const listener = createHttpGateway({
    authenticator: new TokenAuthenticator(Object.entries(tokens).map(([clientId, token]) => ({
      clientId, tokenHash: hashToken(token), enabled: true, capabilities: capabilities[clientId]!
    }))),
    createServer: async (client) => createCompanionMcpServer({
      backend,
      publicRoots: [root],
      service,
      skills,
      clientId: client.clientId,
      capabilities: client.capabilities ?? []
    })
  }).listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => listener.once("listening", resolve));
  const clients: Client[] = [];
  t.after(async () => {
    await Promise.all(clients.map((client) => client.close()));
    listener.closeAllConnections();
    listener.close();
    await service.shutdown();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const url = new URL(`http://127.0.0.1:${(listener.address() as AddressInfo).port}/mcp`);
  return {
    url,
    async connect(token: string) {
      const client = await connect(url, token);
      clients.push(client);
      return client;
    }
  };
}

/** The markdown after a skill file's front matter, with one kind of line ending. */
function body(markdown: string): string {
  const text = markdown.split("\r\n").join("\n");
  return text.slice(text.indexOf("\n---\n", 4) + 5);
}

test("a client allowed to load skills gets the delegation skill over MCP", async (t) => {
  const { url, connect: connectAs } = await gateway(t);
  const client = await connectAs(tokens.skilled);
  const skills = new SkillsClient(client);
  assert.equal(skills.supported, true);

  const listing = await skills.list();
  assert.deepEqual(listing.invalid, []);
  assert.deepEqual(listing.skills.map((skill) => skill.frontmatter.name), ["delegate-to-codex"]);
  const [skill] = listing.skills;
  assert.equal(skill!.uri, SKILL_URI);
  assert.match(String(skill!.frontmatter.description), /Codex/);

  // The skill arrives whole and is the text the SDK's client verified against its digest.
  const file = await skills.read(skill!);
  assert.equal(file.verified, true);
  assert.match(file.body ?? "", /## Choose the tool/);

  // It is written for any client: nothing in it depends on how one client happens to prefix or
  // pre-approve tools.
  const text = file.text ?? "";
  assert.doesNotMatch(text, /mcp__|allowed-tools|plugin/i);
  // What it tells the model to call exists on this server under that name, with those inputs
  // and those fields in the answer.
  const tools = new Map((await client.listTools()).tools.map((tool) => [tool.name, tool]));
  const used: Record<string, { inputs?: string[]; outputs?: string[] }> = {
    review: { inputs: ["cwd", "target"] },
    adversarial_review: { inputs: ["focus"] },
    task: { inputs: ["readOnly"] },
    resume: { inputs: ["jobId"] },
    status: { inputs: ["jobId", "waitMs", "afterSeq"], outputs: ["nextSeq", "resultAvailable", "errorCode"] },
    result: { inputs: ["jobId"] },
    artifact: { inputs: ["encoding"] },
    export_result: {}
  };
  for (const [name, { inputs = [], outputs = [] }] of Object.entries(used)) {
    const tool = tools.get(name);
    assert.ok(tool, `${name} should be a tool of this server`);
    assert.ok(text.includes(`\`${name}\``), `the skill should mention ${name}`);
    for (const [fields, schema] of [[inputs, tool.inputSchema], [outputs, tool.outputSchema]] as const) {
      for (const field of fields) {
        assert.ok(JSON.stringify(schema).includes(`"${field}"`), `${name} should have ${field}`);
        assert.ok(text.includes(field), `the skill should mention ${field}`);
      }
    }
  }

  // A client of the 2026-07-28 revision finds and reads the same skill, next to what the
  // server offered before.
  const discovered = (await stateless(url, tokens.skilled, "server/discover", {})).result as {
    capabilities: { extensions?: Record<string, unknown> };
  };
  assert.deepEqual(Object.keys(discovered.capabilities.extensions ?? {}).sort(), [SKILLS, TASKS]);
  const listed = (await stateless(url, tokens.skilled, "skills/list", {})).result as { skills: Array<{ uri: string }> };
  assert.deepEqual(listed.skills.map((entry) => entry.uri), [SKILL_URI]);
  const read = (await stateless(url, tokens.skilled, "resources/read", { uri: SKILL_URI })).result as {
    contents: Array<{ text: string }>;
  };
  assert.equal(read.contents[0]!.text, text);
});

test("a client not allowed to load skills is offered none", async (t) => {
  const { url, connect: connectAs } = await gateway(t);
  const plain = await connectAs(tokens.plain);
  assert.equal(new SkillsClient(plain).supported, false);
  assert.equal(plain.getServerCapabilities()?.resources, undefined);
  await assert.rejects(plain.request({ method: "skills/list", params: {} }, z.looseObject({})), /-32601|not found/i);
  await assert.rejects(plain.readResource({ uri: SKILL_URI }), /-32601|not found/i);

  const discovered = (await stateless(url, tokens.plain, "server/discover", {})).result as {
    capabilities: { resources?: unknown; extensions?: Record<string, unknown> };
  };
  assert.deepEqual(Object.keys(discovered.capabilities.extensions ?? {}), [TASKS]);
  assert.equal(discovered.capabilities.resources, undefined);
  // No route leads to a skill: to this client the methods that list or read one do not exist.
  for (const [method, params] of [
    ["skills/list", {}],
    ["skills/get", { uri: SKILL_URI }],
    ["resources/list", {}],
    ["resources/templates/list", {}],
    ["resources/read", { uri: SKILL_URI }],
    ["resources/directory/read", { uri: "skill://delegate-to-codex/" }]
  ] as const) {
    assert.equal((await stateless(url, tokens.plain, method, params)).error?.code, -32601, method);
  }
  // It is the same server otherwise.
  const skilled = await connectAs(tokens.skilled);
  assert.deepEqual(
    (await plain.listTools()).tools.map((tool) => tool.name),
    (await skilled.listTools()).tools.map((tool) => tool.name)
  );
});

test("the skill served over MCP and the plugin's copy give the same guidance", () => {
  const served = readFileSync(path.join(repoRoot, "skills", "delegate-to-codex", "SKILL.md"), "utf8");
  const plugin = readFileSync(path.join(repoRoot, "claude-plugin", "skills", "delegate-to-codex", "SKILL.md"), "utf8");
  assert.equal(body(served), body(plugin));
  assert.ok(body(served).length > 500);
  // Same name and description too; the plugin's copy adds only what Claude Code reads.
  const header = (markdown: string, key: string) =>
    markdown.split(/\r?\n/).find((line) => line.startsWith(`${key}:`));
  for (const key of ["name", "description"]) assert.equal(header(served, key), header(plugin, key));
});

test("the daemon offers the skills it ships to a client whose token was created for them", async (t) => {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "companion-daemon-skills-")));
  const stateRoot = path.join(root, "state");
  let running: ReturnType<typeof startDaemon> | undefined;
  t.after(async () => {
    await running?.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  // Capabilities as an operator names them on a command line. A misspelt one is refused, so a
  // token is never quietly created with less than was asked for.
  assert.throws(() => parseCapabilities("review,skill"), /Invalid capability/);
  const tokenFiles = { skilled: path.join(root, "token-skilled"), plain: path.join(root, "token-plain") };
  generateClientToken({
    clientId: "skilled", stateRoot, tokenFile: tokenFiles.skilled, allowedRoots: [root],
    capabilities: parseCapabilities("review,skills")
  });
  // A token created without naming capabilities cannot load skills.
  generateClientToken({ clientId: "plain", stateRoot, tokenFile: tokenFiles.plain, allowedRoots: [root] });

  // What a client sees from a daemon whose project folder is `projectRoot`.
  async function served(projectRoot: string, tokenFile: string) {
    running = startDaemon({
      HOME: root,
      USERPROFILE: root,
      PATH: path.join(root, "no-binaries"),
      CODEX_COMPANION_PROJECT_ROOT: projectRoot,
      CODEX_COMPANION_STATE_ROOT: stateRoot,
      CODEX_COMPANION_WORKSPACE: root,
      CODEX_COMPANION_PUBLIC_ROOTS: root,
      CODEX_COMPANION_PORT: "0"
    });
    const { listener } = running;
    if (!listener.listening) await new Promise<void>((resolve) => listener.once("listening", resolve));
    const url = new URL(`http://127.0.0.1:${(listener.address() as AddressInfo).port}/mcp`);
    const client = await connect(url, readFileSync(tokenFile, "utf8").trim());
    try {
      const skills = new SkillsClient(client);
      return {
        skills: skills.supported ? (await skills.list()).skills.map((skill) => skill.frontmatter.name) : undefined,
        tools: (await client.listTools()).tools.length
      };
    } finally {
      await client.close();
      await running.close();
      running = undefined;
    }
  }

  const shipped = await served(repoRoot, tokenFiles.skilled);
  assert.deepEqual(shipped.skills, ["delegate-to-codex"]);
  assert.equal((await served(repoRoot, tokenFiles.plain)).skills, undefined);

  // A daemon without usable skills still serves its tools; it offers no skills at all rather
  // than a part of them.
  const bare = path.join(root, "no-skills");
  mkdirSync(bare);
  const broken = path.join(root, "broken-skill");
  mkdirSync(path.join(broken, "skills", "delegate-to-codex"), { recursive: true });
  writeFileSync(path.join(broken, "skills", "delegate-to-codex", "SKILL.md"), "# No front matter\n");
  mkdirSync(path.join(broken, "skills", "sound"));
  writeFileSync(path.join(broken, "skills", "sound", "SKILL.md"), "---\nname: sound\ndescription: A valid skill.\n---\n\nBody.\n");
  for (const projectRoot of [bare, broken]) {
    assert.deepEqual(await served(projectRoot, tokenFiles.skilled), { skills: undefined, tools: shipped.tools });
  }
});
