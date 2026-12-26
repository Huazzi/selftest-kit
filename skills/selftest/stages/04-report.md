# 阶段 4：生成产品视角《自测报告》与执行明细（进入人工闸门 2）

每轮独立输出，**绝不覆盖上一轮**：
- **主报告**：`<runDir>/report-R<n>.md`（简短、产品与决策导向，供组长/产品/研发 1 分钟拍板，并供研发 Agent 直接定位修复）
- **执行明细**（重路径必出；轻路径按需）：`<runDir>/details-R<n>.md`（完整业务场景覆盖矩阵、接口与数据对账明细、双视口视觉截图矩阵、探索发现、执行偏差与指标口径）

## 操作步骤

绑定与判定分开执行。用 `run case --bind ... --dry-run` 预览，保存绑定后再单独 `--check`。更新待补建议时同时提供 `--reason --owner --next --done`。

前置未满足时将受影响断言记为 `blocked`，保留前置证据。相同阻塞共用一致的原因、负责人、下一步和验收标准，便于报告合并。解除阻塞时重新绑定实际操作的证据。多份页面触发复核时逐条核对角色、任务与时间，再按标签绑定，禁止为通过核证而删除反例。

核对保存后的 `effectiveStatus` 与 `assertionCoverage.observations`。原始 `item.status` 只代表录入。按 `supplements` 的场景、断言和请求编号补材料，按 `reviews` 核对请求归属、接口契约和字段路径。空数组仍需业务判断。缺正文时不得推断为空或重放写请求。缺材料的通过或失败将被核证拒绝，先补证，确实无法判定时如实记为待补并保留处理动作。已确认的缺陷独立保留。重新渲染后再核证，工作台“文件与脱敏检查”仅覆盖报告文件层面。

若有基线封存，封存后只读运行 `selftest run pace --run <id> --round R1 --json`。diagnostics 将本段首次严格核证至封存的墙钟、其中配对的外部等待分列。没有可靠断网起止时保留未知，不推断有效耗时。network 仅统计有 archive 的步骤，未记录不作零次处理。

开启详细计时后，在进入报告阶段时用 `selftest run log-step --run <id> --round R1 --activity --action report --event begin --operation-id report-1` 记录起点。沿用阶段 3 的配对规则。

先检查 `run case` 返回的 `reqCoverage.warnings` 和报告中的“覆盖复核”。逐项核对完整与部分标注的证据，对独立缺口补绑未决断言并重新渲染。通过且无未决断言的场景自动退出待补表，历史 followUp 保留，无需手填“已完成”。

1. **汇总本轮执行指标**（优先从 `step-log-R<n>.jsonl` 自动汇总）：
   ```bash
   selftest run metrics \
     --run <runId> --round <R1> \
     --from-log \
     --auth-failures <登录失败次数> \
     --notes "<稳定性或异常简注>" --json
   ```
   若本轮未产生步骤日志，显式传入实测值，不编造未采集的总步数。**单一数据源原则**：指标只写进 `run.json`，严禁另写 `metrics-R<n>.json` 等易过期的中间副本。交付时分别列出目标、确认后墙钟时间、外部等待、有效执行时间和建轮总历时。`timeline` 的 `recordedSec` 与 `unaccountedSec` 反映日志实际覆盖与未归因间隔。
2. **汇总账本数据**：运行 `selftest record list --run <runId> --round <R1> --json`，确保报告与明细中的数据登记条数与 `run.json` 完全一致。
   对照只读快照，误登记或已消耗的记录用 `selftest record correct --run <runId> --round R1 --table <表> --record-id <ID> --exclude --reason "<依据与证据路径>"` 排除。更正主键或场景时把 `--exclude` 换成 `--new-id <正确ID>` 或 `--new-case <SC>`。正确 ID 已登记时只排除错误项。禁止靠备注、手改账本或 SQL 排除。
3. **预生成本轮清理 SQL**（只生成，不执行）：
   ```bash
   selftest cleanup gen --run <runId> --round <R1> --json
   ```
   若 `plan.blocked=true`，整轮仅生成注释。按 `plan.warnings` 说明未核销例外或删除依赖冲突，报告明确禁止执行。不得为了生成 SQL 自行确认共享行已处理。
4. **（可选）为已确认的黑盒缺陷补充源码排查线索**：
   - 仅针对**已从黑盒实测证实违反 PRD 或已确认预期的产品缺陷**，且仅当 `project.repo_mode !== "none"`（配置了本地代码仓库）时，允许只读查阅相关业务源码，在缺陷短卡片的「排查线索（给研发）」栏补充简短的源码入口与根因假设（显式区分已核实事实与推断）。
   - 若为纯黑盒模式（`repo_mode: none`），该栏写「纯黑盒模式，未接入本地源码」，绝不臆测代码。
   - 已启用项目资产时，在渲染前按 [资产沉淀与复核](00b-bootstrap.md) 处理候选，核对“资产变更”与本轮证据。
5. **录入结构化缺陷与结论 + 一键渲染数据骨架（减少手算误差与收尾耗时）**：
   - 若本轮确认了独立产品缺陷，优先使用 `selftest run bug` 将每条缺陷结构化写入 `defects-R<n>.json`（含 `severity`、`side`、`cases`、`reqs`、`prd-ref`、`prd-excerpt`、`route`/`api`/`step`、`expected`/`actual`、`acceptance`、`evidence` 及可选 `code-hint`），并用 `selftest run verdict` 记录产品提测结论（与清理/计时等内部工具备注物理隔离）：
     ```bash
     selftest run bug --run <runId> --round <R1> --id BUG-01 --severity P1 --side frontend \
       --title "<现象>" --cases SC-06 --reqs REQ-07 --prd-ref "PRD §1.1.3" \
       --prd-excerpt "<PRD 原文要点>" --expected "<预期>" --actual "<实际>" \
       --acceptance "<验收项>" --evidence "关键截图=evidence/R1/xxx.png" --json
     selftest run verdict --run <runId> --round <R1> --recommendation block \
       --headline "<一句话提测结论>" --reason "<直接产品理由>" --json
     ```
   - 先运行确定性渲染命令，从 `charter.md`、`case-results-R<n>.json`、`defects-R<n>.json`、`run.json` 与 `step-log-R<n>.jsonl` 自动生成结论、缺陷短卡片、覆盖矩阵、REQ 覆盖统计（区分完整通过 / 已证实失败 / 部分验证 / 未覆盖）、归并后的待补验证表、DB 精确 ID 账本和单段/多段耗时指标：
     ```bash
     selftest report render --run <runId> --round <R1> --write --json
     ```
     同轮续测后，先检查报告顶部是否提示“正文待刷新”。核对手写内容均已保留在成对的 `selftest:narrative` 锚点内，且结构化缺陷卡已收录卡片内容，再对生成的报告使用 `--write --force`。先预览并保留锚点外的手写内容。单独执行 `--write` 会跳过已存在的报告。刷新会按当前结果和最新更正重算建议，保留更正索引。
   - 交付前完成步骤 7 的严格核证。人工审阅前的导出仅供预览。审阅后用最新的完整报告版本加 `--revision <revision>` 导出，更正后重新核证、审阅和导出。两个导出入口默认写入 `<runDir>/exports/`，外发前执行二次脱敏与路径清洗，人工核对截图。
     - 给人的单文件离线总览：`selftest export overview --run <runId> --round <R1> [--format html|text]`
     - 给开发 Agent 的极简缺陷包（`bugs.md + evidence/`）：`selftest export bugs --run <runId> --round <R1> [--bugs BUG-01,BUG-02]`
   - 保留自动生成的「提测建议」和「判定依据」。补全「直接理由」占位符、独立缺陷短卡片、风险观察与必要明细。没有实测结果时保留待判定。失败待归并时先核对共因，再建卡。核心闭环包含失败，不能按闭环数推断通过。
   - **按需增量更新项目经验备忘**：若本轮新发现了账号跨单位约束、已验证入口/接口路径、可复用造数最小参数、共享容器副作用（如发布清空选题篮）或表级联关系，向 `selftest/project-notes.md` 增量补充 2–5 行（脱敏、禁写密码/Cookie/Token，总篇幅保持 ≤ 200 行）。
   - **编写主报告 `<runDir>/report-R<n>.md` 与执行明细 `<runDir>/details-R<n>.md` 规范**：
   - 严格参考 Skill 内置模板 [../templates/report.md.tmpl](../templates/report.md.tmpl) 与 [../templates/details.md.tmpl](../templates/details.md.tmpl)。
   - 主报告保留原有 5 节，开启详细计时时追加第 6 节「耗时构成」（产品黑盒视角，篇幅随缺陷数线性增长）：
     1. **顶部状态块 + 一行元信息**。顶部 `selftest:status` 区块由 CLI 维护。若已更正，以顶部当前建议为准，原结论仅供追溯。
     2. **`1. 结论摘要`**：提测建议及理由。全部 PRD 需求点分完整验证（通过、未满足分列）、部分验证、未覆盖（明列编号），另列核心组结果。场景按下述六态互斥统计（通过、失败、部分覆盖、阻塞、未执行、待确认），独立缺陷去重。R2 起附跨轮变化。未执行单测不写通过。
     3. **`2. 待处理问题`**：产品缺陷使用**固定短卡片**（先写产品与用户视角：状态/业务影响、PRD 依据、用户最小复现、PRD 期望与实际表现、核心截图与证据、修复验收；最后附可选的「排查线索（给研发）」）；影响测试可信度的环境/配置问题分开标注。**同一缺陷只写一次，其他位置仅引编号。**
     4. **`3. 待补验证`**：第一张表按模板列名输出。按影响排序，合并相同动作。关联用例逐个列完整编号，用顿号分开，不用区间。每条部分覆盖、阻塞、未执行、待确认必须关联具体原因、建议负责人、下一步及可观察验收标准。失败项未测的独立分支也列出。测试能处理的优先给出自助路径，需外部帮助才写具体请求，避免只写“需补测”。
        先按原因、负责人、共同恢复步骤分组，再写表。每组只写一次恢复步骤，差异验收按用例编号列出，具体操作引用明细。旧表可用 `evidence verify --group-actions` 预览合并，不改源文件。
     5. **`4. 产品维度覆盖摘要`**：展示 **「需求点 × 5 维度（`FUNC / RULE / ERR / VIEW / CONS`）」** 汇总表（或 5 维度逐行摘要）+ 预期库状态；主观视觉观感归入「探索发现」，不混入通过/失败。
     6. **`5. 数据清理与附件索引`**：DB 登记汇总、共享行清理例外、`cleanup-R<n>.sql` 状态、外部非 DB 资源（ES/云盘/OSS）与附件索引。
   - 明细文档 `details-R<n>.md` 承接：按业务场景组织的完整覆盖矩阵（含 `对应需求点 REQ-xx`、`维度标签` 与独立 `预期来源` 列，标明 `PRD §x.x` 或 `EXP-xxx`）、逐接口/DB 对账明细、双视口视觉截图矩阵与探索发现、DB 精确 ID 表，以及**测试执行偏差、重试插曲与指标口径**（与产品缺陷彻底隔离）。
   - 矩阵逐行填 `完整通过REQ`、`失败REQ` 和 `部分验证REQ`，仅列该用例映射且有本地证据的编号。若有优先读取的 `case-results-R<n>.json`，同步 `verifiedReqs`（通过）、`failedReqs`（失败）和 `partialReqs`（部分）数组；跨用例合并时 `失败` 优先级最高（已证实失败的需求点不会被另一场景通过覆盖）。阻塞等未测行三列留 `—`。同一 REQ 跨用例时只有全部验收条件都有结论才标完整。`run pace` 与 `evidence verify` 以全部需求点为分母，去重展示计划、核心计划、实际完整验证（通过/失败分列）与部分验证。旧报告未标注时不可从映射推算。
   **场景六态判定顺序**（与独立字段「预期来源」解耦，不再单设「偏离预期」）：
   - **失败**：实测不符合明确预期（无论依据是 PRD 还是已确认业务预期 `EXP-xxx`，均统一判「失败」并在「预期来源」注明出处；不得被其他未执行分支稀释，也不得擅自改写 `EXP-xxx`）；
   - **通过**：目标断言全部有证据且符合预期；
   - **部分覆盖**：仅完成部分目标断言，须列至少一个有证据的目标断言和剩余断言（仅到达页面、看见空列表或按钮不足以证明目标操作）；
   - **待确认**：零目标断言且缺少明确的判定依据（口径不明）；
   - **阻塞**：零目标断言且有证据表明必要前置条件实际失败（注明数据、权限、环境或依赖缺陷）；
   - **未执行**：尚未尝试、时间预算内暂缓或缺证据。不得合并成“阻塞／未覆盖”。从实际断言逐条回算 REQ，禁止按场景数或计划映射推算。
6. **证据链接与脱敏写作铁律**：
   - 所有本地证据必须使用指向 `runDir` 内的相对链接，源码线索路径用反引号（如 `` `backend:src/main/java/.../Controller.java:51` ``），禁止指向 worktree 的绝对路径链接。
   - 严禁写成 `[1]`、`[2]`，一律写语义名称（如 `[删除后列表仍显示视频截图]`、`[越权修改被拒响应]`）。
7. **强制机器核查（5 项独立门禁：文件 / 报告完整性 / 断言证据 / 文本脱敏 / 覆盖度）**：
   ```bash
   selftest evidence verify --run <runId> --round <R1> --require-actions --json
   ```
   - 分开读取 `ok` 和 `decision`。即使核证通过，`decision.recommendation` 也可能是 `block`、`conditional`、`pending` 或 `review`。对外沿用 `decision.headline` 和 `decision.reason`。上轮结论、执行进度、清理状态不参与本轮放行。
   - 若 `gates.report.issues` 提示冲突，先核实场景、失败断言、REQ 绑定与活动缺陷，再更正错误的事实或建议，刷新并重新核证。保留未解决的风险和证据缺口，禁止为获得通过而删除失败记录。
   - `files`、`report`、`assertions`、`sanitize` 四项门禁任一不过，整体 `ok` 即为 `false`：
     - **禁止残留未填写模板占位符**（如 `<请用...>`、`<存在失败场景...>`、`<待补充...>`、`<按需补充...>`）；存在失败场景时主报告 `## 2. 待处理问题` 必须有缺陷短卡片；
     - **已判定为通过或失败的断言必须具备有效本地证据**；交付前抽检关键截图，确认未拍到加载动画或空白页；
     - **诚实声明脱敏范围**：`sanitize` 仅扫描文本文件（含 `.jsonl` 与手机号上下文），输出中会明确列出未扫描的二进制/PNG 截图数（`skippedBinaryFiles`），**严禁把文本扫描通过写成“全部证据（含截图）脱敏无发现”**。
   - 若返回 `ok: false`，补齐缺失的矩阵行、占位符、缺陷卡、处理建议、证据或脱敏后重跑。核心缺口尚存时在结论中明示影响，无法补测时保留受限报告。不能用补测建议代替真实断言。
   开启详细计时后，即使生成清理脚本已关闭轮次，标准主报告的 `--require-actions` 核证仍会记录失败尝试及本段首次通过。之后复核不再改写终点，续测用 `run resume`。禁止手工补记 `--action verify`。通过后结束报告活动，再更新指标与主报告计时块。不要用 `--force` 覆盖手工正文。Token 以渲染时已收到的桥接事件为准，手工 CLI 的未知值保留原样。
   ```bash
   selftest run log-step --run <id> --round R1 --activity --action report --event end --operation-id report-1
   selftest run metrics --run <id> --round R1 --from-log
   selftest report render --run <id> --round R1 --timing-only --write
   ```

   开启详细计时时，执行明细只引用主报告第 6 节的最终耗时。检查间隔分布和最长间隔两端的步骤编号，同场景 UI 间隔属于未归因时间子集，禁止相加或直接推断为决策耗时。

   未开启时，核证后以 `selftest run log-step --run <id> --round R1 --activity --action report` 记录交付终点（有独立实测时长再传 `--duration-ms`），重新执行步骤 1 更新指标，用 `run pace` 复算，在交付消息中给出实际耗时。报告撰写时不能预填尚未结束的计时。

8. 若本轮涉及多驱动对照演练，将 `selftest run compare` 输出存为 `compare-R1-R2.md` 并在第 5 节引用。

## 强制暂停（人工闸门 2）

默认主报告的 `evidence verify --require-actions` 写入核证结果。`--group-actions` 和 `--report` 只做检查。运行 `selftest run review --run <id> --round R1 --json`，保留完整 `revision`，向用户展示前 12 位、`label` 和 `reason`。只有 `verified` 或 `limited` 可提交审阅，受限版明确列出缺口。若过期，先核对清单与变化内容，按需重新生成，再严格核证。仅用 `--timing-only` 刷新生成的计时块可以保留审核。

向用户汇报：主报告路径、提测结论与直接理由、**PRD 需求点覆盖率与未覆盖 REQ 列表**、独立缺陷编号列表、待确认的 `proposed` 预期（若有），以及 `cleanup-R<n>.sql` 路径、DB 预计删除行数与需人工清理的外部资源。等待用户进入阶段 5 决策。

工作台由用户点击「复核报告」。独立对话中，用户明确审阅本版后才可用 `selftest run review --run <id> --round R1 --gate report --revision <审阅时的完整版本> --by "<实际审核人或当前用户>" --note "<审阅意见>"` 记录原意。核对返回的 `reportReview=current`。若版本变化，重新提交审阅。审阅不改变提测建议，也不授权清理、外发或确认预期。

## 同轮补充核验与更正（不覆盖历史正文）

若同轮做了补充核验，将补充说明另存为 `report-R<n>-<主题>-addendum.md`，并立即运行 `selftest run amend` 刷新主报告顶部状态块，保留历史正文。用 `--conclusion` 填明确建议，`--note` 和 `--remaining-risk` 会进入简报，使用脱敏的产品理由。更正优先于原始 `run verdict`，后续更正继续追加 `run amend`。复核未识别的建议，不从自由文本推断通过。
