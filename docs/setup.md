# Reproduce a local Agent Kit setup

Use the same Agent Kit checkout on both machines with Node.js 20+. Keep that checkout in its permanent location because hooks reference it. With an installed CLI, use `agent-kit export-profile`, `agent-kit install --profile FILE` and `agent-kit doctor` in place of the corresponding commands below.

## Source machine

```sh
node install.js export-profile --out my-setup.json --include-content
```

The export refuses to replace an existing file. Run once per environment. Set `CLAUDE_CONFIG_DIR` and `CODEX_HOME` to select the profiles on each side. A Windows export describes Windows settings and supported WSL launchers. Export a separate Linux profile inside each distro for its own CLI settings.

Review the JSON before moving it. Treat it as private, executable configuration. It can contain permission rules, personal paths and commands. The export excludes session databases, login stores, arbitrary hook commands and desktop-managed Codex servers. It replaces MCP environment values and recognized credential arguments with variable references, drops inline auth headers and skips unsupported shell wrappers. Check custom arguments, URLs and free text for other secrets. Supply credentials and sign in again on the destination.

Omit `--include-content` to leave out instruction files, roles, rules and skill text. Linked skill directories, plugins, binaries and hidden files are skipped. Restore those separately. The export detects native patch IDs and dev mode when the checkout's build metadata matches the installed custom Codex state.

## Destination

```sh
node install.js --profile my-setup.json --dry-run
node install.js --profile my-setup.json
node install.js doctor --profile my-setup.json
```

Dry run probes installed versions and stages settings in a temporary directory. Installation merges selected keys, replaces selected arrays and content files, and saves changed originals beside them as `*.agent-kit-backup-*`. Protect these backups like the originals. A failed config write rolls back the batch. Tool installs, distro changes, launchers and native builds have separate lifecycles. Reapply the same file after fixing missing requirements.

`doctor` alone checks detected tools, known WSL routes and recognized native builds. With a profile it also reports missing settings, content differences and missing MCP variables. It does not authenticate to services. Missing `${NAME}` variables skip the affected MCP server during install. Set the variables and rerun. Resolved values go into the destination client's local config.

## Starting without an export

Use `node install.js` for the interactive selector, or save a minimal profile like this one.

```json
{
  "version": 1,
  "tools": ["claude", "codex", "antigravity"],
  "components": ["claude", "antigravity", "broker", "sync", "antigravity-sync"],
  "broker": { "priority": ["codex", "claude", "antigravity"] }
}
```

- `tools` selects missing executables to install from upstream installers or package managers. Other IDs are `kimi`, `opencode`, `git`, `rust`, `msvc` (Windows), `uv` and `python`. Codex TOML export and merge require Python 3.11+. Import can install it via uv. Linux downloads need Bash and curl. Windows build tools need winget and may prompt for elevation.
- `components` uses IDs from `node install.js --list`. For native Windows x64 patches include `git`, `rust`, `msvc` and `codex` in tools, then add patch IDs and optionally set `"dev": true`. The pinned standalone version is required. See the [build requirements](../README.md#prerequisites).
- `settings` and `layouts` are keyed by client. Codex MCP servers live in `settings.codex.mcp_servers`. Claude and Antigravity use `mcp.claude` and `mcp.antigravity`. Review `broker` connector paths, project paths in `syncProfiles`, and machine-specific arguments. Leading `@home/` and `@kit/` in values resolve to the destination home and checkout. Project mappings do not copy the referenced profiles.

## WSL routes on Windows

Add a top-level `wsl` array to the Windows profile. For example, with an existing Ubuntu user and Linux CLI:

```json
[
  {
    "distro": "Ubuntu",
    "user": "dev",
    "proxyEnv": "WORK_PROXY",
    "launchers": { "agy-work": "$HOME/.local/bin/agy" }
  }
]
```

Omit `proxyEnv` for a route without a proxy. Otherwise set that variable in Windows at install and launch time. Only its name goes into the launcher. Include `%USERPROFILE%\.local\bin` on PATH for the generated CMD commands. The installer preserves matching legacy launchers and refuses to replace unrelated ones.

Enable WSL first. For a missing catalog distro the installer requests installation with `--no-launch`. Initialize its user and install the Linux tools before retrying. To restore a custom distro, add `"source": { "file": "D:/private/work.tar", "location": "D:/WSL/work" }` to its entry or import it beforehand. Protect distro archives separately because they can contain credentials. The installer verifies the Linux executables. It does not recreate bespoke VPNs, Linux users or custom wrapper scripts.
