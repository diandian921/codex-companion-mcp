# Codex Companion MCP

在 macOS 宿主机运行一个受约束的 MCP 网关，让宿主或容器中的 Claude Code、OpenCode
等可信本地客户端安全复用宿主的 Codex CLI、ChatGPT 登录态和代码工作区。

容器只保存独立的 MCP client token：

- 不安装 Codex；
- 不挂载宿主 `~/.codex`；
- 不接触 OpenAI API Key、Codex 登录凭据或 Claude OAuth；
- 不能访问配置工作区之外的路径；
- Review 始终只读，写任务最多使用 `workspace-write`。

> 当前版本：`0.1.0`。发布前至少运行 `npm run typecheck`、`npm test` 和
> `npm run build`。

## 它解决什么问题

直接把宿主 `~/.codex`、浏览器登录态或完整 HOME 挂进容器，权限边界很难控制。
Codex Companion 把这条链路拆成两个身份：

1. 宿主 daemon 独占 Codex 登录凭据，并负责启动受沙箱限制的 Codex Worker。
2. 每个本地客户端只持有自己的 MCP token，由 daemon 约束能力、并发数和允许根目录。

```mermaid
flowchart LR
  subgraph Clients["可信本地客户端"]
    HostClaude["宿主 Claude Code"]
    ContainerClaude["容器 Claude Code / OpenCode<br/>仅保存 MCP client token"]
  end

  subgraph Host["macOS 宿主机"]
    Gateway["Codex Companion MCP<br/>127.0.0.1:47831"]
    Store["SQLite WAL<br/>Client / Job / Result"]
    Worker["独立 Worker<br/>read-only 或 workspace-write"]
    Codex["codex app-server"]
    Auth["宿主 ~/.codex/auth.json"]
    Workspace["允许的 workspace"]
  end

  HostClaude -->|"Bearer token"| Gateway
  ContainerClaude -->|"host.docker.internal + Bearer token"| Gateway
  Gateway --> Store
  Gateway --> Worker
  Worker --> Codex
  Codex -. "仅由宿主进程使用" .-> Auth
  Worker --> Workspace
```

## 核心行为

- LaunchAgent 常驻 `127.0.0.1:47831`。
- 宿主客户端访问 `http://127.0.0.1:47831/mcp`。
- OrbStack/Docker 容器访问 `http://host.docker.internal:47831/mcp`。
- 每个活动 Job 使用独立 Worker 和独立 `codex app-server`。
- runtime 使用隔离的 `CODEX_HOME`，只链接宿主 `auth.json`，不会继承宿主插件或下游 MCP。
- Job、thread、result、artifact 和 cancel 都校验 client ownership。
- 输入、结果、事件和 artifact 默认保留 7 天，并由常驻 retention 任务持续清理。
- daemon 重启后继续排队 Job；中断的运行中 Job 标记为 `interrupted`，不会自动重跑写操作。
- 同一个 `/mcp` 端点同时支持 MCP 2026-07-28 修订（无握手，每个请求自带协议版本）和此前
  的握手式修订；连接器会按消息内容补齐新修订要求的请求头。
- 公开生命周期为持久化 `jobId → status → result`。在请求中声明了 MCP Tasks 扩展的客户端
  （仅 2026-07-28 修订）则直接把 Job 当作任务跟踪：发起 Job 的工具返回任务句柄，任务 ID
  即 Job ID，客户端轮询 `tasks/get`、用 `tasks/cancel` 取消。任务完成时带的结果就是
  `result` 工具对该 Job 的应答（Codex 运行失败时标记为错误）；被取消或因 daemon 重启而中断
  的任务不带结果，其说明里会指出可凭 Job ID 调 `result` 取已保留的部分输出。两条路径共用
  同一套 Job、归属校验和保留期。

一次自动任务的正常流程是：

```text
task/review → jobId → status（阻塞并推送进度）→ result → 汇报
```

`status` 只返回生命周期元数据。终态且 `resultAvailable=true` 后，必须调用 `result`
获取正文。

## 前置条件

- macOS。
- Node.js 22.13+（使用内置的 `node:sqlite`，不再需要编译原生模块）和 npm。
- 宿主已经安装并登录 `codex`。
- Codex CLI 不要求特定版本：daemon 每次检查就绪时直接向 Codex 确认它提供网关要用的东西
  （见“Codex 兼容性”）。已用真实 E2E 验证过的版本是 `0.144.1`。
- 如需容器访问，容器必须能通过 `host.docker.internal` 访问宿主，并把宿主工作区挂载到
  `/workspace` 或其他明确的绝对路径。
- 容器内已安装 Claude Code；下面示例的容器名为 `cc`，用户 HOME 为
  `/home/claude`。

## 本机直接使用：只装插件

只在本机使用、不经容器时，装上插件即可，不必构建仓库或安装常驻服务。插件的连接器发现
本机没有在运行的 daemon 时，会拉起插件自带的那份（`claude-plugin/runtime/`）：

- 第一次启动时 daemon 为本机用户签发一个 `local` 档位的 token，存到
  `~/.config/codex-companion/local-token`；之后启动沿用它。这个 token 能让 Codex 在宿主任意
  目录工作，并使用你自己的 `~/.codex` 配置（见“Client 档位”）。
- daemon 在既没有请求、也没有排队或运行中的作业满 15 分钟后自行退出；会话里的下一次调用会
  把它重新拉起，不必重开会话。`CODEX_COMPANION_IDLE_EXIT_MS` 可以改这个时长（最少 100 ms，
  不能关闭；要它一直运行，就设一个很大的值，或改用常驻服务）。
- 连接器只把 token 发给能证明自己持有这个 token 的 daemon：它向 `/healthz` 发一个随机数，
  daemon 用 token 的哈希对它做 HMAC 回答。若端口上是别的程序，连接器报错并且不发送 token。
- `/codex-mcp:transfer` 与 Stop gate 用同一份 token，同样适用上述规则。
- 状态与日志在 `~/.codex-companion/`，日志是 `logs/daemon.log`。

以下情况连接器不会自己拉起 daemon，而是照旧连接已配置好的那个：存在
`~/.config/codex-companion/token`（手工或 `install` 配置过）、设置了
`CODEX_COMPANION_TOKEN_FILE`、在容器里、网关地址不是 `127.0.0.1` 或 `localhost`、装有 macOS
常驻服务，或设置了 `CODEX_COMPANION_AUTOSTART=0`。需要 Node.js 22.13+。

要停用这个本机 client，用插件自带的命令行撤销它：
`node <插件目录>/runtime/dist/cli/main.js token revoke local`。撤销一直有效：daemon 不会再为它
签发 token，连接器会报告 token 已被撤销，并给出重新启用的完整命令（`token rotate local …
--profile=local`）；执行后，正在进行的会话在下一次调用时就改用新 token，不必重开。要让插件根本
不拉起 daemon，设置 `CODEX_COMPANION_AUTOSTART=0`。之后改用
`install` 安装 macOS 常驻服务前，先等插件拉起的 daemon 空闲退出（或结束它）：两者共用
`~/.codex-companion`，同一时间只能有一个在运行。

## 快速安装

以下步骤用于容器经网关访问宿主的场景，或者希望 daemon 作为常驻服务运行时。

### 1. 构建并安装宿主 daemon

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

- 写入并加载
  `~/Library/LaunchAgents/com.local.codex-companion-mcp.plist`；
- 创建 `~/.codex-companion` 状态目录；
- 创建宿主 token `~/.config/codex-companion/token`；
- 创建容器客户端 `cc` 的 token
  `~/.codex-companion/tokens/cc`；
- 把 daemon 的 runtime、保留期、取消宽限、status 等待窗口、版本兼容和 workspace
  policy 固化到 LaunchAgent。

### 2. 把 `cc` token 安全写入容器

不要把 token 内容放进命令参数、剪贴板记录或日志。通过 stdin 写入：

```bash
docker exec cc mkdir -p /home/claude/.config/codex-companion
docker exec -i cc sh -lc 'umask 077; dd of=/home/claude/.config/codex-companion/token.new status=none; mv -f /home/claude/.config/codex-companion/token.new /home/claude/.config/codex-companion/token' < ~/.codex-companion/tokens/cc
docker exec cc stat -c '%U:%G %a %n' /home/claude/.config/codex-companion/token
```

期望输出中的 owner 为 `claude:claude`，权限为 `600`。

这个 token 只是 Codex Companion 的本地 Bearer token，不是 OpenAI API Key、Codex
登录凭据或 Claude 登录凭据。daemon 数据库只保存它的 SHA-256 哈希。

### 3. 安装容器内 Claude 插件

先确定仓库在容器中的真实路径。它等于宿主工作区根目录下的相对路径：

```bash
# 示例：
# 宿主 /Users/me/workspace/myworkspace/codex-companion-mcp
# 挂载 /Users/me/workspace -> /workspace
CONTAINER_PROJECT=/workspace/myworkspace/codex-companion-mcp

docker exec cc test -f "$CONTAINER_PROJECT/.claude-plugin/marketplace.json"
docker exec cc /home/claude/.npm-global/bin/claude plugin validate "$CONTAINER_PROJECT"
docker exec cc /home/claude/.npm-global/bin/claude plugin marketplace add "$CONTAINER_PROJECT" --scope user
docker exec cc /home/claude/.npm-global/bin/claude plugin install codex-mcp@codex-companion-local --scope user
docker exec cc /home/claude/.npm-global/bin/claude plugin details codex-mcp@codex-companion-local
```

如果 marketplace 已经注册，不要重复 `add`，改用：

```bash
docker exec cc /home/claude/.npm-global/bin/claude plugin marketplace update codex-companion-local
```

插件名为 `codex-mcp`，不会覆盖官方 `codex@openai-codex` 插件。安装或更新后需要新开
一个 Claude Code 会话；已有会话不会热加载插件。

### 4. 验证

```bash
docker exec cc /home/claude/.npm-global/bin/claude plugin list
docker exec cc node -e 'fetch("http://host.docker.internal:47831/healthz").then(async r => console.log(r.status, await r.text()))'
```

Claude Code 新会话中运行：

```text
/codex-mcp:setup
```

## Claude 命令

| 命令 | 用途 | 权限 |
|---|---|---|
| `/codex-mcp:setup` | 检查 daemon、Codex 登录态、版本、允许根和能力 | 只读 |
| `/codex-mcp:review` | Codex 代码审查 | 固定 `read-only` |
| `/codex-mcp:adversarial-review` | 对实现、权衡和隐藏假设做对抗审查 | 固定 `read-only` |
| `/codex-mcp:task` | 调查、修复或实现任务 | 最多 `workspace-write` |
| `/codex-mcp:rescue` | 把复杂问题交给 Codex 继续处理 | 最多 `workspace-write` |
| `/codex-mcp:status` | 等待 Job，流式接收事件与心跳 | 只读 |
| `/codex-mcp:result` | 获取终态结果正文 | 只读、owner-bound |
| `/codex-mcp:artifact` | 分块读取超大结果 | 只读、owner-bound |
| `/codex-mcp:cancel` | 取消排队或运行中的 Job | owner-bound |
| `/codex-mcp:transfer` | 把 Claude transcript 导入可续接的 Codex thread | 受控上传 |

这些命令以插件 skill 的形式提供（`claude-plugin/skills/`），只在用户输入时执行。另有一个由
Claude 自行触发的 `delegate-to-codex` skill：当你要求把工作交给 Codex 或想要第二意见时，
它指导 Claude 选择工具、等待并如实汇报结果。其中只有查看作业状态和结果的工具免确认，
发起或取消作业仍按常规询问权限。

没有安装本插件的 MCP 客户端只能看到工具。为此 daemon 还能通过 MCP 的 skills 扩展
（`io.modelcontextprotocol/skills`）直接提供同一份 `delegate-to-codex` 指引，源文件在仓库
根目录的 `skills/`，正文与插件里那份保持一致（有测试约束），只是不带 Claude Code 专用的
免确认声明。它默认不提供：仅当 client token 带有 `skills` 能力时才会出现。已装插件的
Claude Code 不要加这项能力，否则会看到两份相同的 skill。

MCP 工具面还提供：

- `recent_jobs(cwd?, states?, limit?)`：只用于断线后找回当前 client 自己的 Job ID。
- `export_result(jobId, path)`：把已有结果写入 workspace，不重新执行 Codex；需要
  `write` 能力。

## Job 与结果

带 progress token 的 `status(jobId)` 默认最多等待 120 秒，并在同一请求上发送 JobEvent
和静默心跳。等待窗口耗尽但 Job 仍在运行时，再调用一次即可；`waitMs:0` 可获取非阻塞
快照。

连接器分别限制：

| 配置 | 默认值 | 含义 |
|---|---:|---|
| `CODEX_COMPANION_CONNECT_TIMEOUT_MS` | `5000` | 获取响应头/首字节的最长时间 |
| `CODEX_COMPANION_INACTIVITY_TIMEOUT_MS` | `60000` | 流开始后允许的最长静默时间 |
| `CODEX_COMPANION_TOTAL_TIMEOUT_MS` | `1800000` | 整个请求的硬上限 |
| `CODEX_COMPANION_MAX_SSE_EVENT_BYTES` | `8388608` | 单个未完成 SSE 事件的最大缓冲 |

静默指没有事件到达：网关传输层的保活注释帧不算进度，而订阅流（`subscriptions/listen`）按
设计保持安静、不受静默上限约束。客户端取消某个请求或关闭连接器的输入后，连接器会立即放弃
对应的在途请求。

最后一条完整 assistant 消息会持续写入有界 `partialResult`。即使 Worker 在 finalize
阶段中断，`result` 仍可返回最后一段完整文本。超大结果会物化为带长度和 SHA-256 的
owner-bound artifact，并支持损坏后从 TTL 内的 SQLite 真相重建。`artifact` 默认返回 base64
分块；传 `encoding: "utf8"` 可直接得到不截断字符的文本分块。

## Daemon 配置

安装时读取当前环境变量并固化到 LaunchAgent；配置改变后重新执行 `npm run build` 和
`node dist/cli/main.js install`。

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `CODEX_COMPANION_PROJECT_ROOT` | 当前目录 | 项目与 `dist` 所在目录 |
| `CODEX_COMPANION_STATE_ROOT` | `~/.codex-companion` | SQLite、token、artifact 和日志 |
| `CODEX_COMPANION_WORKSPACE` | `~/workspace` | 宿主工作区根目录 |
| `CODEX_COMPANION_PUBLIC_ROOTS` | `/workspace,<宿主根>` | 客户端可使用的绝对路径别名 |
| `CODEX_HOME` | `~/.codex` | 宿主 Codex 登录目录 |
| `CODEX_COMPANION_PORT` | `47831` | loopback 服务端口 |
| `CODEX_COMPANION_RESULT_TTL_DAYS` | `7` | Job 敏感数据保留天数 |
| `CODEX_COMPANION_CANCEL_GRACE_MS` | `3000` | SIGTERM 到 SIGKILL 的宽限期 |
| `CODEX_COMPANION_STATUS_MAX_WAIT_MS` | `120000` | 单次 status 最长等待 |
| `CODEX_COMPANION_RETENTION_INTERVAL_MS` | `3600000` | 清理任务周期 |
| `CODEX_COMPANION_SUPPORTED_CODEX_VERSION` | `0.144.1` | 逗号分隔的已验证版本集合 |
| `CODEX_COMPANION_CODEX_VERSION_MODE` | `warn` | 对已验证集合之外的版本：`warn` 只提示；`strict` 阻止所有操作；`review-warn` 只允许原生只读评审。无论哪种模式，Codex 都要通过契约检查 |

安装时 shell 中已设置的代理变量（`HTTPS_PROXY`、`HTTP_PROXY`、`ALL_PROXY`、`NO_PROXY`
及其小写形式）也会固化到 LaunchAgent，并只把这几个变量传给 Codex Worker。代理地址可能
带账号密码，因此含代理变量的 plist 权限为 `600`；持有 client token 的客户端可以通过 Codex
读到 Worker 的环境变量，不要对不可信客户端签发 token。

`CODEX_COMPANION_URL` 只接受以下本地 HTTP `/mcp` 地址，避免 Bearer token 被误发到
外部服务：

- `http://127.0.0.1[:port]/mcp`
- `http://localhost[:port]/mcp`
- `http://host.docker.internal[:port]/mcp`

connector、transcript upload、SessionStart 和 Stop gate 共用这套 URL 策略。

## Stop review gate

Stop Hook 已随插件安装，但默认关闭，不会发起 MCP 或 Codex 请求。

在客户端 HOME 下创建：

```text
~/.config/codex-companion/config.json
```

示例：

```json
{
  "stopGateEnabled": true,
  "disabledSessions": []
}
```

启用后，daemon 把 client/session/回复指纹与当前 Git 工作区指纹组合。同一状态可以复用
已有 verdict；回复或仓库内容变化会使旧 verdict 失效。Hook 没有本地锁文件，
`SIGKILL` 不会永久抑制后续 gate。daemon 或 Codex 不可用时，Hook 提示后 fail-open。

建议先完成真实 `task/resume/status/result/cancel` E2E，再启用此功能。

## Codex 兼容性

daemon 不按版本号判断 Codex 能否使用，而是在每次检查就绪时直接问 Codex：

- **app-server 方法**：用 `codex app-server generate-json-schema` 读出 Codex 提供的方法，核对
  vendored 客户端要调用的那些。缺 review 所需的方法时任何操作都不启动；只缺 task、resume、
  transfer 所需的方法时只允许 review。
- **下游隔离**（仅隔离 Codex 主目录）：按作业的方式启动 App Server，用 `config/read` 确认没有
  仍启用的 MCP server 或插件。有则拒绝为 `sandboxed` client 启动 Codex。

这两项在任何兼容模式下都生效。Codex 无法回答其中某项时（例如去掉了生成 schema 的子命令），
该项记为“未检查”并在 `setup`、`doctor` 中提示，不阻止操作。已验证版本集合和
`CODEX_COMPANION_CODEX_VERSION_MODE` 仍可用于锁定版本，见“Daemon 配置”。

## 运维与 token 管理

```bash
node dist/cli/main.js status
node dist/cli/main.js logs
node dist/cli/main.js doctor
node dist/cli/main.js restart
node dist/cli/main.js stop
node dist/cli/main.js start
```

```bash
node dist/cli/main.js token create <client-id> [token-file] --roots=/workspace --capabilities=review,write,transfer --max-active=1
node dist/cli/main.js token rotate <client-id> [token-file] --roots=/workspace --capabilities=review,write,transfer --max-active=1
node dist/cli/main.js token revoke <client-id>
```

rotate/revoke 会在下一次请求生效，无需重启 daemon。token 文件使用 active/pending
两阶段提交和原子替换；再次 `install` 会幂等修复缺失、错配或中断状态。

### Client 档位

每个 client token 带一个档位，决定它能碰到什么：

| | `sandboxed`（默认） | `local` |
|---|---|---|
| 适用 | 容器里的 Claude Code 等不完全可信的 client | 宿主用户自己在本机直接运行的 client |
| 路径 | 只能用 `--roots` 给出的 workspace 路径（如 `/workspace`），映射到宿主 workspace | 直接写宿主路径；不带 `--roots` 时可用任意目录，带了就只能在这些目录内 |
| Codex 主目录 | daemon 自己的隔离目录，只共享宿主的登录凭据，不加载宿主的 MCP 与插件 | 宿主用户自己的 `~/.codex`，含其配置、MCP 与插件；作业只带少量环境变量运行，依赖 shell 环境变量的 MCP 可能起不来 |

```bash
# 本机直连：token 必须放在共享 workspace 之外
node dist/cli/main.js token create my-laptop ~/.config/codex-companion/local-token --profile=local --capabilities=review,write,transfer
```

- `local` token 能打开宿主上的任意目录。若写在共享 workspace 内，容器里的 client 就能直接读到
  它，所以命令行拒绝把它写进 `CODEX_COMPANION_WORKSPACE`。这挡不住容器 client 借自己的 Codex
  作业去读它，见“安全边界”。
- 一个线程只能在它开始时所用的 Codex 主目录里续接：`local` client 不能 `resume` 容器 client
  的线程，反之亦然，即便线程已共享。
- 已有的 token 都是 `sandboxed`；`install` 签发的 `host-claude` 与 `cc` 也仍是 `sandboxed`。
  要让本机的 client 改用 `local`，另签一个 `local` token（如上例）。
- 档位在 client 创建时定下，之后不能改：`rotate` 必须带同样的 `--profile`，否则被拒绝。要换
  档位，先 `revoke`，再用新的 client id 另签。撤销后的 client id 也只能以原档位重建：它名下的
  作业、结果与 artifact 仍归这个 id 所有，换档位重建会把这些历史交给另一档位的 client。
- `setup` 工具会报告当前 client 的档位与可用根。

`host_transfer_path` 只能授予宿主可信 client。容器 client 必须先上传 owner-bound
transcript，不能让 daemon 代读宿主 `~/.claude/projects`。

`skills` 不放开任何工具，只决定该 client 能否经 MCP 读取 daemon 自带的 skill，例如
`--capabilities=review,write,skills`（rotate 时要再次带上，否则回到默认能力）。daemon 启动时
读取一次 `skills/`：其中任何一个 skill 不合规就整体不提供，并在日志里写明原因；运行期间改动
这些文件后，客户端读取会失败，需重启 daemon。

日志位于 `~/.codex-companion/logs/`，普通日志不记录 token、完整 prompt、源码、
transcript 或 reasoning。

## 升级与重新安装

先在仓库中验证并重新加载宿主 daemon：

```bash
git pull --ff-only
npm ci
npm run typecheck
npm test
npm run build
node dist/cli/main.js install
node dist/cli/main.js doctor
```

然后刷新容器 marketplace：

```bash
docker exec cc /home/claude/.npm-global/bin/claude plugin marketplace update codex-companion-local
docker exec cc /home/claude/.npm-global/bin/claude plugin update codex-mcp@codex-companion-local
```

Claude CLI 的 `plugin update` 依据 manifest 版本判断是否需要替换缓存。如果本地源码已经
变化但插件版本没有增加，它会报告“already at the latest version”。此时强制重装唯一目标：

```bash
docker exec cc /home/claude/.npm-global/bin/claude plugin uninstall codex-mcp@codex-companion-local --scope user
docker exec cc /home/claude/.npm-global/bin/claude plugin install codex-mcp@codex-companion-local --scope user
```

最后新开 Claude Code 会话。可以用以下方式确认新增文件确实进入缓存：

```bash
docker exec cc test -f /home/claude/.claude/plugins/cache/codex-companion-local/codex-mcp/0.1.5/scripts/local-gateway-url.mjs
```

依赖或 vendored runtime 升级还必须运行：

```bash
npm run verify:vendor -- <clean-upstream-checkout>
```

项目不会自动升级 Codex CLI、MCP SDK 或 vendored 上游插件。

同一状态目录只允许一个 daemon，由 `daemon.lock.sqlite3` 上的独占锁保证：持有进程无论怎样结束，
操作系统都会释放它，崩溃后不需要手工清理。早先版本用的是记录 pid 的 `daemon.lock` 文件，新版本
不再写它，只在启动时读它一次：若其中记录的旧版 daemon 仍在运行（`ps` 报告的启动时间与记录
一致），新版拒绝启动并报出它的 pid，以免结束旧版正在运行的作业。跨这次变更升级时先停掉旧 daemon
再启动新构建（`install` 和 `restart` 本来就是这个顺序）。旧版停止后遗留的 `daemon.lock` 会被忽略，
也可以直接删除。Windows 上的 `ps` 不报告进程启动时间，不做这项检查（旧版本不支持 Windows）。

## 开发与验证

```bash
npm run typecheck
npm test
npm run build
```

CI 在 Ubuntu、macOS 和 Windows 上各跑一遍上面三步。在 Windows 宿主上实际运行 Codex 还没有
验证过：隔离 Codex 主目录要创建文件符号链接，普通 Windows 账号没有这个权限。依赖它的用例
在没有该权限的账号下会跳过，在 CI 的 Windows 运行机上（有该权限）照常执行。

插件自带一份打包好的 daemon（`claude-plugin/runtime/`），这样只装插件就能运行。它由
`npm run bundle` 从 `src/`、`skills/` 和 vendored Codex 客户端生成，并随仓库提交；改动这些
来源后要重新生成并一起提交。CI 用 `npm run bundle:check` 确认提交的内容与来源一致。

真实 E2E：

```bash
RUN_REAL_CODEX_E2E=1 npx tsx --test tests/e2e/real-daemon.test.ts
RUN_CONTAINER_E2E=1 npx tsx --test tests/e2e/container-connector.test.ts
RUN_LAUNCHAGENT_E2E=1 npx tsx --test tests/e2e/launchagent-persistence.test.ts
```

真实测试只使用临时 Git 仓库或 fixture。不要设置 `REAL_CLAUDE_TRANSCRIPT`，除非明确
同意把私人 transcript 导入 Codex；默认测试使用合成 transcript。

## 常见问题

### `401 unauthorized`

容器 token 文件缺失、内容过期或对应 client 已 rotate/revoke。重新通过 stdin 写入
`~/.codex-companion/tokens/cc`，并检查 owner/mode。无需重启 daemon。

### 容器连接超时

```bash
docker exec cc node -e 'fetch("http://host.docker.internal:47831/healthz").then(r => console.log(r.status))'
```

同时确认 daemon 监听 `127.0.0.1:47831`、容器支持 `host.docker.internal`，以及
`CODEX_COMPANION_URL` 没有被配置成外部或 HTTPS 地址。

### `Codex ... is not in the validated set`

当前 Codex CLI 不在已验证集合中，只是提示。默认 `warn` 下，只要 Codex 通过契约检查（见“Codex
兼容性”）就照常工作。要把新版本加入 `CODEX_COMPANION_SUPPORTED_CODEX_VERSION`，先运行完整
自动化和真实 E2E。需要锁定版本时，显式选择 `strict` 或 `review-warn`。三种模式都要求 Codex
可用、已登录且通过契约检查，不改变 client 权限。

### `This Codex lacks app-server methods the gateway calls`

安装的 Codex 不提供网关调用的某些 app-server 方法，相关操作会在中途失败，所以 daemon 不启动
它们。只缺 transfer、task 所用的方法时，review 仍可用。换一个提供这些方法的 Codex 版本。

### `The isolated Codex home still has ... switched on`

隔离 Codex 主目录（`~/.codex-companion/codex-home`）的 `config.toml` 里配置了 MCP server 或
插件，而 Codex 没有执行把它们关掉的启动设置（Codex 0.172.0 上 `-c mcp_servers={}` 不会清掉已
配置的 server）。`sandboxed` client 的作业不能加载它们，所以 daemon 不再为这些 client 启动
Codex。从该 `config.toml` 中删除这些条目即可；宿主自己的 `~/.codex` 不受这条规则约束。

### marketplace 路径不存在

不要照抄固定的 `/workspace/codex-companion-mcp`。根据宿主仓库相对 workspace 根目录的
路径计算容器路径。例如宿主仓库位于 `workspace/myworkspace/codex-companion-mcp`，
容器路径就是 `/workspace/myworkspace/codex-companion-mcp`。

### Claude 报 `OAuth session expired`

这是容器 Claude 自身登录态过期，需要在容器交互执行 `/login`。它与 Codex 登录状态和
Codex Companion token 无关。

### `Not logged in`

在宿主执行 `codex login`。容器不应登录 Codex，也不应存在
`~/.codex/auth.json`。

### transfer 失败

确认输入是 Claude JSONL、包含一致的 `sessionId`，并通过 uploadId 传输。上传目录会在
成功、失败或取消后清理。

## 卸载

```bash
node dist/cli/main.js uninstall
```

卸载只移除 LaunchAgent，保留 `~/.codex-companion` 状态。CLI 故意不自动 purge；
检查内容后再人工删除。

容器插件可以独立卸载：

```bash
docker exec cc /home/claude/.npm-global/bin/claude plugin uninstall codex-mcp@codex-companion-local --scope user
```

卸载或回滚不会修改宿主 `~/.codex`，也不会影响官方
`codex@openai-codex` 插件。

## 安全边界

本项目面向同一 macOS 用户控制的可信本地客户端，不是公网服务或敌对多租户系统。

- daemon 仅监听 loopback，并校验 Host allowlist；带 `Origin` 头的请求只接受这些主机名上的
  http(s) 网页来源。
- 所有 MCP 和上传请求都要求独立 client token。
- `sandboxed` client 只能访问配置的 workspace 根和别名；拒绝 traversal、兄弟前缀和 symlink
  逃逸。`local` client 是宿主用户本人，按宿主路径访问，只受它自己的 `--roots` 限制。
- Review 固定 `read-only`；Task 最多 `workspace-write`；approval policy 固定
  `never`。
- 不支持 `danger-full-access`、任意环境变量、任意 App Server method 或任意
  `CODEX_HOME`：`sandboxed` client 的作业用隔离主目录，`local` client 的作业用宿主自己的
  `CODEX_HOME`，由 token 的档位决定，请求不能指定。
- 容器不应包含宿主 Codex 凭据。
- `sandboxed` 限定的是作业在哪些目录里运行和写入，不是 Codex 能读到什么。作业里的 Codex 以宿主
  用户身份运行，其只读沙箱默认可能不阻止读取 workspace 之外的文件（尚未在真实 Codex 上验证）；
  若如此，容器 client 可以让 Codex 读出宿主用户能读的任何文件，包括 `local` token。
- transcript 流式校验、大小限制、owner 绑定、私有权限和短 TTL。
- artifact 使用私有原子写入、长度与 SHA-256 校验，并只允许原 Job owner 读取。

## 来源与许可证

本项目使用 Apache-2.0 许可证。固定 vendoring 的上游 Claude Code Codex 插件版本、来源
和本地补丁见 [vendor/UPSTREAM.md](vendor/UPSTREAM.md)、[NOTICE](NOTICE) 与
[`patches/`](patches/)。
