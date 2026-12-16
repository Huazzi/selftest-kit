# 浏览器驱动规范：`playwright-mcp`（第 1 周对照 / 备选兜底）

当 `selftest/config.yaml` 中 `browser.driver: playwright-mcp`（或本轮 `--driver playwright-mcp`）时加载本规范。

## 前置条件

1. 确保 Codex 已在 `.codex/config.toml`（或 `~/.codex/config.toml`）中注册 Playwright MCP（默认 `[mcp_servers.playwright]`，如用了别名则在 `selftest/config.yaml` 配 `browser.mcp_server`）。
2. **无头配置一致性（默认硬阻断）**：`selftest/config.yaml` 默认 `playwright_mcp.headless: true`（后台静默、不弹窗抢焦点）。阶段 0 `preflight` 会校验实际生效的 Codex `config.toml` 是否与之匹配，**不一致会直接阻断 UI 启动**：
   - 如缺少 `--headless`，按 `preflight` 给出的配置文件路径手动在 `args` 中补上 `"--headless"`（或确认后让 Agent 帮你改，保留原有的 `--browser` 等参数），新配也可直接参考 `selftest mcp render --playwright`。
   - **修改 `config.toml` 后必须重启 Codex 或新开会话重载 Playwright MCP**，切勿在旧会话中继续运行。
   - 仅当明确需要验证码或人工调试并经研发批准时，才允许设 `headless: false` 或传 `--allow-headed-mismatch` 例外运行。

## 稳定性与防错铁律

- 严格遵守 **观察（`browser_snapshot`）→ 操作 → 等待请求及 `browser.loading_mask_selectors` 遮罩结束 → 重新 `browser_snapshot`**；页面刷新、切路由、弹窗开关后立即丢弃旧 `ref`。
- 禁止盲猜未在快照中出现的文本或隐藏弹窗选择器；前一步工具调用报错时立即停止后续动作，先核实当前 URL 与可见 DOM 再恢复。

## 原语工具映射

| 抽象原语 | Playwright MCP 工具 / 实践 |
| --- | --- |
| `LOAD_AUTH(role)` | 若 Playwright MCP 启动参数已绑定角色对应的 `--storage-state <state_file>`，直接访问 `verify_url` 校验未跳登录页；若切换多角色，按项目配置的登录态文件或测试账号重新建立会话，**严禁在日志/报告中输出密码与 Cookie**。 |
| `NAVIGATE(url)` | 基于 `env.frontend_base_url` 调用 `browser_navigate` 打开目标页，随后用 `browser_snapshot` 读取无障碍树结构。 |
| `INTERACT(step)` | 使用 `browser_snapshot` 返回的元素 `ref` 执行 `browser_click`、`browser_type`、`browser_fill_form`、`browser_select_option` 等；写操作文本字段尽量带上 `runId`。 |
| `ASSERT_DOM(expect)` | 基于 `browser_snapshot` 文本与节点状态机械比对预期；不符合已确认预期统一记「失败」并在预期来源注明 `EXP-xxx`，不擅自改预期。 |
| `CHECK_HEALTH()` | 关键导航和提交后调用 `browser_console_messages` 与 `browser_network_requests`，检查 console error、未捕获异常以及 4xx/5xx 请求并保存摘要至 `evidence/<round>/`。 |
| `CAPTURE_EVIDENCE(name, annotate)` | 调用 `browser_take_screenshot` 保存至 `<runDir>/evidence/<round>/<name>.png`（并在报告中写明相对路径与检查要点）。 |
| `RECORD_METRICS()` | 每次关键 UI 操作/恢复后调用 `selftest run log-step --run <runId> --round <R<n>> --phase <prep\|exec\|evidence\|recover> --driver playwright-mcp --action "<摘要>" --ok <true\|false> --duration-ms <ms>`，阶段 4 运行 `selftest run metrics --run <runId> --round <R<n>> --from-log` 统一汇总。 |

## 第 1 周对照演练要点

- 与 `agent-browser`（R1）或 `ego-browser`（R3）使用**同一份 `charter.md` 用例**，通过 `selftest run next-round --run <runId> --driver playwright-mcp` 开启对照轮次。
- 重点记录：登录态维持稳定性、元素定位重试次数、单次对话轮数与耗时，跑完后执行 `selftest run compare --run <runId> --rounds R1,R2[,R3]` 输出横向对比表。
- 若未来决定用 Playwright MCP 作主力，只需修改 `selftest/config.yaml` 的 `browser.driver: playwright-mcp`（并保持 `playwright_mcp.headless: true`），其余阶段（清单、DB 对账、预期库、报告、清理 SQL）零改动。
