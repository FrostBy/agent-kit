# Broker model policy

The broker reads `~/.config/agent-kit/agents.json`, then applies every `.agent-kit/agents.json` from the filesystem root down to the current directory, including policies above repository boundaries. It skips the home directory project policy. Each level may disable connectors, narrow model lists and set priority; attempts to expand permissions have no effect. Project `executable` values are ignored.

```json
{"priority":["codex","kimi","opencode"],"connectors":{"opencode":{"enabled":true,"models":["<provider>/<model-id>"]}}}
```

When a connector has a `models` list, pass an allowed model explicitly; an empty list blocks all models. OpenCode additionally requires a nonempty global allowlist. Start it with `--agent opencode --model <provider>/<model-id>`. The broker uses the OpenCode CLI; `AGENT_BROKER_OPENCODE` overrides its executable. Policy files contain no credentials.

The broker rechecks policy for new `send` messages and before executing a turn or steering an active Codex turn, including queued inbox messages. A new restriction does not interrupt work already running; `/interrupt` and `/exit` remain available to stop a live worker. Legacy Kimi print mode omits `-m` when no model was selected, preserving the Kimi client's own default.

Selection follows priority without detecting subscriptions or automatically falling back after an error.

Antigravity is available as `--agent antigravity` and uses the native `agy acp` executable. Add `antigravity` to `priority` to select it automatically, or select it explicitly while retaining the default priority. Its optional `models` allowlist follows the same global → umbrella → repository restrictions. Model IDs come from your Antigravity installation and policy; the broker contains no fixed Antigravity model catalog. Set `connectors.antigravity.executable` globally or `AGENT_BROKER_ANTIGRAVITY` in the environment to override the executable. On Windows, the default lookup also finds `%LOCALAPPDATA%/agy/bin/agy.exe`.

### Windows broker with Antigravity in WSL

Set the distribution and Linux executable in the global `~/.config/agent-kit/agents.json`. Project files cannot redirect the worker to a different distribution or executable.

```json
{"connectors":{"antigravity":{"wslDistro":"Ubuntu","executable":"/home/user/.local/bin/agy"}}}
```

The Windows broker keeps its state and owner notifications on Windows. It resolves the workspace with the distribution's `wslpath` and passes the Linux directory to both ACP session creation and resume. The executable can be a wrapper that forwards arguments and keeps stdout for ACP. The distribution needs access to the project and its own Antigravity sign-in. Use a model available to that account. Omitting `wslDistro` uses the native client.

### Trusted MCP reads and shell approvals in Antigravity ACP

Use `connectors.antigravity.readOnlyMcpTools` to let the broker answer an ACP permission prompt for MCP tools you trust to read without writing or accessing the network. Entries are exact `server/tool` pairs or `server/*` wildcards for read-only MCP servers. Grant trust in the global policy. Project policies can only narrow the list, including narrowing `server/*` to specific tools or an empty list. The default list is empty.

```json
{"connectors":{"antigravity":{"readOnlyMcpTools":["context7/*","indexer/search"],"readOnlyShell":"safe"}}}
```

Set `connectors.antigravity.allowAllMcpTools` to `true` in the global policy to approve every MCP tool in ordinary broker runs. This grants access to tools that can change files and remote data. A project can turn it off or restrict approvals to its `readOnlyMcpTools` subset. Explicit `--sandbox read-only` and `--mode plan` use `readOnlyMcpTools`.

The broker rechecks the policy for MCP permission requests and selects the client's `allow_once` option on a match. For Antigravity sessions outside the broker, use the CLI's own `permissions.allow`. The wildcard rule is `mcp(*)`.

When launched with `--sandbox read-only` or `--sandbox workspace-write` (without `--network`), the broker passes `--sandbox` to `agy acp` so Antigravity enforces its native terminal sandbox.

For Antigravity workers, set `connectors.antigravity.defaultMode` in the global policy (`"default"`, `"accept-edits"`, `"auto"`, or `"plan"`; default `"default"`). Project policies can only narrow `defaultMode` (`auto` → `accept-edits` → `default` → `plan`). When `--mode` is omitted and `--sandbox read-only` is not active, the broker sends that native mode to `agy acp` via `session/set_config_option` (so `auto` uses Antigravity's own auto-review and `~/.gemini/antigravity-cli/settings.json` `allow`/`ask`/`deny` rules). `--sandbox read-only` never applies `auto` or `accept-edits`, keeping file writes gated by the broker. `--effort` is forwarded to `agy acp` as `thought_level`.

For Antigravity workers, set `connectors.antigravity.readOnlyShell` in the global policy:
- `"off"` (default): shell commands go to the orchestrator unless matched by `shellCommands.allow` or allowed by `--sandbox workspace-write`.
- `"safe"`: auto-approves verified read-only inspection commands (in both `--sandbox read-only` and launches without `--sandbox`), including quote-aware `;` chains and `|` pipelines composed solely of read-only commands (`ls`, `dir`, `tree`, `rg` without `--pre`, `grep`, `cat`, `head`, `tail`, `wc`, `stat`, `file`, `jq`, PowerShell `Get-ChildItem`/`Get-Content`/`Select-String`/`Test-Path`, read-only `git` subcommands including `git -C <path>`), literal `echo` labels and pure filters (`Select-Object`, `Sort-Object`, `sort` without `-o`, `uniq` without output files, `cut`, `tr`) with no scriptblocks, redirections or variable/subshell expansion.
- `"non-network"`: includes `"safe"` everywhere and additionally auto-approves any non-network shell command in `--sandbox read-only` (including test runners and scriptblocks), while native file-write tools (`write_file`, `edit_file`, `delete_file`) remain denied and `shellCommands.deny` still takes precedence.
- `"denylist"`: opt-in read-oriented policy for trusted local models (works in `--sandbox read-only`, `--mode plan`, and launches without `--sandbox`). Auto-approves shell commands that do not match known mutating/destructive operations (file redirections other than `2>$null`/`2>/dev/null`, file removal/modification commands, mutating `git`/`gh`/package-manager/HTTP-write commands, shell wrappers, privileged/process-kill commands) as well as read-only web fetches (`search_web`, `read_url`), while keeping native file-write tools denied in `--sandbox read-only` and `shellCommands.deny` enforced first.

Project policies can only narrow `readOnlyShell` (`denylist` → `non-network` → `safe` → `off`).

Use `connectors.antigravity.shellCommands.allow` and `.deny` to configure additional regex decisions for specific shell commands. Regular expressions match the entire command. Deny always takes precedence. A project can narrow the allow list and add deny rules.

The global connector can set `executable` to a native binary path, useful for npm-installed CLIs on Windows. Project policies cannot change executables. An explicit `AGENT_BROKER_OPENCODE` environment override takes precedence. OpenCode uses the V2 ACP protocol; no Console provider or API key is added to Codex.
