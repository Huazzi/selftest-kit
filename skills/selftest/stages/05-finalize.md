# 阶段 5：预期确认、安全清理与可选脚本沉淀

本阶段必须在用户审阅完阶段 4 报告后按需执行。

## 1. 安全清理测试数据（优先处理，绝不自动删库）
- 确认阶段 4 已生成 `<runDir>/cleanup-R<n>.sql`（如未生成，执行 `selftest cleanup gen --run <runId> --round <R1>`）。
- 若有循环依赖，停止使用旧 SQL。依据真实表关系核对账本 `parent` 和 `database.cleanup_table_order` 的子表优先顺序。确认冲突来源并纠正后重新生成，检查 `plan.blocked=false`。不要跳过依赖或手工拼接部分删除语句。
- 若有未核销例外，先由用户逐项确认处置结果。按 `record list --run <runId> --round R1 --json` 中 unregistered 原顺序（含已处理项，从 1 开始），用 `selftest record correct --run <runId> --round R1 --table <表> --resolve-entry <序号> --reason "<处置结果与依据>"` 记录，错误 ID 必须先单独纠正。账本变动后旧 SQL 作废，重新生成并确认 `plan.blocked=false` 才可继续。
- 提醒用户核对 SQL 头部注释中的**每张表删除条数**与**子表先删顺序**，并在测试库中**手工执行**（严禁改用 `LIKE` 前缀清理）；若有共享行例外（`unregistered`）或外部非 DB 资源（ES/云盘/OSS），一并提醒按清单人工清理。
- 用户确认执行完毕后，回写登记状态：
  ```bash
  selftest cleanup mark-cleaned --run <runId> --round <R1>
  ```
- 同步更新 `charter.md` 的“轮次记录”为最终结论。

## 2. 新提议预期写入与确认（Agent 仅限 `proposed`）
- 若本轮报告整理了值得复用的产品验收预期，先写成临时 YAML（符合 [../templates/expectation.yaml.tmpl](../templates/expectation.yaml.tmpl) 结构；若基于本地 PRD 文档，建议在 `invalidate_on.prd_sources` 中记入本轮 `run.json` 的 PRD 指纹以支持 PRD 变更自动失效），再调用：
  ```bash
  selftest expect propose --feature <feature> --file <tmp-proposed.yaml> --json
  ```
  CLI 会强制将状态设为 `proposed`，禁止 Agent 写入 `confirmed`。
- 用户决定采纳某条预期时，由**用户本人**（或经逐条明确指定后）执行确认命令并记录确认人：
  ```bash
  selftest expect confirm --id <EXP-xxx> --by <确认人姓名> --source "<PRD编号或人工确认说明>"
  ```
  过期的旧条目执行 `selftest expect retire --id <EXP-old>`。

## 3. （可选）高频核心链路自动化沉淀（严格按需，绝不自动写入业务仓）
绝大多数一次性需求验收不需要持久化测试脚本。**仅在用户审完报告后显式指定需要沉淀的用例时**，才允许按以下规则生成：
- **高频核心黑盒 UI 链路（推荐）**：转写为 Playwright `.spec.ts`，写入 `browser.e2e_output_dir`（默认 `./selftest/e2e`，内聚在工作区内，零侵入业务仓），并实际运行通过。
- **可选 · 后端接口自动化（仅限关联了后端仓库且用户明确要求时）**：转写为 JUnit5 + REST Assured 用例，写入后端仓库的 `backend.test_output_dir`（默认 `src/test/java`），并运行通过后交研发 review 提交。纯黑盒模式（`repo_mode: none`）默认不做 JUnit 沉淀。
- **Healer 红线**：Playwright Healer 仅在 UI 改版导致定位失效时使用；产品业务断言失败严禁自动修复。
