# 阶段 4：生成《自测报告》（进入人工闸门 2）

每轮独立输出 `<runDir>/report-R<n>.md`，**绝不覆盖上一轮报告**。

## 操作步骤

1. **汇总本轮执行指标**（优先从 `step-log-R<n>.jsonl` 自动汇总）：
   ```bash
   selftest run metrics \
     --run <runId> --round <R1> \
     --from-log \
     --auth-failures <登录失败次数> \
     --notes "<稳定性或异常简注>" --json
   ```
   若本轮未产生 `step-log-R<n>.jsonl`（如纯后端无 UI 步骤），可省略 `--from-log` 并显式传入 `--duration-sec` 等字段；**绝不编造未采集的总步数**。
2. **汇总账本数据**：运行 `selftest record list --run <runId> --round <R1> --json`，确保报告第 8 节的数据登记条数与 `run.json` 完全一致。
3. **预生成本轮清理 SQL**（只生成，不执行）：
   ```bash
   selftest cleanup gen --run <runId> --round <R1> --json
   ```
4. **按轻重路径编写 `<runDir>/report-R<n>.md`**（所有证据必须使用指向本轮 `runDir` 内的相对链接，如 `evidence/R1/TC-01.png`）：
   - **轻路径（纯后端局部修复 / 小前端修复）**：输出精简版——保留顶栏状态块、元信息与结论、`覆盖矩阵`、`缺陷列表`（若有）、`待确认与风险`、`数据登记与清理`，直接省略不适用的大章节（如未跑 UI 时不必保留 6 项空 UI 章节，不用填一堆“无”）。
   - **重路径（全栈 / 契约 / 权限 / 多表落库改动）**：按模板完整包含 8 个章节：
     - 顶栏状态块 + 元信息（`runId`、轮次、分支/commit、环境、时间、调度档位与拉起能力、结论：可提测 / 有风险提测 / 不建议提测）
     - `1. 覆盖矩阵`（用例 × 结果：通过 / 失败 / 偏离预期 / 待确认 / 未覆盖）
     - `2. 接口与数据对账`（接口 | 入参 | 响应要点 | SQL | 落库结果 | 是否一致）
     - `3. UI 自测结果`（冒烟 / 权限 / 表单 / 三方一致性 / 控制台与网络 / 视觉）
     - `4. 缺陷列表`（编号 | 严重度 | 复现步骤 | 预期 vs 实际 | **证据路径**）
     - `5. 预期引用与偏离`（EXP 编号 | 状态/版本 | 结果；以及 `needs_review` 项）
     - `6. 新提议预期（proposed）`（供研发审阅确认或驳回）
     - `7. 待确认项与未覆盖风险`
     - `8. 数据登记与清理`（本轮记录表与条数、未登记数据、`cleanup-R<n>.sql` 路径）
5. **强制机器核查（证据链接存在性 + 非空 + 不越界 + 脱敏一站式校验）**：
   ```bash
   selftest evidence verify --run <runId> --round <R1> --json
   ```
   该命令会自动解析 `report-R<n>.md` 中的全部本地相对链接，核查文件存在、非 0 字节、未越出 `runDir`（含软链越界检查），并同时执行敏感凭据扫描。若返回 `ok: false`，必须先补齐缺失/空证据或脱敏泄露内容并重跑直到 `PASS`；无证据的结论不得写成“通过”。
7. 若本轮是第 1 周双浏览器对照演练（如刚跑完 R2），额外运行：
   ```bash
   selftest run compare --run <runId> --rounds R1,R2
   ```
   把对照表附在汇报中供研发拍板。

## 强制暂停（人工闸门 2）

向研发汇报：报告路径、核心结论、缺陷数、待确认的 `proposed` 预期列表，以及 `cleanup-R<n>.sql` 路径和预计删除行数。等待研发进入阶段 5 决策。

## 同轮补充核验与更正（不覆盖历史正文）

若本轮出报告后在同一轮内做了补充核验（例如对齐 Maven settings 补跑单测、或复测解除某个阻塞项）：
1. 保留原报告正文与原始失败日志**不覆盖**，将详细补充说明另存为 `<runDir>/report-R<n>-<主题>-addendum.md`。
2. 立即运行 `selftest run amend` 登记更正并**自动刷新 `report-R<n>.md` 顶部的 `<!-- selftest:status:start -->` 最新状态摘要块**，避免旧阻塞结论与最新结果混淆：
   ```bash
   selftest run amend \
     --run <runId> --round <R1> \
     --conclusion "<可提测|有风险提测|不建议提测>" \
     --resolve "<已解除编号，逗号分隔，如 ENV-01>" \
     --remaining-risk "<剩余风险，逗号分隔>" \
     --note "<更正摘要>" \
     --ref "report-R1-unit-addendum.md" --json
   ```
