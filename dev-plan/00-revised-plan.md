# selftest-kit 首测提速与项目资产方案（修订版）

> 状态：已评审定稿（2026-12-24），待实施。本文件是修订后的主方案，替代 [README.md](README.md) 里的实施顺序。原来的各模块文档继续保留，作为详细设计参考，具体去留见第 7 节。
>
> 基线版本：`d85832e`。文中的新命令、新参数都是设计接口，尚未实现。

## 0. 修订要点

| 原方案 | 修订后 | 原因 |
|---|---|---|
| P0 到 P3 依次铺开 | **P0 是硬关口**，用数据决定 P1 各项的先后顺序 | 48.5 分钟里约 43 分钟原因不明，要先测清楚再投入 |
| 自研 YAML DSL，支持 `if/each/pinPage`、依赖闭包和版本索引 | **项目资产沿用现有 CLI 输入格式**：造数配方就是 `api batch` 文件，页面配方就是 `act-seq` 文件，只额外支持参数和步骤引用 | 资产一定要有，但不另造一门语言。Agent 本来就会写这些格式，写好就能执行 |
| 资产只在运行中提取 | 新增**冷启动装配**：安装后扫描仓库和历史运行，一次装好项目知识与候选资产 | 第一次测试就能用上，之后越用越准 |
| 用十个子命令的分布式调度协议 | **轻量并行**：闸门 1 定静态分组，CLI 只负责校验、认领冲突检查和隔离，派发由主 Agent 完成 | 最多 3 个 Worker、单机运行，不需要换代、冻结和事件队列。Codex 子 Agent 接续能力已经实测可用 |
| 资源评估做成带回溯的求解器 | Agent 负责分配，CLI 负责校验（`parallel lint`） | 账号只有 2 到 6 个，Agent 推理更快，CLI 兜底防错 |
| 按场景数 N 分档决定开几个子 Agent | Worker 数取 `min(max_workers, 可同时运行的独立组数, 互不冲突的账号组数)` | 场景数不能反映真实的并行空间 |
| P1g 证据流水线、P2b 回放、P3 精准回归 | 暂缓，每项写明重启条件 | 目前没有证据表明它们是瓶颈 |

**原方案中原样保留的部分**：黑盒预期和两道人审、只读 DB 与即时登记、完整分母、所有能力默认关闭、"资源不足只影响并行度就自动重排，影响覆盖就请用户选"、写入状态链加 `RECONCILE_REQUIRED`、回执压缩、六组对照实验。

---

## 1. 总体思路

```mermaid
flowchart LR
    subgraph Install["安装 / 初始化（一次）"]
        I1["selftest init"] --> I2["冷启动装配<br/>扫描仓库 + 历史运行"]
        I2 --> I3[("项目资产<br/>知识 · 配方 · 对账 SQL")]
    end
    subgraph Run["每次测试"]
        R1["阶段 1 规划<br/>检索资产 → 分组 → 人审"] --> R2["阶段 2/3 执行<br/>act-seq · api batch · 并行 Worker"]
        R2 --> R3["阶段 4 报告<br/>含资产变更清单"]
    end
    I3 -->|检索复用| R1
    R2 -->|沉淀候选| I3
    R3 -->|晋升 / 标记失效| I3
```

三条主线，服务同一个目标：**缩短第一次测试的时间，并且越用越快**。

1. **执行原语**：减少 Agent 决策和工具往返的次数，单 Agent 和并行都能受益。
2. **项目资产**：Agent 不再每次从头摸索入口、接口、造数参数和对账 SQL。
3. **轻量并行**：存在独立场景组且账号允许时，多个 Worker 同时执行。

用户约定的时间目标保持不变：小需求 15 到 20 分钟，较大需求 30 到 40 分钟，尽量不超过 50 分钟。

---

## 2. P0 度量基线（硬关口）

### 2.1 补齐埋点

| 项 | 做法 |
|---|---|
| 步骤归属 | step-log 新增可选字段 `worker / group / case / category / outputBytes`，旧日志照常兼容 |
| 非 CLI 活动 | 复用 `run log-step` 已有的成对活动记录，统一分类为：`plan / data / db / env / analysis / report / external` |
| 模型返回量 | `exec`、`api` 的回执记录 `outputBytes`，统计哪些命令往模型里灌了大段内容 |
| Token | 由 `codex-bridge` 发起的任务，直接解析 `codex exec --json` 里的用量事件，写入 `run.json` 的 metrics。在 CLI 里手动运行的任务记为"未知"，不做估算 |
| 报告 | `report render` 新增"耗时构成"一节，包含：确认前、确认后各分类耗时、未归因间隔、最长间隔前 5 名、Token |

### 2.2 关口规则

用当前版本跑 **1 个小需求 + 1 个较大需求**（可以直接复用 `261217xjku` 这类已有需求），根据耗时构成决定 P1 的顺序：

| 观察 | P1 优先级 |
|---|---|
| 步骤之间的决策间隔占比 > 50% | P1a 执行原语 → P1c 并行 |
| 造数、找入口、写对账 SQL 占比 > 25% | P1b 项目资产提前 |
| 环境、登录、DB 断连恢复 > 15% | 先修环境恢复（单独开小项），暂缓其他 |
| 报告阶段（最后一次业务操作到 verify 通过）> 15% | 重新评估暂缓的证据流水线 |

P0 只增加埋点，不改变任何执行行为。

---

## 3. P1a 执行原语

### 3.1 `exec act-seq`：一次调用完成一段页面操作

```bash
selftest exec act-seq --role teacher --file flow.json [--params k=v ...] [--screenshot-dir ...]
```

- 支持的步骤：`open / click / fill / press / select / wait / expectText / screenshot`。每步可以单独带上 `act` 已有的 `waitApi / expectHttp / text / allowHttpError` 选项，并自动等待遮罩消失。
- **遇错即停**：失败时返回失败步骤、预期与实际、候选元素数量，以及失败点附近的局部快照。
- **回执压缩**：成功时不超过 2 KiB，只返回完成到哪一步、接口结果和证据路径；失败时不超过 8 KiB。完整证据落盘，回执只给引用。
- 可能写入数据的步骤必须带 `waitApi`，否则 lint 直接报错，避免"点了但不知道有没有存上"。
- 不支持条件分支和循环。需要分支时，由 Agent 拆成多次调用。

### 3.2 `api batch` 补强：造数一次完成

| 补强 | 说明 |
|---|---|
| 每步可指定 `role` | 跨角色造数（建班 → 发布 → 学生提交）一次调用完成 |
| 支持 GET 读步骤 | 造数后立即回读校验 |
| 步骤引用 | 用 `{{step:label.path}}` 引用前面步骤的输出。整个字段只是一个引用时保留原类型，解决现在字符串模板丢失类型的问题 |
| 参数 | 用 `{{param:name}}`，配合 `--params` 或资产调用时传入 |
| 写入状态链 | 每步依次记录 `intent → sent → observed → registered`。响应超时、主键缺失等情况一律返回 `RECONCILE_REQUIRED`，不自动重放 |
| 续跑 | `--resume`：已登记的 label 跳过，未知状态的 label 要求先完成对账 |

### 3.3 验收

- 同一段"进列表 → 定位 → 点击 → 等接口 → 截图"操作，act-seq 只需 1 次 Agent 调用，模型收到的字节数低于手工逐步执行。
- 同名卡片匹配到多个、被重定向到登录页、页面空白时，act-seq 都停在正确的步骤，不会误点。
- 跨三个角色造数可以一次完成，所有主键立即登记。在写响应、登记两个时机分别中断，恢复后不会产生重复数据。

---

## 4. P1b 项目资产与冷启动装配

### 4.1 目录与格式

```text
selftest/
  project-notes.md            入口索引，不超过 200 行：最重要的约束 + 指向 assets 的链接
  assets/
    catalog.md                CLI 自动生成的资产目录（不要手改）
    knowledge/
      accounts.md             角色清单：别名、单位、可兼任、是否互踢、偏好副作用（不含任何凭据）
      routes.md               已知页面入口与菜单路径
      apis.md                 已知接口目录（方法、路径、用途、成功判定）
      <业务域>.md             业务规则提示、坑点、表级联关系
    fixtures/<id>.json        造数配方 = api batch 文件 + meta
    flows/<id>.json           页面配方 = act-seq 文件 + meta
    probes/<id>.sql           只读对账 SQL（参数化 SELECT）
```

所有资产都带统一的 `meta`（JSON 放在顶层字段，SQL 和 Markdown 放在文件头注释或 frontmatter）：

```json
{
  "meta": {
    "id": "class.create-with-task",
    "status": "candidate",
    "source": "run:261217xjku/R1",
    "lastVerified": null,
    "roles": ["teacher", "student"],
    "touches": ["POST /class", "POST /task"],
    "params": {"marker": "string", "gradeId": "id"},
    "note": "建班 → 发布任务 → 学生提交，返回 classId/taskId/answerId"
  },
  "steps": [ "... 与 api batch 相同 ..." ]
}
```

**刻意不做的事**：条件分支、循环、资产之间互相嵌套调用、版本号目录、依赖闭包。资产就是"带参数的现成命令输入"。组合多个资产的工作由 Agent 完成。

### 4.2 生命周期：只有三种状态

```mermaid
stateDiagram-v2
    [*] --> candidate: 冷启动扫描 / 运行中沉淀
    candidate --> verified: 在真实轮次执行成功且有证据
    verified --> verified: 再次成功，刷新 lastVerified
    verified --> stale: 因接口/页面契约变化而执行失败
    candidate --> stale: 同上
    stale --> verified: Agent 修正后重新执行成功
```

- **候选资产也可以直接用。** 它只是一条捷径，断言、证据、登记的要求和手工执行完全相同。
- **产品缺陷不会让资产失效。** 判定为产品失败时，资产保持原状态。只有接口、定位、字段等契约变化才标记为 stale。
- 状态变更全部列进报告的"资产变更"一节，在人工闸门 2 一并审阅，不另设审批流程。
- **知识永远不能作为产品预期的依据。** 这和现有规则一致。源码推断出来的规则一律标注"源码推断，仅供导航"。

### 4.3 冷启动装配

```bash
selftest assets bootstrap [--repo-scan] [--from-runs] [--dry-run]
```

分两部分完成：

| 部分 | 执行者 | 内容 |
|---|---|---|
| 确定性扫描 | CLI | 后端 `@RequestMapping/@GetMapping...` 生成接口目录；前端 vue-router 和菜单配置生成入口目录；历史 `run.json` 的登记表和父子关系生成表级联；历史 step-log 里成功的 API 写入链生成造数候选；`auth/` 角色名生成账号清单骨架（只取角色名，不读内容）；拆分旧的 `project-notes.md` |
| 归纳整理 | Agent（Skill 新增 `stages/00b-bootstrap.md`） | 阅读 CLI 产物，按业务域写出 `knowledge/<业务域>.md`，补全账号清单里的单位、兼任、互踢信息（来自历史运行或询问用户），给候选配方补写 note |

约束：

- 全程只读本地文件，**不访问测试服，不连 DB**。账号的真实可用性留到每次测试的预检阶段核实。
- 零仓库模式只从历史运行和账号清单装配。
- 有时间上限（15 分钟以内），产出一份装配报告，列出生成了什么、哪些需要人补充。
- 可以重复执行：已存在的资产按内容摘要去重，不覆盖已验证的版本。

### 4.4 运行中如何沉淀

| 时机 | 沉淀什么 | 方式 |
|---|---|---|
| 一条造数链成功且全部登记 | 造数配方 | `selftest assets capture --kind fixture --from-label <batch-label>`：CLI 把具体 ID 替换成参数或步骤引用，并做脱敏和去重 |
| 一段 act-seq 成功到达目标页 | 页面配方 | `assets capture --kind flow --file flow.json` |
| 写了一条对账 SQL 并实际用过 | 对账 SQL | `assets capture --kind probe --file q.sql`，CLI 校验必须是单条 SELECT |
| 新确认了账号约束、入口、副作用、级联关系 | 知识条目 | Agent 直接追加到对应的 knowledge 文件，每条 2 到 5 行 |

规则：

- 每轮新增资产不超过 10 条，避免堆积垃圾。
- 凭据、Cookie、Token、手机号、真实姓名一律不能进入资产，由 CLI 复用 sanitizer 拦截。
- 只沉淀"下次大概率还会用到"的东西。一次性的探索步骤不沉淀。

### 4.5 运行中如何检索

阶段 1 规划时执行 `selftest assets find --route <path> | --api <path> | --text <关键词> | --role <role>`，返回精简列表（id、状态、用途、最近验证时间），由 Agent 决定是否使用。阶段 0 预检会顺带输出资产概况：数量，以及多少已验证、多少已失效。

### 4.6 验收

- 在 precision-teaching 上运行 `bootstrap`：能生成接口目录、入口目录、表级联和至少 3 条造数候选，过程中没有任何网络请求。
- 一条候选配方在真实轮次执行成功后自动变为 verified。下一轮在新数据上直接复用，断言和证据要求不变。
- 模拟接口改名导致配方失败时，资产变为 stale，并出现在报告的"资产变更"中；模拟产品返回错误码时，资产状态不变，缺陷正常登记。
- 配方中混入 Token、手机号、历史主键时，capture 拒绝写入。

---

## 5. P1c 轻量并行

### 5.1 流程

```mermaid
flowchart TD
    A["1B 业务预分组<br/>（Agent）"] --> B["1C 核实账号与资源<br/>（预检 + accounts.md）"]
    B --> C["1D 分配账号、排队列<br/>（Agent）"]
    C --> D{"selftest parallel lint"}
    D -->|有错| C
    D -->|通过| E{"人工闸门 1<br/>清单 + 分组 + 账号绑定"}
    E -->|确认| F["parallel start<br/>锁定计划摘要"]
    F --> G["主 Agent 派发：claim → 交给空闲 Worker"]
    G --> H["Worker 执行组内场景<br/>带 --worker，逐项留证登记"]
    H --> I["parallel finish → 主 Agent 合并结果"]
    I -->|还有可运行组| G
    I -->|全部完成| J["阶段 4 报告"]
```

### 5.2 计划文件

由 Agent 写成 `runs/<run>/parallel-R1.yaml`，可以沿用 [disband-class.plan.yaml](disband-class.plan.yaml) 的结构并做精简：

```yaml
maxWorkers: 2
groups:
  - id: A
    cases: [SC-05, SC-06, SC-07, SC-08]
    accounts: [u1, u2]          # 本组占用的真实用户代号（来自 accounts.md）
    write: [account.u1.lastMark, class.ab]
    after: []                   # 依赖的组
    queue: W1
  - id: B
    cases: [SC-09, SC-10]
    accounts: [u1]
    write: [account.u1.lastMark]
    after: []
    queue: W1
deferred: [{case: SC-20, reason: "需要第三名教师", decidedBy: user}]
pending: [SC-21]
```

### 5.3 CLI 只做五件事

| 命令 | 作用 |
|---|---|
| `parallel lint` | 检查：清单场景 = 各组 + 暂缓 + 待确认（不重不漏）、依赖无环、账号代号存在、并行度不超过上限。同时提示会冲突的组（共享写键或共享会互踢的账号），这些组不能同时运行 |
| `parallel start` | 闸门 1 确认后锁定计划摘要。之后计划被改动，claim 会拒绝执行 |
| `parallel claim --worker W1 --group A` | 检查前置组已完成、没有冲突组正在运行、Worker 空闲，满足后记录认领并返回执行上下文 |
| `parallel finish --worker W1 --group A --result done\|failed\|blocked` | 只接受认领者提交，校验组内场景都有结果、没有未核清的写入，然后释放占用 |
| `parallel status` | 列出各组状态、持有者、占用、可运行的组 |

状态存放在 `runs/<run>/parallel-R1.state.json`，读写受文件锁保护。

### 5.4 隔离

| 对象 | 做法 |
|---|---|
| 浏览器会话 | 业务命令加 `--worker W1`（或设置环境变量 `SELFTEST_WORKER`），会话名变为 `<role>-W1`。原始登录态文件只读共享 |
| 证据 | `evidence/R1/W1/...` |
| 变量 | `.vars/<run>-<round>-W1.json` |
| 账本和日志 | `run.json`、`step-log`、`case-results` 的所有写入口加跨进程文件锁（读最新 → 修改 → 原子替换） |
| 计时 | 仍然只有一条时间线。并行区间取并集计算墙钟时间，不能相加 |

### 5.5 Worker 数与异常

- Worker 数 = `min(max_workers, 可同时运行的独立组数, 互不冲突的账号组数)`。只有 1 组能跑时，由主 Agent 串行执行。
- 首次试点 `max_workers` 默认为 2（已确认），有对照数据后再开放到 3。
- Worker 卡住或退出时，主 Agent 先查该组的 step-log 和账本。有未核清的写入就先对账，再从未完成的场景开始，由自己接管或派给其他 Worker。不引入换代机制。
- 遇到登录失效、DB 断连这类全局问题时，主 Agent 让相关组暂停，统一恢复。

### 5.6 验收

- 不重不漏、依赖成环、账号不存在、冲突组被同时安排，lint 都能定位到具体的组和场景。
- 两个进程并发登记各 100 条记录，不丢、不重，JSON 保持完整。
- 两个 Worker 使用同一角色时会话不串，证据不互相覆盖。
- 冲突组 claim 被拒，并返回持有者；计划锁定后被改动，claim 被拒。
- 在同一需求上做串行与 2 Worker 的对照：覆盖和缺陷检出不下降，净耗时下降。

---

## 6. 实施顺序

```mermaid
flowchart LR
    P0["P0 度量基线"] --> G{"关口：<br/>2 个真实需求的耗时构成"}
    G --> P1a["P1a 执行原语"]
    P1a --> P1b["P1b 项目资产<br/>+ 冷启动装配"]
    P1a --> P1c["P1c 轻量并行"]
    P1b --> T["真实需求对照试点"]
    P1c --> T
```

- P1a 是 P1b 的前提，因为配方格式就是 act-seq 和 api batch 的输入。P1b 和 P1c 互相独立，先后顺序由 P0 关口决定。
- 每一批都同步交付 CLI、Skill、模板、单元测试，并同步全局 Skill。提交信息用中文。
- 新能力默认关闭，旧项目零迁移：

```yaml
execution:
  metrics: {detailed_timing: true}     # P0
  parallel: {enabled: false, max_workers: 2}
  assets: {enabled: true, capture: true}
```

试点评估沿用原方案：同等覆盖下**净耗时下降 25%，Token 增幅不超过 30%**（并行开启时 Token 单独评估）。覆盖或数据安全出现倒退时，停止扩大启用范围。

---

## 7. 原文档的去留

| 文档 | 处理 |
|---|---|
| [README.md](README.md) | 实施后改写为指向本文件的索引 |
| [assets-and-evaluation.md](assets-and-evaluation.md) | 保留第 1 节埋点与第 3 节对照实验，用于 P0 和试点 |
| [parallel-execution.md](parallel-execution.md) | 降级为参考。保留第 1.2～1.5 节的分组与资源判断方法（写入 Skill），第 3 节以后被 §5 取代 |
| [resource-assessment.md](resource-assessment.md) | 匹配规则作为 Skill 指引和 lint 校验项，不实现求解器 |
| [fixture-engine.md](fixture-engine.md) | 写入状态链与恢复表并入 §3.2，其余被取代 |
| [flow-engine.md](flow-engine.md) | 等待、遇错即停、回执压缩并入 §3.1；`if/each/pinPage` 暂缓 |
| [asset-management.md](asset-management.md) | 被 §4 取代；内容摘要去重、脱敏抽取规则保留 |
| [evidence-pipeline.md](evidence-pipeline.md) | **暂缓**。重启条件：P1 之后报告阶段仍占总时长 15% 以上 |
| [replay-engine.md](replay-engine.md) | **暂缓**。重启条件：已验证的配方不少于 15 条，且复测轮次占总轮次 30% 以上 |
| [regression-selection.md](regression-selection.md) | **暂缓**，排在回放之后 |
| 资产 DSL 的分支和循环 | **暂缓**。重启条件：页面配方中超过 20% 因需要分支而被拆开 |
| [examples/](examples/) | 实施时改写成 §4.1 的格式 |

---

## 8. 已确认决策（2026-12-24）

| 问题 | 决定 |
|---|---|
| 资产是否团队共享 | **先放本机**。`selftest/assets/` 跟随 `selftest/` 默认不进 git。P1b 稳定后再评估是否单独纳入 git 供团队共用 |
| 冷启动装配时间上限 | **15 分钟以内** |
| 并行试点 Worker 数 | **默认 2 个**，有对照数据后再评估是否开放到 3 |
| 项目级资产与 DSL 约定 | 不再死守"不建资产目录"。现阶段适度增加项目级资产，等工具稳定后再提炼通用脚手架和沉淀规则；资产格式沿用现有 CLI 输入，不另造语言 |
| 实施裁剪 | 接受 P0 硬关口，P1g / P2 / P3 暂缓 |
| Codex 子 Agent 接续能力 | 用户已在自己的 Codex 环境实测：同一子 Agent 完成任务后可以继续接收新任务，并保留之前的上下文 |
