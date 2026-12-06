# Codex Companion MCP

English | [简体中文](README.zh-CN.md)

Lets several agents on one machine (Claude Code, OpenCode and others, on the host or in containers)
use **the same** host Codex through one MCP gateway: one sign-in, one set of workspaces, and Codex
credentials that never leave the host.

## The problem

You are signed in to Codex on the host and want other agents to hand work to it: a Claude Code
running in a container, another client on the host, or the same session asking for a second
opinion. The direct ways all cost something:

- Mounting `~/.codex` or the whole HOME into a container hands the container your Codex sign-in,
  and with it any boundary you meant to keep.
- Installing and signing in to Codex again in every container copies the credentials and lets each
  copy's configuration drift.
- Waiting for Codex inside the caller fails on long runs: a Codex job often takes minutes, the tool
  call times out, and a dropped connection loses the result.

What is needed is three things: **credentials stay on the host**, **each client gets only what it
should**, and **a job lives independently of the call that started it**.

## The idea: one path, two identities

1. **The host daemon** alone holds the Codex sign-in. It starts Codex and limits where it runs and
   whether it may write.
2. **Each client** holds only a gateway token issued to it. The token fixes the client's profile,
   capabilities, usable directories and concurrency. It is not an OpenAI API key, nor a Codex or
   Claude sign-in; the daemon keeps only its SHA-256 hash.

Jobs live in the daemon's SQLite database and advance as `jobId → status → result`. A client can
disconnect, reconnect or switch sessions and still collect the result.

```mermaid
flowchart LR
  subgraph Clients["Local clients"]
    HostClaude["Host Claude Code<br/>local token"]
    ContainerClaude["Container Claude Code / OpenCode<br/>sandboxed token"]
  end

  subgraph Host["Host"]
    Gateway["Codex Companion daemon<br/>127.0.0.1:47831/mcp"]
    Store["SQLite<br/>client / job / result"]
    Worker["One worker per job<br/>read-only or workspace-write"]
    Codex["codex app-server"]
    Auth["~/.codex/auth.json"]
    Workspace["Allowed workspace"]
  end

  HostClaude -->|"Bearer token"| Gateway
  ContainerClaude -->|"host.docker.internal + Bearer token"| Gateway
  Gateway --> Store
  Gateway --> Worker
  Worker --> Codex
  Codex -. "read by host processes only" .-> Auth
  Worker --> Workspace
```

## Choose a setup

| Your situation | Do this | Client profile |
|---|---|---|
| Host only; Claude Code runs directly on this machine | [Install the plugin only](#host-only-install-the-plugin) | `local` |
| Claude Code or another agent runs in a container | [Install the host daemon, then give the container a token](#containers-install-the-host-daemon) | `sandboxed` |

Both share the `~/.codex-companion` state directory; only one daemon can run at a time.

## Requirements

- macOS. The resident service is a LaunchAgent. CI also runs the tests on Linux and Windows, but
  running Codex on a Windows host has not been validated.
- Node.js 22.13+ (uses the built-in `node:sqlite`).
- `codex` installed and signed in on the host. No particular version is required; see
  [Codex compatibility](#codex-compatibility).
- For containers, also: the container reaches the host as `host.docker.internal`, the host
  workspace is mounted at an explicit absolute path in the container (`/workspace` below), and
  Claude Code is installed in it. The examples use a container named `cc` whose user HOME is
  `/home/claude`.

## Host only: install the plugin

```bash
claude plugin marketplace add diandian921/codex-companion-mcp
claude plugin install codex-mcp@codex-companion-local
```

Then start a new Claude Code session. Nothing needs to be built, and no resident service installed.

When the plugin's connector finds no daemon running on this machine, it starts the one the plugin
carries (`claude-plugin/runtime/`):

- On first start the daemon issues you a `local` token, stored in
  `~/.config/codex-companion/local-token` and reused afterwards. It lets Codex work in any host
  directory with your own `~/.codex` configuration.
- The daemon exits after 15 minutes with no requests and no queued or running jobs; the next call
  starts it again, with no need to restart the session. `CODEX_COMPANION_IDLE_EXIT_MS` changes the
  period (at least 100 ms; it cannot be turned off).
- The connector sends the token only to a daemon that proves it holds that token: it sends a nonce
  to `/healthz` and the daemon answers with an HMAC keyed by the token's hash. If another program
  owns the port, the connector reports it and does not send the token. `/codex-mcp:transfer` and
  the Stop gate use the same token under the same rule.
- State and logs are in `~/.codex-companion/`; the log file is `logs/daemon.log`.

The connector does not start a daemon of its own, and connects to the configured one instead, when
`~/.config/codex-companion/token` exists, `CODEX_COMPANION_TOKEN_FILE` is set, it runs in a
container, the gateway address is not `127.0.0.1` or `localhost`, the macOS resident service is
installed, or `CODEX_COMPANION_AUTOSTART=0` is set.

**To turn it off**: `node <plugin dir>/runtime/dist/cli/main.js token revoke local`. The revocation
lasts: the daemon issues no new token for it, and the connector reports the revocation along with the
full command that enables it again (`token rotate local … --profile=local`). Once enabled again,
a running session uses the new token on its next call.

**To move to the resident service**: let the plugin's daemon exit when idle (or end it), then run
`install` as described in the next section.

## Containers: install the host daemon

### 1. Build and install

From the repository root:

```bash
npm ci
npm run typecheck
npm test
npm run build
node dist/cli/main.js install
node dist/cli/main.js doctor
```

`install`:

- writes and loads `~/Library/LaunchAgents/com.local.codex-companion-mcp.plist`, keeping the daemon
  on `127.0.0.1:47831`;
- creates the state directory `~/.codex-companion`;
- issues two `sandboxed` tokens: the host client `host-claude` (`~/.config/codex-companion/token`)
  and the container client `cc` (`~/.codex-companion/tokens/cc`);
- records the current shell's [daemon configuration](#daemon-configuration) in the LaunchAgent.
  After changing it, run `npm run build` and `install` again.

### 2. Put the `cc` token in the container

Keep the token out of command arguments, the clipboard and logs; write it through stdin:

```bash
docker exec cc mkdir -p /home/claude/.config/codex-companion
docker exec -i cc sh -lc 'umask 077; dd of=/home/claude/.config/codex-companion/token.new status=none; mv -f /home/claude/.config/codex-companion/token.new /home/claude/.config/codex-companion/token' < ~/.codex-companion/tokens/cc
docker exec cc stat -c '%U:%G %a %n' /home/claude/.config/codex-companion/token
```

Expect owner `claude:claude` and mode `600`.

### 3. Install the plugin in the container

The repository's path in the container is its path within the host workspace under the mount
point. For a host checkout at `/Users/me/workspace/myworkspace/codex-companion-mcp` with
`/Users/me/workspace` mounted at `/workspace`:

```bash
CONTAINER_PROJECT=/workspace/myworkspace/codex-companion-mcp
CLAUDE=/home/claude/.npm-global/bin/claude

docker exec cc test -f "$CONTAINER_PROJECT/.claude-plugin/marketplace.json"
docker exec cc $CLAUDE plugin validate "$CONTAINER_PROJECT"
docker exec cc $CLAUDE plugin marketplace add "$CONTAINER_PROJECT" --scope user
docker exec cc $CLAUDE plugin install codex-mcp@codex-companion-local --scope user
```

If the marketplace is already registered, use `plugin marketplace update codex-companion-local`
instead of `add`. The plugin is named `codex-mcp` and does not replace the official
`codex@openai-codex` plugin. Start a new Claude Code session after installing or updating it.

### 4. Check

```bash
docker exec cc node -e 'fetch("http://host.docker.internal:47831/healthz").then(async r => console.log(r.status, await r.text()))'
```

Then run `/codex-mcp:setup` in a new Claude Code session in the container.

## Use

### Commands

| Command | Purpose | Codex sandbox |
|---|---|---|
| `/codex-mcp:setup` | Check the daemon, Codex sign-in, compatibility, profile, usable directories and capabilities | — |
| `/codex-mcp:review` | Code review | always `read-only` |
| `/codex-mcp:adversarial-review` | Challenge the implementation, trade-offs and hidden assumptions | always `read-only` |
| `/codex-mcp:task` | Investigate, fix or implement | up to `workspace-write` |
| `/codex-mcp:rescue` | Hand a stuck problem to Codex | up to `workspace-write` |
| `/codex-mcp:status` | Wait for a job, streaming its progress | — |
| `/codex-mcp:result` | Get a finished job's result | — |
| `/codex-mcp:artifact` | Read a very large result in chunks | — |
| `/codex-mcp:cancel` | Cancel a queued or running job | — |
| `/codex-mcp:transfer` | Import a Claude session into a Codex thread that can be resumed | — |

These commands are plugin skills and run only when you type them. A further skill,
`delegate-to-codex`, is one Claude invokes itself: when you ask to hand work to Codex or want a
second opinion, it guides Claude to choose the tool, wait, and report the result as it stands. Only
the tools that read status and results skip the permission prompt; starting and cancelling jobs ask
as usual.

### How a job runs

```text
review / task → jobId → status (blocks, streams progress) → result → report
```

- `status` gives lifecycle only, never the result. With a progress token it blocks for up to 120
  seconds, streaming events and heartbeats; if the job is still running when the window ends, call
  it again. `waitMs: 0` takes a non-blocking snapshot.
- When the job is finished and `resultAvailable` is true, `result` returns the body. A very large
  result becomes an artifact with its length and SHA-256; read it with `artifact`
  (`encoding: "utf8"` gives text chunks) or write it into the workspace with `export_result`.
- The last complete assistant message is saved as the job runs, so `result` still returns it if the
  worker is interrupted while finishing.
- After a disconnect, `recent_jobs` finds your own job ids again.
- A client that declares the MCP Tasks extension (MCP revision 2026-07-28) follows jobs as tasks:
  the task id is the job id, it polls `tasks/get` and cancels with `tasks/cancel`, and a completed
  task carries the `result` answer. Both paths share the same jobs, ownership checks and retention.
- After a daemon restart, queued jobs carry on; running ones are marked `interrupted`, and writes
  are never re-run automatically.
- The one `/mcp` endpoint serves both MCP revision 2026-07-28 (no handshake; each request carries
  its protocol version) and the earlier handshake revisions; the connector adds the headers the
  newer revision requires.

### What Codex can use

It depends on the client's profile. Observed on Codex 0.172.0:

| | `sandboxed` | `local` |
|---|---|---|
| Codex home | The daemon's own `~/.codex-companion/codex-home`, linking only the host's `auth.json` | Your own `~/.codex` |
| MCP servers | Only those the client's token names, [defined in the isolated home](#give-container-clients-skills-and-mcp-servers), and only in jobs that may write | All of yours |
| Plugins, and the apps of your ChatGPT account (`codex_apps`) | Not loaded. If Codex would still load any, the daemon refuses to start it | Loaded |
| Skills installed on this machine (`~/.codex/skills`, `~/.agents/skills`) | Only those under the directories in `CODEX_COMPANION_SHARED_SKILLS`; none by default | Loaded |
| Skills in the repository (`.agents/skills` in the project) | Loaded | Loaded |
| Codex's built-in system skills | Loaded | Loaded |
| The project's `.codex/config.toml` | Not loaded: the isolated home trusts no project | Per your own trust settings |
| Environment variables | Only `PATH`, `HOME`, `TMPDIR`, `LANG`, `LC_ALL`, `NODE_EXTRA_CA_CERTS` and proxy variables | The same; MCP servers that rely on shell variables may fail to start |

An MCP client without this plugin sees only the tools. Give its token the `skills` capability and
the daemon offers the same `delegate-to-codex` guidance through the MCP skills extension
(`io.modelcontextprotocol/skills`). Do not give it to a Claude Code that has the plugin, or it will
see the skill twice. The daemon reads `skills/` once at start: if any skill there is invalid, none
is offered and the log says why; after changing those files, restart the daemon.

### Give container clients skills and MCP servers

**Skills** are instructions, and any script they carry runs in the job's Codex sandbox. Share
whole directories of them with every sandboxed client:

```bash
CODEX_COMPANION_SHARED_SKILLS="$HOME/.agents/skills" node dist/cli/main.js install
```

`install` records the setting from the shell it runs in, so give it again whenever you run
`install`, upgrades included; without it the links are removed. Each skill in those directories
(a subdirectory holding `SKILL.md`; names starting with a dot are skipped) is linked into `~/.codex-companion/runtime-home/.agents/skills`, where the isolated Codex
reads its user's skills. The links are brought up to date whenever a job starts, so a skill
installed later is picked up without a restart. When two directories have a skill of the same
name, the first listed wins.

**MCP servers** run on the host as your user, outside the sandbox Codex gives the turn, with the
credentials their configuration carries. So each client gets only the servers its token names:

1. Define the server in the isolated home, `~/.codex-companion/codex-home/config.toml`, switched off.
   Jobs start with a minimal environment, so put what the server needs in its `env`:

   ```toml
   [mcp_servers.docs]
   command = "npx"
   args = ["-y", "@example/docs-mcp"]
   env = { DOCS_API_KEY = "..." }
   enabled = false
   ```

2. Name it in the client's token, then copy the new token into the container as in
   [step 2](#2-put-the-cc-token-in-the-container):

   ```bash
   node dist/cli/main.js token rotate cc ~/.codex-companion/tokens/cc --roots=/workspace --capabilities=review,write,transfer --mcp-servers=docs
   ```

The client's `task` and `resume` jobs then start Codex with `-c mcp_servers.docs.enabled=true`
and `-c mcp_servers.docs.default_tools_approval_mode=approve`: a job's approval policy is `never`,
under which Codex refuses any MCP tool call it would ask about, so every tool of a named server
runs without asking. Name a server only if all of its tools may run that way.
Reviews, adversarial reviews and read-only tasks never get MCP servers, so they stay read-only.
`/codex-mcp:setup` lists the servers a client has. A job naming a server the isolated home does
not define fails before Codex starts. Plugins cannot be shared this way.

### Stop review gate (off by default)

The plugin carries a Stop hook that asks Codex for a read-only review when Claude ends a turn. It
is off by default and makes no requests. To turn it on, create `~/.config/codex-companion/config.json`
in the client's HOME:

```json
{ "stopGateEnabled": true, "disabledSessions": [] }
```

The daemon combines the client, the session, a fingerprint of the reply and a fingerprint of the
Git workspace: an unchanged state reuses its verdict, and a changed reply or repository is reviewed
again. If the daemon or Codex is unavailable, the hook says so and lets the turn end. Run the real
task/resume/status/result/cancel flow first before turning it on.

## Codex compatibility

The daemon does not decide by version number whether Codex can serve. Each time it checks
readiness, it asks Codex:

- **App-server methods**: `codex app-server generate-json-schema` lists the methods Codex offers,
  which are checked against those the gateway calls. Without a method a review needs, nothing
  starts; without only a method task, resume or transfer needs, review alone is allowed.
- **Downstream isolation** (isolated home only): an App Server is started the way a job starts
  one, and `config/read` must show no MCP server or plugin enabled; a client's jobs switch on only
  the MCP servers its token names. Startup flags cannot be
  relied on for this: on Codex 0.172.0 `-c mcp_servers={}` and `-c plugins={}`, meant to switch
  them off, have no effect. Signed in, Codex also adds a `codex_apps` server for the apps of the
  account that no `mcp_servers` entry names; jobs start with `-c features.apps=false`, which does
  hold, and the check confirms `config/read` reports it off.

Both apply in every compatibility mode. If Codex cannot answer one of them (for example, the schema
subcommand is gone), that part is reported as not checked in `setup` and `doctor` and stops nothing.

A **validated version set** (default `0.144.1`, the version the real end-to-end tests ran against)
is available to pin versions if you want to:

| `CODEX_COMPANION_CODEX_VERSION_MODE` | Versions outside the set |
|---|---|
| `warn` (default) | Noted only |
| `review-warn` | Native read-only review only |
| `strict` | Everything refused |

## Security boundary

This project serves **local clients controlled by one macOS user**. It is not an internet service
or a hostile multi-tenant system.

**What it guarantees:**

- The daemon listens on loopback only and checks the Host header; a request with an `Origin`
  header is accepted only from web pages on those host names.
- Every MCP and upload request needs a client token. Rotating or revoking a token takes effect on
  the next request.
- Jobs, threads, results, artifacts and cancellation are checked for ownership; another client's
  job does not exist for you.
- A `sandboxed` client names paths only within the configured workspace roots; `..`, sibling
  prefixes and symbolic-link escapes are refused.
- Reviews are always `read-only`, and no MCP server is switched on for them or any other read-only
  job; tasks are at most `workspace-write`; the approval policy is always `never`. There is no `danger-full-access`, arbitrary environment, arbitrary App Server
  method or arbitrary `CODEX_HOME`: the token's profile decides the home, and a request cannot.
- A container needs no Codex credentials and should have none. `CODEX_COMPANION_URL` accepts only
  `/mcp` on `http://127.0.0.1`, `http://localhost` or `http://host.docker.internal`, so the token
  cannot be sent elsewhere.
- Uploaded transcripts are validated as they stream, size-limited, bound to their owner, private
  and short-lived. Artifacts are written privately and atomically, checked by length and SHA-256,
  and readable only by the job's owner.
- Inputs, results, events and artifacts are kept for 7 days by default and removed continuously.
  Ordinary logs never record tokens, full prompts, source code, transcripts or reasoning.

**What it does not guarantee:**

- `sandboxed` limits **where a job runs and writes**, not what Codex can **read**. Codex runs as
  the host user, and its read-only sandbox may not stop reads outside the workspace (not yet
  verified against real Codex). If so, a client with a token can have Codex read anything the host
  user can, including a `local` token.
- A client with a token can have Codex read the worker's environment, including proxy addresses
  that may carry credentials.
- An MCP server a token names acts for that client with your user's rights and the server's own
  credentials, and nothing in the gateway limits what it does. Name one only for a client you
  would trust with those credentials.
- A shared skill's files can be read by every sandboxed client's Codex.
- The threads Codex stores itself (used by `resume`) are outside the 7-day retention.

So: **issue tokens only to clients you trust**. Grant `host_transfer_path` only to clients on the
host; a container client uploads its transcript instead of having the daemon read the host's
`~/.claude/projects`.

## Reference

### Client profiles and capabilities

| | `sandboxed` (default) | `local` |
|---|---|---|
| For | Clients not fully trusted, such as containers | The host user's own clients on this machine |
| Paths | Only under the `--roots` given (such as `/workspace`), mapped onto the host workspace | Host paths as they are; any directory unless `--roots` is given |
| Codex home | The isolated home | The host's `~/.codex` |

- A client's profile is set when it is created and cannot change. `rotate` must repeat the same
  `--profile`; to change profile, `revoke` and issue a token under a new client id. A revoked
  client id can only be recreated with its original profile, because its jobs and results still
  belong to it.
- A thread can be resumed only in the home it started in: `local` and `sandboxed` clients cannot
  resume each other's threads, even shared ones.
- The command line refuses to write a `local` token inside the shared workspace
  `CODEX_COMPANION_WORKSPACE`.

| Capability | Allows |
|---|---|
| `review` | `review`, `adversarial_review`, the Stop gate |
| `write` | `task`, `resume`, `export_result` |
| `transfer` | Uploading a transcript and importing it into Codex |
| `host_transfer_path` | Having the daemon read a transcript path on the host (host clients only) |
| `skills` | Reading the daemon's own skills over MCP (opens no tool) |

`status`, `result`, `artifact`, `cancel` and `recent_jobs` are open to every client and act on its
own jobs only.

### Command line

```bash
node dist/cli/main.js install | uninstall | start | stop | restart | status | logs | doctor

node dist/cli/main.js token create <client-id> [token-file] --roots=/workspace --capabilities=review,write,transfer --max-active=1
node dist/cli/main.js token rotate <client-id> [token-file] --roots=/workspace --capabilities=review,write,transfer --max-active=1
node dist/cli/main.js token revoke <client-id>

# A local token for a client on this machine; it must be kept outside the shared workspace
node dist/cli/main.js token create my-laptop ~/.config/codex-companion/local-token --profile=local --capabilities=review,write,transfer

# A sandboxed client whose write jobs may use the isolated home's `docs` MCP server
node dist/cli/main.js token rotate cc ~/.codex-companion/tokens/cc --roots=/workspace --capabilities=review,write,transfer --mcp-servers=docs
```

`--max-active` is 1 or 2. `rotate` must repeat every capability you want, or the client falls back
to the defaults. Token files are written in two phases (active and pending) with atomic
replacement; running `install` again repairs missing, mismatched or interrupted state.

### Daemon configuration

`install` records these from the current shell in the LaunchAgent.

| Variable | Default | Meaning |
|---|---|---|
| `CODEX_COMPANION_PROJECT_ROOT` | current directory | Where the project and `dist` are |
| `CODEX_COMPANION_STATE_ROOT` | `~/.codex-companion` | SQLite, tokens, artifacts and logs |
| `CODEX_COMPANION_WORKSPACE` | `~/workspace` | Host workspace root |
| `CODEX_COMPANION_PUBLIC_ROOTS` | `/workspace,<host root>` | Absolute path aliases clients may use |
| `CODEX_HOME` | `~/.codex` | Host Codex home |
| `CODEX_COMPANION_SHARED_SKILLS` | none | Comma-separated absolute directories of skills sandboxed clients' Codex loads |
| `CODEX_COMPANION_PORT` | `47831` | Loopback port |
| `CODEX_COMPANION_RESULT_TTL_DAYS` | `7` | Days to keep a job's sensitive data |
| `CODEX_COMPANION_CANCEL_GRACE_MS` | `3000` | Grace from SIGTERM to SIGKILL |
| `CODEX_COMPANION_STATUS_MAX_WAIT_MS` | `120000` | Longest wait of one `status` call |
| `CODEX_COMPANION_RETENTION_INTERVAL_MS` | `3600000` | Clean-up period |
| `CODEX_COMPANION_IDLE_EXIT_MS` | `900000` when the plugin starts it | Idle time before exiting (plugin-started daemon only) |
| `CODEX_COMPANION_SUPPORTED_CODEX_VERSION` | `0.144.1` | Comma-separated validated versions |
| `CODEX_COMPANION_CODEX_VERSION_MODE` | `warn` | See [Codex compatibility](#codex-compatibility) |

Proxy variables set in the shell at install time (`HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`,
`NO_PROXY` and their lower-case forms) are recorded too, and only they are passed to Codex workers.
A plist that contains them has mode `600`.

### Connector configuration

| Variable | Default | Meaning |
|---|---:|---|
| `CODEX_COMPANION_URL` | `http://host.docker.internal:47831/mcp` in a container, otherwise `http://127.0.0.1:47831/mcp` | Only `http://…/mcp` on those three hosts |
| `CODEX_COMPANION_TOKEN_FILE` | — | Token file to use |
| `CODEX_COMPANION_AUTOSTART` | — | `0` stops the plugin from starting its own daemon |
| `CODEX_COMPANION_CONNECT_TIMEOUT_MS` | `5000` | Longest wait for response headers |
| `CODEX_COMPANION_INACTIVITY_TIMEOUT_MS` | `60000` | Longest silence once a stream has started |
| `CODEX_COMPANION_TOTAL_TIMEOUT_MS` | `1800000` | Hard limit for one request |
| `CODEX_COMPANION_MAX_SSE_EVENT_BYTES` | `8388608` | Largest unfinished SSE event buffered |

Silence means no event arriving: transport keep-alive frames do not count as progress, and a
subscription stream (`subscriptions/listen`) is quiet by design and exempt from the limit. When the
client cancels a request or closes the connector's input, the connector drops the request at once.

## Operations

### Upgrade

```bash
git pull --ff-only
npm ci && npm run typecheck && npm test && npm run build
node dist/cli/main.js install
node dist/cli/main.js doctor

docker exec cc $CLAUDE plugin marketplace update codex-companion-local
docker exec cc $CLAUDE plugin update codex-mcp@codex-companion-local
```

`plugin update` decides by the version in the plugin manifest. If the source changed but the
version did not, it reports "already at the latest version"; then `plugin uninstall` and
`plugin install` again, and start a new session.

When upgrading dependencies or the vendored upstream plugin, also run
`npm run verify:vendor -- <clean upstream checkout>`. Nothing here upgrades the Codex CLI, the MCP
SDK or the vendored plugin automatically.

Only one daemon may use a state directory, enforced by an exclusive lock on `daemon.lock.sqlite3`
that is released however the process ends; nothing needs cleaning after a crash. Earlier versions
used a `daemon.lock` file recording a pid: if the old daemon it names is still running, the new one
refuses to start and reports its pid. Stop the old daemon first when upgrading across that change
(`install` and `restart` already do); a leftover `daemon.lock` can be deleted.

### Uninstall

```bash
node dist/cli/main.js uninstall
docker exec cc $CLAUDE plugin uninstall codex-mcp@codex-companion-local --scope user
```

`uninstall` removes only the LaunchAgent and keeps `~/.codex-companion`; `--purge` is refused on
purpose, so inspect the directory and delete it yourself. Uninstalling never changes the host's
`~/.codex` or the official `codex@openai-codex` plugin.

### Logs

Resident service: `node dist/cli/main.js logs` (`~/.codex-companion/logs/`). Plugin-started
daemon: `~/.codex-companion/logs/daemon.log`.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `401 unauthorized` | The token file is missing or stale, or the client was rotated or revoked. Write the token again and check its owner and mode; no daemon restart is needed. |
| Container connection times out | Check that the daemon listens on `127.0.0.1:47831`, that the container resolves `host.docker.internal`, and that `CODEX_COMPANION_URL` is not set to an external or HTTPS address. |
| `Codex ... is not in the validated set` | A note only. In the default `warn` mode Codex serves once it passes the contract check. Run the full automated and real end-to-end tests before adding a version to the validated set. |
| `This Codex lacks app-server methods the gateway calls` | The operations that need them would fail part-way, so the daemon does not start them. Use a Codex version that offers them. |
| `The isolated Codex home still has ... switched on` | The isolated home's `config.toml` enables an MCP server or plugin, and Codex does not switch it off from the startup flags. In `~/.codex-companion/codex-home/config.toml`, remove those entries or set `enabled = false`. |
| `The isolated Codex still adds the MCP server for the apps of the signed-in account` | This Codex ignores `-c features.apps=false`, so a sandboxed job could reach the apps of your ChatGPT account. Use a Codex version that honours it (0.144.1 and 0.172.0 do). |
| `This client may use MCP servers the isolated Codex home does not define` | The token names a server missing from `~/.codex-companion/codex-home/config.toml`. Define it there with `enabled = false`, or rotate the token without it. |
| `Not logged in` | Run `codex login` on the host. A container should neither sign in to Codex nor contain `~/.codex/auth.json`. |
| Claude reports `OAuth session expired` | The container's own Claude sign-in expired; run `/login` in the container. Unrelated to Codex and the gateway token. |
| Marketplace path not found | Work out the container path from the repository's path within the host workspace and the mount point; do not copy the example. |
| Transfer fails | Check that the input is Claude JSONL with a consistent `sessionId`, passed by the uploadId the upload returned. Upload directories are removed after success, failure or cancellation. |

## Development

```bash
npm run typecheck
npm test
npm run build
npm run bundle:check
```

CI runs them on Ubuntu, macOS and Windows. The isolated home needs file symbolic links; Windows
accounts without that right skip the tests that depend on it.

The plugin carries a bundled daemon (`claude-plugin/runtime/`), generated by `npm run bundle` from
`src/`, `skills/` and the vendored Codex client, and committed with the source. After changing
those, regenerate it and raise the version so that `plugin update` picks it up. The version is
one number in `package.json`, the plugin manifest and the marketplace (which `bundle:check`
enforces); the daemon reports it as `serverVersion`.

Real end-to-end tests use only temporary Git repositories or fixtures:

```bash
RUN_REAL_CODEX_E2E=1 npx tsx --test tests/e2e/real-daemon.test.ts
RUN_CONTAINER_E2E=1 npx tsx --test tests/e2e/container-connector.test.ts
RUN_LAUNCHAGENT_E2E=1 npx tsx --test tests/e2e/launchagent-persistence.test.ts
```

Do not set `REAL_CLAUDE_TRANSCRIPT` unless you agree to import a private transcript into Codex.

## Provenance and licence

Apache-2.0. The vendored upstream Claude Code Codex plugin (version, source and local patches) is
described in [vendor/UPSTREAM.md](vendor/UPSTREAM.md), [NOTICE](NOTICE) and [`patches/`](patches/).
