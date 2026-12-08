# Tokenistt Nano V1

Nano is a local Ollama profile for IBM Granite 4.0 Hybrid 350M (340.33M parameters in Ollama), configured for 131,072 tokens. The profile uses the upstream Q8_0 weights.

Run `tokenistt` with no subcommand from your Git repository. Tokenistt initializes the repository if needed, starts Ollama if it is stopped, creates Nano if it is missing, and warms the model for 30 minutes. Ollama must be installed. When developing from this checkout, build the CLI and invoke its entry point:

```sh
npm run build -w cli
node cli/bin/tokenistt.js
```

Tokenistt registers the MCP sidecar in project-scoped Codex and Claude Code settings. Start new agent sessions after setup. Codex requires project trust and may require accepting the SessionStart hook in `/hooks`.

The SessionStart hooks supply a project snapshot and direct the coding agents to call `project_context` with the task. The tool fetches current project memory and repository standards. Call `standards_review` with a proposed diff for advisory findings. Run `tokenistt map` to add code graph evidence.

To demo the same retrieval directly from the terminal, run `tokenistt nano "add a shared helper to the CLI"` from the project. Repeat the command to show cache reuse when the underlying context is unchanged. An `ollama run` chat talks directly to the model and has no Tokenistt repository context.

Organizations can publish shared standards in a root `AGENTS.md`, `CLAUDE.md`, `.claude/CLAUDE.md`, `CONTRIBUTING.md`, `.github/copilot-instructions.md`, or `.tokenistt/standards.md`. Keep path-specific guidance in the agent's normal instruction files.

The model profile, conventions snapshot, and context snapshots live in `.tokenistt/nano/`. Project memory and the inference cache live in `.tokenistt/database/local.db`. Ollama keeps model weights in its shared model store. Set `TOKENISTT_NO_NANO=1` to start the dashboard without Nano setup.

Tokenistt caches evidence selections in the repository's local SQLite database using a hash of the task, standards, and retrieved context. Cache entries expire after 24 hours and the cache holds up to 256 entries. If Ollama is unavailable, the context tool returns the regular project context. The cache saves local inference work. Provider-side prompt caching is managed by the coding agent's provider.

The review is advisory. Use your existing lint, test, and CI checks for enforcement. Ollama inference stays on loopback. MCP tool results are visible to the coding agent and may be included in its provider requests.
