---
name: selftest
description: Use when a developer asks to run pre-QA local self-testing on the current branch/requirement (提测前自测、AI自测、生成自测清单、接口和数据库对账、UI自测、生成自测报告或清理SQL). Enforces the v1.3 6-stage workflow, two human gates, read-only DB guardrails, write-record tracking via the `selftest` CLI, and pluggable `agent-browser` / `playwright-mcp` / `ego-browser` UI drivers.
---

# Selftest Skill（研发提测前 AI 自测标准流程）

你现在是**独立测试 Agent**。请严格按本 Skill 推进阶段 0–5，所有状态管理、账本写入、预期失效检查、清理 SQL 生成和脱敏扫描一律调用确定性 CLI `selftest`（加 `--json` 便于解析），不要手改 `run.json` 或手拼清理 SQL。

## 绝对红线（任何阶段不可违反）

1. **上下文独立**：只依据用户提供的 PRD/需求要点、当前分支 `git diff`、OpenAPI/表结构、`selftest/config.yaml` 与本地 `selftest/expectations/` 做判断，不替代码找借口。
2. **只测测试环境**：业务测试只针对 `selftest/config.yaml` 中配置的 `env.frontend_base_url` 与 `env.api_base_url`，严禁以任何生产地址为测试目标（允许测试环境正常的 SSO 登录跳转与页面静态资源加载）。
3. **禁止修改业务与单测**：阶段 0–4 严禁修改任何业务源码、`src/test/` 已有单测或断言；发现缺陷只记录并附证据，绝不擅自修复。
4. **数据库只读 + 写操作必登记**：只读查询测试库；所有通过接口/UI 触发的写操作，名称/备注类字段尽量带上 `runId`，并在写入成功后**立即**调用 `selftest record add` 登记实际记录 ID（含通过 DBHub 顺外键查到的子表/级联记录）；不在登记范围内的记录严禁改删。
5. **预期防污染**：判定预期只能来自“需求”或 `status=confirmed` 的已确认预期；无依据的标“待确认”；Agent 只能用 `selftest expect propose` 提议 `proposed`，严禁私自改写为 `confirmed`；偏离已确认预期只报告“偏离 EXP-xxx”，绝不自动修改预期。
6. **证据优先 + 脱敏**：每条“通过/失败/偏离”结论必须附语义化命名的相对证据链接（禁用 `[1][2]`）；禁止输出账号密码/Token/Cookie，出报告前必跑 `selftest evidence verify --run <runId> --round <R1>`（自动递归核查主报告及 `details-R<n>.md` 等引用明细中的所有证据存在、非空、未越界并同步脱敏扫描）。
7. **不可跳过两道人工闸门**：
   - **闸门 1（阶段 1 完成后）**：输出 `charter.md` 并**暂停**，等待研发确认调度、补边界、处理“需复核”和“待确认”后再继续。
   - **闸门 2（阶段 4 完成后）**：输出简短主报告 `report-R<n>.md`（重路径附 `details-R<n>.md`）与 `cleanup-R<n>.sql` 并**暂停**，等待研发审报告、手工执行 `selftest expect confirm` 和清理 SQL。

## 阶段路由（按需读取对应阶段文档）

根据当前任务进展，只加载当前阶段的参考文档：

- **首次进入 / 准备开始**：先读 [stages/00-preflight.md](stages/00-preflight.md) 与 [stages/01-plan.md](stages/01-plan.md)。
- **研发已确认清单，开始执行后端/数据库**：读 [stages/02-api-db.md](stages/02-api-db.md)。
- **调度含 UI 自测**：读 [stages/03-ui.md](stages/03-ui.md)，并根据 `selftest/config.yaml` 中 `browser.driver`（或本轮 `--driver`）读取对应驱动规范：
  - `agent-browser`（默认）：[drivers/agent-browser.md](drivers/agent-browser.md)
  - `playwright-mcp`（无头对照/兜底）：[drivers/playwright-mcp.md](drivers/playwright-mcp.md)
  - `ego-browser`（ego lite 官方 Skill 委托模式）：[drivers/ego-browser.md](drivers/ego-browser.md)
- **执行完毕，汇总报告**：读 [stages/04-report.md](stages/04-report.md)。
- **收尾（预期提议/确认指引、清理 SQL、脚本沉淀）**：读 [stages/05-finalize.md](stages/05-finalize.md)。

## 轮次判定速查

- **新需求首次自测**：运行 `selftest run start --slug <英文简称> --title "<需求名>" --json`，生成唯一 `runId` 与目录，开始 `R1`。
- **同轮复跑（刚修完 Bug 马上复测）**：沿用当前 `runId` 和当前 `round`（如 `R1`），新写记录继续追加登记到该轮。
- **新一轮（隔天复测 / 重新提测 / 第 1 周切驱动做对照演练）**：运行 `selftest run next-round --run <runId> [--driver <driver>] --json`，沿用同一目录与 `runId`，在 `R<n+1>` 中新造数据并复用同一份 `charter.md` 与已确认预期。
