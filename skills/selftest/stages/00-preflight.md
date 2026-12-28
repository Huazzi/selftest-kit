# 阶段 0：能力预检（Preflight）

**原则**：只检查本次自测实际需要用到的能力；任何一项不通过就立即停止并引导修复，不浪费后续 token。未用到的能力不检查、不配置。

## 操作步骤

预检 db.readiness、ui.readiness 只说明配置检查结果。仍须在当前会话确认 MCP 工具可调用、只读探针与库身份、页面路由和实时账号身份。导航超时先核对当前路由、加载状态与可见标识，不能凭超时认定登录过期。建轮后将 tool-fingerprint-Rn.json 纳入封存。每个 CLI 进程首次记录步骤时比较构建和随包 Skill 摘要，若有变化，在观察报告注明混合构建。

1. 确认工作区配置存在（默认 `selftest/config.yaml`）。若不存在，提示用户先运行 `selftest init`（如无本地代码仓库测试既有旧功能，可运行 `selftest init --blackbox`）并填写 `env.frontend_base_url` / `env.api_base_url`。
   - 项目已启用 `execution.assets.enabled` 或用户要求冷启动时，按 [阶段 0b](00b-bootstrap.md) 处理。阶段 0b 的装配只读本地输入，正式预检仍按以下步骤执行。
2. **飞书 PRD 链接前置核验（Fail-Closed）**：
   - 若用户提供了飞书/Lark 文档链接，先将其传给预检：
     ```bash
     selftest preflight --capabilities api --skip-http --prd-url "<飞书链接>" --json
     ```
   - 若 `prd.lark_access` 失败，或随后拉取飞书文档正文失败/无权限：**立即停止，严禁在未读到 PRD 内容的情况下进入阶段 1 编造清单**；明确提示用户登录 `lark-cli auth login`，或将 PRD 导出/粘贴文本后再开始。
3. 在阶段 1 定稿清单前，先做最小基础预检（检查目录可写、配置加载、`repo_mode` 与目标环境）：
   ```bash
   selftest preflight --capabilities api --skip-http --json
   ```
   - 当 `project.repo_mode: none`（纯黑盒模式）或 `backend.run_unit_tests: false`（默认关闭单测）时，预检**不会检查 JDK / Maven 构建环境**；若配置中遗留了 `backend.test_cmd`，预检仅提示 `build.unit_tests_skipped`，不阻塞。
4. 阶段 1 清单定稿（确定了本次所需的全部能力与角色）后、进入执行前，按实际调度执行完整预检：
   - 产品黑盒 UI + 接口：`selftest preflight --capabilities ui,api --roles <roles> [--driver <driver>] --json`
   - 含后台 DB 对账与清理：`selftest preflight --capabilities ui,api,db --roles <roles> [--driver <driver>] --json`
   - 仅纯接口黑盒（`browser.enabled: false`）：`selftest preflight --capabilities api,db --json`
   - 已建轮时带 `--run <id>` 排除自身。用 `--roles` 列实际角色，检查 `workspace.run_conflict` 警告。发现另一轮可能共用账号或班级等数据时，先错峰或隔离，再开始受影响的操作。独立浏览器会话仍共享后端状态。检查仅覆盖同工作区同环境近 120 分钟有活动的开放轮次。
   - 若显式开启了 `backend.run_unit_tests: true`，关注 `build.*` 的 `[WARN]` 提示（核对 IDEA `userSettingsFile` / `pom.xml` 的 `skipTests`）。
5. **若本次启用 `db`（后台只读对账与清理记账，复用用户级 DBHub MCP）**：
   - 使用 `selftest/config.yaml` 中配置的 `database.mcp_server`（默认 `dbhub`，支持自定义别名如 `chaoxing_db`）和 `database.source_id`（若配置了，严禁查询其他 source），直接执行一条轻量连通探针（如 `SELECT 1`）。
   - **严禁**读取用户的 `dbhub.toml` 原文并输出到对话中（避免泄露连接串）。
   - 找不到对应工具、目标不存在或返回源与配置不符时立即停止并检查 MCP 与 DBHub 配置。仅连接超时或临时网络错误时，在同一测试源做最多两轮轻量只读复验，仍失败再按预检失败处理。执行期中断按阶段 2 的恢复流程处理。
6. **若本次启用 `ui`**：
   - `agent-browser` 缺失时：**不要静默执行全局安装**，按 `preflight` 检测到的本机 Chrome 情况分流询问用户同意后再执行 `npm install -g agent-browser`（未装 Chrome 时再补 `&& agent-browser install`）。
   - `playwright-mcp` 出现 `ui.driver.playwright-mcp.headless` 不一致时：**硬阻断停止**，向用户列出命中的 `config.toml` 路径与参数修改方案，修改后务必提醒重启 Codex 会话生效；仅当用户明确批准有头调试时才允许带 `--allow-headed-mismatch`。
   - `ego-browser` 若尚未填 `profile_id` 而用户已说明，先调用 `selftest config set-ego-profile` 并运行 `ego-browser skill` 加载本机指南。
   - **读取项目经验备忘（若有）**：若工作区存在 `selftest/project-notes.md`，先通读以复用已验证的账号单位归属、入口路由、共享容器副作用提醒与表级联关系（**仅作操作导航，绝不作为产品预期依据**）。
   - **驱动就绪后的真实能力核验（不可跳过）**：CLI 的 `ui.auth.<role>` 仅证明 JSON 语法合法，不代表登录态有效。阶段 0 必须对本次用到的每个角色：
     1. 用浏览器加载登录态打开 `verify_url`（或纯接口模式下用 `selftest api request --role <role>`），核实未跳转 `expired_indicator`；
        agent-browser 使用[角色会话及页面核验](../drivers/agent-browser.md)，每次恢复都检查页面标志和实际身份。
     2. 核实实际登录身份、**单位/组织归属**与预期角色一致（防串号、跨单位不可见或错误权限）；
     3. 暂停过期或串号的会话，已获授权时用相应测试账号恢复一次并重新核验身份，凭据不得进入日志或证据。无法恢复再请用户协助。脱敏摘要（含角色与单位归属）在创建轮次目录后写入 `<runDir>/auth-preflight-summary.json`。顶层填写 `runId`、`round` 和 `roles`，用配置角色别名作 `roles` 的键，值为脱敏身份与组织信息。清单版本与跨轮冲突检查均读取 `roles`。
   - 根路径 404 时优先查已知入口、角色 verify_url、测试前端的健康检查路径及页面导航。用户明确允许从分支查入口时，仅查路由与应用前缀并在测试服验证，不从实现推导预期。缓存已验证的角色、单位、路径及数据范围。可选分支缺权限或缺终端时在清单列明依赖，避免用同一错误反复探测。

## 失败处理

若本轮必需的预检项失败：
- 直接列出失败项和简洁的引导步骤，**停止进入下一阶段**。
- 严禁切换到非指定的数据库 `source_id`，严禁把测试目标改为生产地址。
