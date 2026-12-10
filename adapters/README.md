# Multi-Host Adapters

`selftest-kit` targets **Codex** as the primary host in v0.1 (`AGENTS.md`, `.agents/skills/selftest/`, `.codex/config.toml`).

Because the core CLI (`selftest`) and skill specification (`skills/selftest/SKILL.md`) follow the open Agent Skills format, other hosts can be adapted with minimal wiring in Phase 3:

| Host | Skill Location | Rules File | MCP Config |
| --- | --- | --- | --- |
| **Codex (P0, supported in v0.1)** | `~/.agents/skills/selftest/` or `.agents/skills/selftest/` | `AGENTS.md` | `.codex/config.toml` (`selftest mcp render`) |
| Claude Code (planned) | `~/.claude/skills/selftest/` or plugin bundle | `CLAUDE.md` | `.mcp.json` |
| Antigravity (planned) | Plugin skill / `~/.agents/skills/selftest/` | Workspace rule | Plugin MCP config |
| Cursor (planned) | `.cursor/rules/` or `.agents/skills/selftest/` | `AGENTS.md` | `.cursor/mcp.json` |
