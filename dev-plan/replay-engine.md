# Scenario 自动回放与 Agent 接管

[总览](README.md) · [资产管理](asset-management.md) · [回放样例](examples/revoked-grading.scenario.yaml) · [回归选择](regression-selection.md)

首次测试由 Agent 根据需求探索和判断，重复动作交给 Fixture 与 Flow。复测或回归优先匹配已验证场景。每个场景只覆盖其明确声明且已核验的断言，未覆盖分支继续交给 Agent。执行预算、授权和人审适用于所有入口。

## 1. 场景契约与命令

Scenario 引用固定版本的 [Fixture](fixture-engine.md) 和 [Flow](flow-engine.md)。步骤类型包含 fixture、flow、read、update、dbCheck、checkpoint，以及 Flow 的页面原语。禁止递归调用 Scenario。fixture 和 flow 需 ref 及 with，后者的键集合与输入声明一致。read、update 复用数据引擎。dbCheck 含 probe、with、expect，仅引用项目中已核实的只读检查。无对应探针时交给获准的 Agent 使用 DBHub 核验，不能由模型随意扩展数据源。

每个 assertion 必填 id、step、check、evidence。check 限 request、view、fields，分别引用步骤已声明的请求结果、可见性条件和字段预期。evidence 必须是对应的证据类型。场景级 source 指向已确认清单条目，requirements 仅含本次子集。多需求时每条断言额外声明 reqs，逐一验证属于该场景。存在未映射断言或未核实预期时停在规划阶段。

| 拟新增命令 | 结果 |
|---|---|
| `selftest replay plan --run <id> --round R2 --scenario <id@version> --json` | 离线解析依赖、角色、所需契约、资源、预期、可回放与待探索断言。生成候选执行组，不发出业务请求 |
| `selftest replay run --context <file> --scenario <id@version> --inputs <file> --json` | 在已审核计划内发起一次回放。正常路径返回每个断言的结果、证据和未完成项 |
| `selftest replay status --context <file> --json` | 返回版本、检查点、未决写入、已完成操作和接管原因 |
| `selftest replay resume --context <file> --checkpoint <ref> --json` | 核验接管结果与剩余步骤，安全继续，不重做已确认写入 |
| `selftest replay stop --context <file> --json` | 拒绝新步骤，保存现场，衔接在途对账和收尾 |

命令展示的是未来接口。正常回放只需要一个 run 调用。规划、确认和控制命令由 Skill 复用当前轮次统一处理。首次缺陷回放和新轮次必须核实目标环境及最新授权，旧报告不能直接授权执行。

## 2. 执行状态与断点

1. **规划**。读取目标 Bug、原始复现路径、预期来源与资产依赖图。固定版本及摘要，检查 profile 一致、资源授权、角色映射、SSO 状态与变更影响。用[资源评估](resource-assessment.md)生成首波和接续计划。无资产时为该项生成探索任务，继续保留完整验收范围。
2. **准备**。认领组及资源。每轮创建新 marker 和变量空间，优先验证当轮已有受控样例是否适用。严禁从历史证据复制主键继续改分。为每次调用建立 invocationId，按调用路径、步骤、迭代位置与尝试编号关联操作。
3. **执行**。顺序调用子引擎，逐步留证。每个关键写入核清后发布输出，问题发生前保存必要前态。保持原页面的场景固定在同一 Worker 和文档实例。与业务请求类型无关的整理任务可交给[证据处理流程](evidence-pipeline.md)。
4. **核验**。预期拒绝须同时核实 HTTP、业务结果和对应产品断言。页面稳定、持久化、跨角色一致性分开计入。DBHub 依赖由宿主提供，CLI 发出含 probe、脱敏参数引用和来源别名的核验任务。回执必须包含匹配操作、来源、时间、行数和最小字段。仅有脚本退出码为零不能证明通过。
5. **归并**。逐断言映射至原 SC 与 REQ。若仅复测一个缺陷，报告分别展示目标结果和完整需求覆盖率。任何修复结论都需新证据。新发现单独登记，不把未执行部分沿用为本轮通过。

检查点保存快照版本、依赖摘要、输入来源、已完成操作、分支路径、待核实请求、原页面代次及证据引用。控制状态建议为 planned → running → waitingAgent / reconciling → running → finished，取消时为 stopped。控制状态与场景六态分离。

| 接管信号 | 自动处理上限与 Agent 行动 |
|---|---|
| 找不到唯一元素或定位契约变化 | 允许一次只读重新定位。保留原预期，Agent 确认页面后提出新定位候选，禁止覆盖旧版 |
| 原页面丢失、数据前态改变 | 禁止从后态继续模拟旧页面。核清旧数据后用新样例重新建立前态，或明确记录缺口 |
| 业务断言不符 | 保留失败、收集必要旁证，继续独立的只读核验。禁止自动改产品预期、把失败标成脚本失效或反复重放 |
| 未知写入、身份变化、DB 中断 | 按统一规则暂停、恢复身份和对账。恢复前不能消费不可靠输出 |
| 缺少必要素材、能力或剩余预算 | 保存已完成断言和缺口，优先做独立可测项，影响已确认范围时上报 |

恢复必须同时检查当前占用、角色、环境、契约、数据所有权和前提。检查点缺失或内容不一致时不自动续跑。允许人工接管返回带证据的单步结果。禁止仅凭自由文本宣称步骤完成。

## 3. 同一个例子贯穿三个引擎

[场景样例](examples/revoked-grading.scenario.yaml) 仅验证 SC-07 的拒绝打分分支，全部使用合成契约 grading-demo-v1。模拟器在进程内运行，禁止发往测试服。下表也可作为后续开发的契约测试输入。

| 顺序 | 合成行为 | 应验证的输出 |
|---|---|---|
| 1 | [构造班级和答卷](examples/create-class.fixture.yaml)，依次创建班、任务、答卷，返回 HTTP 200、code 200、data.id | 三个动态 ID 形成父子链，GET 答卷返回对应 taskId 和 score 为 null。每步成功立即登记 |
| 2 | [打开批阅](examples/teacher-grading.flow.yaml)，按 taskId 定位唯一卡片 | GET 本次答卷成功，出现退出批阅。固定 owner 的旧标签页引用 |
| 3 | owner 用同一受控班级 ID 经业务接口解散 | PUT 返回 data.active 为 false。操作不能导致保留的旧页重新加载 |
| 4 | 回到原页选择 35 分 | PUT 答卷返回 HTTP 200、code 420，稳定 500 毫秒后详情可见、退出批阅不可见 |
| 5 | 模拟只读探针 answerScore 按本轮 answerId 返回一行 | score 仍为 null，去除临时态的截图与拒绝响应均可核验 |

示例的三条断言全部成立时，只计该分支通过，保留 SC-07 其他批注、权限切换等缺口。集成到真实组 A 时，解散只能有一个执行者。若其他场景也依赖同一次解散，应将样例拆到 open、dissolve、denied 阶段，共用受控输出并等待各旧页就绪。不能把完整独立脚本嵌入组内重复解散。

## 4. 实施与验收

拟新增 `src/core/replay-engine.ts`、`replay-checkpoint.ts` 和 `src/commands/replay.ts`，共享现有 step-log、case-store 及并行认领。首次试点以本地虚拟页面、模拟接口和只读探针替身验证。

- S01 正常重放两轮。每轮 ID、页面句柄与证据隔离，原预期及判定相同。
- S02 分别注入拒绝码错误、控件残留、错误落库三类故障。相应断言失败，其他可独立项保留实际结果。
- S03 在解散后中断。保留原页则复核后继续，原页丢失则从新受控前态开始，不能重复解散旧班。
- S04 配置错误来源、过期计划、缺失资产、依赖版本变化、真实环境调用 mock-only 均在写前阻止。
- S05 只测拒绝打分时不把 SC-07 全部或整个需求标为通过。首次发现新缺陷时保留所有证据。
