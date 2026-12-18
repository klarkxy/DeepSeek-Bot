# Agent Plugins 1.0 / 1.1 packages

Use this reference when the user already has a portable Agent Plugins directory (`plugin.json`, optional `skills/`, `mcp.json`, `hooks.json`) rather than a live `save_capability` item. Full host notes: `docs/plugin-development.md` section 2.6.

## Drop-in location

- Default catalog: `$DSH_HOME/bot/agent-plugins/<package>/`
- Override: `config.agentPluginsDir`
- Per-package data: `$DSH_HOME/bot/agent-plugin-data/<name>/` (`PLUGIN_DATA`)
- Subprocesses receive `PLUGIN_ROOT` and `PLUGIN_DATA`. `${PLUGIN_ROOT}` and `${PLUGIN_DATA}` expand once in the listed MCP/hook fields.

Do not author Bot-written scripts here. Bot-authored MCP/skill files stay under `<workspace>/plugins/<name>`. Agent Plugins packages are user-installed directories.

## Manifest

`plugin.json` requires `$schema` (1.0.0 or 1.1.0) and `name`. 1.1.0 may also set `displayName`, `privacyPolicyUrl`, and `termsOfServiceUrl`. Unknown top-level fields are ignored; other schema violations reject the package. Schemas are bundled in the host and never fetched.

## Components

- **Skills:** `skills/<name>/SKILL.md` with YAML frontmatter `name` and `description`. Invalid skills are skipped.
- **MCP:** `mcp.json` `mcpServers` with `stdio` (bare command or `./` path), `streamable-http`, or `sse`. Per-server failures skip that server. HTTP MCP in a skills-only package loads without extra approval. stdio executes local code.
- **Hooks (1.1):** `hooks.json` events `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Stop`. Each handler is a fresh process in `PLUGIN_ROOT`, one JSON object on stdin, empty stdout (no opinion) or one JSON object on exit 0. Nonzero exit is a failure, not a decision.

## Consent and Phase 1

- Any package that contains `hooks.json` handlers or stdio MCP servers stays disabled until **Settings → Plugins → Agent Plugins** enablement. Enablement is bound to a content-hash fingerprint; a changed tree must be enabled again.
- `PreToolUse` `allow` means the hook does not block. DS Bot still applies approval, privacy, and sandbox checks.
- Portable hooks run on model Bots only. Local CLI / ACP Bots are out of scope in Phase 1.
- `Stop` continuations are capped at 5 consecutive follow-ups per user turn.

## Channel

`agent-plugins-list`, `agent-plugins-enable`, `agent-plugins-disable`, `agent-plugins-bot-toggle`.
