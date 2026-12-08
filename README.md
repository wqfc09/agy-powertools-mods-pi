# agy-powertools-mods-pi

Agy Powertools 伴生子智能体适配器（协议 v1），通过原版 Pi CLI（`pi --mode rpc`）将 Pi Coding Agent 接入 Powertools 子智能体面板与官方 MCP。

## 安装与启用

1. 将本仓库克隆或解压至 `~/.gemini/config/plugins/agy-powertools-mods-pi/`（与 `agy-powertools` 同级）。
2. 在 Antigravity 中打开 **Powertools → 设置 → 高级功能 → 插件的插件**，点击 `agy-powertools-mods-pi` 卡片并手动开启 **「启用为子智能体后端」**。
3. 启用后即可在子智能体模型选择器和 MCP 中使用 `mod:pi::default` 或具体模型。

## 运行时范围与安全边界

- **本地路径**：会话记录隔离保存在 `~/.gemini/antigravity/plugin_data/agy-powertools-mods-pi/sessions/`；复用本机已配置的 `pi` 环境与凭据，不读取 Powertools 钥匙串。
- **权限钳制**：严格按 Powertools 传入的 `permission` 限制 `--tools` 白名单（`read-only` 仅 `read,grep,find,ls`；`workspace-write` 增加 `edit,write`；`workspace-exec` 开放 `bash`）。
- **防卡死策略**：收到 Pi 扩展的阻塞式 `extension_ui_request` 时立即取消并快速返回错误，不无限挂起。
- **卸载**：关闭信任开关并删除 `~/.gemini/config/plugins/agy-powertools-mods-pi/` 目录即可。

## 测试

```bash
node --test test/adapter.test.mjs
```
