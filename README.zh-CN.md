# Codex Companion MCP

[English](README.md) | 简体中文

让本机的多个 agent（宿主或容器里的 Claude Code、OpenCode 等）通过一个 MCP 网关使用**同一份**
宿主 Codex：同一个登录、同一套工作区，而 Codex 凭据始终只留在宿主上。

## 要解决的问题

你在宿主上登录了 Codex，想让别的 agent 也把活交给它：在容器里跑的 Claude Code、本机的另一个
客户端，或者需要第二意见的同一个会话。直接的做法都要付出代价：

- 把 `~/.codex` 或整个 HOME 挂进容器：容器拿到了 Codex 登录凭据，权限边界跟着失控。
- 在每个容器里再装、再登录一份 Codex：凭据被复制多份，配置各自漂移。
- 在调用方里同步等 Codex 跑完：一次 Codex 作业常常要几分钟，工具调用会超时，断线就丢结果。

所以真正需要的是三件事：**凭据不出宿主**、**每个客户端只拿到它该有的权限**、**作业的生命周期
独立于发起它的那次调用**。

## 核心思路：把一条链路拆成两个身份

1. **宿主 daemon** 独占 Codex 登录，负责启动 Codex，并按策略限制它能在哪里运行、能否写文件。
2. **每个客户端** 只持有一个发给自己的网关 token。token 规定了它的档位、能力、可用目录和并发数；
   它不是 OpenAI API Key，也不是 Codex 或 Claude 的登录凭据，daemon 只保存它的 SHA-256 哈希。

作业落在 daemon 的 SQLite 里，按 `jobId → status → result` 推进。客户端断线、重连、换个会话
都能继续取结果。

```mermaid
flowchart LR
  subgraph Clients["本机客户端"]
    HostClaude["宿主 Claude Code<br/>local token"]
    ContainerClaude["容器 Claude Code / OpenCode<br/>sandboxed token"]
  end

  subgraph Host["宿主机"]
    Gateway["Codex Companion daemon<br/>127.0.0.1:47831/mcp"]
    Store["SQLite<br/>client / job / result"]
    Worker["每个作业一个 Worker<br/>read-only 或 workspace-write"]
    Codex["codex app-server"]
    Auth["~/.codex/auth.json"]
    Workspace["允许的工作区"]
  end

  HostClaude -->|"Bearer token"| Gateway
  ContainerClaude -->|"host.docker.internal + Bearer token"| Gateway
  Gateway --> Store
  Gateway --> Worker
  Worker --> Codex
  Codex -. "只由宿主进程读取" .-> Auth
  Worker --> Workspace
```

## 选择部署方式

| 你的情况 | 做法 | 客户端档位 |
|---|---|---|
| 只在宿主上用，Claude Code 直接跑在本机 | [只装插件](#只在本机使用只装插件) | `local` |
| Claude Code 或其他 agent 跑在容器里 | [安装宿主 daemon，再给容器发 token](#容器访问安装宿主-daemon) | `sandboxed` |

两种方式共用 `~/.codex-companion` 状态目录，同一时间只能有一个 daemon 在运行。

## 前置条件

- macOS。daemon 的常驻服务依赖 LaunchAgent。CI 也会在 Linux 和 Windows 上跑测试，但在
  Windows 宿主上实际运行 Codex 还没有验证过。
- Node.js 22.13+（使用内置的 `node:sqlite`）。
- 宿主已经安装并登录 `codex`。不要求特定版本，见 [Codex 兼容性](#codex-兼容性)。
- 容器方式另外需要：容器能通过 `host.docker.internal` 访问宿主，宿主工作区挂载到容器里一个明确的
  绝对路径（下文示例为 `/workspace`），容器里已装 Claude Code。下文示例的容器名为 `cc`，容器内
  用户 HOME 为 `/home/claude`。

## 只在本机使用：只装插件

```bash
claude plugin marketplace add diandian921/codex-companion-mcp
claude plugin install codex-mcp@codex-companion-local
```

然后新开一个 Claude Code 会话。不需要构建仓库，也不需要安装常驻服务。

插件的连接器发现本机没有在运行的 daemon 时，会拉起插件自带的那份（`claude-plugin/runtime/`）：

- 第一次启动时，daemon 为你签发一个 `local` 档位的 token，存到
  `~/.config/codex-companion/local-token`，之后一直沿用。这个 token 能让 Codex 在宿主任意目录
  工作，并使用你自己的 `~/.codex` 配置。
- daemon 在没有请求、也没有排队或运行中作业满 15 分钟后自行退出；下一次调用会把它重新拉起，
  不用重开会话。`CODEX_COMPANION_IDLE_EXIT_MS` 可以改这个时长（最少 100 ms，不能关闭）。
- 连接器只把 token 发给能证明自己持有这个 token 的 daemon：它向 `/healthz` 发一个随机数，
  daemon 用 token 的哈希对它做 HMAC 回答。端口上若是别的程序，连接器报错并且不发送 token。
  `/codex-mcp:transfer` 和 Stop gate 用同一份 token，也遵守这条规则。
- 状态和日志在 `~/.codex-companion/`，日志文件是 `logs/daemon.log`。

以下情况连接器不会自己拉起 daemon，而是连接已配置好的那个：存在
`~/.config/codex-companion/token`、设置了 `CODEX_COMPANION_TOKEN_FILE`、运行在容器里、网关
地址不是 `127.0.0.1` 或 `localhost`、装有 macOS 常驻服务，或设置了
`CODEX_COMPANION_AUTOSTART=0`。

**停用**：`node <插件目录>/runtime/dist/cli/main.js token revoke local`。撤销会一直有效：daemon
不会再为它签发 token，连接器会报告 token 已撤销，并给出重新启用的完整命令（`token rotate local …
--profile=local`）。重新启用后，正在进行的会话下一次调用就会用上新 token。

**改用常驻服务**：先等插件拉起的 daemon 空闲退出（或手动结束它），再执行下一节的 `install`。

## 容器访问：安装宿主 daemon

### 1. 构建并安装

在仓库根目录执行：

```bash
npm ci
npm run typecheck
npm test
npm run build
node dist/cli/main.js install
node dist/cli/main.js doctor
```

`install` 会：

- 写入并加载 `~/Library/LaunchAgents/com.local.codex-companion-mcp.plist`，daemon 常驻在
  `127.0.0.1:47831`；
- 创建状态目录 `~/.codex-companion`；
- 签发两个 `sandboxed` token：宿主客户端 `host-claude`（`~/.config/codex-companion/token`）和
  容器客户端 `cc`（`~/.codex-companion/tokens/cc`）；
- 把当前 shell 里的 [daemon 配置](#daemon-配置) 固化到 LaunchAgent。改了配置后，重新执行
  `npm run build` 和 `install`。

### 2. 把 `cc` token 写进容器

不要把 token 放进命令参数、剪贴板或日志，通过 stdin 写入：

```bash
docker exec cc mkdir -p /home/claude/.config/codex-companion
docker exec -i cc sh -lc 'umask 077; dd of=/home/claude/.config/codex-companion/token.new status=none; mv -f /home/claude/.config/codex-companion/token.new /home/claude/.config/codex-companion/token' < ~/.codex-companion/tokens/cc
docker exec cc stat -c '%U:%G %a %n' /home/claude/.config/codex-companion/token
```

期望 owner 为 `claude:claude`，权限为 `600`。

### 3. 在容器里安装插件

仓库在容器里的路径，等于它在宿主工作区里的相对路径加上挂载点。例如宿主
`/Users/me/workspace/myworkspace/codex-companion-mcp`，挂载 `/Users/me/workspace -> /workspace`：

```bash
CONTAINER_PROJECT=/workspace/myworkspace/codex-companion-mcp
CLAUDE=/home/claude/.npm-global/bin/claude

docker exec cc test -f "$CONTAINER_PROJECT/.claude-plugin/marketplace.json"
docker exec cc $CLAUDE plugin validate "$CONTAINER_PROJECT"
docker exec cc $CLAUDE plugin marketplace add "$CONTAINER_PROJECT" --scope user
docker exec cc $CLAUDE plugin install codex-mcp@codex-companion-local --scope user
```

marketplace 已注册过时，用 `plugin marketplace update codex-companion-local` 代替 `add`。插件名是
`codex-mcp`，不会覆盖官方的 `codex@openai-codex` 插件。安装或更新后要新开 Claude Code 会话。

### 4. 验证

```bash
docker exec cc node -e 'fetch("http://host.docker.internal:47831/healthz").then(async r => console.log(r.status, await r.text()))'
```

然后在容器里的 Claude Code 新会话中运行 `/codex-mcp:setup`。

## 使用

### 命令

| 命令 | 用途 | Codex 沙箱 |
|---|---|---|
| `/codex-mcp:setup` | 检查 daemon、Codex 登录、兼容性、档位、可用目录和能力 | — |
| `/codex-mcp:review` | 代码审查 | 固定 `read-only` |
| `/codex-mcp:adversarial-review` | 质疑实现、权衡和隐藏假设 | 固定 `read-only` |
| `/codex-mcp:task` | 调查、修复或实现 | 最多 `workspace-write` |
| `/codex-mcp:rescue` | 把卡住的问题交给 Codex 继续 | 最多 `workspace-write` |
| `/codex-mcp:status` | 等待作业，流式接收进度 | — |
| `/codex-mcp:result` | 取终态结果正文 | — |
| `/codex-mcp:artifact` | 分块读取超大结果 | — |
| `/codex-mcp:cancel` | 取消排队或运行中的作业 | — |
| `/codex-mcp:transfer` | 把 Claude 会话导入可续接的 Codex 线程 | — |

这些命令以插件 skill 的形式提供，只在你输入时执行。另有一个由 Claude 自己触发的
`delegate-to-codex` skill：当你要求把工作交给 Codex 或想要第二意见时，它指导 Claude 选工具、
等待结果并如实汇报。只有查看状态和结果的工具免确认，发起和取消作业仍按常规询问权限。

### 一个作业怎么走

```text
review / task → jobId → status（阻塞并推送进度）→ result → 汇报
```

- `status` 只给生命周期信息，从不包含正文。带 progress token 时最多阻塞 120 秒，期间推送事件和
  心跳；窗口用完作业还在跑，就再调一次。`waitMs: 0` 是非阻塞快照。
- 终态且 `resultAvailable: true` 时调 `result` 取正文。超大结果会变成带长度和 SHA-256 的
  artifact，用 `artifact`（`encoding: "utf8"` 得到文本分块）读取，或用 `export_result` 写进工作区。
- 运行中会持续保存最后一条完整的 assistant 消息。即使 Worker 在收尾时中断，`result` 也能返回它。
- 断线后用 `recent_jobs` 找回自己的 jobId。
- 声明了 MCP Tasks 扩展的客户端（MCP 2026-07-28 修订）直接把作业当任务跟踪：任务 ID 就是
  jobId，用 `tasks/get` 轮询、`tasks/cancel` 取消，完成时附带的就是 `result` 的应答。两条路径
  共用同一套作业、归属校验和保留期。
- daemon 重启后，排队的作业继续执行；正在运行的作业标记为 `interrupted`，写操作不会自动重跑。
- 同一个 `/mcp` 端点同时支持 MCP 2026-07-28 修订（无握手，每个请求自带协议版本）和此前的握手式
  修订；连接器会补齐新修订要求的请求头。

### Codex 里能用到什么

这取决于客户端档位。下表在 Codex 0.172.0 上实测过：

| | `sandboxed` | `local` |
|---|---|---|
| Codex 主目录 | daemon 自己的 `~/.codex-companion/codex-home`，只软链宿主的 `auth.json` | 你自己的 `~/.codex` |
| MCP server | 只有 token 里点名、并[在隔离主目录里定义过](#让容器客户端用上-skill-和-mcp)的，而且只在可写的作业里 | 你配置的全部 |
| 插件，以及你 ChatGPT 账号里的应用（`codex_apps`） | 不加载。Codex 若仍会加载其中任何一个，daemon 拒绝启动它 | 加载 |
| 本机安装的 skill（`~/.codex/skills`、`~/.agents/skills`） | 只有 `CODEX_COMPANION_SHARED_SKILLS` 所列目录里的；默认没有 | 加载 |
| 仓库里的 skill（项目内 `.agents/skills`） | 加载 | 加载 |
| Codex 内置的系统 skill | 加载 | 加载 |
| 项目里的 `.codex/config.toml` | 不加载：隔离主目录不信任任何项目 | 按你自己的信任设置 |
| 环境变量 | 只有 `PATH`、`HOME`、`TMPDIR`、`LANG`、`LC_ALL`、`NODE_EXTRA_CA_CERTS` 和代理变量 | 同左。依赖 shell 环境变量的 MCP 可能起不来 |

没装本插件的 MCP 客户端只看得到工具。给它的 token 加上 `skills` 能力后，daemon 会通过 MCP
skills 扩展（`io.modelcontextprotocol/skills`）提供同一份 `delegate-to-codex` 指引。已装插件的
Claude Code 不要加这项能力，否则会看到两份相同的 skill。daemon 启动时读取一次 `skills/`：其中
任何一个 skill 不合规就整体不提供，并在日志里写明原因；改动这些文件后需重启 daemon。

### 让容器客户端用上 skill 和 MCP

**skill** 是说明文字，附带的脚本也在作业的 Codex 沙箱里运行。可以把整个目录共享给所有 sandboxed
客户端：

```bash
CODEX_COMPANION_SHARED_SKILLS="$HOME/.agents/skills" node dist/cli/main.js install
```

`install` 从运行它的 shell 里读取这个设置，所以每次运行 `install`（包括升级时）都要带上它，否则这些
链接会被删掉。这些目录里的每个 skill（含 `SKILL.md` 的子目录，点开头的跳过）都会被链接到
`~/.codex-companion/runtime-home/.agents/skills`，隔离的 Codex 从这里读取用户 skill。每个作业启动时
都会同步这些链接，所以之后新装的 skill 不用重启就能用上。多个目录里有同名 skill 时，以先列出的为准。

**MCP server** 以你的用户身份在宿主上运行，不在 Codex 给这轮对话的沙箱里，并且带着它配置里的凭据。
所以每个客户端只能用到它的 token 点名的那些：

1. 在隔离主目录 `~/.codex-companion/codex-home/config.toml` 里定义这个 server，并把它关掉。作业只带
   少量环境变量，server 需要的变量写进它的 `env`：

   ```toml
   [mcp_servers.docs]
   command = "npx"
   args = ["-y", "@example/docs-mcp"]
   env = { DOCS_API_KEY = "..." }
   enabled = false
   ```

2. 在客户端的 token 里点名它，然后按[第 2 步](#2-把-cc-token-写进容器)把新 token 复制进容器：

   ```bash
   node dist/cli/main.js token rotate cc ~/.codex-companion/tokens/cc --roots=/workspace --capabilities=review,write,transfer --mcp-servers=docs
   ```

之后这个客户端的 `task` 和 `resume` 作业启动 Codex 时会带上 `-c mcp_servers.docs.enabled=true`
和 `-c mcp_servers.docs.default_tools_approval_mode=approve`。作业的审批策略固定为 `never`，在这个
策略下，凡是需要审批的 MCP 工具调用 Codex 一律拒绝，所以被点名的 server 的所有工具都免审批运行。
只点名那些所有工具都可以这样运行的 server。
review、adversarial review 和只读 task 永远不开 MCP，保持只读。`/codex-mcp:setup` 会列出客户端能用的
server。作业点名的 server 若在隔离主目录里没有定义，会在启动 Codex 之前失败。插件不能这样共享。

### Stop review gate（默认关闭）

插件带有一个 Stop hook，在 Claude 结束一轮回复时请 Codex 做只读审查。它默认关闭，不会发出任何
请求。启用方法：在客户端 HOME 下创建 `~/.config/codex-companion/config.json`：

```json
{ "stopGateEnabled": true, "disabledSessions": [] }
```

daemon 把 client、会话、回复指纹和当前 Git 工作区指纹组合起来：状态不变就复用已有结论，回复或
仓库内容一变就重新审查。daemon 或 Codex 不可用时，hook 提示后放行。建议先跑通真实的
task/resume/status/result/cancel 流程，再启用它。

## Codex 兼容性

daemon 不靠版本号判断 Codex 能不能用，而是每次检查就绪时直接问 Codex：

- **app-server 方法**：用 `codex app-server generate-json-schema` 读出 Codex 提供的方法，核对网关
  要调用的那些。缺 review 所需的方法时，任何操作都不启动；只缺 task、resume、transfer 所需的方法时，
  只允许 review。
- **下游隔离**（只针对隔离主目录）：按作业的启动方式启动 App Server，用 `config/read` 确认没有
  启用的 MCP server 或插件；客户端的作业只会打开它的 token 点名的 MCP server。这一项不能交给启动
  参数：Codex 0.172.0 上，用来关闭它们的 `-c mcp_servers={}` 和 `-c plugins={}` 不会生效。登录后
  Codex 还会为账号里的应用加一个 `codex_apps` server，它不在 `mcp_servers` 里；作业启动时带
  `-c features.apps=false`（这个参数是生效的），检查时确认 `config/read` 里它是关闭的。

这两项在任何兼容模式下都生效。Codex 回答不了其中某一项时（例如去掉了生成 schema 的子命令），
该项记为“未检查”，在 `setup` 和 `doctor` 里提示，但不阻止操作。

另有一份**已验证版本集合**（默认 `0.144.1`，即跑过真实 E2E 的版本），用于选择性地锁定版本：

| `CODEX_COMPANION_CODEX_VERSION_MODE` | 集合之外的版本 |
|---|---|
| `warn`（默认） | 只提示 |
| `review-warn` | 只允许原生只读审查 |
| `strict` | 拒绝所有操作 |

## 安全边界

本项目面向**同一个 macOS 用户控制的本地客户端**，不是公网服务，也不是敌对多租户系统。

**它保证的：**

- daemon 只监听 loopback，校验 Host 白名单；带 `Origin` 的请求只接受这些主机名上的网页来源。
- 所有 MCP 和上传请求都要求 client token。token 的轮换和撤销在下一次请求时生效。
- 作业、线程、结果、artifact 和取消都校验归属；别人的作业对你来说等于不存在。
- `sandboxed` client 只能在配置的工作区根目录内指定路径，`..`、兄弟前缀和符号链接逃逸都会被拒绝。
- review 固定 `read-only`，review 和其他只读作业都不开任何 MCP server；task 最多 `workspace-write`；approval policy 固定为 `never`。不支持
  `danger-full-access`、任意环境变量、任意 App Server 方法或任意 `CODEX_HOME`：用哪个主目录由
  token 的档位决定，请求不能指定。
- 容器里不需要、也不应该有 Codex 凭据。`CODEX_COMPANION_URL` 只接受
  `http://127.0.0.1`、`http://localhost`、`http://host.docker.internal` 上的 `/mcp`，防止
  token 被发往别处。
- 上传的 transcript 流式校验、限制大小、绑定归属、私有权限、短期保留。artifact 私有且原子写入，
  按长度和 SHA-256 校验，只有作业的所有者能读取。
- 输入、结果、事件和 artifact 默认保留 7 天，由后台任务持续清理。普通日志不记录 token、完整
  prompt、源码、transcript 或 reasoning。

**它不保证的：**

- `sandboxed` 限定的是作业在**哪里运行、往哪里写**，不是 Codex 能**读到**什么。作业里的 Codex
  以宿主用户身份运行，它的只读沙箱可能不阻止读取工作区以外的文件（尚未在真实 Codex 上验证）。
  若是如此，持有 token 的客户端可以借 Codex 读到宿主用户能读的任何文件，包括 `local` token。
- 持有 token 的客户端能通过 Codex 读到 Worker 的环境变量，包括可能带账号密码的代理地址。
- token 点名的 MCP server 以你的用户权限和它自己的凭据替这个客户端办事，网关不限制它做什么。只给你
  愿意交出这些凭据的客户端点名。
- 共享的 skill，其文件所有 sandboxed 客户端的 Codex 都能读到。
- Codex 自己存的线程（用于 `resume`）不在 7 天保留期内。

所以：**只给你信任的客户端签发 token**。`host_transfer_path` 能力只能给宿主上的客户端；容器客户端
要先上传 transcript，不能让 daemon 代读宿主的 `~/.claude/projects`。

## 参考

### 客户端档位与能力

| | `sandboxed`（默认） | `local` |
|---|---|---|
| 适用 | 容器等不完全可信的客户端 | 宿主用户自己在本机运行的客户端 |
| 路径 | 只能用 `--roots` 给出的路径（如 `/workspace`），映射到宿主工作区 | 直接写宿主路径；不带 `--roots` 时可用任意目录 |
| Codex 主目录 | 隔离主目录 | 宿主的 `~/.codex` |

- 档位在创建 client 时确定，之后不能改。`rotate` 必须带相同的 `--profile`；要换档位，先
  `revoke`，再用新的 client id 签发。撤销的 client id 也只能按原档位重建，因为它名下的作业和结果
  仍归它所有。
- 线程只能在它开始时所用的主目录里续接：`local` 和 `sandboxed` 的 client 不能互相 `resume`
  对方的线程，即使线程已共享。
- 命令行拒绝把 `local` token 写进共享工作区 `CODEX_COMPANION_WORKSPACE`。

| 能力 | 允许 |
|---|---|
| `review` | `review`、`adversarial_review`、Stop gate |
| `write` | `task`、`resume`、`export_result` |
| `transfer` | 上传 transcript 并导入 Codex |
| `host_transfer_path` | 让 daemon 直接读取宿主上的 transcript 路径（只给宿主客户端） |
| `skills` | 通过 MCP 读取 daemon 自带的 skill（不放开任何工具） |

`status`、`result`、`artifact`、`cancel`、`recent_jobs` 对所有 client 开放，只作用于自己的作业。

### 命令行

```bash
node dist/cli/main.js install | uninstall | start | stop | restart | status | logs | doctor

node dist/cli/main.js token create <client-id> [token-file] --roots=/workspace --capabilities=review,write,transfer --max-active=1
node dist/cli/main.js token rotate <client-id> [token-file] --roots=/workspace --capabilities=review,write,transfer --max-active=1
node dist/cli/main.js token revoke <client-id>

# 本机直连的 local token，必须放在共享工作区之外
node dist/cli/main.js token create my-laptop ~/.config/codex-companion/local-token --profile=local --capabilities=review,write,transfer

# 可写作业能用隔离主目录里 `docs` 这个 MCP server 的 sandboxed 客户端
node dist/cli/main.js token rotate cc ~/.codex-companion/tokens/cc --roots=/workspace --capabilities=review,write,transfer --mcp-servers=docs
```

`--max-active` 取 1 或 2。`rotate` 要把需要的能力全部重新写上，否则会回到默认能力。token 文件
用 active/pending 两阶段提交和原子替换；再次 `install` 会幂等修复缺失、错配或中断的状态。

### Daemon 配置

`install` 读取当前 shell 的环境变量并固化到 LaunchAgent。

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `CODEX_COMPANION_PROJECT_ROOT` | 当前目录 | 项目与 `dist` 所在目录 |
| `CODEX_COMPANION_STATE_ROOT` | `~/.codex-companion` | SQLite、token、artifact 和日志 |
| `CODEX_COMPANION_WORKSPACE` | `~/workspace` | 宿主工作区根目录 |
| `CODEX_COMPANION_PUBLIC_ROOTS` | `/workspace,<宿主根>` | 客户端可用的绝对路径别名 |
| `CODEX_HOME` | `~/.codex` | 宿主 Codex 主目录 |
| `CODEX_COMPANION_SHARED_SKILLS` | 无 | 逗号分隔的绝对路径，sandboxed 客户端的 Codex 加载这些目录里的 skill |
| `CODEX_COMPANION_PORT` | `47831` | loopback 端口 |
| `CODEX_COMPANION_RESULT_TTL_DAYS` | `7` | 作业敏感数据保留天数 |
| `CODEX_COMPANION_CANCEL_GRACE_MS` | `3000` | SIGTERM 到 SIGKILL 的宽限 |
| `CODEX_COMPANION_STATUS_MAX_WAIT_MS` | `120000` | 单次 `status` 最长等待 |
| `CODEX_COMPANION_RETENTION_INTERVAL_MS` | `3600000` | 清理周期 |
| `CODEX_COMPANION_IDLE_EXIT_MS` | 插件拉起时 `900000` | 空闲多久后退出（只用于插件拉起的 daemon） |
| `CODEX_COMPANION_SUPPORTED_CODEX_VERSION` | `0.144.1` | 逗号分隔的已验证版本 |
| `CODEX_COMPANION_CODEX_VERSION_MODE` | `warn` | 见 [Codex 兼容性](#codex-兼容性) |

安装时 shell 里的代理变量（`HTTPS_PROXY`、`HTTP_PROXY`、`ALL_PROXY`、`NO_PROXY` 及小写形式）
也会被固化，并且只把这几个传给 Codex Worker。含代理变量的 plist 权限为 `600`。

### 连接器配置

| 环境变量 | 默认值 | 说明 |
|---|---:|---|
| `CODEX_COMPANION_URL` | 容器内 `http://host.docker.internal:47831/mcp`，否则 `http://127.0.0.1:47831/mcp` | 只接受这三个主机上的 `http://…/mcp` |
| `CODEX_COMPANION_TOKEN_FILE` | — | 指定 token 文件 |
| `CODEX_COMPANION_AUTOSTART` | — | 设为 `0` 时不拉起插件自带的 daemon |
| `CODEX_COMPANION_CONNECT_TIMEOUT_MS` | `5000` | 等待响应头的最长时间 |
| `CODEX_COMPANION_INACTIVITY_TIMEOUT_MS` | `60000` | 流开始后允许的最长静默 |
| `CODEX_COMPANION_TOTAL_TIMEOUT_MS` | `1800000` | 单个请求的硬上限 |
| `CODEX_COMPANION_MAX_SSE_EVENT_BYTES` | `8388608` | 单个未完成 SSE 事件的最大缓冲 |

“静默”指没有事件到达：传输层的保活帧不算进度；订阅流（`subscriptions/listen`）按设计保持安静，
不受静默上限约束。客户端取消请求或关闭连接器输入时，连接器会立即放弃对应的在途请求。

## 运维

### 升级

```bash
git pull --ff-only
npm ci && npm run typecheck && npm test && npm run build
node dist/cli/main.js install
node dist/cli/main.js doctor

docker exec cc $CLAUDE plugin marketplace update codex-companion-local
docker exec cc $CLAUDE plugin update codex-mcp@codex-companion-local
```

`plugin update` 按插件 manifest 的版本号判断要不要更新。源码变了但版本号没变时，它会报告
“already at the latest version”；这时先 `plugin uninstall` 再 `plugin install`，然后新开会话。

升级依赖或 vendored 上游插件时，还要运行 `npm run verify:vendor -- <干净的上游 checkout>`。本项目
不会自动升级 Codex CLI、MCP SDK 或 vendored 上游插件。

同一状态目录只允许一个 daemon，由 `daemon.lock.sqlite3` 上的独占锁保证，进程怎么结束都会释放，
崩溃后不需要手工清理。早期版本用的是记录 pid 的 `daemon.lock`：若其中记录的旧 daemon 仍在运行，
新版会拒绝启动并报出它的 pid。跨这次变更升级时先停旧 daemon（`install` 和 `restart` 本来就是这个
顺序）；遗留的 `daemon.lock` 可以删除。

### 卸载

```bash
node dist/cli/main.js uninstall
docker exec cc $CLAUDE plugin uninstall codex-mcp@codex-companion-local --scope user
```

`uninstall` 只移除 LaunchAgent，保留 `~/.codex-companion`；`--purge` 会被故意拒绝，确认内容后
再手工删除。卸载不会改动宿主的 `~/.codex`，也不影响官方 `codex@openai-codex` 插件。

### 日志

常驻服务：`node dist/cli/main.js logs`（`~/.codex-companion/logs/`）。插件拉起的 daemon：
`~/.codex-companion/logs/daemon.log`。

## 常见问题

| 现象 | 原因与处理 |
|---|---|
| `401 unauthorized` | token 文件缺失、过期，或 client 已被 rotate/revoke。重新写入 token 并检查 owner 和权限，不用重启 daemon。 |
| 容器连接超时 | 确认 daemon 在监听 `127.0.0.1:47831`、容器支持 `host.docker.internal`，且 `CODEX_COMPANION_URL` 没有被设成外部或 HTTPS 地址。 |
| `Codex ... is not in the validated set` | 只是提示。默认 `warn` 下，通过契约检查就照常工作。要把新版本加入已验证集合，先跑完整自动化测试和真实 E2E。 |
| `This Codex lacks app-server methods the gateway calls` | 这个 Codex 缺少网关要调的方法，相关操作会中途失败，所以 daemon 不启动它们。换一个提供这些方法的 Codex 版本。 |
| `The isolated Codex home still has ... switched on` | 隔离主目录的 `config.toml` 里有启用的 MCP server 或插件，而 Codex 不会按启动参数关掉它们。在 `~/.codex-companion/codex-home/config.toml` 里删掉这些条目，或设为 `enabled = false`。 |
| `The isolated Codex still adds the MCP server for the apps of the signed-in account` | 这个 Codex 不认 `-c features.apps=false`，容器作业可能用到你 ChatGPT 账号里的应用。换一个认这个参数的 Codex 版本（0.144.1 和 0.172.0 都认）。 |
| `This client may use MCP servers the isolated Codex home does not define` | token 点名的 server 在 `~/.codex-companion/codex-home/config.toml` 里没有定义。在那里用 `enabled = false` 定义它，或 rotate 一个不含它的 token。 |
| `Not logged in` | 在宿主执行 `codex login`。容器里不应登录 Codex，也不应有 `~/.codex/auth.json`。 |
| Claude 报 `OAuth session expired` | 这是容器里 Claude 自己的登录过期，在容器里执行 `/login`。与 Codex 和网关 token 无关。 |
| marketplace 路径不存在 | 按“宿主工作区内的相对路径 + 挂载点”计算容器路径，不要照抄示例。 |
| transfer 失败 | 确认输入是 Claude JSONL、`sessionId` 一致，并通过上传得到的 uploadId 传入。上传目录在成功、失败或取消后都会清理。 |

## 开发

```bash
npm run typecheck
npm test
npm run build
npm run bundle:check
```

CI 在 Ubuntu、macOS 和 Windows 上各跑一遍。隔离主目录需要创建文件符号链接，没有该权限的
Windows 账号会跳过相关用例。

插件自带一份打包好的 daemon（`claude-plugin/runtime/`），由 `npm run bundle` 从 `src/`、
`skills/` 和 vendored Codex 客户端生成并随仓库提交。改动这些来源后要重新生成，并升级版本号，
这样 `plugin update` 才会拿到新版本。版本号在 `package.json`、插件清单和 marketplace 里是同一个数
（`bundle:check` 会检查），daemon 把它报告为 `serverVersion`。

真实 E2E 只使用临时 Git 仓库或 fixture：

```bash
RUN_REAL_CODEX_E2E=1 npx tsx --test tests/e2e/real-daemon.test.ts
RUN_CONTAINER_E2E=1 npx tsx --test tests/e2e/container-connector.test.ts
RUN_LAUNCHAGENT_E2E=1 npx tsx --test tests/e2e/launchagent-persistence.test.ts
```

除非明确同意把私人 transcript 导入 Codex，否则不要设置 `REAL_CLAUDE_TRANSCRIPT`。

## 来源与许可证

Apache-2.0。vendored 的上游 Claude Code Codex 插件（版本、来源和本地补丁）见
[vendor/UPSTREAM.md](vendor/UPSTREAM.md)、[NOTICE](NOTICE) 和 [`patches/`](patches/)。
