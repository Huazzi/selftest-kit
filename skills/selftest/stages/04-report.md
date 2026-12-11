# 阶段 4：生成《自测报告》与执行明细（进入人工闸门 2）

每轮独立输出，**绝不覆盖上一轮**：
- **主报告**：`<runDir>/report-R<n>.md`（简短、决策导向，供研发 1 分钟拍板 + 供研发 Agent 直接修 Bug）
- **执行明细**（重路径必出；轻路径按需）：`<runDir>/details-R<n>.md`（完整覆盖矩阵、逐接口对账、UI/视觉明细、执行偏差与 `metrics` 口径）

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
2. **汇总账本数据**：运行 `selftest record list --run <runId> --round <R1> --json`，确保报告与明细中的数据登记条数与 `run.json` 完全一致。
3. **预生成本轮清理 SQL**（只生成，不执行）：
   ```bash
   selftest cleanup gen --run <runId> --round <R1> --json
   ```
4. **编写主报告 `<runDir>/report-R<n>.md` 与执行明细 `<runDir>/details-R<n>.md`**
   - **轻路径（纯后端局部修复 / 小前端修复）**：可只输出精简版 `report-R<n>.md`，省略不适用的空层级行。
   - **重路径（全栈 / 契约 / 权限 / 多表落库改动）**：采用 **“简短主报告 + 独立执行明细”** 双文件结构，严格参考 Skill 内置模板 [../templates/report.md.tmpl](../templates/report.md.tmpl) 与 [../templates/details.md.tmpl](../templates/details.md.tmpl)，**取消在主报告铺满 8 大章节的要求**。
   - 主报告固定 5 块（篇幅随缺陷数线性增长）：
     1. **顶部状态块 + 一行元信息**（`<!-- selftest:status:start -->` ~ `<!-- selftest:status:end -->` 仅保留“最新状态摘要，暂无后续更正”，供 `selftest run amend` 自动覆写刷新，**不要把首次执行的原始结论和用例统计写进该标记块里**，应放在下方 `1. 结论摘要` 中以免同轮更正时被覆盖；分支、提交、环境、驱动压成一行，范围声明只在文末写 1 句，禁止全文反复刷屏免责声明）。
     2. **`1. 结论摘要`**：提测建议 + **明确的阻断/放行因果理由**（严禁结论与缺陷严重度脱节）；用例统计、独立缺陷数、单测摘要、关键缺口；**R2 及以后轮次必须附「跨轮次变化小表」**（问题 × 本轮结论 × 后续动作）。
     3. **`2. 待处理问题`**：产品缺陷使用**固定短卡片**（每条含：状态/影响、预期依据、最小复现、预期与实际[含 `METHOD /path` 与关键值]、排查入口[显式区分已核实源码事实与根因假设，代码路径用反引号]、3–5 个语义化核心证据、修复验收、复现数据说明）；影响测试可信度的环境/配置问题分开标注。**同一缺陷的完整事实只写一次，其他位置仅引用编号。**
     4. **`3. 待补验证`**：三列表 `缺什么 | 影响什么提测判断 | 补测需要什么条件`。
     5. **`4. 验证摘要`**：单测、冒烟、接口/DB、UI、视觉各 1 行摘要 + 明细入口；**预期库为空时合并为 1 行**，仅在有 `proposed`/`needs_review` 待确认项时展开。
     6. **`5. 数据清理与附件索引`**：DB 登记汇总与 `cleanup-R<n>.sql` 状态；**外部非 DB 资源**（ES、云盘/OSS 等）单独列出；附件索引指向 `details-R<n>.md`、`charter.md`、`run.json` 等。
   - 明细文档 `details-R<n>.md` 承接：完整覆盖矩阵、逐接口与 DB 对账明细、UI/健康度与双视口视觉截图矩阵、已登记 DB 精确 ID 表，以及**测试执行偏差、重试插曲、`metrics` 口径和工具包建议**（与产品缺陷彻底隔离，绝不混进主报告正文）。
5. **证据链接与脱敏写作铁律**：
   - 所有本地证据必须使用指向 `runDir` 内的相对链接（如 `evidence/R1/API-11-wire-inspect.json`），源码位置请用反引号（如 `` `backend:src/main/java/.../Controller.java:51` ``），不要用指向 worktree 的绝对路径链接。
   - **语义化链接名**：严禁写成 `[1]`、`[2]`、`[前]`、`[后]`，一律写语义名称（如 `[原始ID与浏览器值]`、`[删除响应]`、`[删除后DB]`）。
   - 网络证据脱敏时只替换敏感 query 参数、Token、Cookie 和认证头，**保留无敏感信息的 `host + path`**，方便异常接口归因。
6. **强制机器核查（递归校验主报告 + 明细文档的证据链接与脱敏）**：
   ```bash
   selftest evidence verify --run <runId> --round <R1> --json
   ```
   该命令会自动解析 `report-R<n>.md` 并**递归解析被引用的 `details-R<n>.md`、`compare-*.md` 等本地明细文档**中的全部本地相对链接，核查文件存在、非 0 字节、未越出 `runDir`（含软链越界检查），并同步执行全目录敏感凭据扫描。若返回 `ok: false`，必须先补齐缺失/空证据或脱敏泄露内容并重跑直到 `PASS`；无证据的结论不得写成“通过”。
7. 若本轮涉及多驱动对照演练（如刚跑完 R2），将 `selftest run compare --run <runId> --rounds R1,R2` 输出存为独立附件 `compare-R1-R2.md` 并在主报告第 5 节引用；正文仅保留简短口径结论（如“夹具和覆盖不同，不能据此作速度因果结论”），不在主报告大段展开。

## 强制暂停（人工闸门 2）

向研发汇报：主报告路径、核心结论与直接阻断理由、独立缺陷编号列表、待确认的 `proposed` 预期（若有），以及 `cleanup-R<n>.sql` 路径、DB 预计删除行数与需人工清理的外部资源。等待研发进入阶段 5 决策。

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
