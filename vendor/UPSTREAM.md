# Vendored OpenAI Codex Claude Code Plugin

- Source: `https://github.com/openai/codex-plugin-cc.git`
- Version: `1.0.6`
- Commit: `db52e28f4d9ded852ab3942cea316258ae4ef346`
- License: Apache-2.0; upstream `LICENSE` and `NOTICE` are preserved.
- Local source used for the initial vendor snapshot: `/Users/your-user/.claude/plugins/marketplaces/openai-codex`

The vendored tree is treated as upstream-owned except for the explicitly recorded patches under `patches/`. Product code imports it only through adapters under `src/backend/app-server/`. Updates must compare upstream changes, reapply and validate every recorded patch, regenerate App Server protocol types against the candidate Codex CLI, and pass upstream, contract, integration, and real Codex smoke tests before changing this pinned commit.

Applied patches:

- `0001-codex-companion-runtime.patch`: one real unified patch combining the gateway-specific runtime changes: direct per-Job App Server clients, downstream MCP/plugin/apps isolation with named MCP servers switched back on, tools approved, per job, canonical transfer paths, imported-thread discovery, isolated env forwarding, AbortSignal-driven `turn/interrupt`, and abort-aware external session import.

Run `npm run verify:vendor -- <clean-openai-codex-checkout>` to apply the patch to a temporary copy of the pinned checkout and byte-compare the two changed runtime files with `vendor/`.
