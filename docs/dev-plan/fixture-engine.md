# Fixture 数据构造引擎

[总览](README.md) · [公共格式](asset-management.md) · [班级、任务和答卷示例](examples/create-class.fixture.yaml)

目标是在首测中让 Agent 提交一次造数意图，程序按真实业务契约完成重复步骤、逐笔记账和后置检查。若验收对象正是 UI 创建流程，该断言仍通过 UI 完成。纯只读需求优先使用已核实且获准查看的样例。需要状态变化、前后对照或独立写入时创建本轮专用数据。

## 1. 接口和步骤

拟新增 `selftest fixture plan --file <yaml> --json`、`selftest fixture run --ref <id@version> --inputs <file> --context <file> --json` 和 `selftest fixture resume --checkpoint <ref> --context <file> --json`。plan 只检查本地契约、输入、变量来源、预计请求与登记范围，不登录或造数。run 只接受已绑定版本或受控验证任务。resume 必须先完成对账。

所有步骤有 id、action、role、method、path、expect。path 必须是当前测试服务下的相对路径。真实接口由获准的 OpenAPI 或已观察的网络契约提供。不得猜测或用数据库写入补齐。参数与响应引用规则见[公共协议](asset-management.md#1-文件和公共协议)。

| action | 方法和额外字段 | 成功与停止条件 |
|---|---|---|
| read | GET，选填 capture | 核验业务归属、范围、数量和预期字段，筛选不足则返回缺口 |
| create | POST 或契约明确的 PUT，body、record、capture | 每次创建必须得到可核实主键并立即登记。多行或级联按下一节处理 |
| update | PUT 或契约明确的 POST，body、owned | 限本轮已登记对象，写前验证前态和权限，写后核实状态及新增副作用 |
| checkpoint | 只含 id、action、reason、requiredEvidence，无 HTTP 字段 | 需要人工步骤、跨渠道核验、文件上传或破坏性动作时交回 Agent，完成实际核验后才继续 |

expect.http 为实际 HTTP 码，expect.code 为业务码，expect.fields 为响应路径和预期值的精确映射。契约没有业务码时必须有明确的成功字段。缺失字段与显式 null 分开处理。capture 为输出名到响应路径。record 包含 table、id 响应路径、可选 parent 和 marker。owned 为表和真实主键。表与响应字段必须由已确认的登记规则给出。拒绝操作测试放 Scenario，数据准备不能把业务拒绝判为造数成功。

## 2. 从声明到执行

1. 解析 [资源计划](resource-assessment.md)，将 owner、publisher、learner 等绑定到当前角色。确认目标、开放轮次、资源占用、预算、DB 恢复状态和资产版本。按运行、轮次、组、尝试与调用序号生成唯一 marker，字段长度有限时保留可反查短标记。
2. 校验所有依赖可解、每步允许的方法和对应角色。保留变量类型，路径参数编码为单段。对早先已完成的步骤只复核结果，不重新发写请求。
3. 将同角色、单请求单主键、无需中间人工核验的相邻创建步骤编译给 [api batch](../../src/commands/api-batch.ts)。label 使用组内唯一值，expect 转为 expectHttp 与 expectJson，record 转为 recordTable、recordIdPath、recordParent 和 recordMarker。capture 仅在当前尝试可见。当前 batch 使用字符串模板，类型不兼容时拆成单步传入类型明确的请求体。
4. 遇到角色切换、GET、更新、非单主键、需等待页面或 DB 核验，切到 [api request](../../src/commands/api.ts) 或明确的接管点。API 只在配置测试目标上执行。即使要拆成三个角色的三次请求，CLI 仍可以一次调用返回摘要。
5. 每步写前保存意图、操作 ID、标记与请求摘要。请求成功先登记可确认主键，保存最小证据，再核查级联行、关系表和外部资源，补录到全局账本。未核清前不向下一步发布输出。对同一表主键的修改保存前后态引用，不能当成新增主键重复登记。
6. 按契约检查后置事实，例如正确班级、学生、任务关系及答卷初始空分。仅发布声明的 outputs。跨组传递使用调度协议的已核实 exports，默认只读，其他组合成新样例。

## 3. 写入中断与恢复

每步依次记录 planned、intent、sent、observed、registered、verified。只读步骤跳过写相关状态。written-but-unknown 涵盖进程在发包附近退出、响应超时、返回体异常、主键缺失和记账失败。操作 ID 仅用于本地去重，无法保证服务端幂等。

| 观察 | 下一步 |
|---|---|
| 已确认未发送 | 检查计划、身份和当下前置条件后执行该步 |
| 已登记且后态吻合 | 重建本组变量，继续下一步 |
| 发现唯一匹配且证明属于本次写入 | 通过已授权业务查询或 DBHub 只读核验主子记录，先补登记再恢复 |
| 未找到记录但可能有异步写入 | 依契约等待可见性并有限次复查。仅凭一次空结果不能认定未生效 |
| 多条匹配、归属不明、DB 中断 | 暂停相关写入，保留未决项与证据。无法确认不重放、不自动清理 |

已登记主键不随批次失败回滚。只有确认写请求未生效，主 Agent 才能为剩余动作生成新操作 ID 并关联原意图。业务侧提供幂等键时按已确认契约复用。清理仍由统一 CLI 生成并由人执行。

## 4. 交付与验收

成功回执包含 outputs、步骤摘要、已登记数量、证据引用和可用检查点。未核清返回 RECONCILE_REQUIRED 及已完成步骤、未决操作 ID 和可执行的只读检查。新增 `src/core/fixture-engine.ts` 与 `src/commands/fixture.ts`。核对每个入口与共享账本、变量隔离、证据脱敏及停止信号一致。

- F01 用模拟示例准备两个独立样例，单次调用完成跨角色步骤，三个主键均登记。两个样例 ID 和 marker 不同，父子关系正确。
- F02 同角色可安全合批的步骤与逐步执行得到等价记录和证据。遇到需保留数值类型、跨角色、级联核验时正确拆批。
- F03 创建成功后在写响应、登记和检查点三个边界分别中断，恢复后无重复数据。未知写入不自动重放。
- F04 测试服务外的绝对地址、未授权角色、跨组业务 ID、历史对象更新和未审核的写操作在发包前拒绝。
- F05 当目标是页面创建体验时，Fixture 只准备外围数据。API 成功不能满足 UI 断言。
