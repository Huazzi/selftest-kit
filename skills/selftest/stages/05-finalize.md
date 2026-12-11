# 阶段 5：预期确认、脚本沉淀与安全清理

本阶段必须在研发审阅完阶段 4 报告后按需执行。

## 1. 新提议预期写入（Agent 仅限 `proposed`）
- 若本轮报告整理了值得复用的新预期，先写成临时 YAML（符合 Skill 内置模板 [../templates/expectation.yaml.tmpl](../templates/expectation.yaml.tmpl) 结构），再调用：
  ```bash
  selftest expect propose --feature <feature> --file <tmp-proposed.yaml> --json
  ```
  CLI 会强制将状态设为 `proposed`，禁止 Agent 写入 `confirmed`。
- 研发决定采纳某条预期时，由**研发本人**（或在研发明确逐条指定后）执行确认命令并记录确认人：
  ```bash
  selftest expect confirm --id <EXP-xxx> --by <研发姓名> --source "<需求编号或人工确认说明>"
  ```
  驳回的条目不入库；需求变更导致的旧条目由研发执行 `selftest expect retire --id <EXP-old>`。

## 2. 高频核心链路沉淀（严格按需，绝不自动写入业务仓）
绝大多数一次性自测不需要持久化脚本。**仅在研发审完报告后显式指定需要沉淀的用例时**，才允许按 `selftest/config.yaml` 配置的落点生成脚本：
- **后端核心接口**：转写为 JUnit5 + REST Assured 用例，写入后端仓库的 `backend.test_output_dir`（默认 `src/test/java`，双仓库模式下位于 `project.repos.backend.path` 下），并运行 `mvn test` 确认实际通过后交研发 review 提交。
- **高频核心 UI 链路**：转写为 Playwright `.spec.ts`，写入 `browser.e2e_output_dir`（默认 `./selftest/e2e`，内聚在 `selftest/` 工作区内，不侵入前端 Vue 仓库），并实际运行通过。
- **Healer 红线**：Playwright Healer 仅在 UI 改版导致定位失效时使用；业务断言失败严禁自动修复。

## 3. 安全清理测试数据（绝不自动删库）
- 确认阶段 4 已生成 `<runDir>/cleanup-R<n>.sql`（如未生成，执行 `selftest cleanup gen --run <runId> --round <R1>`）。
- 提醒研发核对 SQL 头部注释中的**每张表删除条数**与**子表先删顺序**，并在测试库中**手工执行**（严禁改用 `LIKE` 前缀清理）。
- 研发确认执行完毕后，回写登记状态：
  ```bash
  selftest cleanup mark-cleaned --run <runId> --round <R1>
  ```
- 同步更新 `charter.md` 的“轮次记录”为最终结论。
