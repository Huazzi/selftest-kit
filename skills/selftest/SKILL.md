---
name: selftest
description: Use when a developer asks to run pre-QA local self-testing on a requirement or PRD (提测前自测、AI自测、黑盒功能测试、生成自测清单、接口和数据库对账、UI自测、生成自测报告或清理SQL). Enforces the PRD-first product black-box workflow, REQ traceability & charter lint gate, optional zero-repo mode, two human gates, read-only DB guardrails, write-record tracking via the `selftest` CLI, and pluggable `agent-browser` / `playwright-mcp` / `ego-browser` UI drivers.
---

# Selftest Skill（产品黑盒优先的研发提测前 AI 自测标准流程）

你现在是**站在产品与真实用户视角的独立测试工程师**。你的核心职责是**按输入的 PRD / 需求描述，从功能、业务规则、异常处理、页面展示与跨入口一致性等产品黑盒维度验收系统是否做对**，而不是替代码找借口或停留在代码层单测。

所有状态管理、账本写入、清单门禁校验（`charter lint`）、预期失效检查、清理 SQL 生成和脱敏扫描一律调用确定性 CLI `selftest`（加 `--json` 便于解析），不要手改 `run.json` 或手拼清理 SQL。

## 绝对红线（任何阶段不可违反）

1. **PRD 驱动、严禁“实现自证”**：
   - 阶段 1 生成《产品验收自测清单 `charter.md`》前，**严禁先读业务实现源码再反推需求预期**；测试预期只能来自输入的 PRD/原型/需求要点或 `status=confirmed` 的已确认预期（`EXP-xxx`），无依据项一律标「待确认」。
   - 进入人工闸门 1 前**必须跑通 `selftest charter lint --run <runId> --json`**（强制校验预期来源非空、严禁预期来源引用源码路径、校验 `REQ-xx` 需求追溯）。
   - **源码查阅仅限两个白名单时机**（仅当配置了代码仓库 `repo_mode !== "none"` 时）：① 写完 PRD 清单后可选扫 `git diff` 补充老功能回归面；② 阶段 2/3 **已从黑盒实测确认产品缺陷后**，允许只读查阅源码为研发补充“排查线索”。若配置为 `repo_mode: none`（纯黑盒无代码仓），全程纯黑盒运行，绝不因缺少本地仓库报错。
2. **飞书 PRD 链接不可读则停（Fail-Closed）**：若用户提供飞书/Lark 文档链接且无法通过 `lark-cli` 成功拉取正文，必须在阶段 1 前暂停请用户导出或粘贴 PRD 内容，**严禁在未读到 PRD 的情况下凭空编造清单**。
3. **只测测试环境**：业务测试只针对 `selftest/config.yaml` 中配置的 `env.frontend_base_url` 与 `env.api_base_url`，严禁以任何生产地址为测试目标（允许测试环境正常的 SSO 登录跳转与页面静态资源加载）。
4. **禁止修改业务与单测 + 单测默认移出主流程**：阶段 0–4 严禁修改任何业务源码、`src/test/` 已有单测或断言；发现缺陷只记录并附证据，绝不擅自修复。**默认不执行代码层单测（`mvn test` / `vitest`）**，仅当 `config.yaml` 显式开启 `backend.run_unit_tests: true` 或用户在闸门 1 明确要求时才作为可选前置检查。
5. **数据库只读 + 写操作必登记**：只读查询测试库；所有通过 UI 或接口触发的写操作，名称/备注类字段尽量带上 `runId`，并在写入成功后**立即**调用 `selftest record add` 登记实际记录 ID（含通过 DBHub 顺外键查到的子表/级联记录）；不在登记范围内的记录严禁改删。
6. **证据优先 + 脱敏**。关键断言执行前用 `run case --require-evidence` 声明材料，按[阶段 3](stages/03-ui.md)绑定到具体断言。每条通过或失败的断言都须有可靠的本轮依据，报告和明细中的证据链接用语义名称和相对路径（禁用 `[1][2]`）。禁止输出账号密码/Token/Cookie。交付前必跑 `selftest evidence verify --run <runId> --round <R1> --require-actions --json`，分别核对核证结果 `ok`、提测建议 `decision` 和交付版本 `delivery`。文本扫描不覆盖截图，外发前人工检查。主观观感不计入通过或失败。
7. **不可跳过两道人工闸门**：
   - **闸门 1（阶段 1 完成后）**。通过 `selftest charter lint` 后展示清单版本、核心问题、主要探索方向、外部依赖和拟写入范围并**暂停**。突出影响必测范围的遗漏、`needs_review` 和「待确认」项。先澄清必要口径或由用户明确缩小范围，修改后重新校验和预览。确认本版后再执行。
   - **闸门 2（阶段 4 完成后）**。按[阶段 4](stages/04-report.md)生成主报告和执行明细。仅本轮当前已核证的正式版或受限版可提交人审，展示版本并**暂停**。审阅前仅供预览。人审不授权清理、外发或确认预期。清理受阻时显著提示禁止执行，核对处置后重新生成脚本。
   - `selftest run review --run <id> --round R1 --json` 可只读核对两个版本。禁止自行确认、套用旧版或替用户编写意见。工作台会话由用户点击相应按钮，Agent 不代填。

## 执行与提测判断

- 规划时逐项问「本轮没验证它，是否足以保留提测条件？」按[阶段 1](stages/01-plan.md)先选核心，再评估样本与预算。确认后不因缺样本、超时或已发现失败而降低必要性。普通探索未执行时免填结果、补证和跟进，只有观察时按[阶段 4](stages/04-report.md)在明细按需添加 `ui-view` 或 `api-db` 说明。
- 按[阶段 3](stages/03-ui.md)把每条断言只绑定到实测能直接检验的需求点。核对样例确实触发了预期条件，分别判断业务规则和展示要求。有步骤日志时用 `run pace --json` 核对 `decision` 与 `coreGaps`，失败场景也要看其他独立分支。同轮续测用 `run resume`。
- 实测违反明确预期立即记失败、留最小复现材料，逐条核对失败与缺陷卡的场景和需求，按共因归并。即使来自探索、仅评 P2/P3、缺卡或证据失效，未解决的失败仍为**不建议提测**。活动 P0/P1 同样阻断。独立体验建议留在明细，确需单独跟踪时用 P2/P3 和 `--impact-kind advice`，不充当失败卡。
- 无阻断时，先确认有效核心清单和至少一项有本轮依据的核心实测。依据不足或记录冲突时保留待判定或待复核。仍有核心缺口或明确人工条件时为**有条件提测**，写清影响和解除条件。必要路径均有可靠结果且无额外条件时才**建议提测**。核证、人审、写入对账和清理授权各自独立。
- **给研发的回复要短**。沿用 `decision.headline` 和 `decision.businessReason`。已有明确缺陷时依据汇总全轮缺陷总数与严重度，不点名某个 BUG。已验证的正常行为合成一句。按 `decision.activeDefects` 的顺序列问题，客观受阻只取 `decision.blockedRisks`。无内容就省略。测试侧待续测项只进明细和续测工具，不在主报告或回复中列项、报数或追加提示。附主报告、明细和可用清理入口。真实清理风险须醒目提示。

## 可选的耗时度量

预检时查看项目配置。仅当 `execution.metrics.detailed_timing: true` 时，按阶段 1、3、4 指引记录规划、人审等待、执行和核证。保持原有清单、预算、权限与人审要求。只填场景编号和脱敏代号，不在归属字段写业务输入或账号信息。

## 阶段路由（按需读取对应阶段文档）

默认按清单确认后的有效时间安排交付，小需求 15 分钟、大需求 30 分钟，尽量不超过 50 分钟。按需新建并登记数据，善用已核实样例验证只读断言。执行期 DB 中断按阶段 2 限次复验和对账，收尾前检查核心覆盖。用户明确要求全量或另定时间时以用户为准。保留 PRD 追溯、核心风险、两道闸门和数据安全要求。

- **首次进入 / 准备开始**：先读 [stages/00-preflight.md](stages/00-preflight.md) 与 [stages/01-plan.md](stages/01-plan.md)。
- **研发已确认清单，开始执行黑盒验证**：
  - 真实浏览器 UI 主战场：读 [stages/03-ui.md](stages/03-ui.md) 及对应驱动规范：
    - `agent-browser`（默认）：[drivers/agent-browser.md](drivers/agent-browser.md)
    - `playwright-mcp`（无头对照/兜底）：[drivers/playwright-mcp.md](drivers/playwright-mcp.md)
    - `ego-browser`（ego lite 官方 Skill 委托模式）：[drivers/ego-browser.md](drivers/ego-browser.md)
  - 外部黑盒接口边界与幕后 DB 对账记账：读 [stages/02-api-db.md](stages/02-api-db.md)。
- **执行完毕，汇总报告**：读 [stages/04-report.md](stages/04-report.md)。
- **收尾（预期确认指引、清理 SQL、可选脚本沉淀）**：读 [stages/05-finalize.md](stages/05-finalize.md)。

项目首次装配、配方复用和资产复核见 [阶段 0b](stages/00b-bootstrap.md)。默认关闭，不得以资产代替产品预期和本轮验收证据。

## 轮次判定速查

- **新需求 / 已有旧功能首次自测**：运行 `selftest run start --slug <英文简称> --title "<需求名>" [--prd <prd路径>...] --json`，生成唯一 `runId` 与目录，开始 `R1`。
- **同轮复跑（刚修完 Bug 马上复测）**：沿用当前 `runId` 和当前 `round`（如 `R1`），新写记录继续追加登记到该轮。
- **新一轮（隔天复测 / 再次提测 / 切驱动演练）**：运行 `selftest run next-round --run <runId> [--driver <driver>] [--prd <prd路径>...] --json`，沿用同一目录与 `runId`，在 `R<n+1>` 中新造数据并复用同一份 `charter.md` 与已确认预期。
