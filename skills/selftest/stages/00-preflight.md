# 阶段 0：能力预检（Preflight）

**原则**：只检查本次自测实际需要用到的能力；任何一项不通过就立即停止并引导修复，不浪费后续 token。未用到的能力不检查、不配置。

## 操作步骤

1. 确认工作区配置存在（默认 `selftest/config.yaml`）。若不存在，提示研发先在仓库根目录运行 `selftest init` 并填写 `env.frontend_base_url` / `env.api_base_url`。
2. 在阶段 1 定稿调度前，先做最小基础预检（检查目录可写与配置加载）：
   ```bash
   selftest preflight --capabilities api --skip-http --json
   ```
3. 阶段 1 清单定稿（确定了本次调度所需的全部能力与角色）后、进入阶段 2/3 前，按实际调度执行完整预检：
   - 仅后端无落库：`selftest preflight --capabilities api --json`
   - 后端含落库：`selftest preflight --capabilities api,db --json`
   - 含 UI 与多角色：`selftest preflight --capabilities api,db,ui --roles admin,normal_user [--driver <driver>] --json`
   - 关注 `[WARN]` 提示：若 `build.idea_maven_alignment` 或 `build.pom_skip_tests` 提示 IDEA `userSettingsFile` / `pom.xml` 的 `skipTests` 与 `backend.test_cmd` 不一致，先确认并补齐 `-s`、`JAVA_HOME` 或 `-DskipTests=false` 再跑单测。
4. **若本次调度启用 `db`（直接复用 Codex 已配置的 DBHub MCP，支持别名）**：
   - 使用 `selftest/config.yaml` 中配置的 `database.mcp_server`（默认 `dbhub`，支持自定义别名如 `chaoxing_db`）和 `database.source_id`（若配置了，严禁查询其他 source），直接执行一条轻量连通探针（如 `SELECT 1`）。
   - **严禁**读取用户的 `dbhub.toml` 原文并输出到对话中（避免泄露连接串）。
   - 如果当前会话中找不到对应的 DBHub MCP 工具、目标 `source_id` 不存在，或探针连接失败：**立即停止**，提示引导研发：
     1. 若使用了自定义 MCP 别名，先在 `selftest/config.yaml` 设置 `database.mcp_server`；
     2. 确认用户目录下 `dbhub.toml` 已配置好目标测试库及 `source_id`；
     3. 确认 `~/.codex/config.toml`（或项目 `.codex/config.toml`）已注册该 MCP（可运行 `selftest mcp render --db` 获取参考片段），完成后重启 Codex 会话再继续自测。
5. **若本次调度启用 `ui`**：
   - 当驱动为 `agent-browser` 且 `preflight` 报告 `ui.driver.agent-browser` 失败（未检测到 `agent-browser`）时：**不要静默执行全局安装**，根据 `preflight` 检测到的本机 Chrome 情况分流询问研发：
     - **已检测到本机 Chrome**：询问“未检测到 `agent-browser`（已检测到本机 Chrome，无需重复下载浏览器），是否由我直接帮你执行 `npm install -g agent-browser`（或切换为 `playwright-mcp`）？”
     - **未检测到本机 Chrome**：询问“未检测到 `agent-browser` 且未在标准路径检测到本机 Chrome，是否由我帮你执行 `npm install -g agent-browser && agent-browser install`（若本机已装 Chrome 在自定义路径，可先只装 CLI 再通过 `AGENT_BROWSER_EXECUTABLE_PATH` 指定）？”
     征得研发明确同意后，由你直接执行对应命令安装，装完后重跑 `selftest preflight` 确认通过再继续。
   - 若 `agent-browser` CLI 已安装但首次启动浏览器时仍提示找不到浏览器内核，再征得研发同意后执行 `agent-browser install`（Linux 如缺系统依赖用 `agent-browser install --with-deps`）。
   - **若驱动为 `playwright-mcp`（硬阻断，严禁“警告了但照跑”）**：
     - 当 `preflight` 报告 `ui.driver.playwright-mcp.headless` 失败（`selftest/config.yaml` 的 `headless` 与当前生效的 Codex `config.toml` 不一致）时：**立即停止进入 UI 测试**，绝不擅自跳过或继续执行。
     - 向研发清晰展示：
       1. `preflight` 命中的当前 Codex 配置文件路径（带文件链接，如 `~/.codex/config.toml` 或 `<repo>/.codex/config.toml`）及对应节名 `[mcp_servers.<name>]`；
       2. 需要调整的参数提示（默认无头：`args` 中补上 `"--headless"`，保留用户原有的 `--browser` 等参数；或与 `config.yaml` 对齐）；
       3. 询问研发选择：**由研发自己修改**，或**经研发确认后由 Agent 直接帮改**（绝不擅自改用户的全局 `~/.codex/config.toml`）。
     - **生效提醒**：无论谁修改完成，都必须明确提示研发**重启 Codex 或新开会话**以重载 Playwright MCP，然后再继续执行（改完配置后不得在当前旧会话里直接开跑）。
     - 仅当研发明确表示本轮因验证码或人工调试批准临时有头运行时，才允许带 `--allow-headed-mismatch` 复检放行。
   - **若驱动为 `ego-browser`**：若 `selftest/config.yaml` 尚未填写 `browser.ego.profile_id`，而用户在启动 prompt 中已经说明了要使用的 Profile，先帮用户执行 `selftest config set-ego-profile --profile "<profileId>" [--role <role>] [--set-driver]` 再重跑 `preflight`；进入执行前按 [drivers/ego-browser.md](../drivers/ego-browser.md) 执行 `ego-browser skill` 加载本机官方指南。
   - **驱动就绪后的真实能力核验（不可跳过）**：CLI 的 `ui.auth.<role>` 仅证明配置或 JSON 语法合法，**不代表登录态仍然有效**。阶段 0 必须对本次用到的每个角色：
     1. 若启用 UI：用浏览器加载登录态打开 `verify_url`，核实未跳转 `expired_indicator`（如登录页）；若仅测纯后端接口（`browser.enabled: false`），直接用 `selftest api request --role <role> --path <身份/探活接口> --json` 毫秒级校验 `sessionExpired` 为 `false` 即可，无需启动浏览器；
     2. 核实页面/身份接口返回的实际角色身份与预期角色一致（防串号或错误权限）；
     3. 将脱敏后的核验摘要写入 `<runDir>/auth-preflight-summary.json`；若任一角色登录过期或身份不符，立即停止请研发刷新登录态。

## 失败处理

若任一检查项失败：
- 直接列出失败项和简洁的引导步骤，**停止进入下一阶段**。
- 严禁切换到非指定的数据库 `source_id`，严禁把测试目标改为生产地址。
