# Codex Companion MCP Engineering Guide

- 默认使用中文沟通，代码、协议字段和错误码使用英文。
- 运行时目标为 Node.js 22+、TypeScript、ESM；不依赖 Node 23+ 专有 API。
- 外部行为必须先通过 public interface 测试描述，再做最小实现；按纵向 TDD 切片推进。
- `vendor/openai-codex-plugin-cc` 只允许应用 `patches/` 中已记录、可重放的最小 patch；其余适配放在 `src/backend/app-server` 防腐层。
- 不读取、复制或记录 Codex 凭据；宿主认证只能由宿主 `codex` 子进程使用。
- `review` 固定 `read-only`；写任务最多 `workspace-write`；不提供 `danger-full-access`。
- 所有 cwd、上传、artifact 路径都必须经过 workspace policy；路径检查失败时不得启动 Codex。
- Job、thread、result、cancel 必须校验 client ownership。
- 不把 token、完整 prompt、源码、transcript 或 reasoning 写入普通日志。
- 修改后至少运行 `npm run typecheck` 与相关测试；真实 Codex E2E 单独运行并记录证据。
- 计划发生变化时同步更新 `docs/plan-changes.md`，包含日期、触发证据、影响和替代方案。
