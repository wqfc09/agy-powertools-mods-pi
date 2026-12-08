# agy-powertools-mods-pi

[中文说明](#安装与启用) | [English Guide](README_EN.md)

Agy Powertools 社区伴生子智能体适配器（Subagent Adapter v1），通过本机原版 Pi Coding Agent CLI（`pi --mode rpc`）将 Pi 接入 Powertools 子智能体面板与官方 MCP。

## 前置条件

1. 已安装 Antigravity 2.33+ 与 Agy Powertools v2.20.0+（Node.js >= 22.13）。
2. 本机已在 `PATH` 中安装并配置好原版 `pi` CLI（也可通过环境变量 `PI_CLI_BIN` 指定可执行路径）。

## 安装与启用

1. 从 [Releases](https://github.com/wqfc09/agy-powertools-mods-pi/releases) 下载最新压缩包（或克隆本仓库），解压至与 `agy-powertools` 平级的插件目录：
   - macOS / Linux: `~/.gemini/config/plugins/agy-powertools-mods-pi/`
   - Windows: `%USERPROFILE%\.gemini\config\plugins\agy-powertools-mods-pi\`
2. 在 Antigravity 中打开 **Powertools -> 设置 -> 高级功能 -> 插件的插件**，点击 `agy-powertools-mods-pi` 卡片并手动开启 **「启用为子智能体后端」**。
3. 开启信任后，即可在子智能体模型选择器与官方 MCP 工具中使用 `mod:pi::default` 或探测到的 `mod:pi::<model>`。

## 四档权限隔离

适配器严格执行 Powertools 钳制后的 `permission` 参数：

- `read-only`：`--tools read,grep,find,ls --no-extensions`（只读浏览与检索，禁用第三方 Pi 扩展防止越权）
- `workspace-write`：`--tools read,grep,find,ls,edit,write --no-extensions`（允许读写工作区文件，禁止执行命令）
- `workspace-exec`：`--tools read,grep,find,ls,edit,write,bash --no-extensions`（开放内置 `bash`，仍禁用未审计扩展）
- `full-access`：`--tools read,grep,find,ls,edit,write,bash`（允许本机已安装的 Pi 扩展协同运行）

## 运行时范围与安全边界披露

- **进程执行**：适配器自身不注册独立 MCP Server、Sidecar 或 Hook，也不向宿主注入任何 DOM / HTML；仅在用户显式启用并触发探测或子智能体任务时，由 Powertools 以 `shell: false` 按需拉起 `pi --mode rpc`。
- **本地路径读写范围**：
  - 仅读写本插件隔离数据目录 `~/.gemini/antigravity/plugin_data/agy-powertools-mods-pi/sessions/`（`0700` 目录与 `0600` 会话映射文件）；开启 `ephemeral: true` 时传入 `--no-session`，零落盘。
  - 子进程在用户指定的任务 `cwd` 下运行，并由 `pi` CLI 按用户自身 `~/.pi/` 配置工作。
  - **绝不修改** `app.asar`、`~/.gemini/config/plugins/agy-powertools/` 本体文件，**绝不读取或导出** Powertools 系统钥匙串凭据或 OAuth Refresh Token。
- **网络访问范围**：适配器脚本自身零网络请求、无隐式远程下载或自动更新；运行任务时的外部网络请求完全由用户本机 `pi` CLI 发往用户自行配置的模型服务商。
- **无头防挂起策略**：遇到阻塞式 `extension_ui_request`（`select` / `confirm` / `input` / `editor`）时立即回复 `cancelled: true`，发送 `clear_queue` + `abort` 并快速返回错误，绝不后台死锁挂起。

## 完整卸载

1. 在 **Powertools -> 设置 -> 高级功能 -> 插件的插件** 中关闭 `agy-powertools-mods-pi` 的子智能体信任开关。
2. 删除插件目录与隔离会话数据目录即可完全清理，无需重装 Antigravity 或 Powertools：
   - macOS / Linux:
     ```bash
     rm -rf ~/.gemini/config/plugins/agy-powertools-mods-pi ~/.gemini/antigravity/plugin_data/agy-powertools-mods-pi
     ```
   - Windows (PowerShell):
     ```powershell
     Remove-Item -Recurse -Force "$HOME\.gemini\config\plugins\agy-powertools-mods-pi", "$HOME\.gemini\antigravity\plugin_data\agy-powertools-mods-pi"
     ```

## 维护状态与社区收编

本项目是基于 Powertools Subagent Adapter Protocol v1 编写的轻量伴生适配器（MIT 协议），个人精力有限，不承诺长期积极维护：

- **欢迎直接收编与整合**：非常欢迎 Agy Powertools 上游或有精力长期维护的社区开发者直接收编、迁移、Fork 接手，或将其合并进统一的多 CLI Agent 适配器仓库中。
- **也欢迎提交 PR**：如需修复 `pi` 兼容性或顺手适配其他命令行 Agent，仍欢迎直接提 PR（保持四档权限隔离、无头防挂起与本地路径隔离，并通过 `npm test` 即可）。

## 本地测试

```bash
npm test
```

## 开源许可

[MIT License](LICENSE)
