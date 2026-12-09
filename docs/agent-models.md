# Broker model policy

The broker reads `~/.config/agent-kit/agents.json`, then applies every `.agent-kit/agents.json` from the filesystem root down to the current directory, including policies above repository boundaries. It skips the home directory project policy. Each level may disable connectors, narrow model lists and set priority; attempts to expand permissions have no effect. Project `executable` values are ignored.

```json
{"priority":["codex","kimi","opencode"],"connectors":{"opencode":{"enabled":true,"models":["<provider>/<model-id>"]}}}
```

When a connector has a `models` list, pass an allowed model explicitly; an empty list blocks all models. OpenCode additionally requires a nonempty global allowlist. Start it with `--agent opencode --model <provider>/<model-id>`. The broker uses the OpenCode CLI; `AGENT_BROKER_OPENCODE` overrides its executable. Policy files contain no credentials.

The broker rechecks policy for new `send` messages and before executing a turn or steering an active Codex turn, including queued inbox messages. A new restriction does not interrupt work already running; `/interrupt` and `/exit` remain available to stop a live worker. Legacy Kimi print mode omits `-m` when no model was selected, preserving the Kimi client's own default.

Selection follows priority without detecting subscriptions or automatically falling back after an error.

Antigravity is available as `--agent antigravity` and uses the native `agy acp` executable. Add `antigravity` to `priority` to select it automatically, or select it explicitly while retaining the default priority. Its optional `models` allowlist follows the same global → umbrella → repository restrictions. Model IDs come from your Antigravity installation and policy; the broker contains no fixed Antigravity model catalog. Set `connectors.antigravity.executable` globally or `AGENT_BROKER_ANTIGRAVITY` in the environment to override the executable. On Windows, the default lookup also finds `%LOCALAPPDATA%/agy/bin/agy.exe`.

### Trusted MCP reads in Antigravity ACP

Use `connectors.antigravity.readOnlyMcpTools` to let the broker answer an ACP permission prompt for a tool you trust to read without writing or accessing the network. Entries are exact `server/tool` pairs. Grant trust in the global policy. Project policies can narrow the list, including to an empty list. The default list is empty.

```json
{"connectors":{"antigravity":{"readOnlyMcpTools":["indexer/search"]}}}
```

Set `connectors.antigravity.allowAllMcpTools` to `true` in the global policy to approve every MCP tool in ordinary broker runs. This grants access to tools that can change files and remote data. A project can turn it off or restrict approvals to its `readOnlyMcpTools` subset. Explicit `--sandbox read-only` and `--mode plan` use the exact list.

The broker rechecks the policy for MCP permission requests and selects the client's `allow_once` option on a match. For Antigravity sessions outside the broker, use the CLI's own `permissions.allow`. The wildcard rule is `mcp(*)`.

Use `connectors.antigravity.shellCommands.allow` and `.deny` to configure the broker's decisions for specific shell commands, including workers launched with `--sandbox read-only`. Regular expressions match the entire command. Deny takes precedence. The broker only grants one-time approval for a standalone command. A project can narrow the allow list and add deny rules.

The global connector can set `executable` to a native binary path, useful for npm-installed CLIs on Windows. Project policies cannot change executables. An explicit `AGENT_BROKER_OPENCODE` environment override takes precedence. OpenCode uses the V2 ACP protocol; no Console provider or API key is added to Codex.
