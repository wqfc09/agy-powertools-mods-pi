# agy-powertools-mods-pi

[中文说明](README.md) | [English Guide](#installation--activation)

Community Subagent Adapter (Protocol v1) for Agy Powertools that bridges the locally installed upstream Pi Coding Agent CLI (`pi --mode rpc`) into the Powertools Subagents panel and official MCP server.

## Prerequisites

1. Antigravity 2.33+ with Agy Powertools v2.20.0+ (Node.js >= 22.13).
2. Upstream `pi` CLI installed in `PATH` and configured locally (or override the executable path via `PI_CLI_BIN`).

## Installation & Activation

1. Download the latest archive from [Releases](https://github.com/wqfc09/agy-powertools-mods-pi/releases) (or clone this repository) into a sibling folder next to `agy-powertools`:
   - macOS / Linux: `~/.gemini/config/plugins/agy-powertools-mods-pi/`
   - Windows: `%USERPROFILE%\.gemini\config\plugins\agy-powertools-mods-pi\`
2. In Antigravity, open **Powertools -> Settings -> Advanced -> Plugins for Powertools**, click the `agy-powertools-mods-pi` card, and explicitly toggle on **Enable as subagent backend**.
3. Once trusted, `mod:pi::default` and discovered `mod:pi::<model>` targets appear in the Subagents model selector and official MCP tools.

## Four-Tier Permission Isolation

Every run strictly enforces the clamped `permission` ceiling passed by Powertools:

- `read-only`: `--tools read,grep,find,ls --no-extensions` (read-only inspection; disables third-party Pi extensions to prevent sandbox escapes)
- `workspace-write`: `--tools read,grep,find,ls,edit,write --no-extensions` (file edits allowed, shell execution disabled)
- `workspace-exec`: `--tools read,grep,find,ls,edit,write,bash --no-extensions` (built-in `bash` enabled, unaudited extensions disabled)
- `full-access`: `--tools read,grep,find,ls,edit,write,bash` (allows locally installed Pi extensions)

## Runtime Scope & Security Disclosures

- **Process execution**: Registers zero standalone MCP servers, sidecars, or hooks, and injects zero DOM/HTML into Antigravity. Spawns `pi --mode rpc` with `shell: false` strictly on demand after explicit user opt-in.
- **Local filesystem paths**:
  - Reads and writes persistent multi-turn session files strictly inside `~/.gemini/antigravity/plugin_data/agy-powertools-mods-pi/sessions/` (`0700` folder, `0600` session metadata). When `ephemeral: true`, passes `--no-session` and writes zero files to disk.
  - Runs the `pi` child process in the task's target `cwd` using the user's existing `~/.pi/` configuration.
  - **Never touches** `app.asar` or `~/.gemini/config/plugins/agy-powertools/`, and **never reads or exports** Powertools OS keyring secrets or OAuth Refresh Tokens.
- **Network scope**: `adapter.mjs` itself makes zero network requests and performs no remote code downloads or silent updates. Outbound API traffic during runs is performed solely by the user's local `pi` CLI to the model provider configured by the user.
- **Headless safety**: Blocking `extension_ui_request` dialogs (`select`, `confirm`, `input`, `editor`) immediately receive `cancelled: true`, followed by `clear_queue` + `abort` and a fast error exit so headless subagent workers never hang indefinitely.

## Clean Uninstall

1. Turn off **Enable as subagent backend** for `agy-powertools-mods-pi` under **Powertools -> Settings -> Advanced -> Plugins for Powertools**.
2. Remove the plugin directory and its isolated `plugin_data` directory:
   - macOS / Linux:
     ```bash
     rm -rf ~/.gemini/config/plugins/agy-powertools-mods-pi ~/.gemini/antigravity/plugin_data/agy-powertools-mods-pi
     ```
   - Windows (PowerShell):
     ```powershell
     Remove-Item -Recurse -Force "$HOME\.gemini\config\plugins\agy-powertools-mods-pi", "$HOME\.gemini\antigravity\plugin_data\agy-powertools-mods-pi"
     ```

## Contributing & Adapting More CLI Agents

Contributions are welcome. Developers and users are invited to open Pull Requests (PRs) or merge new adapter implementations so this companion plugin ecosystem can adapt more local CLI agents into Agy Powertools:

- **Shared Protocol**: Adapters are built on Powertools Subagent Adapter Protocol v1, allowing seamless integration with the Powertools Subagents panel and official MCP server.
- **What to Contribute**: New adapters for additional CLI coding agents, capability discovery or compatibility improvements for the `pi` adapter, and cross-platform tests or documentation.
- **Quality & Safety Baseline**: Before submitting a PR, please ensure the implementation upholds the four-tier permission boundaries, headless safety, and local path isolation guarantees, and passes `npm test`.

## Testing

```bash
npm test
```

## License

[MIT License](LICENSE)
