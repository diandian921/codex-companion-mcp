# Codex Companion MCP

在 macOS 宿主机运行一个受约束的 MCP 网关，让宿主 Claude Code、OrbStack 容器中的 Claude Code/OpenCode 等可信本地客户端复用同一套 Codex CLI、登录态和 `/Users/your-user/workspace` 代码目录。

Codex 登录凭据始终留在宿主机。容器只保存独立的 MCP client token，不安装 Codex、不挂载 `~/.codex`，也不能把工作目录逃逸到 workspace 外。

## 架构

- LaunchAgent 常驻 `127.0.0.1:47831`。
- 宿主客户端访问 `http://127.0.0.1:47831/mcp`。
- OrbStack 容器访问 `http://host.docker.internal:47831/mcp`。
- MCP 请求通过 Bearer token 鉴权；client 元数据、Job、事件和结果存入 SQLite WAL。
- MCP 公开 Job DTO 只包含生命周期元数据；prompt、宿主路径、worker PID、持久化输入和结果正文不会随 `review/task/status/cancel` 响应回传。终态正文只通过 `result` 获取。
- Job 输入、结果、partial、错误详情、事件和 artifact 共用结果 TTL（默认 7 天）；daemon 启动后立即并按小时持续清理，不依赖重启。
- readiness 使用 singleflight 与分级 TTL（ready 60 秒、失败 5 秒）；`setup` 强制刷新，Job 后端不可用时立即失效缓存，因此宿主重新登录后不必重启 daemon。
- 每个活动 Job 使用独立 Worker 和独立 `codex app-server`，不会复用有 busy 限制的官方 broker。
- runtime 使用独立 `CODEX_HOME`，只链接宿主 `auth.json`；宿主 Codex 插件、配置和下游 MCP 不会被容器间接继承。
- Review 固定 `read-only`；Task 最多 `workspace-write`；approval policy 固定 `never`。
- 当前公开生命周期是持久化 `jobId + status + result`；原生 MCP Tasks 只有兼容性探针和历史设计，尚未接入生产工具面。
- Codex 版本兼容为「已验证版本集合」：`CODEX_COMPANION_SUPPORTED_CODEX_VERSION` 接受逗号分隔的多个版本。默认 `strict` 模式对集合外版本拒绝服务；设 `CODEX_COMPANION_CODEX_VERSION_MODE=warn` 可在手动验证后继续服务，`setup`/`/healthz` 会带上 `compatibilityWarning`。

详细决策见[设计文档](docs/design/2026-07-15-codex-companion-mcp-design.md)、[实施计划](docs/plans/2026-07-15-codex-companion-mcp-implementation-plan.md)和[计划变更记录](docs/plan-changes.md)。

## 前置条件

- macOS、Node.js 22+、npm。
- 宿主已安装并登录 `codex`；当前验证基线为 Codex CLI 0.144.1。
- OrbStack/Docker 中已有 `cc` 容器，并将宿主 `/Users/your-user/workspace` 读写挂载为 `/workspace`。
- Claude Code 2.1.207 或兼容版本。

## 安装

在正式工程目录执行：

```bash
cd /Users/your-user/workspace/codex-companion-mcp
npm ci
npm rebuild better-sqlite3 --build-from-source
npm run typecheck
npm test
npm run build
node dist/cli/main.js install
node dist/cli/main.js doctor
```

`install` 会：

- 写入 `~/Library/LaunchAgents/com.local.codex-companion-mcp.plist`；
- 创建 `~/.codex-companion` 状态目录；
- 创建宿主 token `~/.config/codex-companion/token`；
- 创建容器专用 token `~/.codex-companion/tokens/cc`；
- 把安装时解析出的 daemon runtime、保留期、取消宽限、status 等待窗口、版本兼容和 workspace policy 配置固化到 plist；
- 启动 daemon。

若 `npm ci` 后出现 `Could not locate the bindings file`，说明企业 npm 源未提供当前 Node ABI 的预编译 `better-sqlite3`，执行上面的 `npm rebuild ... --build-from-source`。
这些 daemon 配置发生变化后，需要重新执行 `npm run build` 和 `node dist/cli/main.js install`，让 LaunchAgent 使用新值。

### 配置 `cc` token

不要把 token 写进 shell 参数或日志。通过 stdin 让容器用户自己创建 `0600` 文件：

```bash
docker exec cc mkdir -p /home/claude/.config/codex-companion
docker exec -i cc sh -lc 'umask 077; dd of=/home/claude/.config/codex-companion/token.new status=none; mv -f /home/claude/.config/codex-companion/token.new /home/claude/.config/codex-companion/token' < ~/.codex-companion/tokens/cc
docker exec cc stat -c '%U:%G %a %n' /home/claude/.config/codex-companion/token
```

期望 owner 为 `claude:claude`、权限为 `600`。

### 安装 Claude 薄插件

工程根目录自带本地 marketplace：

```bash
docker exec cc /home/claude/.npm-global/bin/claude plugin marketplace add /workspace/codex-companion-mcp --scope user
docker exec cc /home/claude/.npm-global/bin/claude plugin install codex-mcp@codex-companion-local --scope user
docker exec cc /home/claude/.npm-global/bin/claude plugin details codex-mcp@codex-companion-local
```

插件名为 `codex-mcp`，不会覆盖官方 `codex@openai-codex` 插件。共享 `~/.claude/plugins` 的宿主和容器能看到同一个插件，各自读取自己 home 下的 MCP token。

## 使用

Claude Code 中提供：

- `/codex-mcp:setup`：检查 daemon、Codex 版本/登录态、允许根和能力。
- `/codex-mcp:review`：原生只读 review。
- `/codex-mcp:adversarial-review`：只读对抗审查。
- `/codex-mcp:task` 或 `/codex-mcp:rescue`：工作区内写任务。
- `/codex-mcp:status`、`/codex-mcp:result`、`/codex-mcp:cancel`：后台 Job 生命周期。
- `/codex-mcp:artifact`：分块读取超大结果。
- `/codex-mcp:transfer`：把当前 Claude transcript 导入可继续的 Codex thread。

MCP 工具面还提供两个工具：
- recovery-only 的 `recent_jobs(cwd?, states?, limit?)`：只在 Client 丢失 `jobId`（如断线）时用来找回自己的 Job，仅返回 `jobId/kind/status/createdAt/updatedAt` 和有限安全摘要，不含 prompt、源码或结果，也不会重跑任务；正常流程不使用它，取回 `jobId` 后照常走 `status/result/cancel`。
- `export_result(jobId, path)`（需 `write` 能力）：把某个已完成 Job 的结果文本（或最后一段捕获到的 partial）直接落盘到 workspace 内的绝对路径，**不必为了写文件而重跑一遍 Codex**。路径受与 Task 相同的 workspace 策略约束。

Job 默认快速返回 `jobId`。随后**调用一次** `status(jobId)` 即可等待完成：带 `progressToken` 时，`status` 会**阻塞到 Job 终态或等待窗口耗尽**（默认 120 秒，可用 `CODEX_COMPANION_STATUS_MAX_WAIT_MS` 覆盖），其间把 JobEvent 和静默心跳作为 MCP progress notification 流式推送，**不再一见到事件就返回**——因此一次调用通常覆盖整个 Job，避免模型反复轮询。仅当窗口耗尽而 Job 仍在运行时才会带非终态返回，此时再调一次即可；传 `waitMs:0` 可做一次非阻塞快照。Job 进入终态且 `resultAvailable=true` 后，再调用 `result(jobId)` 获取正文；`status` 本身永远不携带结果正文。心跳只续期 Client 的 inactivity timeout，不突破等待窗口上限。daemon 重启时，排队 Job 继续调度；正在运行的 Job 标为 `interrupted`，不会自动重跑写操作。

**结果不会因为收尾崩溃而丢失**：worker 用带回调的 IPC 发送最终结果，确认 flush 后才断开（大结果不再被静默丢弃）；同时把最后一条完整 assistant 消息持续写入 Job 的有界 `partialResult` 列，因此即使 Job 在 finalize 阶段被杀，`result` 仍能交出最后一段完整文本。`status` 只通过 `resultAvailable` 告知结果是否可取，不再把正文混进生命周期响应。

超过响应阈值的结果会物化为 owner-bound artifact，返回 `size` 与 `sha256`；客户端按块读取。artifact 使用私有临时文件、`fsync` 和原子 rename 写入，首次读取校验长度与 SHA-256；丢失或损坏时，只要 SQLite 中的原始结果尚未过期，daemon 会自动重建。

> 说明：默认路径是"零人工"的——你说一句，模型自己 `task` → `status` 阻塞等待 → `result` → 汇报，中间无需你介入，代价是等待期间会话被占。想在等待期间同时腾出会话，需要客户端支持 MCP 原生 Tasks（见 `scripts/probe-mcp-tasks.mjs` 探针）；当前服务端尚未把生产工具映射为原生 Tasks，Claude Code 也不会主动发送 task-augmented 调用。

**readOnly 与 resume 语义**：Review 固定只读；Task 通过 `readOnly` 控制（默认可写 `workspace-write`）。`resume` **不提权**——续接一个只读 thread 时若显式传 `readOnly:false`，会立即以 `FORBIDDEN` 快速失败并提示改用新 Task 或 `export_result`，不会静默降级白跑一轮。要写产物请开新 Task 显式 `readOnly:false`，或用 `export_result` 保存已有结果。

同一 repo 和同一 Codex thread 都有互斥锁；全局最多两个活动 Worker、每 client 默认一个。取消/关停的 SIGTERM→SIGKILL 宽限期可用 `CODEX_COMPANION_CANCEL_GRACE_MS`（默认 3 秒）覆盖。

connector（`claude-plugin/scripts/connector.mjs`）增量转发 SSE，逐条 `data` 事件立即写回 stdio，不缓存完整历史；三种超时相互独立、可用环境变量覆盖：连接/首字节 `CODEX_COMPANION_CONNECT_TIMEOUT_MS`（默认 5 秒）、请求 inactivity `CODEX_COMPANION_INACTIVITY_TIMEOUT_MS`（默认 60 秒，被每个 SSE 分片或心跳续期）、工具总执行 `CODEX_COMPANION_TOTAL_TIMEOUT_MS`（默认 30 分钟，心跳不能突破）。为避免 Bearer token 被错误配置发送到外部地址，connector、transcript upload 和 Stop gate 共用同一个 URL 策略：`CODEX_COMPANION_URL` 只接受 `127.0.0.1`、`localhost` 或 `host.docker.internal` 的 HTTP `/mcp` 地址。Client 侧的 MCP timeout 需显式设为大于典型 Codex 任务耗时。

## Stop review gate

Stop Hook 已安装但默认关闭；默认状态不会发起 MCP/Codex 请求。配置文件为：

```text
~/.config/codex-companion/config.json
```

全局启用示例：

```json
{
  "stopGateEnabled": true,
  "disabledSessions": []
}
```

仅在 `task/resume/status/result/cancel` 和真实 E2E 均通过后启用。Hook 检查 `stop_hook_active` 和环境递归标志；daemon 会把 client/session/回复指纹与当前 Git 工作区指纹组合，同一组合的 gate 在 SQLite 事务中原子创建或复用，回复或仓库状态变化时取消被替代的活动 Job 并创建新 Job，避免复用旧 verdict。Hook 本地不保存锁文件，因此进程被 `SIGKILL` 后不会永久抑制后续 gate。daemon/Codex 不可用时只提示并允许退出。把 session ID 加入 `disabledSessions` 可单独关闭。

## 运维

```bash
node dist/cli/main.js status
node dist/cli/main.js logs
node dist/cli/main.js doctor
node dist/cli/main.js restart
node dist/cli/main.js stop
node dist/cli/main.js start
```

token 管理：

```bash
node dist/cli/main.js token create <client-id> [token-file] --roots=/workspace --capabilities=review,write,transfer --max-active=1
node dist/cli/main.js token rotate <client-id> [token-file] --roots=/workspace,/Users/your-user/workspace --capabilities=review,write,transfer,host_transfer_path --max-active=2
node dist/cli/main.js token revoke <client-id>
```

token 数据库只保存 SHA-256 哈希。daemon 每次请求都实时查库鉴权，因此 rotate/revoke 在下一次请求即生效，无需 restart。rotate 使用 active/pending 两阶段提交：无论进程中断发生在数据库更新前还是 token 文件原子替换后，磁盘上的 token 都仍可认证；再次 install 会修复缺失、被撤销、错配或待确认的 token 记录，而不会无故轮换一个有效 token。
`host_transfer_path` 只授予宿主可信 client；容器 `cc` 只保留 `transfer`，必须先走 owner-bound uploadId，不能让 daemon 代读宿主 `~/.claude/projects`。

日志位于 `~/.codex-companion/logs/`；普通日志不记录 token、完整 prompt、源码、transcript 或 reasoning。

## 验证

```bash
npm test
npm run typecheck
npm run build
RUN_REAL_CODEX_E2E=1 npx tsx --test tests/e2e/real-daemon.test.ts
RUN_CONTAINER_E2E=1 npx tsx --test tests/e2e/container-connector.test.ts
```

真实测试只使用临时 Git 仓库/fixture。不要设置 `REAL_CLAUDE_TRANSCRIPT`，除非明确同意把该私人 transcript 导入 Codex；默认测试使用合成 transcript。

## 升级

1. 停止自动 Stop gate。
2. 在非生产副本更新依赖或 `vendor/openai-codex-plugin-cc` 固定 commit。
3. 用 `npm run verify:vendor -- <clean-checkout>` 重放并比对 `patches/0001-codex-companion-runtime.patch`，更新 `docs/compatibility.md`。
4. 运行全部自动测试和两个真实 E2E。
5. 同步源码到正式目录，执行 `npm ci`、native rebuild、build。
6. `node dist/cli/main.js restart`。
7. `claude plugin marketplace update codex-companion-local`，再 update 插件并重启 Claude session。

不自动升级 Codex CLI、MCP SDK 或上游插件。

## 卸载与回滚

```bash
node dist/cli/main.js uninstall
```

卸载只移除 LaunchAgent，保留 `~/.codex-companion` 数据。CLI 故意不提供自动 purge；检查后再人工删除状态目录。薄插件可独立禁用/卸载：

```bash
claude plugin disable codex-mcp@codex-companion-local
claude plugin uninstall codex-mcp@codex-companion-local
```

回滚不修改宿主 `~/.codex`，不会影响 `codex` CLI 或官方 `codex@openai-codex` 插件。

## 排错

- `401 unauthorized`：token 文件错误、已 rotate/revoke，或 daemon 未重启。
- `403 Invalid Host`：版本未包含 `host.docker.internal` allowlist；更新、构建并重启 daemon。
- 容器连接超时：先在容器运行 `node -e 'fetch("http://host.docker.internal:47831/healthz").then(r=>console.log(r.status))'`。
- `Not logged in`：宿主执行 `codex login`；容器不应登录 Codex。
- Claude 报 `OAuth session expired`：这是容器 Claude 自身登录态过期，在容器交互执行 `/login`；与 Codex/MCP token 无关。
- Hook 报宿主绝对路径不存在：不要把宿主 `~/.claude` 设置原样复制到不同 HOME；本插件脚本均通过 `${CLAUDE_PLUGIN_ROOT}` 定位。
- transfer 失败：确认 transcript 是 Claude JSONL、包含一致的 `sessionId`，并使用 uploadId；上传目录在成功/失败后会清理。
- 查看最近错误：`node dist/cli/main.js logs`。

## 安全边界

第一版只支持同一 macOS 用户控制的可信本地客户端，不是公网服务或敌对多租户系统。

- 仅监听 loopback；Host allowlist 固定为 `127.0.0.1`、`localhost`、`host.docker.internal`。
- 所有 MCP/上传请求都要求 client token；Job/result/cancel/artifact 校验 owner。
- client 只能访问 `/Users/your-user/workspace`（容器别名 `/workspace`）；拒绝 `..`、兄弟前缀和 symlink 逃逸。
- 不支持 `danger-full-access`、任意 env、任意 App Server method 或任意 `CODEX_HOME`。
- 容器中不应存在 `~/.codex/auth.json`。
- 下游 MCP/插件默认禁用，避免容器间接获得宿主数据库、浏览器等权限。
- transcript 流式校验、大小/行长限制、owner 绑定、`0600`、短 TTL，并在 Job 终态后删除。
- 超大结果 artifact 位于 `~/.codex-companion/artifacts`，权限 `0600`，只能由原 Job owner 分块读取。

## 来源与许可证

本工程为 Apache-2.0。官方 Claude Code Codex 插件 v1.0.6、commit `db52e28f4d9ded852ab3942cea316258ae4ef346` 固定 vendoring，来源和本地补丁见 `vendor/UPSTREAM.md`、`NOTICE` 与 `patches/`。
